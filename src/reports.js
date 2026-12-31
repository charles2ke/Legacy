import rateLimit from 'express-rate-limit';

import {
  audit,
  jsonError,
  normalizeEmail,
  pagination,
  parseContent,
  stillSignedIn,
  validEmail,
} from './helpers.js';

export const REPORT_REASONS = ['consent', 'privacy', 'harmful', 'inaccurate', 'copyright', 'other'];

export function registerReports(app, { database, mailer, config, requireUser, moderatorOnly, afterReply }) {
  const reportLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many reports from this address; try again later' },
  });

  app.post('/api/profiles/:slug/report', reportLimiter, async (req, res, next) => {
    try {
      const reason = req.body?.reason;
      const details = typeof req.body?.details === 'string' ? req.body.details.trim() : '';
      const email = normalizeEmail(req.body?.email);
      if (!REPORT_REASONS.includes(reason)) return jsonError(res, 400, 'Choose a reason for the report');
      if (!details || details.length > 2000) {
        return jsonError(res, 400, 'Describe the problem in 2000 characters or fewer');
      }
      if (email && !validEmail(email)) return jsonError(res, 400, 'Enter a valid email, or leave it empty');
      const stored = await database.transaction(async (transaction) => {
        const profile = await transaction.get(
          `SELECT p.id, p.approved_revision_id FROM profiles p
             JOIN profile_revisions r ON r.id = p.approved_revision_id
            WHERE json_extract(r.content_json, '$.slug') = ?`,
          [req.params.slug],
        );
        if (!profile) return false;
        const report = await transaction.run(
          'INSERT INTO reports (profile_id, revision_id, reason, details, reporter_email) VALUES (?, ?, ?, ?, ?)',
          [profile.id, profile.approved_revision_id, reason, details, email || null],
        );
        await audit(transaction, null, profile.id, 'report.received', { reportId: report.lastID });
        return true;
      });
      if (!stored) return jsonError(res, 404, 'Profile not found');
      res.status(201).json({ message: 'Thank you. A moderator will look at your report.' });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/moderation/reports', requireUser, moderatorOnly, async (req, res, next) => {
    try {
      const { page, limit, offset } = pagination(req.query, { defaultLimit: 20, maxLimit: 50 });
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return null;
        const current = await transaction.get('SELECT role FROM users WHERE id = ?', [req.user.id]);
        if (current?.role !== 'moderator') return null;
        const { total } = await transaction.get('SELECT COUNT(*) AS total FROM reports');
        const rows = await transaction.all(
          `SELECT t.*, p.approved_revision_id, a.content_json FROM reports t
             JOIN profiles p ON p.id = t.profile_id
             LEFT JOIN profile_revisions a ON a.id = p.approved_revision_id
            ORDER BY t.id LIMIT ? OFFSET ?`,
          [limit, offset],
        );
        return { total, rows };
      });
      if (!outcome) return jsonError(res, 403, 'Moderator access required');
      res.json({
        reports: outcome.rows.map((row) => ({
          id: row.id,
          reason: row.reason,
          details: row.details,
          reporterEmail: row.reporter_email,
          createdAt: row.created_at,
          profileId: row.profile_id,
          // Only published content: what the owner drafts stays private.
          publishedRevisionId: row.approved_revision_id,
          changedSinceReport: row.approved_revision_id !== row.revision_id,
          profile: parseContent(row),
        })),
        pagination: { page, limit, total: outcome.total, pages: Math.ceil(outcome.total / limit) },
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/moderation/reports/:id/resolve', requireUser, moderatorOnly, async (req, res, next) => {
    try {
      const { action, revisionId } = req.body ?? {};
      const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
      if (!['dismiss', 'unpublish'].includes(action)) return jsonError(res, 400, 'Choose dismiss or unpublish');
      if (note.length > 2000) return jsonError(res, 400, 'The note must be 2000 characters or fewer');
      if (action === 'unpublish' && !note) {
        return jsonError(res, 400, 'Explain to the owner why the profile is being unpublished');
      }
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) {
          return { status: 401, error: 'Authentication required' };
        }
        const current = await transaction.get('SELECT role FROM users WHERE id = ?', [req.user.id]);
        if (current?.role !== 'moderator') return { status: 403, error: 'Moderator access required' };
        const report = await transaction.get(
          `SELECT t.id, t.profile_id, p.approved_revision_id, a.content_json, u.email AS owner_email FROM reports t
             JOIN profiles p ON p.id = t.profile_id
             LEFT JOIN profile_revisions a ON a.id = p.approved_revision_id
             LEFT JOIN users u ON u.id = p.owner_user_id
            WHERE t.id = ?`,
          [req.params.id],
        );
        if (!report) return { status: 404, error: 'Report not found' };
        if (action === 'dismiss') {
          await transaction.run('DELETE FROM reports WHERE id = ?', [report.id]);
          await audit(transaction, req.user.id, report.profile_id, 'report.dismissed', { reportId: report.id });
          return {};
        }
        if (report.approved_revision_id === null || report.approved_revision_id !== revisionId) {
          return { status: 409, error: 'The published version has changed; reload before unpublishing it' };
        }
        await transaction.run(
          `INSERT INTO moderation_decisions (profile_id, revision_id, moderator_user_id, decision, feedback)
           VALUES (?, ?, ?, 'rejected', ?)`,
          [report.profile_id, revisionId, req.user.id, note],
        );
        // Consent is cleared too, so nothing is published again until the
        // owner submits it and a moderator approves it.
        await transaction.run(
          `UPDATE profiles SET approved_revision_id = NULL, status = 'rejected', consented_at = NULL,
           updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [report.profile_id],
        );
        await transaction.run('DELETE FROM reports WHERE profile_id = ?', [report.profile_id]);
        await audit(transaction, req.user.id, report.profile_id, 'profile.taken_down', {
          reportId: report.id,
          revisionId,
        });
        return { ownerEmail: report.owner_email, name: JSON.parse(report.content_json).name };
      });
      if (outcome.error) return jsonError(res, outcome.status, outcome.error);
      res.json({ id: Number(req.params.id), action });
      if (outcome.ownerEmail) {
        afterReply(res, 'Takedown email failed', () =>
          mailer.sendProfileDecision(outcome.ownerEmail, { decision: 'unpublished', name: outcome.name }),
        );
      }
    } catch (error) {
      next(error);
    }
  });
}
