import { randomBytes } from 'node:crypto';

import express from 'express';
import rateLimit from 'express-rate-limit';
import sharp from 'sharp';

import { MEDIA_PATH_PREFIX, isSafeImageSrc, isUploadedImageSrc } from '../assets/js/profile-schema.js';
import { audit, jsonError, stillSignedIn } from './helpers.js';

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
export const MAX_MEDIA_PER_ACCOUNT = 50;
const MAX_INPUT_PIXELS = 40_000_000;
const MAX_EDGE = 2000;
const ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const ACCEPTED_FORMATS = ['jpeg', 'png', 'webp'];

const IMAGE_SRC = `json_extract(r.content_json, '$.image.src')`;
const ABSOLUTE_MEDIA_SRC = /^\/media\/([0-9a-f]{32})\/?$/i;

// Decodes the upload and writes a new JPEG, so what is stored is always an
// image this server made: no metadata (such as where a photo was taken) and no
// other content hidden in the file. Returns null when it is not a usable image.
async function reencode(input) {
  try {
    const image = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' });
    const { format } = await image.metadata();
    if (!ACCEPTED_FORMATS.includes(format)) return null;
    return await image
      .rotate()
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 82 })
      .toBuffer();
  } catch {
    return null;
  }
}

/** Canonicalize absolute local upload URLs before validating and saving. */
export function normalizeReferencedMedia(profile, baseUrl) {
  const src = profile?.image?.src;
  if (typeof src !== 'string' || isUploadedImageSrc(src) || !isSafeImageSrc(src)) return;
  try {
    const url = new URL(src);
    if (url.origin !== new URL(baseUrl).origin) return;
    const match = ABSOLUTE_MEDIA_SRC.exec(decodeURIComponent(url.pathname));
    if (match) profile.image.src = `${MEDIA_PATH_PREFIX}${match[1].toLowerCase()}`;
  } catch {
    // Leave invalid URLs for profile validation.
  }
}

/** False when a profile names an uploaded photo its owner does not have. */
export async function ownsReferencedMedia(database, profile, userId) {
  const src = profile.image?.src;
  if (!isUploadedImageSrc(src)) return true;
  const row = await database.get('SELECT id FROM media WHERE id = ? AND owner_user_id = ?', [
    src.slice(MEDIA_PATH_PREFIX.length),
    userId,
  ]);
  return Boolean(row);
}

/** Deletes a profile, and the photos that no other profile of its owner has used. */
export async function removeProfile(transaction, profileId, ownerUserId) {
  const used = await transaction.all(
    `SELECT DISTINCT ${IMAGE_SRC} AS src FROM profile_revisions r WHERE r.profile_id = ?`,
    [profileId],
  );
  await transaction.run('DELETE FROM profiles WHERE id = ?', [profileId]);
  for (const { src } of used.filter((row) => isUploadedImageSrc(row.src))) {
    await transaction.run(
      `DELETE FROM media WHERE id = ? AND owner_user_id = ? AND NOT EXISTS (
         SELECT 1 FROM profile_revisions r JOIN profiles p ON p.id = r.profile_id
          WHERE p.owner_user_id = media.owner_user_id AND ${IMAGE_SRC} = ?)`,
      [src.slice(MEDIA_PATH_PREFIX.length), ownerUserId, src],
    );
  }
}

