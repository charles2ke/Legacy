import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import sharp from 'sharp';
import supertest from 'supertest';

import { backupDatabase } from '../scripts/backup.js';
import { checkDeployment } from '../scripts/deploy-check.js';
import { checkSecondFactor } from '../src/account-security.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/database.js';
import { base32Encode, codeForStep, currentStep, matchingStep } from '../src/totp.js';
import {
  baseProfile,
  createModerator,
  createProfile,
  csrf,
  fixture,
  login,
  mutate,
  password,
  signup,
} from './support/app.js';

const photo = (format = 'png') =>
  sharp({ create: { width: 3000, height: 1000, channels: 3, background: '#336699' } })
    .withExif({ IFD0: { Copyright: 'PRIVATE-EXIF' } })
    .toFormat(format)
    .toBuffer();

async function upload(agent, body, type = 'image/png') {
  const token = await csrf(agent);
  return agent.post('/api/me/media').set('x-csrf-token', token).set('content-type', type).send(body);
}

const withImage = (profile, src) => ({ ...profile, image: { src, alt: 'A portrait' } });

async function publish(owner, moderator, profileId) {
  await mutate(owner, 'post', `/api/me/profiles/${profileId}/submit`, { consent: true }).expect(200);
  const queue = await moderator.get('/api/moderation/profiles').expect(200);
  const { revisionId, contentHash } = queue.body.profiles.find(({ id }) => id === profileId);
  await mutate(moderator, 'post', `/api/moderation/profiles/${profileId}/decision`, {
    decision: 'approved',
    revisionId,
    contentHash,
  }).expect(200);
}

async function people(t, options) {
  const context = await fixture(t, options);
  const owner = supertest.agent(context.app);
  const moderator = supertest.agent(context.app);
  const visitor = supertest(context.app);
  await signup(owner, 'owner@example.test').expect(201);
  await createModerator(context.database);
  await login(moderator, 'moderator@example.test').expect(200);
  return { ...context, owner, moderator, visitor };
}

async function verify(context, agent, email) {
  await context.settle();
  const { token } = context.verifications.findLast((message) => message.email === email);
  await mutate(agent, 'post', '/api/auth/verify-email', { token }).expect(200);
}

const auditActions = async (database) =>
  (await database.all('SELECT action FROM audit_log ORDER BY id')).map(({ action }) => action);

test('uploads are decoded, stripped of metadata, and stored as JPEG', async (t) => {
  const { owner, database } = await people(t);
  for (const format of ['png', 'jpeg', 'webp']) {
    const response = await upload(owner, await photo(format), `image/${format}`);
    assert.equal(response.status, 201, format);
    assert.match(response.body.src, /^media\/[0-9a-f]{32}$/);
  }
  const { data } = await database.get('SELECT data FROM media LIMIT 1');
  const metadata = await sharp(data).metadata();
  assert.equal(metadata.format, 'jpeg');
  assert.equal(metadata.width, 2000);
  assert.equal(metadata.exif, undefined);
  assert.equal(data.includes('PRIVATE-EXIF'), false);
});

