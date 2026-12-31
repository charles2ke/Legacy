import {
  audit,
  emailVerified,
  jsonError,
  normalizeEmail,
  pagination,
  stillSignedIn,
  validEmail,
} from './helpers.js';
import { removeProfile } from './media.js';

export const WAITING_DAYS = 30;
const WAITING_MS = WAITING_DAYS * 24 * 60 * 60 * 1000;
const NOTICE_SEND_LEASE_MS = 2 * 60 * 1000;

const MUST_VERIFY = 'Verify your email address on your account page first';

const noticeAt = (row) => row?.notice_sent_at || row?.manual_notice_at || null;
const readyAt = (row) => {
  const start = noticeAt(row);
  return start ? new Date(Date.parse(start) + WAITING_MS).toISOString() : null;
};

/**
 * A legacy contact is a person an owner names to look after their profiles
 * when they no longer can. After the owner has had time to object and a
 * moderator has agreed, the contact may take profiles down. Nothing here can
 * publish: that always takes the owner's own consent to an exact draft.
 */
export function registerLegacyContacts(app, context) {
  const { database, mailer, config, requireUser, moderatorOnly, accountLimiter, afterReply } = context;

  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      next(error);
    }
  };
  const refuse = (res, outcome) => jsonError(res, outcome.status, outcome.error);
  const notFound = { status: 404, error: 'Legacy contact not found' };
  const signedOut = { status: 401, error: 'Authentication required' };

  async function sendOwnerNotice(contactId, requestedAt) {
    const notice = await database.transaction(async (transaction) => {
      const current = await transaction.get(
        `SELECT n.* FROM legacy_contact_notices n
           JOIN legacy_contacts l ON l.id = n.contact_id
          WHERE n.contact_id = ? AND n.requested_at = ? AND l.status = 'requested' AND l.requested_at = ?`,
        [contactId, requestedAt, requestedAt],
      );
      if (!current || ['sent', 'manual'].includes(current.status)) return null;
      const now = Date.now();
      if (
        current.status === 'sending' &&
        current.last_attempt_at &&
        now - Date.parse(current.last_attempt_at) < NOTICE_SEND_LEASE_MS
      ) {
        return null;
      }
      const attemptedAt = new Date(now).toISOString();
      await transaction.run(
        `UPDATE legacy_contact_notices SET status = 'sending', attempts = attempts + 1,
           last_attempt_at = ?, last_error = NULL WHERE contact_id = ? AND requested_at = ?`,
        [attemptedAt, contactId, requestedAt],
      );
      return { ...current, last_attempt_at: attemptedAt };
    });
    if (!notice) return;

    try {
      if (mailer.configured === false) throw new Error('SMTP is not configured');
      const delivery = await mailer.sendLegacyContactNotice(notice.owner_email, {
        event: 'requested',
        otherEmail: notice.contact_email,
      });
      if (delivery === null) throw new Error('SMTP is not configured');
      const sentAt = new Date().toISOString();
      await database.transaction(async (transaction) => {
        await transaction.run(
          `UPDATE legacy_contact_notices SET status = 'sent', sent_at = ?, last_error = NULL
            WHERE contact_id = ? AND requested_at = ? AND status = 'sending'`,
          [sentAt, contactId, requestedAt],
        );
      });
    } catch (error) {
      await database.transaction(async (transaction) => {
        await transaction.run(
          `UPDATE legacy_contact_notices SET status = 'failed', last_error = ?
            WHERE contact_id = ? AND requested_at = ? AND status = 'sending'`,
          [String(error.message || error).slice(0, 500), contactId, requestedAt],
        );
      });
      throw error;
    }
  }

  // The rows this user may act on as a contact. An unverified address gets
  // nothing: anyone can sign up with somebody else's email.
  async function contactRow(transaction, req) {
    if (!(await emailVerified(transaction, req.user.id))) return null;
    return transaction.get(
      `SELECT l.*, o.email AS owner_email FROM legacy_contacts l
         JOIN users o ON o.id = l.owner_user_id JOIN users me ON me.id = ?
        WHERE l.id = ? AND (l.contact_user_id = me.id OR (l.status = 'invited' AND l.contact_email = me.email))`,
      [req.user.id, req.params.id],
    );
  }

  app.get(
    '/api/me/legacy-contact',
    requireUser,
    route(async (req, res) => {
      const result = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return signedOut;
        const own = await transaction.get(
          `SELECT l.*, n.status AS notice_status, n.attempts AS notice_attempts,
                  n.sent_at AS notice_sent_at, n.manual_at AS manual_notice_at
             FROM legacy_contacts l LEFT JOIN legacy_contact_notices n ON n.contact_id = l.id
            WHERE l.owner_user_id = ?`,
          [req.user.id],
        );
        const verified = await emailVerified(transaction, req.user.id);
        const rows = verified
          ? await transaction.all(
              `SELECT l.*, o.email AS owner_email, n.status AS notice_status, n.attempts AS notice_attempts,
                     n.last_attempt_at AS notice_last_attempt_at, n.sent_at AS notice_sent_at,
                     n.manual_at AS manual_notice_at
                 FROM legacy_contacts l JOIN users o ON o.id = l.owner_user_id JOIN users me ON me.id = ?
                 LEFT JOIN legacy_contact_notices n ON n.contact_id = l.id
                WHERE l.contact_user_id = me.id OR (l.status = 'invited' AND l.contact_email = me.email) ORDER BY l.id`,
              [req.user.id],
            )
          : [];
        const roles = [];
        for (const row of rows) {
          const role = {
            id: row.id,
            ownerEmail: row.owner_email,
            status: row.status,
            requestedAt: row.requested_at,
            readyAt: readyAt(row),
            ownerNoticeStatus: row.notice_status || 'pending',
            ownerNoticeAttempts: row.notice_attempts || 0,
            decisionNote: row.decision_note,
          };
          if (row.status === 'handed_over') {
            const profiles = await transaction.all(
              `SELECT p.id, i.identity, json_extract(a.content_json, '$.name') AS name,
                      json_extract(a.content_json, '$.slug') AS slug
                 FROM profiles p LEFT JOIN profile_revisions a ON a.id = p.approved_revision_id
                 JOIN profile_identity_tokens i ON i.profile_id = p.id
                WHERE p.owner_user_id = ? ORDER BY p.id`,
              [row.owner_user_id],
            );
            // Unpublished profiles have no name or slug; drafts stay private.
            role.profiles = profiles.map(({ id, identity, name, slug }) => ({
              id,
              identity,
              published: slug !== null,
              name,
              slug,
            }));
          }
          roles.push(role);
        }
        return { own, verified, roles };
      });
      if (result === signedOut) return refuse(res, result);
      const { own, verified, roles } = result;
      res.json({
        verified,
        waitingDays: WAITING_DAYS,
        contact: own
          ? {
              email: own.contact_email,
              status: own.status,
              requestReason: own.status === 'requested' ? own.request_reason : null,
              requestedAt: own.requested_at,
              readyAt: readyAt({
                notice_sent_at: own.notice_sent_at,
                manual_notice_at: own.manual_notice_at,
              }),
              ownerNoticeStatus: own.notice_status,
              handedOverAt: own.handed_over_at,
            }
          : null,
        roles,
      });
    }),
  );

  app.put(
    '/api/me/legacy-contact',
    requireUser,
    accountLimiter,
    route(async (req, res) => {
      const email = normalizeEmail(req.body?.email);
      if (!validEmail(email)) return jsonError(res, 400, 'Enter a valid email');
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return signedOut;
        if (!(await emailVerified(transaction, req.user.id))) return { status: 403, error: MUST_VERIFY };
        const owner = await transaction.get('SELECT email FROM users WHERE id = ?', [req.user.id]);
        if (owner.email === email) return { status: 400, error: 'Name someone other than yourself' };
        await transaction.run('DELETE FROM legacy_contacts WHERE owner_user_id = ?', [req.user.id]);
        const { lastID } = await transaction.run(
          'INSERT INTO legacy_contacts (owner_user_id, contact_email) VALUES (?, ?)',
          [req.user.id, email],
        );
        await audit(transaction, req.user.id, null, 'legacy_contact.named', { contactId: lastID });
        return { ownerEmail: owner.email };
      });
      if (outcome.error) return refuse(res, outcome);
      res.json({ email, status: 'invited' });
      afterReply(res, 'Legacy contact email failed', () =>
        mailer.sendLegacyContactNotice(email, { event: 'invited', otherEmail: outcome.ownerEmail }),
      );
    }),
  );

  app.delete(
    '/api/me/legacy-contact',
    requireUser,
    accountLimiter,
    route(async (req, res) => {
      const removed = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return signedOut;
        const row = await transaction.get('SELECT id FROM legacy_contacts WHERE owner_user_id = ?', [req.user.id]);
        if (!row) return false;
        await transaction.run('DELETE FROM legacy_contacts WHERE id = ?', [row.id]);
        await audit(transaction, req.user.id, null, 'legacy_contact.removed', { contactId: row.id });
        return true;
      });
      if (removed?.error) return refuse(res, removed);
      if (!removed) return refuse(res, notFound);
      res.status(204).end();
    }),
  );

  app.post(
    '/api/me/legacy-contact/decline-request',
    requireUser,
    accountLimiter,
    route(async (req, res) => {
      const declined = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return signedOut;
        const row = await transaction.get(
          `SELECT id FROM legacy_contacts WHERE owner_user_id = ? AND status = 'requested'`,
          [req.user.id],
        );
        if (!row) return false;
        await transaction.run(
          `UPDATE legacy_contacts SET status = 'accepted', request_reason = NULL, requested_at = NULL,
           decision_note = 'The owner declined this request.' WHERE id = ?`,
          [row.id],
        );
        await audit(transaction, req.user.id, null, 'legacy_contact.request_declined', { contactId: row.id });
        return true;
      });
      if (declined?.error) return refuse(res, declined);
      if (!declined) return jsonError(res, 409, 'There is no request to decline');
      res.json({ status: 'accepted' });
    }),
  );

  app.post(
    '/api/me/legacy-roles/:id/accept',
    requireUser,
    accountLimiter,
    route(async (req, res) => {
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return signedOut;
        const row = await contactRow(transaction, req);
        if (!row) return notFound;
        if (row.status !== 'invited') return { status: 409, error: 'You have already accepted' };
        await transaction.run(
          `UPDATE legacy_contacts SET status = 'accepted', contact_user_id = ? WHERE id = ?`,
          [req.user.id, row.id],
        );
        await audit(transaction, req.user.id, null, 'legacy_contact.accepted', { contactId: row.id });
        return {};
      });
      if (outcome.error) return refuse(res, outcome);
      res.json({ status: 'accepted' });
    }),
  );

  app.delete(
    '/api/me/legacy-roles/:id',
    requireUser,
    accountLimiter,
    route(async (req, res) => {
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return signedOut;
        const row = await contactRow(transaction, req);
        if (!row) return notFound;
        await transaction.run('DELETE FROM legacy_contacts WHERE id = ?', [row.id]);
        await audit(transaction, req.user.id, null, 'legacy_contact.stepped_down', { contactId: row.id });
        return {};
      });
      if (outcome.error) return refuse(res, outcome);
      res.status(204).end();
    }),
  );

  app.post(
    '/api/me/legacy-roles/:id/request',
    requireUser,
    accountLimiter,
    route(async (req, res) => {
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      if (!reason || reason.length > 1000) {
        return jsonError(res, 400, 'Explain why you are asking, in 1000 characters or fewer');
      }
      const requestedAt = new Date().toISOString();
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return signedOut;
        const row = await contactRow(transaction, req);
        if (!row) return notFound;
        if (row.status !== 'accepted') return { status: 409, error: 'A request cannot be made now' };
        await transaction.run(
          `UPDATE legacy_contacts SET status = 'requested', request_reason = ?, requested_at = ?, decision_note = NULL
            WHERE id = ?`,
          [reason, requestedAt, row.id],
        );
        await transaction.run(
          `INSERT INTO legacy_contact_notices
             (contact_id, requested_at, owner_email, contact_email, status, attempts, last_attempt_at,
              sent_at, manual_at, manual_note, last_error)
           VALUES (?, ?, ?, ?, 'pending', 0, NULL, NULL, NULL, NULL, NULL)
           ON CONFLICT (contact_id) DO UPDATE SET requested_at = excluded.requested_at,
             owner_email = excluded.owner_email, contact_email = excluded.contact_email, status = 'pending',
             attempts = 0, last_attempt_at = NULL, sent_at = NULL, manual_at = NULL,
             manual_note = NULL, last_error = NULL`,
          [row.id, requestedAt, row.owner_email, row.contact_email],
        );
        await audit(transaction, req.user.id, null, 'legacy_contact.handover_requested', { contactId: row.id });
        return { id: row.id };
      });
      if (outcome.error) return refuse(res, outcome);
      res.json({ status: 'requested', readyAt: null, ownerNoticeStatus: 'pending' });
      afterReply(res, 'Legacy contact email failed', () => sendOwnerNotice(outcome.id, requestedAt));
    }),
  );

  app.get(
    '/api/moderation/handovers',
    requireUser,
    moderatorOnly,
    route(async (req, res) => {
      const { page, limit, offset } = pagination(req.query, { defaultLimit: 20, maxLimit: 50 });
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return signedOut;
        const { role } = await transaction.get('SELECT role FROM users WHERE id = ?', [req.user.id]);
        if (role !== 'moderator') return { status: 403, error: 'Moderator access required' };
        const { total } = await transaction.get(
          `SELECT COUNT(*) AS total FROM legacy_contacts WHERE status = 'requested'`,
        );
        const rows = await transaction.all(
          `SELECT l.*, o.email AS owner_email, n.status AS notice_status, n.attempts AS notice_attempts,
                  n.last_attempt_at AS notice_last_attempt_at, n.sent_at AS notice_sent_at,
                  n.manual_at AS manual_notice_at
             FROM legacy_contacts l JOIN users o ON o.id = l.owner_user_id
             LEFT JOIN legacy_contact_notices n ON n.contact_id = l.id
            WHERE l.status = 'requested' ORDER BY l.requested_at, l.id LIMIT ? OFFSET ?`,
          [limit, offset],
        );
        return { total, rows };
      });
      if (outcome.error) return refuse(res, outcome);
      res.json({
        handovers: outcome.rows.map((row) => ({
          id: row.id,
          ownerEmail: row.owner_email,
          contactEmail: row.contact_email,
          reason: row.request_reason,
          requestedAt: row.requested_at,
          readyAt: readyAt(row),
          ownerNoticeStatus: row.notice_status || 'pending',
          ownerNoticeAttempts: row.notice_attempts || 0,
          ownerNoticeLastAttemptAt: row.notice_last_attempt_at,
        })),
        pagination: { page, limit, total: outcome.total, pages: Math.ceil(outcome.total / limit) },
      });
    }),
  );

  app.post(
    '/api/moderation/handovers/:id/decision',
    requireUser,
    accountLimiter,
    moderatorOnly,
    route(async (req, res) => {
      const { decision, requestedAt } = req.body ?? {};
      const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
      if (!['approved', 'refused'].includes(decision)) return jsonError(res, 400, 'Choose approved or refused');
      if (!note || note.length > 1000) {
        return jsonError(res, 400, 'Record how you checked this, in 1000 characters or fewer');
      }
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return signedOut;
        const current = await transaction.get('SELECT role FROM users WHERE id = ?', [req.user.id]);
        if (current?.role !== 'moderator') return { status: 403, error: 'Moderator access required' };
        const row = await transaction.get(
          `SELECT l.*, o.email AS owner_email, n.status AS notice_status,
                  n.sent_at AS notice_sent_at, n.manual_at AS manual_notice_at
             FROM legacy_contacts l JOIN users o ON o.id = l.owner_user_id
             LEFT JOIN legacy_contact_notices n ON n.contact_id = l.id
            WHERE l.id = ?`,
          [req.params.id],
        );
        if (!row || row.status !== 'requested' || row.requested_at !== requestedAt) {
          return { status: 409, error: 'This request has changed; reload the page' };
        }
        if ([row.owner_user_id, row.contact_user_id].includes(req.user.id)) {
          return { status: 403, error: 'Another moderator must decide a request that involves you' };
        }
        if (decision === 'approved') {
          const eligibleAt = readyAt(row);
          if (!eligibleAt || Date.now() < Date.parse(eligibleAt)) {
            return {
              status: 409,
              error: eligibleAt
                ? `The owner has ${WAITING_DAYS} days to object after notice before this can be approved`
                : 'Notify the owner before approving this request',
            };
          }
          await transaction.run(
            `UPDATE legacy_contacts SET status = 'handed_over', handed_over_at = ?, decision_note = ? WHERE id = ?`,
            [new Date().toISOString(), note, row.id],
          );
        } else {
          await transaction.run(
            `UPDATE legacy_contacts SET status = 'accepted', request_reason = NULL, requested_at = NULL,
             decision_note = ? WHERE id = ?`,
            [note, row.id],
          );
        }
        await audit(transaction, req.user.id, null, `legacy_contact.handover_${decision}`, { contactId: row.id });
        return { ownerEmail: row.owner_email, contactEmail: row.contact_email };
      });
      if (outcome.error) return refuse(res, outcome);
      res.json({ id: Number(req.params.id), decision });
      afterReply(res, 'Legacy contact email failed', () =>
        Promise.all([
          mailer.sendLegacyContactNotice(outcome.contactEmail, { event: decision, otherEmail: outcome.ownerEmail }),
          ...(decision === 'approved'
            ? [
                mailer.sendLegacyContactNotice(outcome.ownerEmail, {
                  event: 'handed_over',
                  otherEmail: outcome.contactEmail,
                }),
              ]
            : []),
        ]),
      );
    }),
  );

  app.post(
    '/api/moderation/handovers/:id/retry-owner-notice',
    requireUser,
    accountLimiter,
    moderatorOnly,
    route(async (req, res) => {
      const { requestedAt } = req.body ?? {};
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return signedOut;
        const current = await transaction.get('SELECT role FROM users WHERE id = ?', [req.user.id]);
        if (current?.role !== 'moderator') return { status: 403, error: 'Moderator access required' };
        const row = await transaction.get(
          `SELECT l.*, n.status AS notice_status, n.last_attempt_at FROM legacy_contacts l
             LEFT JOIN legacy_contact_notices n ON n.contact_id = l.id WHERE l.id = ?`,
          [req.params.id],
        );
        if (!row || row.status !== 'requested' || row.requested_at !== requestedAt) {
          return { status: 409, error: 'This request has changed; reload the page' };
        }
        if ([row.owner_user_id, row.contact_user_id].includes(req.user.id)) {
          return { status: 403, error: 'Another moderator must notify an owner involved in the request' };
        }
        const leaseExpired =
          row.notice_status === 'sending' &&
          (!row.last_attempt_at || Date.now() - Date.parse(row.last_attempt_at) >= NOTICE_SEND_LEASE_MS);
        if (!['pending', 'failed'].includes(row.notice_status) && !leaseExpired) {
          return { status: 409, error: 'The owner notice cannot be retried in its current state' };
        }
        await transaction.run(
          `UPDATE legacy_contact_notices SET status = 'pending', last_error = NULL
            WHERE contact_id = ? AND requested_at = ?`,
          [row.id, requestedAt],
        );
        return { id: row.id };
      });
      if (outcome.error) return refuse(res, outcome);
      res.status(202).json({ status: 'pending' });
      afterReply(res, 'Legacy contact email failed', () => sendOwnerNotice(outcome.id, requestedAt));
    }),
  );

  app.post(
    '/api/moderation/handovers/:id/record-owner-notified',
    requireUser,
    accountLimiter,
    moderatorOnly,
    route(async (req, res) => {
      const { requestedAt } = req.body ?? {};
      const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
      if (!note || note.length > 1000) {
        return jsonError(res, 400, 'Record how you notified the owner, in 1000 characters or fewer');
      }
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return signedOut;
        const current = await transaction.get('SELECT role FROM users WHERE id = ?', [req.user.id]);
        if (current?.role !== 'moderator') return { status: 403, error: 'Moderator access required' };
        const row = await transaction.get(
          `SELECT l.*, n.status AS notice_status FROM legacy_contacts l
             LEFT JOIN legacy_contact_notices n ON n.contact_id = l.id WHERE l.id = ?`,
          [req.params.id],
        );
        if (!row || row.status !== 'requested' || row.requested_at !== requestedAt) {
          return { status: 409, error: 'This request has changed; reload the page' };
        }
        if ([row.owner_user_id, row.contact_user_id].includes(req.user.id)) {
          return { status: 403, error: 'Another moderator must notify an owner involved in the request' };
        }
        if (['sent', 'manual'].includes(row.notice_status)) {
          return { status: 409, error: 'The owner has already been notified' };
        }
        const manualAt = new Date().toISOString();
        await transaction.run(
          `UPDATE legacy_contact_notices SET status = 'manual', manual_at = ?, manual_note = ?, last_error = NULL
            WHERE contact_id = ? AND requested_at = ?`,
          [manualAt, note, row.id, requestedAt],
        );
        await audit(transaction, req.user.id, null, 'legacy_contact.owner_notified_manually', {
          contactId: row.id,
        });
        return { manualAt };
      });
      if (outcome.error) return refuse(res, outcome);
      res.json({ status: 'manual', readyAt: new Date(Date.parse(outcome.manualAt) + WAITING_MS).toISOString() });
    }),
  );

  // After handover the contact can take a profile down or delete it, and
  // nothing else: there is no route for them to read or publish a draft.
  const actOnProfile = (work) =>
    route(async (req, res) => {
      const done = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return signedOut;
        const row = await contactRow(transaction, req);
        if (row?.status !== 'handed_over') return false;
        if (!Number.isSafeInteger(req.body?.profileIdentity) || req.body.profileIdentity < 1) return false;
        const profile = await transaction.get(
          `SELECT p.id, p.owner_user_id, p.approved_revision_id
             FROM profiles p JOIN profile_identity_tokens i ON i.profile_id = p.id
            WHERE p.id = ? AND p.owner_user_id = ? AND i.identity = ?`,
          [req.params.profileId, row.owner_user_id, req.body.profileIdentity],
        );
        if (!profile) return false;
        await work(transaction, req, profile, row);
        return true;
      });
      if (done === signedOut) return refuse(res, done);
      if (!done) return jsonError(res, 404, 'Profile not found');
      res.status(204).end();
    });

  app.post(
    '/api/me/legacy-roles/:id/profiles/:profileId/unpublish',
    requireUser,
    accountLimiter,
    actOnProfile(async (transaction, req, profile, row) => {
      await transaction.run(
        `UPDATE profiles SET approved_revision_id = NULL, status = 'draft', consented_at = NULL,
         updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [profile.id],
      );
      await audit(transaction, req.user.id, profile.id, 'profile.unpublished', { legacyContactId: row.id });
    }),
  );

  app.delete(
    '/api/me/legacy-roles/:id/profiles/:profileId',
    requireUser,
    accountLimiter,
    actOnProfile(async (transaction, req, profile, row) => {
      await removeProfile(transaction, profile.id, profile.owner_user_id);
      await audit(transaction, req.user.id, null, 'profile.deleted', {
        profileId: profile.id,
        wasPublished: profile.approved_revision_id !== null,
        legacyContactId: row.id,
      });
    }),
  );
}