export function registerMedia(app, { database, config, requireUser, viewer, pageLimiter }) {
  const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many uploads; try again later' },
  });

  app.post(
    '/api/me/media',
    requireUser,
    uploadLimiter,
    express.raw({ type: ACCEPTED_TYPES, limit: MAX_UPLOAD_BYTES }),
    async (req, res, next) => {
      try {
        if (!Buffer.isBuffer(req.body)) return jsonError(res, 415, 'Choose a JPEG, PNG or WebP photo');
        const data = await reencode(req.body);
        if (!data) return jsonError(res, 400, 'That file could not be read as a JPEG, PNG or WebP photo');
        const id = randomBytes(16).toString('hex');
        const outcome = await database.transaction(async (transaction) => {
          if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return 'signed-out';
          const { total } = await transaction.get('SELECT COUNT(*) AS total FROM media WHERE owner_user_id = ?', [
            req.user.id,
          ]);
          if (total >= MAX_MEDIA_PER_ACCOUNT) return 'full';
          await transaction.run(
            'INSERT INTO media (id, owner_user_id, mime, size, data) VALUES (?, ?, ?, ?, ?)',
            [id, req.user.id, 'image/jpeg', data.length, data],
          );
          await audit(transaction, req.user.id, null, 'media.uploaded');
          return 'stored';
        });
        if (outcome === 'signed-out') return jsonError(res, 401, 'Authentication required');
        if (outcome === 'full') {
          return jsonError(
            res,
            409,
            `You can keep up to ${MAX_MEDIA_PER_ACCOUNT} photos; delete an unused photo from the editor's photo list first`,
          );
        }
        res.status(201).json({ id, src: `${MEDIA_PATH_PREFIX}${id}`, size: data.length });
      } catch (error) {
        next(error);
      }
    },
  );

  app.get('/api/me/media', requireUser, async (req, res, next) => {
    try {
      const rows = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return null;
        return transaction.all(
          `SELECT m.id, m.size, m.created_at, EXISTS (
              SELECT 1 FROM profiles p JOIN profile_revisions r ON r.profile_id = p.id
               WHERE p.owner_user_id = m.owner_user_id AND ${IMAGE_SRC} = '${MEDIA_PATH_PREFIX}' || m.id) AS in_use
             FROM media m WHERE m.owner_user_id = ? ORDER BY m.created_at DESC, m.id`,
          [req.user.id],
        );
      });
      if (!rows) return jsonError(res, 401, 'Authentication required');
      res.json({
        media: rows.map((row) => ({
          id: row.id,
          src: `${MEDIA_PATH_PREFIX}${row.id}`,
          size: row.size,
          createdAt: row.created_at,
          inUse: row.in_use === 1,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  app.delete('/api/me/media/:id', requireUser, async (req, res, next) => {
    try {
      const outcome = await database.transaction(async (transaction) => {
        if (!(await stillSignedIn(transaction, req, config.sessionSecret))) return 'signed-out';
        const row = await transaction.get('SELECT id FROM media WHERE id = ? AND owner_user_id = ?', [
          req.params.id,
          req.user.id,
        ]);
        if (!row) return 'missing';
        const used = await transaction.get(
          `SELECT 1 FROM profiles p JOIN profile_revisions r ON r.profile_id = p.id
            WHERE p.owner_user_id = ? AND ${IMAGE_SRC} = ?`,
          [req.user.id, `${MEDIA_PATH_PREFIX}${row.id}`],
        );
        if (used) return 'used';
        await transaction.run('DELETE FROM media WHERE id = ?', [row.id]);
        await audit(transaction, req.user.id, null, 'media.deleted');
        return 'deleted';
      });
      if (outcome === 'signed-out') return jsonError(res, 401, 'Authentication required');
      if (outcome === 'missing') return jsonError(res, 404, 'Photo not found');
      if (outcome === 'used') {
        return jsonError(
          res,
          409,
          'This photo is retained by a saved profile version and cannot be deleted separately; deleting all profiles that used it also removes the photo',
        );
      }
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  // A photo is as public as the profile showing it: anyone may see it while an
  // approved revision uses it, moderators may see it while it awaits review,
  // and otherwise only its owner can. It is never cached without asking again,
  // so unpublishing takes effect at once.
  app.get('/media/:id', pageLimiter, async (req, res, next) => {
    try {
      const row = await database.transaction(async (transaction) => {
        const media = await transaction.get('SELECT id, owner_user_id, mime, data FROM media WHERE id = ?', [
          req.params.id,
        ]);
        if (!media) return null;
        const src = `${MEDIA_PATH_PREFIX}${media.id}`;
        const shownBy = (column, condition) =>
          transaction.get(
            `SELECT 1 FROM profiles p JOIN profile_revisions r ON r.id = p.${column}
              WHERE p.owner_user_id = ? AND ${IMAGE_SRC} = ? AND ${condition}`,
            [media.owner_user_id, src],
          );
        if (await shownBy('approved_revision_id', '1 = 1')) return media;
        const user = await viewer(req, transaction);
        if (user?.id === media.owner_user_id) return media;
        if (user?.role === 'moderator' && (await shownBy('draft_revision_id', `p.status = 'pending'`))) {
          return media;
        }
        return null;
      });
      if (!row) return jsonError(res, 404, 'Photo not found');
      res.set({
        'Content-Type': row.mime,
        'Content-Disposition': 'inline',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.send(row.data);
    } catch (error) {
      next(error);
    }
  });
}
