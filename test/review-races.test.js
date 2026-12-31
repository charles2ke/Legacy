import assert from 'node:assert/strict';
import test from 'node:test';

import supertest from 'supertest';

import {
  baseProfile,
  createModerator,
  createProfile,
  fixture,
  login,
  mutate,
  password,
  signup,
} from './support/app.js';

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Starts a request, holds it just after its first matching read, lets `meanwhile`
// run to completion, then releases it and returns the response.
async function interleave(database, matches, start, meanwhile) {
  const originalGet = database.get.bind(database);
  const lookedUp = deferred();
  const release = deferred();
  let held = false;
  database.get = async (sql, params) => {
    const hold = !held && matches(sql);
    if (hold) held = true;
    const row = await originalGet(sql, params);
    if (hold) {
      lookedUp.resolve();
      await release.promise;
    }
    return row;
  };

  const request = start();
  try {
    await Promise.race([lookedUp.promise, request]);
    assert.equal(held, true, 'the request was never held');
    await meanwhile();
  } finally {
    release.resolve();
    database.get = originalGet;
  }
  return request;
}

const signedInUserRead = (sql) => sql === 'SELECT id, role, password_hash FROM users WHERE id = ?';
const ownedProfileRead = (sql) => sql.includes('AS draft_json') && sql.includes('p.owner_user_id = ?');

const changes = {
  async 'the account is replaced under the same ids'({ app, database, otherDevice }) {
    await mutate(otherDevice, 'delete', '/api/me', { password, confirm: true }).expect(204);
    const newcomer = supertest.agent(app);
    const account = await mutate(newcomer, 'post', '/api/auth/signup', {
      email: 'newcomer@example.test',
      password: 'the newcomer has another password',
    }).expect(201);
    const profile = await createProfile(newcomer, baseProfile('new-private-profile', 'New Private')).expect(201);
    assert.equal(account.body.id, 1);
    assert.equal(profile.body.id, 1);
    assert.deepEqual(await database.all('SELECT id FROM profile_revisions'), [{ id: 1 }]);
  },
  async 'the password is changed'({ otherDevice }) {
    await mutate(otherDevice, 'post', '/api/me/password', {
      currentPassword: password,
      newPassword: 'a password that revokes the session',
    }).expect(200);
  },
};

for (const [route, path] of [
  ['list', '/api/me/profiles/1/revisions'],
  ['detail', '/api/me/profiles/1/revisions/1'],
]) {
  for (const [change, apply] of Object.entries(changes)) {
    test(`revision ${route} returns nothing if ${change} after authentication`, async (t) => {
      const { app, database } = await fixture(t);
      const owner = supertest.agent(app);
      const otherDevice = supertest.agent(app);
      await signup(owner, 'owner@example.test').expect(201);
      await login(otherDevice, 'owner@example.test').expect(200);
      await createProfile(owner, baseProfile('old-private-profile', 'Old Private')).expect(201);

      const response = await interleave(
        database,
        signedInUserRead,
        () => owner.get(path).then((result) => result),
        () => apply({ app, database, otherDevice }),
      );

      assert.equal(response.status, 401);
      assert.deepEqual(response.body, { error: 'Authentication required' });
    });
  }
}

async function publishedProfileWithNewDraft(t) {
  const { app, database } = await fixture(t);
  const owner = supertest.agent(app);
  const moderator = supertest.agent(app);
  await signup(owner, 'owner@example.test').expect(201);
  await createModerator(database);
  await login(moderator, 'moderator@example.test').expect(200);
  const { id } = (await createProfile(owner).expect(201)).body;
  await mutate(owner, 'post', `/api/me/profiles/${id}/submit`, { consent: true }).expect(200);
  const { revisionId, contentHash } = (await moderator.get('/api/moderation/profiles').expect(200)).body.profiles[0];
  await mutate(moderator, 'post', `/api/moderation/profiles/${id}/decision`, {
    decision: 'approved',
    revisionId,
    contentHash,
  }).expect(200);
  const saveDraft = (story) =>
    mutate(owner, 'put', `/api/me/profiles/${id}`, { profile: { ...baseProfile(), story } }).expect(200);
  await saveDraft('A draft awaiting submission.');

  const submitDuring = (meanwhile) =>
    interleave(
      database,
      ownedProfileRead,
      () => mutate(owner, 'post', `/api/me/profiles/${id}/submit`, { consent: true }).expect(409),
      meanwhile,
    );
  const profileState = () =>
    database.get('SELECT status, consented_at, approved_revision_id FROM profiles WHERE id = ?', [id]);
  const submissions = async () =>
    (await database.get(`SELECT COUNT(*) AS total FROM audit_log WHERE action = 'profile.submitted'`)).total;

  return { app, database, owner, moderator, id, revisionId, saveDraft, submitDuring, profileState, submissions };
}

