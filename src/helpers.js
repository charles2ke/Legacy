import { createHash, createHmac } from 'node:crypto';

import argon2 from 'argon2';

export function jsonError(res, status, message, details) {
  return res.status(status).json({ error: message, ...(details ? { details } : {}) });
}

export function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function validEmail(email) {
  if (!email || email.length > 254) return false;
  if ([...email].some((character) => /\s/.test(character))) return false;
  const at = email.indexOf('@');
  const dot = email.lastIndexOf('.');
  return at > 0 && at === email.lastIndexOf('@') && dot > at + 1 && dot < email.length - 1;
}

export function parseContent(row, key = 'content_json') {
  return row?.[key] ? JSON.parse(row[key]) : null;
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

// A session is bound to the account's current password hash and checked on
// every request. Deleting session rows is not enough on its own: a request
// still running writes its session back when it finishes, and SQLite can give
// a deleted account's id to the next new account.
export function sessionAuthHash(secret, passwordHash) {
  return createHmac('sha256', secret).update(passwordHash).digest('base64url');
}

export async function passwordMatches(database, userId, password) {
  if (typeof password !== 'string' || !password) return false;
  const user = await database.get('SELECT password_hash FROM users WHERE id = ?', [userId]);
  return Boolean(user) && argon2.verify(user.password_hash, password);
}

export async function audit(database, actorUserId, profileId, action, details = null) {
  await database.run(
    'INSERT INTO audit_log (actor_user_id, profile_id, action, details_json) VALUES (?, ?, ?, ?)',
    [actorUserId || null, profileId || null, action, details ? JSON.stringify(details) : null],
  );
}

export function pagination(query, { defaultLimit, maxLimit }) {
  const page = Math.max(1, Number.parseInt(query.page || '1', 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, Number.parseInt(query.limit || '', 10) || defaultLimit));
  return { page, limit, offset: (page - 1) * limit };
}

// Repeats the session check inside a transaction, for work that takes long
// enough that the account could have changed or been replaced meanwhile.
export async function stillSignedIn(transaction, req, secret) {
  const user = await transaction.get('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
  return Boolean(user) && req.session.authHash === sessionAuthHash(secret, user.password_hash);
}

export async function emailVerified(database, userId) {
  const row = await database.get('SELECT verified_at FROM email_verifications WHERE user_id = ?', [userId]);
  return Boolean(row?.verified_at);
}
