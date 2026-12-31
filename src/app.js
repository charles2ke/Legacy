import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import argon2 from 'argon2';
import { csrfSync } from 'csrf-sync';
import express from 'express';
import rateLimit from 'express-rate-limit';
import session from 'express-session';
import helmet from 'helmet';

import { validateProfile } from '../assets/js/profile-schema.js';
import { SEARCH_LIST_FIELDS, SEARCH_TEXT_FIELDS } from '../assets/js/render.js';
import { SESSION_MAX_AGE_MS } from './config.js';
import { checkSecondFactor, refuseSecondFactor, registerAccountSecurity } from './account-security.js';
import {
  audit,
  jsonError,
  normalizeEmail,
  pagination,
  parseContent,
  sessionAuthHash,
  sha256,
  stillSignedIn,
  validEmail,
} from './helpers.js';
import { registerLegacyContacts } from './legacy-contacts.js';
import { normalizeReferencedMedia, ownsReferencedMedia, registerMedia, removeProfile } from './media.js';
import { registerReports } from './reports.js';
import { SqliteSessionStore } from './session-store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESET_LIFETIME_MS = 30 * 60 * 1000;
const MISSING_PHOTO = 'image.src: this photo is no longer in your account; upload it again';

function validPassword(password) {
  return typeof password === 'string' && password.length >= 12 && password.length <= 200;
}

function parseProfile(value, baseUrl) {
  if (baseUrl) normalizeReferencedMedia(value, baseUrl);
  const validation = validateProfile(value);
  return validation.valid ? { profile: value } : { errors: validation.errors };
}

async function startSession(req, secret, userId, passwordHash) {
  await sessionRegenerate(req);
  req.session.userId = userId;
  req.session.authHash = sessionAuthHash(secret, passwordHash);
}

// The signed-in user behind a request, or null.
async function sessionUser(database, secret, req) {
  if (!req.session.userId) return null;
  const user = await database.get('SELECT id, role, password_hash FROM users WHERE id = ?', [req.session.userId]);
  if (!user || req.session.authHash !== sessionAuthHash(secret, user.password_hash)) return null;
  return { id: user.id, role: user.role };
}

function authenticate(database, secret) {
  return async (req, res, next) => {
    try {
      const user = await sessionUser(database, secret, req);
      if (!user) {
        if (req.session.userId) await sessionDestroy(req);
        return jsonError(res, 401, 'Authentication required');
      }
      req.user = user;
      next();
    } catch (error) {
      next(error);
    }
  };
}

function moderatorOnly(req, res, next) {
  if (req.user?.role !== 'moderator') return jsonError(res, 403, 'Moderator access required');
  next();
}

function sessionRegenerate(req) {
  return new Promise((resolve, reject) => req.session.regenerate((error) => (error ? reject(error) : resolve())));
}

function sessionDestroy(req) {
  return new Promise((resolve, reject) => req.session.destroy((error) => (error ? reject(error) : resolve())));
}

async function ownedProfile(database, profileId, userId) {
  return database.get(
    `SELECT p.*, i.identity AS profile_identity, r.content_json AS draft_json, a.content_json AS approved_json
       FROM profiles p
       JOIN profile_identity_tokens i ON i.profile_id = p.id
       LEFT JOIN profile_revisions r ON r.id = p.draft_revision_id
       LEFT JOIN profile_revisions a ON a.id = p.approved_revision_id
      WHERE p.id = ? AND p.owner_user_id = ?`,
    [profileId, userId],
  );
}

