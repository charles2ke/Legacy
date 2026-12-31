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
  signup,
} from './support/app.js';

async function verify(context, agent, email) {
  await context.settle();
  const { token } = context.verifications.findLast((message) => message.email === email);
  await mutate(agent, 'post', '/api/auth/verify-email', { token }).expect(200);
}

async function handover(t, { recoveryConfigured = true } = {}) {
  const context = await fixture(t, { recoveryConfigured });
  const owner = supertest.agent(context.app);
  const contact = supertest.agent(context.app);
  const moderator = supertest.agent(context.app);
  await signup(owner, 'owner@example.test').expect(201);
  await signup(contact, 'contact@example.test').expect(201);
  await createModerator(context.database);
  await login(moderator, 'moderator@example.test').expect(200);
  await verify(context, owner, 'owner@example.test');
  await mutate(owner, 'put', '/api/me/legacy-contact', { email: 'contact@example.test' }).expect(200);
  const [{ id }] = await context.database.all('SELECT id FROM legacy_contacts');
  await verify(context, contact, 'contact@example.test');
  await mutate(contact, 'post', `/api/me/legacy-roles/${id}/accept`).expect(200);
  return { ...context, owner, contact, moderator, roleId: id };
}

async function askForHandover(context) {
  await mutate(context.contact, 'post', `/api/me/legacy-roles/${context.roleId}/request`, {
    reason: 'Please look after my profiles.',
  }).expect(200);
  const [handover] = (await context.moderator.get('/api/moderation/handovers').expect(200)).body.handovers;
  return handover;
}

test('owner notice delivery is retryable and starts the full waiting period only when sent', async (t) => {
  const context = await handover(t);
  let shouldFail = true;
  const send = context.mailer.sendLegacyContactNotice.bind(context.mailer);
  context.mailer.sendLegacyContactNotice = async (email, notice) => {
    if (notice.event === 'requested' && shouldFail) throw new Error('Temporary mail failure');
    return send(email, notice);
  };

  const handoverRow = await askForHandover(context);
  await context.settle();
  let notice = await context.database.get('SELECT * FROM legacy_contact_notices WHERE contact_id = ?', [
    context.roleId,
  ]);
  assert.equal(notice.status, 'failed');
  assert.equal(notice.attempts, 1);
  assert.equal(handoverRow.readyAt, null);

  shouldFail = false;
  await mutate(
    context.moderator,
    'post',
    `/api/moderation/handovers/${context.roleId}/retry-owner-notice`,
    { requestedAt: handoverRow.requestedAt },
  ).expect(202);
  await context.settle();
  notice = await context.database.get('SELECT * FROM legacy_contact_notices WHERE contact_id = ?', [
    context.roleId,
  ]);
  assert.equal(notice.status, 'sent');
  assert.equal(notice.attempts, 2);
  assert.equal((await context.moderator.get('/api/moderation/handovers')).body.handovers[0].readyAt,
    new Date(Date.parse(notice.sent_at) + 30 * 24 * 60 * 60 * 1000).toISOString());

  await mutate(context.moderator, 'post', `/api/moderation/handovers/${context.roleId}/decision`, {
    decision: 'approved',
    requestedAt: handoverRow.requestedAt,
    note: 'Checked the request.',
  }).expect(409);

  // Aging the request alone is insufficient; the successful notice is the
  // event that starts the objection period.
  const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  await context.database.run('UPDATE legacy_contacts SET requested_at = ? WHERE id = ?', [old, context.roleId]);
  await context.database.run('UPDATE legacy_contact_notices SET requested_at = ? WHERE contact_id = ?', [
    old,
    context.roleId,
  ]);
  await mutate(context.moderator, 'post', `/api/moderation/handovers/${context.roleId}/decision`, {
    decision: 'approved',
    requestedAt: old,
    note: 'Checked the request.',
  }).expect(409);
  await context.database.run('UPDATE legacy_contact_notices SET sent_at = ? WHERE contact_id = ?', [
    old,
    context.roleId,
  ]);
  await mutate(context.moderator, 'post', `/api/moderation/handovers/${context.roleId}/decision`, {
    decision: 'approved',
    requestedAt: old,
    note: 'Checked the request.',
  }).expect(200);
});

test('manual owner notice starts the waiting period and is recorded', async (t) => {
  const context = await handover(t);
  const send = context.mailer.sendLegacyContactNotice.bind(context.mailer);
  context.mailer.sendLegacyContactNotice = async (email, notice) =>
    notice.event === 'requested' ? null : send(email, notice);
  const handoverRow = await askForHandover(context);
  await context.settle();
  const failed = await context.database.get('SELECT status FROM legacy_contact_notices WHERE contact_id = ?', [
    context.roleId,
  ]);
  assert.equal(failed.status, 'failed');

  await mutate(
    context.moderator,
    'post',
    `/api/moderation/handovers/${context.roleId}/record-owner-notified`,
    { requestedAt: handoverRow.requestedAt, note: 'Called the owner directly.' },
  ).expect(200);
  const notice = await context.database.get('SELECT status, manual_at, manual_note FROM legacy_contact_notices WHERE contact_id = ?', [
    context.roleId,
  ]);
  assert.deepEqual([notice.status, notice.manual_note], ['manual', 'Called the owner directly.']);
  assert.ok(notice.manual_at);
  assert.equal((await context.moderator.get('/api/moderation/handovers')).body.handovers[0].readyAt,
    new Date(Date.parse(notice.manual_at) + 30 * 24 * 60 * 60 * 1000).toISOString());
  await mutate(context.moderator, 'post', `/api/moderation/handovers/${context.roleId}/decision`, {
    decision: 'approved',
    requestedAt: handoverRow.requestedAt,
    note: 'Checked the request.',
  }).expect(409);
});

