import { audit, emailVerified, jsonError, normalizeEmail, pagination, validEmail } from './helpers.js';
import { removeProfile } from './media.js';

export const WAITING_DAYS = 30;
const WAITING_MS = WAITING_DAYS * 24 * 60 * 60 * 1000;

const MUST_VERIFY = 'Verify your email address on your account page first';

const readyAt = (row) =>
  row.requested_at ? new Date(Date.parse(row.requested_at) + WAITING_MS).toISOString() : null;

/**
 * A legacy contact is a person an owner names to look after their profiles
 * when they no longer can. After the owner has had time to object and a
 * moderator has agreed, the contact may take profiles down. Nothing here can
 * publish: that always takes the owner's own consent to an exact draft.
 */
export function registerLegacyContacts(app, context) {
  const { database, mailer, requireUser, moderatorOnly, authLimiter, afterReply } = context;

  const route = (handler) => async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      next(error);
    }
  };
  const refuse = (res, outcome) => jsonError(res, outcome.status, outcome.error);
  const notFound = { status: 404, error: 'Legacy contact not found' };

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
      const own = await database.get('SELECT * FROM legacy_contacts WHERE owner_user_id = ?', [req.user.id]);
      const verified = await emailVerified(database, req.user.id);
      const rows = verified
        ? await database.all(
            `SELECT l.*, o.email AS owner_email FROM legacy_contacts l
               JOIN users o ON o.id = l.owner_user_id JOIN users me ON me.id = ?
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
          decisionNote: row.decision_note,
        };
        if (row.status === 'handed_over') {
          const profiles = await database.all(
            `SELECT p.id, json_extract(a.content_json, '$.name') AS name, json_extract(a.content_json, '$.slug') AS slug
               FROM profiles p LEFT JOIN profile_revisions a ON a.id = p.approved_revision_id
              WHERE p.owner_user_id = ? ORDER BY p.id`,
            [row.owner_user_id],
          );
          // Unpublished profiles are listed by number only; drafts stay private.
          role.profiles = profiles.map(({ id, name, slug }) => ({ id, published: slug !== null, name, slug }));
        }
        roles.push(role);
      }
      res.json({
        verified,
        waitingDays: WAITING_DAYS,
        contact: own
          ? {
              email: own.contact_email,
              status: own.status,
              requestReason: own.status === 'requested' ? own.request_reason : null,
              requestedAt: own.requested_at,
              readyAt: readyAt(own),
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
    authLimiter,
    route(async (req, res) => {
      const email = normalizeEmail(req.body?.email);
      if (!validEmail(email)) return jsonError(res, 400, 'Enter a valid email');
      const outcome = await database.transaction(async (transaction) => {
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
    route(async (req, res) => {
      const removed = await database.transaction(async (transaction) => {
        const row = await transaction.get('SELECT id FROM legacy_contacts WHERE owner_user_id = ?', [req.user.id]);
        if (!row) return false;
        await transaction.run('DELETE FROM legacy_contacts WHERE id = ?', [row.id]);
        await audit(transaction, req.user.id, null, 'legacy_contact.removed', { contactId: row.id });
        return true;
      });
      if (!removed) return refuse(res, notFound);
      res.status(204).end();
    }),
  );

  app.post(
    '/api/me/legacy-contact/decline-request',
    requireUser,
    route(async (req, res) => {
      const declined = await database.transaction(async (transaction) => {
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
      if (!declined) return jsonError(res, 409, 'There is no request to decline');
      res.json({ status: 'accepted' });
    }),
  );

  app.post(
    '/api/me/legacy-roles/:id/accept',
    requireUser,
    route(async (req, res) => {
      const outcome = await database.transaction(async (transaction) => {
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
    route(async (req, res) => {
      const outcome = await database.transaction(async (transaction) => {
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
    authLimiter,
    route(async (req, res) => {
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      if (!reason || reason.length > 1000) {
        return jsonError(res, 400, 'Explain why you are asking, in 1000 characters or fewer');
      }
      const requestedAt = new Date().toISOString();
      const outcome = await database.transaction(async (transaction) => {
        const row = await contactRow(transaction, req);
        if (!row) return notFound;
        if (row.status !== 'accepted') return { status: 409, error: 'A request cannot be made now' };
        await transaction.run(
          `UPDATE legacy_contacts SET status = 'requested', request_reason = ?, requested_at = ?, decision_note = NULL
            WHERE id = ?`,
          [reason, requestedAt, row.id],
        );
        await audit(transaction, req.user.id, null, 'legacy_contact.handover_requested', { contactId: row.id });
        return { ownerEmail: row.owner_email, contactEmail: row.contact_email };
      });
      if (outcome.error) return refuse(res, outcome);
      res.json({ status: 'requested', readyAt: readyAt({ requested_at: requestedAt }) });
      afterReply(res, 'Legacy contact email failed', () =>
        mailer.sendLegacyContactNotice(outcome.ownerEmail, { event: 'requested', otherEmail: outcome.contactEmail }),
      );
    }),
  );

  app.get(
    '/api/moderation/handovers',
    requireUser,
    moderatorOnly,
    route(async (req, res) => {
      const { page, limit, offset } = pagination(req.query, { defaultLimit: 20, maxLimit: 50 });
      const { total } = await database.get(`SELECT COUNT(*) AS total FROM legacy_contacts WHERE status = 'requested'`);
      const rows = await database.all(
        `SELECT l.*, o.email AS owner_email FROM legacy_contacts l JOIN users o ON o.id = l.owner_user_id
          WHERE l.status = 'requested' ORDER BY l.requested_at, l.id LIMIT ? OFFSET ?`,
        [limit, offset],
      );
      res.json({
        handovers: rows.map((row) => ({
          id: row.id,
          ownerEmail: row.owner_email,
          contactEmail: row.contact_email,
          reason: row.request_reason,
          requestedAt: row.requested_at,
          readyAt: readyAt(row),
        })),
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      });
    }),
  );

  app.post(
    '/api/moderation/handovers/:id/decision',
    requireUser,
    moderatorOnly,
    route(async (req, res) => {
      const { decision, requestedAt } = req.body ?? {};
      const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
      if (!['approved', 'refused'].includes(decision)) return jsonError(res, 400, 'Choose approved or refused');
      if (!note || note.length > 1000) {
        return jsonError(res, 400, 'Record how you checked this, in 1000 characters or fewer');
      }
      const outcome = await database.transaction(async (transaction) => {
        const row = await transaction.get(
          `SELECT l.*, o.email AS owner_email FROM legacy_contacts l JOIN users o ON o.id = l.owner_user_id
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
          if (Date.now() < Date.parse(readyAt(row))) {
            return { status: 409, error: `The owner has ${WAITING_DAYS} days to object before this can be approved` };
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

  // After handover the contact can take a profile down or delete it, and
  // nothing else: there is no route for them to read or publish a draft.
  const actOnProfile = (work) =>
    route(async (req, res) => {
      const done = await database.transaction(async (transaction) => {
        const row = await contactRow(transaction, req);
        if (row?.status !== 'handed_over') return false;
        const profile = await transaction.get(
          'SELECT id, owner_user_id, approved_revision_id FROM profiles WHERE id = ? AND owner_user_id = ?',
          [req.params.profileId, row.owner_user_id],
        );
        if (!profile) return false;
        await work(transaction, req, profile, row);
        return true;
      });
      if (!done) return jsonError(res, 404, 'Profile not found');
      res.status(204).end();
    });

  app.post(
    '/api/me/legacy-roles/:id/profiles/:profileId/unpublish',
    requireUser,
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