export async function createApp({ config, database, mailer, logger = console, authLimit = 10, apiLimit = 300 }) {
  const app = express();
  const requireUser = authenticate(database, config.sessionSecret);

  // Work that must neither delay nor fail a reply, such as sending email. It
  // starts once the reply is complete, because the reply's own session write
  // would otherwise wait for any transaction the work begins. Failures are
  // logged. drainBackgroundWork() waits until all of it is done, so shutdown
  // and tests can let it finish before the database closes.
  const backgroundWork = new Set();
  function afterReply(res, failureMessage, work) {
    const task = new Promise((resolve) => (res.closed ? resolve() : res.once('close', resolve)))
      .then(work)
      .catch((error) => logger.error(failureMessage, error))
      .finally(() => backgroundWork.delete(task));
    backgroundWork.add(task);
  }
  app.locals.drainBackgroundWork = async () => {
    while (backgroundWork.size) await Promise.all(backgroundWork);
  };

  if (config.trustProxy) app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          'img-src': ["'self'", 'https:', 'http:'],
          'script-src': ["'self'"],
        },
      },
    }),
  );
  // Counted before the body, session or CSRF token is processed. The stricter
  // per-route limits below still apply on top of this one.
  app.use(
    '/api',
    rateLimit({
      windowMs: 60 * 1000,
      limit: apiLimit,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: { error: 'Too many requests; try again later' },
    }),
  );
  app.use(express.json({ limit: '100kb' }));
  app.use(
    session({
      name: 'legacy.sid',
      secret: config.sessionSecret,
      store: new SqliteSessionStore(database),
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.production,
        maxAge: SESSION_MAX_AGE_MS,
      },
    }),
  );

  const { generateToken, csrfSynchronisedProtection, invalidCsrfTokenError } = csrfSync();
  app.get('/api/csrf', (req, res) => res.json({ token: generateToken(req) }));
  // csrf-sync enforces the token, but CodeQL does not model it, so the same
  // comparison is also made here, where code scanning can see it.
  app.use('/api', (req, res, next) => {
    const changesState = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (changesState && req.get('x-csrf-token') !== req.session.csrfToken) return next(invalidCsrfTokenError);
    csrfSynchronisedProtection(req, res, next);
  });

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: authLimit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many attempts; try again later' },
  });
  const accountLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: authLimit,
    keyGenerator: (req) => String(req.user.id),
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many account-management attempts; try again later' },
  });

  const { sendVerification } = registerAccountSecurity(app, {
    database,
    config,
    mailer,
    requireUser,
    accountLimiter,
    afterReply,
  });

  // For uptime monitoring: proves that the server answers and can read its database.
  app.get('/api/health', async (req, res) => {
    try {
      await database.get('SELECT COUNT(*) FROM profiles');
      res.json({ status: 'ok' });
    } catch (error) {
      logger.error('Health check failed', error);
      jsonError(res, 503, 'Database unavailable');
    }
  });

  app.get('/api/config', (req, res) => {
    res.json({
      removalContact: config.publicRemovalUrl,
      recoveryConfigured: mailer.configured,
    });
  });

  app.post('/api/auth/signup', authLimiter, async (req, res, next) => {
    try {
      const email = normalizeEmail(req.body.email);
      if (!validEmail(email)) return jsonError(res, 400, 'Enter a valid email');
      if (!validPassword(req.body.password)) {
        return jsonError(res, 400, 'Password must be between 12 and 200 characters');
      }
      const passwordHash = await argon2.hash(req.body.password, { type: argon2.argon2id });
      let result;
      try {
        result = await database.run('INSERT INTO users (email, password_hash) VALUES (?, ?)', [
          email,
          passwordHash,
        ]);
      } catch (error) {
        if (error.code === 'SQLITE_CONSTRAINT') return jsonError(res, 409, 'An account already exists');
        throw error;
      }
      await startSession(req, config.sessionSecret, result.lastID, passwordHash);
      res.status(201).json({ id: result.lastID, role: 'owner' });
      if (mailer.configured) afterReply(res, 'Verification email failed', () => sendVerification(email));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/auth/login', authLimiter, async (req, res, next) => {
    try {
      const user = await database.get('SELECT id, password_hash, role FROM users WHERE email = ?', [
        normalizeEmail(req.body.email),
      ]);
      if (!user || !(await argon2.verify(user.password_hash, req.body.password || ''))) {
        return jsonError(res, 401, 'Invalid email or password');
      }
      const secondFactor = await database.transaction((transaction) =>
        checkSecondFactor(transaction, user.id, req.body.code),
      );
      if (refuseSecondFactor(res, secondFactor)) return;
      await startSession(req, config.sessionSecret, user.id, user.password_hash);
      res.json({ id: user.id, role: user.role });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/auth/logout', requireUser, async (req, res, next) => {
    try {
      await sessionDestroy(req);
      res.clearCookie('legacy.sid');
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  // The account is looked up in the same transaction that stores its token,
  // because SQLite can give a deleted account's id to the next new account.
  async function sendResetLink(email) {
    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256(token);
    const expiresAt = new Date(Date.now() + RESET_LIFETIME_MS).toISOString();
    const user = await database.transaction(async (transaction) => {
      const account = await transaction.get('SELECT id, email FROM users WHERE email = ?', [email]);
      if (!account) return null;
      await transaction.run(
        'UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP WHERE user_id = ? AND used_at IS NULL',
        [account.id],
      );
      await transaction.run(
        'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
        [account.id, tokenHash, expiresAt],
      );
      return account;
    });
    if (user) await mailer.sendPasswordReset(user.email, token);
  }

  // The account is looked up only after the reply, so whether or not it
  // exists, the reply never waits for the lookup, the token or the mail server.
  app.post('/api/auth/request-reset', authLimiter, (req, res) => {
    const email = normalizeEmail(req.body.email);
    res.json({
      message: 'If that account exists and recovery is configured, a reset link will be sent.',
      recoveryConfigured: mailer.configured,
    });
    if (mailer.configured && email) {
      afterReply(res, 'Password recovery delivery failed', () => sendResetLink(email));
    }
  });

  app.post('/api/auth/reset-password', authLimiter, async (req, res, next) => {
    try {
      if (!validPassword(req.body.password) || typeof req.body.token !== 'string') {
        return jsonError(res, 400, 'A valid token and password of at least 12 characters are required');
      }
      const tokenHash = sha256(req.body.token);
      const reset = await database.get(
        `SELECT id, user_id FROM password_reset_tokens
          WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`,
        [tokenHash, new Date().toISOString()],
      );
      if (!reset) return jsonError(res, 400, 'Reset link is invalid or expired');
      const passwordHash = await argon2.hash(req.body.password, { type: argon2.argon2id });
      const updated = await database.transaction(async (transaction) => {
        const now = new Date().toISOString();
        const currentReset = await transaction.get(
          `SELECT user_id FROM password_reset_tokens
            WHERE id = ? AND token_hash = ? AND used_at IS NULL AND expires_at > ?`,
          [reset.id, tokenHash, now],
        );
        if (!currentReset || currentReset.user_id !== reset.user_id) return false;
        const account = await transaction.get('SELECT id FROM users WHERE id = ?', [currentReset.user_id]);
        if (!account) return false;
        const consumed = await transaction.run(
          `UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP
            WHERE id = ? AND token_hash = ? AND used_at IS NULL AND expires_at > ?`,
          [reset.id, tokenHash, now],
        );
        if (consumed.changes !== 1) return false;
        await transaction.run('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, account.id]);
        await transaction.run(`DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?`, [reset.user_id]);
        return true;
      });
      if (!updated) return jsonError(res, 400, 'Reset link is invalid or expired');
      res.json({ message: 'Password updated. Sign in with the new password.' });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/me', requireUser, async (req, res, next) => {
    try {
      const user = await database.get(
        `SELECT u.id, u.email, u.role, u.created_at, v.verified_at, t.enabled_at, s.prompts_enabled,
                (SELECT COUNT(*) FROM recovery_codes c WHERE c.user_id = u.id) AS recovery_codes
           FROM users u
           LEFT JOIN email_verifications v ON v.user_id = u.id
           LEFT JOIN two_factor t ON t.user_id = u.id
           LEFT JOIN user_settings s ON s.user_id = u.id
          WHERE u.id = ?`,
        [req.user.id],
      );
      if (!user) return jsonError(res, 401, 'Authentication required');
      res.json({
        id: user.id,
        email: user.email,
        role: user.role,
        created_at: user.created_at,
        emailVerified: Boolean(user.verified_at),
        twoFactorEnabled: Boolean(user.enabled_at),
        recoveryCodesLeft: user.recovery_codes,
        promptsEnabled: user.prompts_enabled === 1,
      });
    } catch (error) {
      next(error);
    }
  });

  app.put('/api/me/settings', requireUser, async (req, res, next) => {
    try {
      const promptsEnabled = req.body?.promptsEnabled;
      if (typeof promptsEnabled !== 'boolean') return jsonError(res, 400, 'promptsEnabled must be true or false');
      const saved = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return false;
        await transaction.run(
          `INSERT INTO user_settings (user_id, prompts_enabled) VALUES (?, ?)
           ON CONFLICT (user_id) DO UPDATE SET prompts_enabled = excluded.prompts_enabled`,
          [req.user.id, promptsEnabled ? 1 : 0],
        );
        return true;
      });
      if (!saved) return jsonError(res, 401, 'Authentication required');
      res.json({ promptsEnabled });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/me/password', requireUser, accountLimiter, async (req, res, next) => {
    try {
      const currentPassword = req.body?.currentPassword;
      const newPassword = req.body?.newPassword;
      if (typeof currentPassword !== 'string' || !currentPassword) {
        return jsonError(res, 400, 'Enter your current password');
      }
      if (!validPassword(newPassword)) return jsonError(res, 400, 'New password must be between 12 and 200 characters');
      if (newPassword === currentPassword) {
        return jsonError(res, 400, 'Choose a new password that is different from your current one');
      }
      const user = await database.get('SELECT id, password_hash FROM users WHERE id = ?', [req.session.userId]);
      if (!user) return jsonError(res, 401, 'Authentication required');
      if (!(await argon2.verify(user.password_hash, currentPassword))) {
        return jsonError(res, 403, 'Current password is incorrect');
      }
      const passwordHash = await argon2.hash(newPassword, { type: argon2.argon2id });
      const updated = await database.transaction(async (transaction) => {
        const current = await transaction.get('SELECT id, password_hash FROM users WHERE id = ?', [user.id]);
        if (
          !current ||
          current.password_hash !== user.password_hash ||
          req.session.authHash !== sessionAuthHash(config.sessionSecret, current.password_hash)
        ) {
          return false;
        }
        const changed = await transaction.run(
          'UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?',
          [passwordHash, user.id, user.password_hash],
        );
        if (changed.changes !== 1) return false;
        await transaction.run(
          'UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP WHERE user_id = ? AND used_at IS NULL',
          [user.id],
        );
        // Sign out every session, including this one; a fresh session is issued below.
        await transaction.run(`DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?`, [user.id]);
        await audit(transaction, user.id, null, 'account.password_changed');
        return true;
      });
      if (!updated) return jsonError(res, 409, 'Account changed; sign in again before changing your password');
      await startSession(req, config.sessionSecret, user.id, passwordHash);
      res.json({ message: 'Password changed. Any other signed-in sessions have been signed out.' });
    } catch (error) {
      next(error);
    }
  });

  const exportLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many downloads; try again later' },
  });

  // Everything stored about the signed-in account and its profiles, including
  // every saved revision. Moderator identities are deliberately left out.
  app.get('/api/me/export', requireUser, exportLimiter, async (req, res, next) => {
    try {
      const userId = req.session.userId;
      const exportedData = await database.transaction(async (transaction) => {
        const user = await transaction.get(
          'SELECT id, email, role, password_hash, created_at FROM users WHERE id = ?',
          [userId],
        );
        if (!user || req.session.authHash !== sessionAuthHash(config.sessionSecret, user.password_hash)) return null;
        const profiles = await transaction.all(
          `SELECT id, slug, status, consented_at, created_at, updated_at, draft_revision_id, approved_revision_id
             FROM profiles WHERE owner_user_id = ? ORDER BY id`,
          [userId],
        );
        const revisions = await transaction.all(
          `SELECT r.id, r.profile_id, r.content_json, r.created_at FROM profile_revisions r
             JOIN profiles p ON p.id = r.profile_id WHERE p.owner_user_id = ? ORDER BY r.id`,
          [userId],
        );
        const decisions = await transaction.all(
          `SELECT m.profile_id, m.revision_id, m.decision, m.feedback, m.created_at FROM moderation_decisions m
             JOIN profiles p ON p.id = m.profile_id WHERE p.owner_user_id = ? ORDER BY m.id`,
          [userId],
        );
        const activity = await transaction.all(
          `SELECT action, profile_id, details_json, created_at FROM audit_log
            WHERE actor_user_id = ? ORDER BY id`,
          [userId],
        );
        const extras = await transaction.get(
          `SELECT (SELECT prompts_enabled FROM user_settings WHERE user_id = $user) AS prompts_enabled,
                  (SELECT verified_at FROM email_verifications WHERE user_id = $user) AS verified_at,
                  (SELECT enabled_at FROM two_factor WHERE user_id = $user) AS two_factor_at`,
          { $user: userId },
        );
        const media = await transaction.all(
          'SELECT id, mime, size, created_at FROM media WHERE owner_user_id = ? ORDER BY created_at, id',
          [userId],
        );
        const legacyContact = await transaction.get(
          `SELECT contact_email, status, request_reason, requested_at, handed_over_at, created_at
             FROM legacy_contacts WHERE owner_user_id = ?`,
          [userId],
        );
        const legacyRoles = await transaction.all(
          `SELECT status, request_reason, requested_at, handed_over_at, decision_note, created_at
             FROM legacy_contacts WHERE contact_user_id = ? ORDER BY id`,
          [userId],
        );
        return { user, profiles, revisions, decisions, activity, extras, media, legacyContact, legacyRoles };
      });
      if (!exportedData) return jsonError(res, 401, 'Authentication required');
      const { user, profiles, revisions, decisions, activity, extras, media, legacyContact, legacyRoles } = exportedData;
      const contentById = new Map(revisions.map((row) => [row.id, parseContent(row)]));
      const exportedAt = new Date().toISOString();
      const payload = {
        format: 'legacy-export/1',
        exportedAt,
        account: {
          email: user.email,
          role: user.role,
          createdAt: user.created_at,
          emailVerifiedAt: extras.verified_at,
          twoFactorEnabledAt: extras.two_factor_at,
          promptsEnabled: extras.prompts_enabled === 1,
        },
        // The files themselves are not in this JSON; each URL works while the
        // owner is signed in.
        photos: media.map((row) => ({
          url: new URL(`/media/${row.id}`, config.appBaseUrl).toString(),
          type: row.mime,
          size: row.size,
          createdAt: row.created_at,
        })),
        legacyContact: legacyContact
          ? {
              email: legacyContact.contact_email,
              status: legacyContact.status,
              requestReason: legacyContact.request_reason,
              requestedAt: legacyContact.requested_at,
              handedOverAt: legacyContact.handed_over_at,
              createdAt: legacyContact.created_at,
            }
          : null,
        actingAsLegacyContact: legacyRoles.map((row) => ({
          status: row.status,
          requestReason: row.request_reason,
          requestedAt: row.requested_at,
          handedOverAt: row.handed_over_at,
          decisionNote: row.decision_note,
          createdAt: row.created_at,
        })),
        profiles: profiles.map((profile) => ({
          id: profile.id,
          slug: profile.slug,
          status: profile.status,
          consentedAt: profile.consented_at,
          createdAt: profile.created_at,
          updatedAt: profile.updated_at,
          draft: contentById.get(profile.draft_revision_id) ?? null,
          approved: contentById.get(profile.approved_revision_id) ?? null,
          revisions: revisions
            .filter((row) => row.profile_id === profile.id)
            .map((row) => ({ id: row.id, createdAt: row.created_at, content: contentById.get(row.id) })),
          moderation: decisions
            .filter((row) => row.profile_id === profile.id)
            .map((row) => ({
              revisionId: row.revision_id,
              decision: row.decision,
              feedback: row.feedback,
              createdAt: row.created_at,
            })),
        })),
        activity: activity.map((row) => ({
          action: row.action,
          profileId: row.profile_id,
          details: parseContent(row, 'details_json'),
          createdAt: row.created_at,
        })),
      };
      res.set('Cache-Control', 'no-store');
      res.attachment(`legacy-export-${exportedAt.slice(0, 10)}.json`);
      res.send(`${JSON.stringify(payload, null, 2)}\n`);
    } catch (error) {
      next(error);
    }
  });

  app.delete('/api/me', requireUser, accountLimiter, async (req, res, next) => {
    try {
      if (req.body?.confirm !== true) return jsonError(res, 400, 'Confirm that you want to delete your account');
      const user = await database.get('SELECT id, role, password_hash FROM users WHERE id = ?', [
        req.session.userId,
      ]);
      if (!user) return jsonError(res, 401, 'Authentication required');
      if (user.role === 'moderator') {
        return jsonError(res, 403, 'Moderator accounts cannot be deleted here; ask the site operator');
      }
      const password = req.body.password;
      if (typeof password !== 'string' || !password || !(await argon2.verify(user.password_hash, password))) {
        return jsonError(res, 403, 'Password is incorrect');
      }
      const deleted = await database.transaction(async (transaction) => {
        const current = await transaction.get('SELECT id, role, password_hash FROM users WHERE id = ?', [user.id]);
        if (
          !current ||
          current.password_hash !== user.password_hash ||
          current.role !== user.role ||
          current.role === 'moderator' ||
          req.session.authHash !== sessionAuthHash(config.sessionSecret, current.password_hash)
        ) {
          return false;
        }
        const { total } = await transaction.get('SELECT COUNT(*) AS total FROM profiles WHERE owner_user_id = ?', [
          user.id,
        ]);
        const removed = await transaction.run(
          'DELETE FROM users WHERE id = ? AND password_hash = ? AND role = ?',
          [user.id, user.password_hash, user.role],
        );
        if (removed.changes !== 1) return false;
        await transaction.run(`DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?`, [user.id]);
        await audit(transaction, null, null, 'account.deleted', { profilesDeleted: total });
        return true;
      });
      if (!deleted) return jsonError(res, 409, 'Account changed; sign in again before deleting it');
      await sessionDestroy(req);
      res.clearCookie('legacy.sid');
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/me/profiles', requireUser, async (req, res, next) => {
    try {
      const rows = await database.all(
        `SELECT p.id, p.slug, p.status, p.consented_at, p.updated_at,
                d.content_json AS draft_json, a.content_json AS approved_json,
                (SELECT feedback FROM moderation_decisions m
                  WHERE m.profile_id = p.id ORDER BY m.id DESC LIMIT 1) AS feedback
           FROM profiles p
           LEFT JOIN profile_revisions d ON d.id = p.draft_revision_id
           LEFT JOIN profile_revisions a ON a.id = p.approved_revision_id
          WHERE p.owner_user_id = ? ORDER BY p.updated_at DESC`,
        [req.session.userId],
      );
      res.json({
        profiles: rows.map((row) => ({
          id: row.id,
          slug: row.slug,
          status: row.status,
          consentedAt: row.consented_at,
          updatedAt: row.updated_at,
          draft: parseContent(row, 'draft_json'),
          approved: parseContent(row, 'approved_json'),
          feedback: row.feedback,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/me/profiles', requireUser, async (req, res, next) => {
    try {
      const parsed = parseProfile(req.body.profile, config.appBaseUrl);
      if (parsed.errors) return jsonError(res, 400, 'Profile validation failed', parsed.errors);
      try {
        const profile = await database.transaction(async (transaction) => {
          if (!(await ownsReferencedMedia(transaction, parsed.profile, req.user.id))) return null;
          const inserted = await transaction.run(
            'INSERT INTO profiles (owner_user_id, slug) VALUES (?, ?)',
            [req.session.userId, parsed.profile.slug],
          );
          const revision = await transaction.run(
            'INSERT INTO profile_revisions (profile_id, content_json, created_by_user_id) VALUES (?, ?, ?)',
            [inserted.lastID, JSON.stringify(parsed.profile), req.session.userId],
          );
          await transaction.run('UPDATE profiles SET draft_revision_id = ? WHERE id = ?', [
            revision.lastID,
            inserted.lastID,
          ]);
          await audit(transaction, req.session.userId, inserted.lastID, 'profile.created');
          return inserted;
        });
        if (!profile) return jsonError(res, 400, 'Profile validation failed', [MISSING_PHOTO]);
        res.status(201).json({ id: profile.lastID, status: 'draft' });
      } catch (error) {
        if (error.code === 'SQLITE_CONSTRAINT') return jsonError(res, 409, 'That profile address is already used');
        throw error;
      }
    } catch (error) {
      next(error);
    }
  });

  app.put('/api/me/profiles/:id', requireUser, async (req, res, next) => {
    try {
      const current = await ownedProfile(database, req.params.id, req.session.userId);
      if (!current) return jsonError(res, 404, 'Profile not found');
      const parsed = parseProfile(req.body.profile, config.appBaseUrl);
      if (parsed.errors) return jsonError(res, 400, 'Profile validation failed', parsed.errors);
      const approved = parseContent(current, 'approved_json');
      if (approved && approved.slug !== parsed.profile.slug) {
        return jsonError(res, 400, 'The address of a published profile cannot be changed');
      }
      const slugConflict = await database.get('SELECT id FROM profiles WHERE slug = ? AND id != ?', [
        parsed.profile.slug,
        current.id,
      ]);
      if (slugConflict) return jsonError(res, 409, 'That profile address is already used');
      try {
        const saved = await database.transaction(async (transaction) => {
          if (!(await ownsReferencedMedia(transaction, parsed.profile, req.user.id))) return false;
          const revision = await transaction.run(
            'INSERT INTO profile_revisions (profile_id, content_json, created_by_user_id) VALUES (?, ?, ?)',
            [current.id, JSON.stringify(parsed.profile), req.session.userId],
          );
          await transaction.run(
            `UPDATE profiles SET slug = ?, draft_revision_id = ?, status = 'draft',
             consented_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND owner_user_id = ?`,
            [parsed.profile.slug, revision.lastID, current.id, req.session.userId],
          );
          await audit(transaction, req.session.userId, current.id, 'profile.draft_saved');
          return true;
        });
        if (!saved) return jsonError(res, 400, 'Profile validation failed', [MISSING_PHOTO]);
      } catch (error) {
        if (error.code === 'SQLITE_CONSTRAINT') return jsonError(res, 409, 'That profile address is already used');
        throw error;
      }
      res.json({ id: current.id, status: 'draft' });
    } catch (error) {
      next(error);
    }
  });

  // Every saved version stays readable by its owner. Going back to one is an
  // ordinary draft save from the editor, so it is reviewed like any other edit.
  app.get('/api/me/profiles/:id/revisions', requireUser, async (req, res, next) => {
    try {
      const { page, limit, offset } = pagination(req.query, { defaultLimit: 20, maxLimit: 50 });
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) {
          return { status: 401, error: 'Authentication required' };
        }
        const profile = await ownedProfile(transaction, req.params.id, req.user.id);
        if (!profile) return { status: 404, error: 'Profile not found' };
        const { total } = await transaction.get(
          'SELECT COUNT(*) AS total FROM profile_revisions WHERE profile_id = ?',
          [profile.id],
        );
        const rows = await transaction.all(
          `SELECT r.id, r.created_at, EXISTS (SELECT 1 FROM moderation_decisions m
                  WHERE m.revision_id = r.id AND m.decision = 'approved') AS approved
           FROM profile_revisions r WHERE r.profile_id = ? ORDER BY r.id DESC LIMIT ? OFFSET ?`,
          [profile.id, limit, offset],
        );
        return {
          revisions: rows.map((row) => ({
            id: row.id,
            createdAt: row.created_at,
            isDraft: row.id === profile.draft_revision_id,
            isPublished: row.id === profile.approved_revision_id,
            wasApproved: row.approved === 1,
          })),
          pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        };
      });
      if (outcome.error) return jsonError(res, outcome.status, outcome.error);
      res.json(outcome);
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/me/profiles/:id/revisions/:revisionId', requireUser, async (req, res, next) => {
    try {
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) {
          return { status: 401, error: 'Authentication required' };
        }
        const row = await transaction.get(
          `SELECT r.id, r.created_at, r.content_json FROM profile_revisions r JOIN profiles p ON p.id = r.profile_id
          WHERE r.id = ? AND p.id = ? AND p.owner_user_id = ?`,
          [req.params.revisionId, req.params.id, req.user.id],
        );
        return row
          ? { id: row.id, createdAt: row.created_at, profile: parseContent(row) }
          : { status: 404, error: 'Version not found' };
      });
      if (outcome.error) return jsonError(res, outcome.status, outcome.error);
      res.json(outcome);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/me/profiles/:id/submit', requireUser, async (req, res, next) => {
    try {
      const profile = await ownedProfile(database, req.params.id, req.session.userId);
      if (!profile) return jsonError(res, 404, 'Profile not found');
      if (!profile.draft_revision_id || !parseProfile(parseContent(profile, 'draft_json')).profile) {
        return jsonError(res, 400, 'A valid draft is required');
      }
      if (req.body.consent !== true) return jsonError(res, 400, 'Explicit consent to public publication is required');
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) {
          return { status: 401, error: 'Authentication required' };
        }
        const saved = await transaction.run(
          `UPDATE profiles SET status = 'pending', consented_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP WHERE id = ? AND owner_user_id = ?
           AND draft_revision_id = ? AND status = ?
           AND approved_revision_id IS ? AND consented_at IS ?
           AND EXISTS (SELECT 1 FROM profile_identity_tokens i
                       WHERE i.profile_id = profiles.id AND i.identity = ?)`,
          [
            profile.id, req.user.id, profile.draft_revision_id, profile.status,
            profile.approved_revision_id, profile.consented_at, profile.profile_identity,
          ],
        );
        if (!saved.changes) return { status: 409, error: 'The profile changed; reload before submitting it' };
        await audit(transaction, req.user.id, profile.id, 'profile.submitted', {
          revisionId: profile.draft_revision_id,
        });
        return {};
      });
      if (outcome.error) return jsonError(res, outcome.status, outcome.error);
      res.json({ id: profile.id, status: 'pending' });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/me/profiles/:id/unpublish', requireUser, async (req, res, next) => {
    try {
      const result = await database.run(
        `UPDATE profiles SET approved_revision_id = NULL, status = 'draft',
         consented_at = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND owner_user_id = ?`,
        [req.params.id, req.session.userId],
      );
      if (!result.changes) return jsonError(res, 404, 'Profile not found');
      await audit(database, req.session.userId, Number(req.params.id), 'profile.unpublished');
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.delete('/api/me/profiles/:id', requireUser, async (req, res, next) => {
    try {
      const deleted = await database.transaction(async (transaction) => {
        const profile = await transaction.get(
          'SELECT id, approved_revision_id FROM profiles WHERE id = ? AND owner_user_id = ?',
          [req.params.id, req.session.userId],
        );
        if (!profile) return false;
        await removeProfile(transaction, profile.id, req.session.userId);
        // The profile's own audit rows cascade away, so this record keeps no
        // link to it and stores no content such as the address.
        await audit(transaction, req.session.userId, null, 'profile.deleted', {
          profileId: profile.id,
          wasPublished: profile.approved_revision_id !== null,
        });
        return true;
      });
      if (!deleted) return jsonError(res, 404, 'Profile not found');
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/moderation/profiles', requireUser, moderatorOnly, async (req, res, next) => {
    try {
      const { page, limit, offset } = pagination(req.query, { defaultLimit: 20, maxLimit: 50 });
      const count = await database.get(
        `SELECT COUNT(*) AS total FROM profiles WHERE status = 'pending'`,
      );
      const rows = await database.all(
        `SELECT p.id, p.slug, p.status, p.updated_at, p.consented_at, p.draft_revision_id,
                r.content_json, a.content_json AS approved_json
           FROM profiles p JOIN profile_revisions r ON r.id = p.draft_revision_id
           LEFT JOIN profile_revisions a ON a.id = p.approved_revision_id
          WHERE p.status = 'pending' ORDER BY p.updated_at ASC, p.id ASC
          LIMIT ? OFFSET ?`,
        [limit, offset],
      );
      res.json({
        profiles: rows.map((row) => ({
          id: row.id,
          slug: row.slug,
          status: row.status,
          updatedAt: row.updated_at,
          consentedAt: row.consented_at,
          revisionId: row.draft_revision_id,
          contentHash: sha256(row.content_json),
          draft: parseContent(row),
          approved: parseContent(row, 'approved_json'),
        })),
        pagination: { page, limit, total: count.total, pages: Math.ceil(count.total / limit) },
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/moderation/profiles/:id/decision', requireUser, moderatorOnly, async (req, res, next) => {
    try {
      if (!['approved', 'rejected'].includes(req.body.decision)) {
        return jsonError(res, 400, 'Decision must be approved or rejected');
      }
      const feedback = typeof req.body.feedback === 'string' ? req.body.feedback.trim() : '';
      if (feedback.length > 2000) return jsonError(res, 400, 'Feedback must be 2000 characters or fewer');
      if (req.body.decision === 'rejected' && !feedback) {
        return jsonError(res, 400, 'Rejection feedback is required');
      }
      const { revisionId, contentHash: reviewedHash } = req.body;
      if (
        !Number.isSafeInteger(revisionId) ||
        revisionId < 1 ||
        typeof reviewedHash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(reviewedHash)
      ) {
        return jsonError(res, 400, 'The reviewed revision is required');
      }
      // Check and decide in one transaction, and only for the exact revision
      // the moderator reviewed, so an edit made meanwhile is never published
      // unreviewed. The content hash is checked too because ids are not
      // unique over time: a deleted and recreated profile can get the same ones.
      const outcome = await database.transaction(async (transaction) => {
        const profile = await transaction.get(
          `SELECT p.id, p.status, p.draft_revision_id, p.consented_at, r.content_json, u.email AS owner_email
             FROM profiles p LEFT JOIN profile_revisions r ON r.id = p.draft_revision_id
             LEFT JOIN users u ON u.id = p.owner_user_id
            WHERE p.id = ?`,
          [req.params.id],
        );
        if (!profile || profile.status !== 'pending' || !profile.consented_at) {
          return { conflict: 'Profile is not awaiting review' };
        }
        if (profile.draft_revision_id !== revisionId || sha256(profile.content_json) !== reviewedHash) {
          return { conflict: 'This profile was changed after you loaded it; reload to review the latest revision' };
        }
        await transaction.run(
          `INSERT INTO moderation_decisions
             (profile_id, revision_id, moderator_user_id, decision, feedback)
           VALUES (?, ?, ?, ?, ?)`,
          [profile.id, revisionId, req.session.userId, req.body.decision, feedback || null],
        );
        if (req.body.decision === 'approved') {
          await transaction.run(
            `UPDATE profiles SET approved_revision_id = ?, status = 'approved',
             updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [revisionId, profile.id],
          );
        } else {
          await transaction.run(
            `UPDATE profiles SET status = 'rejected', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [profile.id],
          );
        }
        await audit(transaction, req.session.userId, profile.id, `profile.${req.body.decision}`, { revisionId });
        return { ownerEmail: profile.owner_email, reviewedJson: profile.content_json };
      });
      if (outcome.conflict) return jsonError(res, 409, outcome.conflict);
      res.json({ id: Number(req.params.id), status: req.body.decision });
      // The owner is emailed only after the decision is saved, and a failed
      // email is logged without changing the decision.
      if (outcome.ownerEmail) {
        const { decision } = req.body;
        afterReply(res, 'Moderation decision email failed', () => {
          const { name, slug } = JSON.parse(outcome.reviewedJson);
          return mailer.sendProfileDecision(outcome.ownerEmail, { decision, name, slug });
        });
      }
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/moderation/audit', requireUser, moderatorOnly, async (req, res, next) => {
    try {
      const { page, limit, offset } = pagination(req.query, { defaultLimit: 50, maxLimit: 100 });
      const count = await database.get('SELECT COUNT(*) AS total FROM audit_log');
      // A profile address is shown only once the owner has submitted it for
      // review; private drafts stay private even from moderators.
      const rows = await database.all(
        `SELECT l.id, l.action, l.created_at, l.actor_user_id, u.role AS actor_role, l.profile_id,
                l.details_json, p.approved_revision_id IS NOT NULL AS profile_published,
                CASE WHEN p.status IN ('pending', 'approved', 'rejected') OR p.approved_revision_id IS NOT NULL
                     THEN p.slug END AS profile_slug
           FROM audit_log l
           LEFT JOIN users u ON u.id = l.actor_user_id
           LEFT JOIN profiles p ON p.id = l.profile_id
          ORDER BY l.id DESC LIMIT ? OFFSET ?`,
        [limit, offset],
      );
      res.json({
        events: rows.map((row) => ({
          id: row.id,
          action: row.action,
          createdAt: row.created_at,
          actorUserId: row.actor_user_id,
          actorRole: row.actor_role ?? null,
          profileId: row.profile_id,
          profileSlug: row.profile_slug ?? null,
          profilePublished: row.profile_published === 1,
          details: parseContent(row, 'details_json'),
        })),
        pagination: { page, limit, total: count.total, pages: Math.ceil(count.total / limit) },
      });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/profiles', async (req, res, next) => {
    try {
      const { page, limit, offset } = pagination(req.query, { defaultLimit: 12, maxLimit: 50 });
      const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
      const filters = [];
      const params = [];
      if (q) {
        const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
        const conditions = [
          ...SEARCH_TEXT_FIELDS.map((field) => `json_extract(r.content_json, '$.${field}') LIKE ? ESCAPE '\\'`),
          ...SEARCH_LIST_FIELDS.map(
            (field) =>
              `EXISTS (SELECT 1 FROM json_each(r.content_json, '$.${field}') AS item
                        WHERE item.value LIKE ? ESCAPE '\\')`,
          ),
        ];
        filters.push(`(${conditions.join(' OR ')})`);
        params.push(...conditions.map(() => pattern));
      }
      if (req.query.fictional === 'true') filters.push(`json_extract(r.content_json, '$.fictional') = 1`);
      if (req.query.fictional === 'false') filters.push(`COALESCE(json_extract(r.content_json, '$.fictional'), 0) = 0`);
      if (req.query.hasWork === 'true') filters.push(`json_array_length(json_extract(r.content_json, '$.work')) > 0`);
      const where = filters.length ? `AND ${filters.join(' AND ')}` : '';
      const count = await database.get(
        `SELECT COUNT(*) AS total FROM profiles p
         JOIN profile_revisions r ON r.id = p.approved_revision_id
         WHERE p.approved_revision_id IS NOT NULL ${where}`,
        params,
      );
      const rows = await database.all(
        `SELECT p.id, json_extract(r.content_json, '$.slug') AS slug, r.content_json FROM profiles p
         JOIN profile_revisions r ON r.id = p.approved_revision_id
         WHERE p.approved_revision_id IS NOT NULL ${where}
         ORDER BY lower(json_extract(r.content_json, '$.name')) ASC, p.slug ASC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      );
      res.json({
        profiles: rows.map((row) => {
          const profile = parseContent(row);
          return {
            id: row.id,
            slug: row.slug,
            name: profile.name,
            introduction: profile.introduction,
            fictional: profile.fictional === true,
            hasWork: Array.isArray(profile.work) && profile.work.length > 0,
          };
        }),
        pagination: { page, limit, total: count.total, pages: Math.ceil(count.total / limit) },
      });
    } catch (error) {
      next(error);
    }
  });

  // A family entry may name the profile address of a relative. Only link it
  // while that profile is published, so readers never follow a link to a
  // draft, a pending review or a removed profile.
  async function linkPublishedFamily(profile) {
    if (!Array.isArray(profile.family)) return profile;
    const slugs = [...new Set(profile.family.map((item) => item?.slug).filter((slug) => typeof slug === 'string'))];
    if (!slugs.length) return profile;
    const rows = await database.all(
      `SELECT json_extract(r.content_json, '$.slug') AS slug FROM profiles p
         JOIN profile_revisions r ON r.id = p.approved_revision_id
        WHERE json_extract(r.content_json, '$.slug') IN (${slugs.map(() => '?').join(', ')})`,
      slugs,
    );
    const published = new Set(rows.map((row) => row.slug));
    return {
      ...profile,
      family: profile.family.map((item) => {
        if (typeof item?.slug !== 'string' || published.has(item.slug)) return item;
        const { slug: _unpublished, ...unlinked } = item;
        return unlinked;
      }),
    };
  }

  async function publicProfile(req, res, next, byId) {
    try {
      const row = await database.get(
        `SELECT p.id, json_extract(r.content_json, '$.slug') AS slug, r.content_json FROM profiles p
         JOIN profile_revisions r ON r.id = p.approved_revision_id
         WHERE ${byId ? 'p.id' : `json_extract(r.content_json, '$.slug')`} = ?
           AND p.approved_revision_id IS NOT NULL`,
        [req.params.value],
      );
      if (!row) return jsonError(res, 404, 'Profile not found');
      res.json(await linkPublishedFamily(parseContent(row)));
    } catch (error) {
      next(error);
    }
  }
  app.get('/api/profiles/id/:value', (req, res, next) => publicProfile(req, res, next, true));
  app.get('/api/profiles/:value', (req, res, next) => publicProfile(req, res, next, false));

  // One page is up to about 12 requests, because its scripts are separate files.
  const pageLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 600,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });
  const context = {
    database,
    config,
    mailer,
    requireUser,
    moderatorOnly,
    authLimiter,
    accountLimiter,
    pageLimiter,
    afterReply,
    viewer: (req, transaction) => sessionUser(transaction, config.sessionSecret, req),
  };
  registerMedia(app, context);
  registerReports(app, context);
  registerLegacyContacts(app, context);

  app.use('/assets', pageLimiter, express.static(path.join(root, 'assets'), { index: false }));
  for (const page of [
    'index.html',
    'profiles.html',
    'profile.html',
    'keepsake.html',
    'contribute.html',
    'login.html',
    'signup.html',
    'recover.html',
    'reset.html',
    'verify.html',
    'dashboard.html',
    'editor.html',
    'account.html',
    'moderator.html',
    'audit.html',
  ]) {
    app.get(`/${page}`, pageLimiter, (req, res) => res.sendFile(path.join(root, page)));
  }
  app.get('/', pageLimiter, (req, res) => res.sendFile(path.join(root, 'index.html')));

  app.use((req, res) => jsonError(res, 404, 'Not found'));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.code === 'EBADCSRFTOKEN') return jsonError(res, 403, 'Invalid CSRF token');
    if (error.type === 'entity.too.large') {
      return jsonError(
        res,
        413,
        req.path === '/api/me/media' && req.is(['image/jpeg', 'image/png', 'image/webp'])
          ? 'That is too large; photos can be up to 5 MB'
          : 'That request is too large',
      );
    }
    logger.error(error);
    return jsonError(res, 500, 'Unexpected server error');
  });
  return app;
}
