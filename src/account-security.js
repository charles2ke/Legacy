import { randomBytes } from 'node:crypto';

import { audit, jsonError, passwordMatches, sha256, stillSignedIn } from './helpers.js';
import { base32Encode, matchingStep, newSecret } from './totp.js';

const VERIFICATION_LIFETIME_MS = 24 * 60 * 60 * 1000;
const VERIFICATION_COOLDOWN_MS = 60 * 1000;
const LOCK_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 10;
const RECOVERY_CODE_COUNT = 10;

function normalizeCode(value) {
  return typeof value === 'string' ? value.replace(/[\s-]/g, '').toUpperCase().slice(0, 64) : '';
}

/**
 * Checks a second-factor code and uses it up. Returns 'off' when the account
 * has no second factor, or 'required', 'locked', 'invalid' or 'accepted'.
 * Wrong codes are counted per account, not per address, so guessing cannot be
 * spread over many machines.
 */
export async function checkSecondFactor(transaction, userId, value, now = Date.now()) {
  const row = await transaction.get('SELECT * FROM two_factor WHERE user_id = ? AND enabled_at IS NOT NULL', [userId]);
  if (!row) return 'off';
  const code = normalizeCode(value);
  if (!code) return 'required';
  const windowOpen = now - row.window_started < LOCK_WINDOW_MS;
  if (windowOpen && row.failures >= MAX_FAILURES) return 'locked';

  const step = matchingStep(row.secret, code, row.last_step, now);
  if (step !== null) {
    await transaction.run('UPDATE two_factor SET last_step = ?, failures = 0 WHERE user_id = ?', [step, userId]);
    return 'accepted';
  }
  const recovery = await transaction.run('DELETE FROM recovery_codes WHERE user_id = ? AND code_hash = ?', [
    userId,
    sha256(code),
  ]);
  if (recovery.changes === 1) {
    await transaction.run('UPDATE two_factor SET failures = 0 WHERE user_id = ?', [userId]);
    await audit(transaction, userId, null, 'account.recovery_code_used');
    return 'accepted';
  }
  await transaction.run('UPDATE two_factor SET failures = ?, window_started = ? WHERE user_id = ?', [
    windowOpen ? row.failures + 1 : 1,
    windowOpen ? row.window_started : now,
    userId,
  ]);
  return 'invalid';
}

/** Answers a failed second-factor check. Returns false when the check passed. */
export function refuseSecondFactor(res, outcome) {
  if (outcome === 'off' || outcome === 'accepted') return false;
  if (outcome === 'locked') {
    jsonError(res, 429, 'Too many wrong codes for this account; try again in 15 minutes');
  } else {
    res.status(401).json({
      error:
        outcome === 'required'
          ? 'Enter the code from your authenticator app, or a recovery code'
          : 'That code is wrong or has already been used',
      twoFactorRequired: true,
    });
  }
  return true;
}