for (const action of ['retry-owner-notice', 'record-owner-notified']) {
  test(`a moderator demoted after authentication cannot ${action}`, async (t) => {
    const context = await handover(t);
    context.mailer.sendLegacyContactNotice = async () => null;
    const handoverRow = await askForHandover(context);
    await context.settle();
    const before = await context.database.get(
      'SELECT status, attempts, manual_at, manual_note FROM legacy_contact_notices WHERE contact_id = ?',
      [context.roleId],
    );
    assert.equal(before.status, 'failed');
    const original = context.database.transaction;
    context.database.transaction = (work) => original(async (transaction) => {
      await transaction.run("UPDATE users SET role = 'owner' WHERE email = 'moderator@example.test'");
      return work(transaction);
    });
    try {
      await mutate(context.moderator, 'post', `/api/moderation/handovers/${context.roleId}/${action}`, {
        requestedAt: handoverRow.requestedAt,
        note: 'Called the owner directly.',
      }).expect(403);
    } finally {
      context.database.transaction = original;
    }
    await context.settle();
    const after = await context.database.get(
      'SELECT status, attempts, manual_at, manual_note FROM legacy_contact_notices WHERE contact_id = ?',
      [context.roleId],
    );
    assert.deepEqual(after, before);
    const audit = await context.database.get(
      "SELECT COUNT(*) AS total FROM audit_log WHERE action = 'legacy_contact.owner_notified_manually'",
    );
    assert.equal(audit.total, 0);
  });
}

test('legacy contact profile actions reject a stale, reused profile number', async (t) => {
  const context = await handover(t);
  const { id: profileId } = (await createProfile(context.owner).expect(201)).body;
  await askForHandover(context);
  await context.settle();
  const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  await context.database.run('UPDATE legacy_contacts SET requested_at = ? WHERE id = ?', [old, context.roleId]);
  await context.database.run(
    'UPDATE legacy_contact_notices SET requested_at = ?, sent_at = ? WHERE contact_id = ?',
    [old, old, context.roleId],
  );
  await mutate(context.moderator, 'post', `/api/moderation/handovers/${context.roleId}/decision`, {
    decision: 'approved',
    requestedAt: old,
    note: 'Checked the request.',
  }).expect(200);

  const roles = (await context.contact.get('/api/me/legacy-contact').expect(200)).body.roles;
  const original = roles[0].profiles.find((profile) => profile.id === profileId);
  assert.ok(original.identity);
  await mutate(context.contact, 'delete', `/api/me/legacy-roles/${context.roleId}/profiles/${profileId}`, {
    profileIdentity: original.identity,
  }).expect(204);
  const replacement = (await createProfile(context.owner, baseProfile('replacement', 'Replacement')).expect(201)).body;
  assert.equal(replacement.id, profileId, 'the test exercises SQLite reusing the deleted profile number');
  const stale = await mutate(context.contact, 'delete', `/api/me/legacy-roles/${context.roleId}/profiles/${profileId}`, {
    profileIdentity: original.identity,
  }).expect(404);
  assert.equal(stale.body.error, 'Profile not found');
  await mutate(context.contact, 'post', `/api/me/legacy-roles/${context.roleId}/profiles/${profileId}/unpublish`, {
    profileIdentity: original.identity,
  }).expect(404);
  assert.equal((await context.database.get('SELECT id FROM profiles WHERE id = ?', [replacement.id])).id, replacement.id);
  const [currentRole] = (await context.contact.get('/api/me/legacy-contact').expect(200)).body.roles;
  const current = currentRole.profiles.find((profile) => profile.id === replacement.id);
  assert.ok(current.identity > original.identity);
  await mutate(context.contact, 'delete', `/api/me/legacy-roles/${context.roleId}/profiles/${profileId}`, {
    profileIdentity: current.identity,
  }).expect(204);
});

test('a contact request cannot act after its session is revoked during authentication', async (t) => {
  const context = await handover(t);
  const original = context.database.transaction;
  context.database.transaction = (work) => original(async (transaction) => {
    await transaction.run("UPDATE users SET password_hash = 'revoked-contact-password' WHERE email = 'contact@example.test'");
    return work(transaction);
  });
  try {
    await mutate(context.contact, 'post', `/api/me/legacy-roles/${context.roleId}/request`, {
      reason: 'A request after password revocation.',
    }).expect(401);
  } finally {
    context.database.transaction = original;
  }
  assert.equal((await context.database.get('SELECT status FROM legacy_contacts')).status, 'accepted');
  assert.equal((await context.database.get('SELECT COUNT(*) AS total FROM legacy_contact_notices')).total, 0);
});

test('an unconfigured mailer cannot start the handover objection period', async (t) => {
  const context = await handover(t);
  context.mailer.configured = false;
  const requested = await askForHandover(context);
  await context.settle();
  const [pending] = (await context.moderator.get('/api/moderation/handovers').expect(200)).body.handovers;
  assert.equal(pending.readyAt, null);
  assert.equal(pending.ownerNoticeStatus, 'failed');
  await mutate(context.moderator, 'post', `/api/moderation/handovers/${context.roleId}/decision`, {
    decision: 'approved', requestedAt: requested.requestedAt, note: 'Checked the request.',
  }).expect(409);
});