test('uploads refuse other types, disguised files, oversized files and anonymous users', async (t) => {
  const { app, owner, database } = await people(t);
  assert.equal((await upload(owner, Buffer.from('<svg/>'), 'image/svg+xml')).status, 415);
  assert.equal((await upload(owner, Buffer.from('<script>alert(1)</script>'))).status, 400);
  assert.equal((await upload(owner, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'))).status, 400);
  assert.equal((await upload(owner, (await photo()).subarray(0, 400))).status, 400);
  assert.equal((await upload(owner, Buffer.alloc(5 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await upload(supertest.agent(app), await photo())).status, 401);
  assert.equal((await database.get('SELECT COUNT(*) AS total FROM media')).total, 0);
});

test('a photo is exactly as visible as the profile version that shows it', async (t) => {
  const { app, owner, moderator, visitor } = await people(t);
  const other = supertest.agent(app);
  await signup(other, 'other@example.test').expect(201);
  const { src, id } = (await upload(owner, await photo())).body;

  await visitor.get(`/${src}`).expect(404);
  await moderator.get(`/${src}`).expect(404);
  const own = await owner.get(`/${src}`).expect(200);
  assert.equal(own.headers['content-type'], 'image/jpeg');
  assert.equal(own.headers['x-content-type-options'], 'nosniff');
  assert.equal(own.headers['content-security-policy'], "default-src 'none'; sandbox");
  assert.equal(own.headers['cache-control'], 'private, no-cache');

  // Naming somebody else's photo gives no access to it.
  await createProfile(other, withImage(baseProfile('thief'), src)).expect(400);
  await other.get(`/${src}`).expect(404);
  await mutate(other, 'delete', `/api/me/media/${id}`).expect(404);

  const created = await createProfile(owner, withImage(baseProfile(), src)).expect(201);
  await moderator.get(`/${src}`).expect(404);
  await mutate(owner, 'post', `/api/me/profiles/${created.body.id}/submit`, { consent: true }).expect(200);
  await moderator.get(`/${src}`).expect(200);
  await visitor.get(`/${src}`).expect(404);
  await publish(owner, moderator, created.body.id);
  await visitor.get(`/${src}`).expect(200);

  // A new draft without the photo leaves the published version complete.
  await mutate(owner, 'put', `/api/me/profiles/${created.body.id}`, { profile: baseProfile() }).expect(200);
  await visitor.get(`/${src}`).expect(200);
  await mutate(owner, 'delete', `/api/me/media/${id}`).expect(409);
  await mutate(owner, 'post', `/api/me/profiles/${created.body.id}/unpublish`).expect(204);
  await visitor.get(`/${src}`).expect(404);
  await mutate(owner, 'delete', `/api/me/media/${id}`).expect(409);
  await mutate(owner, 'put', `/api/me/profiles/${created.body.id}`, {
    profile: withImage(baseProfile(), src),
  }).expect(200);
  const unused = (await upload(owner, await photo())).body;
  await mutate(owner, 'delete', `/api/me/media/${unused.id}`).expect(204);
  const refused = await mutate(owner, 'put', `/api/me/profiles/${created.body.id}`, {
    profile: withImage(baseProfile(), unused.src),
  }).expect(400);
  assert.match(refused.body.details[0], /upload it again/);
});

test('deleting a profile or an account deletes its photos', async (t) => {
  const { owner, database } = await people(t);
  const shared = (await upload(owner, await photo())).body;
  const single = (await upload(owner, await photo())).body;
  const first = await createProfile(owner, withImage(baseProfile('first'), shared.src)).expect(201);
  await mutate(owner, 'put', `/api/me/profiles/${first.body.id}`, {
    profile: withImage(baseProfile('first'), single.src),
  }).expect(200);
  await createProfile(owner, withImage(baseProfile('second'), shared.src)).expect(201);

  await mutate(owner, 'delete', `/api/me/profiles/${first.body.id}`).expect(204);
  assert.deepEqual(await database.all('SELECT id FROM media'), [{ id: shared.id }]);
  const listed = await owner.get('/api/me/media').expect(200);
  assert.equal(listed.body.media[0].inUse, true);

  await mutate(owner, 'delete', '/api/me', { password, confirm: true }).expect(204);
  assert.equal((await database.get('SELECT COUNT(*) AS total FROM media')).total, 0);
});

test('owners read every earlier version of their own profile and nobody else can', async (t) => {
  const { owner, moderator } = await people(t);
  const { id } = (await createProfile(owner).expect(201)).body;
  await publish(owner, moderator, id);
  await mutate(owner, 'put', `/api/me/profiles/${id}`, {
    profile: { ...baseProfile(), story: 'A later story.' },
  }).expect(200);

  const { revisions } = (await owner.get(`/api/me/profiles/${id}/revisions`).expect(200)).body;
  assert.deepEqual(
    revisions.map(({ isDraft, isPublished, wasApproved }) => [isDraft, isPublished, wasApproved]),
    [
      [true, false, false],
      [false, true, true],
    ],
  );
  const earlier = await owner.get(`/api/me/profiles/${id}/revisions/${revisions[1].id}`).expect(200);
  assert.equal(earlier.body.profile.story, 'A plain-text story.');
  await moderator.get(`/api/me/profiles/${id}/revisions`).expect(404);
  await moderator.get(`/api/me/profiles/${id}/revisions/${revisions[1].id}`).expect(404);
});

test('writing prompts are off until the owner opts in, and can be turned off again', async (t) => {
  const { owner } = await people(t);
  const enabled = async () => (await owner.get('/api/me').expect(200)).body.promptsEnabled;
  assert.equal(await enabled(), false);
  await mutate(owner, 'put', '/api/me/settings', { promptsEnabled: 'yes' }).expect(400);
  await mutate(owner, 'put', '/api/me/settings', { promptsEnabled: true }).expect(200);
  assert.equal(await enabled(), true);
  await mutate(owner, 'put', '/api/me/settings', { promptsEnabled: false }).expect(200);
  assert.equal(await enabled(), false);
});

test('a public report reaches moderators, who can take down exactly the version they saw', async (t) => {
  const { app, database, owner, moderator, notified, settle } = await people(t);
  const visitor = supertest.agent(app);
  const report = { reason: 'privacy', details: 'This names my child.', email: 'reader@example.test' };
  const { id } = (await createProfile(owner).expect(201)).body;
  await mutate(visitor, 'post', '/api/profiles/river-song/report', report).expect(404);
  await publish(owner, moderator, id);
  await mutate(visitor, 'post', '/api/profiles/river-song/report', { ...report, reason: 'x' }).expect(400);
  await mutate(visitor, 'post', '/api/profiles/river-song/report', { ...report, details: ' ' }).expect(400);
  await mutate(visitor, 'post', '/api/profiles/river-song/report', report).expect(201);
  await mutate(visitor, 'post', '/api/profiles/river-song/report', { ...report, email: '' }).expect(201);

  await owner.get('/api/moderation/reports').expect(403);
  const { reports } = (await moderator.get('/api/moderation/reports').expect(200)).body;
  assert.equal(reports.length, 2);
  assert.equal(reports[0].reporterEmail, 'reader@example.test');
  const resolve = `/api/moderation/reports/${reports[0].id}/resolve`;
  await mutate(owner, 'post', resolve, { action: 'dismiss' }).expect(403);
  await mutate(moderator, 'post', resolve, { action: 'unpublish', revisionId: 1 }).expect(400);
  await mutate(moderator, 'post', resolve, { action: 'unpublish', revisionId: 999, note: 'Private.' }).expect(409);
  await visitor.get('/api/profiles/river-song').expect(200);
  await mutate(moderator, 'post', resolve, {
    action: 'unpublish',
    revisionId: reports[0].publishedRevisionId,
    note: 'Remove the name of the child.',
  }).expect(200);

  await visitor.get('/api/profiles/river-song').expect(404);
  assert.equal((await moderator.get('/api/moderation/reports')).body.pagination.total, 0);
  const [profile] = (await owner.get('/api/me/profiles')).body.profiles;
  assert.equal(profile.status, 'rejected');
  assert.equal(profile.consentedAt, null);
  assert.equal(profile.feedback, 'Remove the name of the child.');
  assert.equal(profile.draft.name, 'River Song');
  await settle();
  assert.equal(notified.at(-1).decision, 'unpublished');
  assert.ok((await auditActions(database)).includes('profile.taken_down'));
  assert.equal(JSON.stringify(await database.all('SELECT * FROM audit_log')).includes('reader@'), false);
});

test('a dismissed report is deleted and changes nothing public', async (t) => {
  const { app, owner, moderator } = await people(t);
  const visitor = supertest.agent(app);
  const { id } = (await createProfile(owner).expect(201)).body;
  await publish(owner, moderator, id);
  await mutate(visitor, 'post', '/api/profiles/river-song/report', { reason: 'other', details: 'Hm' }).expect(201);
  const [report] = (await moderator.get('/api/moderation/reports')).body.reports;
  await mutate(moderator, 'post', `/api/moderation/reports/${report.id}/resolve`, { action: 'dismiss' }).expect(200);
  await mutate(moderator, 'post', `/api/moderation/reports/${report.id}/resolve`, { action: 'dismiss' }).expect(404);
  await visitor.get('/api/profiles/river-song').expect(200);
});

test('email verification links are single use, expire and are never issued without email', async (t) => {
  const context = await people(t, { recoveryConfigured: true });
  const { owner, database, verifications, settle } = context;
  await settle();
  assert.equal(verifications.length, 1);
  assert.equal((await owner.get('/api/me')).body.emailVerified, false);
  await mutate(owner, 'post', '/api/me/email-verification').expect(429);
  const { token } = verifications[0];
  assert.equal(JSON.stringify(await database.all('SELECT * FROM email_verifications')).includes(token), false);
  await database.run(`UPDATE email_verifications SET expires_at = '2020-01-01T00:00:00.000Z'`);
  await mutate(owner, 'post', '/api/auth/verify-email', { token }).expect(400);
  await mutate(owner, 'post', '/api/me/email-verification').expect(202);
  await verify(context, owner, 'owner@example.test');
  assert.equal((await owner.get('/api/me')).body.emailVerified, true);
  await mutate(owner, 'post', '/api/auth/verify-email', { token: verifications.at(-1).token }).expect(400);
  await mutate(owner, 'post', '/api/me/email-verification').expect(409);

  const without = await people(t);
  await mutate(without.owner, 'post', '/api/me/email-verification').expect(503);
});

test('one-time codes match the RFC 6238 test vectors and cannot be replayed', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  for (const [seconds, code] of [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1234567890, '89005924'],
    [20000000000, '65353130'],
  ]) {
    assert.equal(codeForStep(secret, currentStep(seconds * 1000), 8), code);
  }
  const now = 1234567890 * 1000;
  const step = currentStep(now);
  assert.equal(matchingStep(secret, codeForStep(secret, step - 1), 0, now), step - 1);
  assert.equal(matchingStep(secret, codeForStep(secret, step), step, now), null);
  assert.equal(matchingStep(secret, codeForStep(secret, step + 2), 0, now), null);
  assert.equal(matchingStep(secret, '12345', 0, now), null);
});

test('two-step sign-in asks for a code, accepts each once, and is turned off only with both', async (t) => {
  const context = await people(t, { recoveryConfigured: true });
  const { app, owner, database } = context;
  await verify(context, owner, 'owner@example.test');
  const signIn = (body) =>
    mutate(supertest.agent(app), 'post', '/api/auth/login', { email: 'owner@example.test', password, ...body });
  // Fixed once, so the test does not depend on when the thirty seconds roll over.
  const step = currentStep();
  const codeAt = (secret, offset) => codeForStep(secret, step + offset);

  await mutate(owner, 'post', '/api/me/two-factor/setup', { password: 'wrong password!' }).expect(403);
  const { secret, otpauthUrl } = (await mutate(owner, 'post', '/api/me/two-factor/setup', { password }).expect(200)).body;
  assert.match(otpauthUrl, /^otpauth:\/\/totp\/Legacy%3Aowner%40example\.test\?secret=[A-Z2-7]{32}&issuer=Legacy$/);
  await signIn({}).expect(200);
  await mutate(owner, 'post', '/api/me/two-factor/enable', { code: 'abcdef' }).expect(400);
  const enabled = await mutate(owner, 'post', '/api/me/two-factor/enable', { code: codeAt(secret, 0) }).expect(200);
  assert.equal(enabled.body.recoveryCodes.length, 10);
  await mutate(owner, 'post', '/api/me/two-factor/setup', { password }).expect(409);

  const asked = await signIn({}).expect(401);
  assert.equal(asked.body.twoFactorRequired, true);
  const wrongPassword = await signIn({ password: 'wrong password!', code: codeAt(secret, 1) }).expect(401);
  assert.equal(wrongPassword.body.twoFactorRequired, undefined);
  await signIn({ code: codeAt(secret, 0) }).expect(401);
  await signIn({ code: codeAt(secret, 1) }).expect(200);
  await signIn({ code: codeAt(secret, 1) }).expect(401);

  const [recovery] = enabled.body.recoveryCodes;
  await signIn({ code: recovery.toLowerCase() }).expect(200);
  await signIn({ code: recovery }).expect(401);
  assert.equal((await owner.get('/api/me')).body.recoveryCodesLeft, 9);
  const stored = JSON.stringify(await database.all('SELECT * FROM recovery_codes'));
  assert.equal(stored.includes(enabled.body.recoveryCodes[1].replaceAll('-', '')), false);

  await mutate(owner, 'post', '/api/me/two-factor/disable', { password, code: '' }).expect(403);
  await mutate(owner, 'post', '/api/me/two-factor/disable', { password: 'x', code: enabled.body.recoveryCodes[1] }).expect(403);
  await mutate(owner, 'post', '/api/me/two-factor/disable', { password, code: enabled.body.recoveryCodes[1] }).expect(200);
  await signIn({}).expect(200);
});

test('ten wrong codes lock the second factor for fifteen minutes, even for a right code', async (t) => {
  const { database } = await people(t);
  const { id } = await database.get(`SELECT id FROM users WHERE email = 'owner@example.test'`);
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  await database.run('INSERT INTO two_factor (user_id, secret, enabled_at) VALUES (?, ?, CURRENT_TIMESTAMP)', [id, secret]);
  const start = 1_800_000_000_000;
  const attempt = (code, now) => database.transaction((transaction) => checkSecondFactor(transaction, id, code, now));
  for (let index = 0; index < 10; index += 1) assert.equal(await attempt('NOTACODE', start), 'invalid');
  assert.equal(await attempt(codeForStep(secret, currentStep(start)), start), 'locked');
  const later = start + 15 * 60 * 1000;
  assert.equal(await attempt(codeForStep(secret, currentStep(later)), later), 'accepted');
});

async function handoverPeople(t) {
  const context = await people(t, { recoveryConfigured: true });
  const contact = supertest.agent(context.app);
  await signup(contact, 'contact@example.test').expect(201);
  await mutate(context.owner, 'put', '/api/me/legacy-contact', { email: 'contact@example.test' }).expect(403);
  await verify(context, context.owner, 'owner@example.test');
  await mutate(context.owner, 'put', '/api/me/legacy-contact', { email: 'owner@example.test' }).expect(400);
  await mutate(context.owner, 'put', '/api/me/legacy-contact', { email: 'Contact@example.test' }).expect(200);
  assert.deepEqual((await contact.get('/api/me/legacy-contact')).body.roles, [], 'unverified sees nothing');
  const [{ id }] = await context.database.all('SELECT id FROM legacy_contacts');
  await mutate(contact, 'post', `/api/me/legacy-roles/${id}/accept`).expect(404);
  await verify(context, contact, 'contact@example.test');
  await mutate(contact, 'post', `/api/me/legacy-roles/${id}/request`, { reason: 'Early' }).expect(409);
  await mutate(contact, 'post', `/api/me/legacy-roles/${id}/accept`).expect(200);
  return { ...context, contact, roleId: id };
}

test('a handover needs the contact’s own account, the waiting period and a moderator, and never publishes', async (t) => {
  const { owner, contact, moderator, visitor, database, contactNotices, settle, roleId, app } = await handoverPeople(t);
  const live = (await createProfile(owner).expect(201)).body.id;
  await publish(owner, moderator, live);
  await mutate(owner, 'put', `/api/me/profiles/${live}`, {
    profile: { ...baseProfile(), story: 'Unpublished words.' },
  }).expect(200);
  const hidden = (await createProfile(owner, baseProfile('secret-draft', 'Secret Draft')).expect(201)).body.id;
  const act = (profileId) => `/api/me/legacy-roles/${roleId}/profiles/${profileId}`;

  await mutate(contact, 'post', `${act(live)}/unpublish`).expect(404);
  await mutate(contact, 'post', `/api/me/legacy-roles/${roleId}/request`, { reason: 'They have died.' }).expect(200);
  await mutate(contact, 'post', `${act(live)}/unpublish`).expect(404);
  await settle();

  const [handover] = (await moderator.get('/api/moderation/handovers').expect(200)).body.handovers;
  const notice = await database.get(
    'SELECT status, requested_at, sent_at FROM legacy_contact_notices WHERE contact_id = ?',
    [roleId],
  );
  assert.equal(notice.status, 'sent');
  assert.ok(notice.sent_at);
  assert.equal(
    handover.readyAt,
    new Date(Date.parse(notice.sent_at) + 30 * 24 * 60 * 60 * 1000).toISOString(),
  );
  const decide = (agent, decision, requestedAt) =>
    mutate(agent, 'post', `/api/moderation/handovers/${roleId}/decision`, { decision, requestedAt, note: 'Checked.' });
  await decide(owner, 'approved', handover.requestedAt).expect(403);
  const early = await decide(moderator, 'approved', handover.requestedAt).expect(409);
  assert.match(early.body.error, /30 days/);
  const longAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  await database.run('UPDATE legacy_contacts SET requested_at = ?', [longAgo]);
  await database.run('UPDATE legacy_contact_notices SET requested_at = ?', [longAgo]);
  await decide(moderator, 'approved', handover.requestedAt).expect(409);
  await decide(moderator, 'approved', longAgo).expect(409);
  await database.run('UPDATE legacy_contact_notices SET sent_at = ? WHERE contact_id = ?', [longAgo, roleId]);
  await decide(moderator, 'approved', longAgo).expect(200);

  const [role] = (await contact.get('/api/me/legacy-contact').expect(200)).body.roles;
  const identities = role.profiles.map(({ identity }) => identity);
  assert.ok(identities.every((identity) => Number.isSafeInteger(identity) && identity > 0));
  assert.equal(new Set(identities).size, role.profiles.length, 'each profile has its own stable identity');
  const identityFor = (profileId) => role.profiles.find((profile) => profile.id === profileId).identity;
  assert.deepEqual(role.profiles.map(({ identity, ...profile }) => profile), [
    { id: live, published: true, name: 'River Song', slug: 'river-song' },
    { id: hidden, published: false, name: null, slug: null },
  ]);
  assert.equal(JSON.stringify(role).includes('Unpublished words'), false);

  // Nothing the contact can call publishes, submits or reads the owner's drafts.
  for (const [method, suffix] of [['put', ''], ['post', '/submit'], ['post', '/unpublish'], ['delete', '']]) {
    await mutate(contact, method, `/api/me/profiles/${hidden}${suffix}`, { profile: baseProfile(), consent: true }).expect(404);
  }
  await contact.get(`/api/me/profiles/${hidden}/revisions`).expect(404);
  const routes = app.router.stack.map((layer) => layer.route?.path).filter((route) => route?.includes('/profiles/:profileId'));
  assert.deepEqual(routes, [
    '/api/me/legacy-roles/:id/profiles/:profileId/unpublish',
    '/api/me/legacy-roles/:id/profiles/:profileId',
  ]);

  await mutate(contact, 'post', `${act(live)}/unpublish`, { profileIdentity: identityFor(live) }).expect(204);
  await visitor.get('/api/profiles/river-song').expect(404);
  await mutate(contact, 'delete', act(hidden), { profileIdentity: identityFor(hidden) }).expect(204);
  await mutate(moderator, 'delete', act(live)).expect(404);

  await settle();
  assert.deepEqual(contactNotices.map(({ email, event }) => [email, event]), [
    ['contact@example.test', 'invited'],
    ['owner@example.test', 'requested'],
    ['contact@example.test', 'approved'],
    ['owner@example.test', 'handed_over'],
  ]);
  const actions = await auditActions(database);
  for (const action of [
    'legacy_contact.named',
    'legacy_contact.accepted',
    'legacy_contact.handover_requested',
    'legacy_contact.handover_approved',
  ]) {
    assert.equal(actions.filter((item) => item === action).length, 1, action);
  }
  const takenDown = await database.get(`SELECT details_json FROM audit_log WHERE action = 'profile.unpublished'`);
  assert.equal(JSON.parse(takenDown.details_json).legacyContactId, roleId);

  // The owner can always end it.
  await mutate(owner, 'delete', '/api/me/legacy-contact').expect(204);
  await mutate(contact, 'delete', act(live)).expect(404);
});

test('an owner can decline a handover, and a moderator cannot decide one that involves them', async (t) => {
  const { owner, contact, moderator, database, roleId } = await handoverPeople(t);
  const request = () =>
    mutate(contact, 'post', `/api/me/legacy-roles/${roleId}/request`, { reason: 'Please.' }).expect(200);
  await request();
  await mutate(owner, 'post', '/api/me/legacy-contact/decline-request').expect(200);
  await mutate(owner, 'post', '/api/me/legacy-contact/decline-request').expect(409);
  assert.equal((await moderator.get('/api/moderation/handovers')).body.pagination.total, 0);

  await request();
  const { requested_at: requestedAt } = await database.get('SELECT requested_at FROM legacy_contacts');
  await database.run(`UPDATE users SET role = 'moderator' WHERE email = 'contact@example.test'`);
  const decision = { decision: 'refused', requestedAt, note: 'No evidence.' };
  await mutate(contact, 'post', `/api/moderation/handovers/${roleId}/decision`, decision).expect(403);
  await mutate(moderator, 'post', `/api/moderation/handovers/${roleId}/decision`, decision).expect(200);
  const [role] = (await contact.get('/api/me/legacy-contact')).body.roles;
  assert.equal(role.status, 'accepted');
  assert.equal(role.decisionNote, 'No evidence.');
  await mutate(contact, 'delete', `/api/me/legacy-roles/${roleId}`).expect(204);
  assert.equal((await owner.get('/api/me/legacy-contact')).body.contact, null);
});

test('the export lists photos, settings and legacy contacts but no second-factor secret', async (t) => {
  const { owner } = await handoverPeople(t);
  const { src } = (await upload(owner, await photo())).body;
  const { secret } = (await mutate(owner, 'post', '/api/me/two-factor/setup', { password }).expect(200)).body;
  const { text } = await owner.get('/api/me/export').expect(200);
  const exported = JSON.parse(text);
  assert.equal(exported.photos[0].url, `http://localhost:3000/${src}`);
  assert.equal(exported.legacyContact.email, 'contact@example.test');
  assert.ok(exported.account.emailVerifiedAt);
  assert.equal(text.includes(secret), false);
});

test('a backup restores into a fresh instance with accounts, published profiles and photos', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'legacy-backup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = loadConfig({
    NODE_ENV: 'test',
    APP_BASE_URL: 'http://localhost:3000',
    SESSION_SECRET: 'test-session-secret-that-is-long-enough',
  });
  const start = async (filename) => {
    const database = await openDatabase(filename);
    const app = await createApp({ config, database, mailer: { configured: false }, authLimit: 1000 });
    return { database, app };
  };
  const original = await start(path.join(directory, 'live.sqlite'));
  const owner = supertest.agent(original.app);
  const moderator = supertest.agent(original.app);
  await signup(owner, 'owner@example.test').expect(201);
  await createModerator(original.database);
  await login(moderator, 'moderator@example.test').expect(200);
  const { src } = (await upload(owner, await photo())).body;
  const { id } = (await createProfile(owner, withImage(baseProfile(), src)).expect(201)).body;
  await mutate(owner, 'post', `/api/me/profiles/${id}/submit`, { consent: true }).expect(200);
  await original.database.run(`UPDATE profiles SET approved_revision_id = draft_revision_id, status = 'approved'`);

  // Taken while the application is still running.
  const target = path.join(directory, 'backup.sqlite');
  assert.deepEqual(await backupDatabase(path.join(directory, 'live.sqlite'), target), {
    accounts: 2,
    profiles: 1,
    published: 1,
    photos: 1,
  });
  assert.equal((await stat(target)).mode & 0o077, 0);
  await assert.rejects(backupDatabase(path.join(directory, 'live.sqlite'), target), /already exists/);
  const before = (await supertest(original.app).get(`/${src}`).expect(200)).body;
  await original.database.close();

  const restored = await start(target);
  t.after(() => restored.database.close());
  await login(supertest.agent(restored.app), 'owner@example.test').expect(200);
  const profile = await supertest(restored.app).get('/api/profiles/river-song').expect(200);
  assert.equal(profile.body.story, 'A plain-text story.');
  assert.deepEqual((await supertest(restored.app).get(`/${src}`).expect(200)).body, before);
  await supertest(restored.app).get('/api/health').expect(200, { status: 'ok' });
});

test('the deployment check fails each part that is missing', async () => {
  const answer = (path, init = {}) => new Response(path === '/api/config' ? JSON.stringify(init.config) : '{}', init);
  const good = async (url) =>
    answer(url.pathname, {
      config: { removalContact: 'mailto:removal@legacy.example' },
      headers: {
        'strict-transport-security': 'max-age=1',
        'content-security-policy': 'x',
        'x-content-type-options': 'nosniff',
        'set-cookie': 'legacy.sid=1; Path=/; HttpOnly; Secure',
      },
    });
  const mailer = { async verify() {}, async sendTest() {} };
  const passed = await checkDeployment('https://legacy.example', { mailer, testRecipient: 'a@b.test', request: good });
  assert.equal(passed.length, 7);
  assert.ok(passed.every(({ ok }) => ok), JSON.stringify(passed));

  const bare = async (url) => answer(url.pathname, { config: { removalContact: null }, status: 503 });
  const failed = await checkDeployment('http://legacy.example', { request: bare });
  assert.ok(failed.every(({ ok }) => !ok), JSON.stringify(failed));
});