export function registerAccountSecurity(app, { database, config, mailer, requireUser, accountLimiter, afterReply }) {
  // The account is looked up in the transaction that stores its token, for the
  // same reason as password resets: a deleted account's id can be reused.
  async function reserveVerification(transaction, userId) {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const result = await transaction.run(
      `INSERT INTO email_verifications (user_id, token_hash, expires_at) VALUES (?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET token_hash = excluded.token_hash, expires_at = excluded.expires_at
       WHERE verified_at IS NULL AND (expires_at IS NULL OR expires_at <= ?)`,
      [
        userId,
        sha256(token),
        new Date(now + VERIFICATION_LIFETIME_MS).toISOString(),
        new Date(now + VERIFICATION_LIFETIME_MS - VERIFICATION_COOLDOWN_MS).toISOString(),
      ],
    );
    return result.changes === 1 ? token : null;
  }

  async function sendVerification(email) {
    const token = await database.transaction(async (transaction) => {
      const user = await transaction.get('SELECT id FROM users WHERE email = ?', [email]);
      return user ? reserveVerification(transaction, user.id) : null;
    });
    if (token) await mailer.sendEmailVerification(email, token);
  }

  app.post('/api/me/email-verification', requireUser, accountLimiter, async (req, res, next) => {
    try {
      if (!mailer.configured) return jsonError(res, 503, 'This site is not set up to send email');
      const reservation = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return { status: 401 };
        const row = await transaction.get(
          `SELECT u.email, v.verified_at FROM users u
             LEFT JOIN email_verifications v ON v.user_id = u.id WHERE u.id = ?`,
          [req.user.id],
        );
        if (row.verified_at) return { status: 409 };
        const token = await reserveVerification(transaction, req.user.id);
        return token ? { email: row.email, token } : { status: 429 };
      });
      if (reservation.status === 401) return jsonError(res, 401, 'Authentication required');
      if (reservation.status === 409) return jsonError(res, 409, 'Your email address is already verified');
      if (reservation.status === 429) return jsonError(res, 429, 'A link was just sent; wait a minute before asking for another');
      res.status(202).json({ message: 'A verification link is on its way. It works for 24 hours.' });
      afterReply(res, 'Verification email failed', () => mailer.sendEmailVerification(reservation.email, reservation.token));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/auth/verify-email', requireUser, accountLimiter, async (req, res, next) => {
    try {
      const token = req.body?.token;
      const verified =
        typeof token === 'string' &&
        (await database.transaction(async (transaction) => {
          if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return 'signed-out';
          const row = await transaction.get(
            'SELECT user_id FROM email_verifications WHERE user_id = ? AND token_hash = ? AND verified_at IS NULL AND expires_at > ?',
            [req.user.id, sha256(token), new Date().toISOString()],
          );
          if (!row) return false;
          await transaction.run(
            `UPDATE email_verifications SET verified_at = CURRENT_TIMESTAMP, token_hash = NULL, expires_at = NULL
              WHERE user_id = ?`,
            [row.user_id],
          );
          await audit(transaction, row.user_id, null, 'account.email_verified');
          return true;
        }));
      if (verified === 'signed-out') return jsonError(res, 401, 'Authentication required');
      if (!verified) return jsonError(res, 400, 'This link is invalid, expired or already used');
      res.json({ message: 'Your email address is verified.' });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/me/two-factor/setup', requireUser, accountLimiter, async (req, res, next) => {
    try {
      if (!(await passwordMatches(database, req.user.id, req.body?.password))) {
        return jsonError(res, 403, 'Password is incorrect');
      }
      const secret = newSecret();
      const user = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return null;
        const verification = await transaction.get(
          'SELECT verified_at FROM email_verifications WHERE user_id = ?',
          [req.user.id],
        );
        if (!verification?.verified_at) return { unverified: true };
        const stored = await transaction.run(
          `INSERT INTO two_factor (user_id, secret) VALUES (?, ?)
           ON CONFLICT (user_id) DO UPDATE SET secret = excluded.secret WHERE enabled_at IS NULL`,
          [req.user.id, secret],
        );
        const { email } = await transaction.get('SELECT email FROM users WHERE id = ?', [req.user.id]);
        return { email, stored: stored.changes === 1 };
      });
      if (!user) return jsonError(res, 401, 'Authentication required');
      if (user.unverified) return jsonError(res, 403, 'Verify your email address on your account page first');
      if (!user.stored) return jsonError(res, 409, 'Two-step sign-in is already on');
      const label = encodeURIComponent(`Legacy:${user.email}`);
      res.set('Cache-Control', 'no-store');
      res.json({ secret, otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=Legacy` });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/me/two-factor/enable', requireUser, accountLimiter, async (req, res, next) => {
    try {
      const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, () => base32Encode(randomBytes(10)));
      const enabled = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return false;
        const row = await transaction.get(
          `SELECT t.secret, v.verified_at FROM two_factor t
             LEFT JOIN email_verifications v ON v.user_id = t.user_id
            WHERE t.user_id = ? AND t.enabled_at IS NULL`,
          [req.user.id],
        );
        if (row && !row.verified_at) return 'unverified';
        const step = row ? matchingStep(row.secret, normalizeCode(req.body?.code)) : null;
        if (step === null) return false;
        await transaction.run(
          `UPDATE two_factor SET enabled_at = CURRENT_TIMESTAMP, last_step = ?, failures = 0 WHERE user_id = ?`,
          [step, req.user.id],
        );
        await transaction.run('DELETE FROM recovery_codes WHERE user_id = ?', [req.user.id]);
        for (const code of recoveryCodes) {
          await transaction.run('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)', [
            req.user.id,
            sha256(code),
          ]);
        }
        await audit(transaction, req.user.id, null, 'account.two_factor_enabled');
        return true;
      });
      if (enabled === 'unverified') {
        return jsonError(res, 403, 'Verify your email address on your account page first');
      }
      if (!enabled) return jsonError(res, 400, 'That code is wrong; check the time on your phone and try the next code');
      res.set('Cache-Control', 'no-store');
      res.json({ recoveryCodes: recoveryCodes.map((code) => code.match(/.{4}/g).join('-')) });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/me/two-factor/disable', requireUser, accountLimiter, async (req, res, next) => {
    try {
      if (!(await passwordMatches(database, req.user.id, req.body?.password))) {
        return jsonError(res, 403, 'Password is incorrect');
      }
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return 'signed-out';
        const checked = await checkSecondFactor(transaction, req.user.id, req.body?.code);
        if (checked !== 'accepted') return checked;
        await transaction.run('DELETE FROM two_factor WHERE user_id = ?', [req.user.id]);
        await transaction.run('DELETE FROM recovery_codes WHERE user_id = ?', [req.user.id]);
        await audit(transaction, req.user.id, null, 'account.two_factor_disabled');
        return checked;
      });
      if (outcome === 'signed-out') return jsonError(res, 401, 'Authentication required');
      if (outcome === 'off') return jsonError(res, 409, 'Two-step sign-in is not on');
      if (outcome === 'locked') return refuseSecondFactor(res, outcome);
      // 403, not 401: the session is still good, only the code was not.
      if (outcome !== 'accepted') return jsonError(res, 403, 'That code is wrong or has already been used');
      res.json({ message: 'Two-step sign-in is off.' });
    } catch (error) {
      next(error);
    }
  });

  return { sendVerification };
}