test('a submission cannot authorize a replacement profile that reused the numeric id', async (t) => {
  const { app, owner, moderator, id, submitDuring, profileState, submissions } =
    await publishedProfileWithNewDraft(t);
  let replacementSubmissions;

  await submitDuring(async () => {
    await mutate(owner, 'delete', `/api/me/profiles/${id}`).expect(204);
    const replacement = await createProfile(owner, baseProfile('replacement-profile', 'Replacement')).expect(201);
    assert.equal(replacement.body.id, id);
    replacementSubmissions = await submissions();
  });

  assert.deepEqual(await profileState(), { status: 'draft', consented_at: null, approved_revision_id: null });
  assert.equal(await submissions(), replacementSubmissions);
});

test('a submission cannot undo a takedown made after the profile was read', async (t) => {
  const { app, moderator, revisionId, submitDuring, profileState, submissions } = await publishedProfileWithNewDraft(t);
  await mutate(supertest.agent(app), 'post', '/api/profiles/river-song/report', {
    reason: 'privacy',
    details: 'This names my child.',
  }).expect(201);
  const [report] = (await moderator.get('/api/moderation/reports').expect(200)).body.reports;
  const before = await submissions();

  await submitDuring(() =>
    mutate(moderator, 'post', `/api/moderation/reports/${report.id}/resolve`, {
      action: 'unpublish',
      revisionId,
      note: 'Remove the name of the child.',
    }).expect(200),
  );

  assert.deepEqual(await profileState(), { status: 'rejected', consented_at: null, approved_revision_id: null });
  assert.equal(await submissions(), before);
});

test('a submission cannot send a draft saved after the profile was read', async (t) => {
  const { revisionId, saveDraft, submitDuring, profileState, submissions } = await publishedProfileWithNewDraft(t);
  const before = await submissions();

  await submitDuring(() => saveDraft('A newer draft that was not consented to.'));

  assert.deepEqual(await profileState(), { status: 'draft', consented_at: null, approved_revision_id: revisionId });
  assert.equal(await submissions(), before);
});

for (const [change, sql] of [
  ['session is revoked', "UPDATE users SET password_hash = 'revoked' WHERE email = 'moderator@example.test'"],
  ['moderator is demoted', "UPDATE users SET role = 'owner' WHERE email = 'moderator@example.test'"],
]) {
  test(`reports queue does not disclose reports if the ${change} after authentication`, async (t) => {
    const { app, database, moderator } = await fixtureWithReport(t);
    const before = await moderator.get('/api/moderation/reports').expect(200);
    assert.equal(before.body.reports[0].reporterEmail, 'reader@example.test');

    const response = await interleave(
      database,
      signedInUserRead,
      () => moderator.get('/api/moderation/reports').then((result) => result),
      () => database.run(sql),
    );
    assert.equal(response.status, 403);
    assert.deepEqual(response.body, { error: 'Moderator access required' });
  });
}

async function fixtureWithReport(t) {
  const context = await publishedProfileWithNewDraft(t);
  await mutate(supertest.agent(context.app), 'post', '/api/profiles/river-song/report', {
    reason: 'privacy',
    details: 'Sensitive report details.',
    email: 'reader@example.test',
  }).expect(201);
  return context;
}
