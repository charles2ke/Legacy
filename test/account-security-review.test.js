import assert from 'node:assert/strict';
import test from 'node:test';

import supertest from 'supertest';

import { fixture, login, mutate, password, signup } from './support/app.js';

test('two-step setup requires a verified email before storing or returning a secret', async (t) => {
  const context = await fixture(t, { recoveryConfigured: true });
  const owner = supertest.agent(context.app);
  await signup(owner, 'owner@example.test').expect(201);
  await context.settle();

  const denied = await mutate(owner, 'post', '/api/me/two-factor/setup', { password }).expect(403);
  assert.equal(denied.body.secret, undefined);
  assert.match(denied.body.error, /verify your email/i);
  assert.equal(await context.database.get('SELECT * FROM two_factor'), undefined);

  await mutate(owner, 'post', '/api/auth/verify-email', { token: context.verifications[0].token }).expect(200);
  const allowed = await mutate(owner, 'post', '/api/me/two-factor/setup', { password }).expect(200);
  assert.ok(allowed.body.secret);
  assert.equal((await context.database.get('SELECT secret FROM two_factor')).secret, allowed.body.secret);
});

test('verification requires the matching signed-in account and does not consume another account’s link', async (t) => {
  const context = await fixture(t, { recoveryConfigured: true });
  const owner = supertest.agent(context.app);
  const other = supertest.agent(context.app);
  const anonymous = supertest.agent(context.app);
  await signup(owner, 'owner@example.test').expect(201);
  await signup(other, 'other@example.test').expect(201);
  await context.settle();
  const token = context.verifications.find((message) => message.email === 'owner@example.test').token;

  await mutate(anonymous, 'post', '/api/auth/verify-email', { token }).expect(401);
  await mutate(other, 'post', '/api/auth/verify-email', { token }).expect(400);
  assert.equal((await context.database.get('SELECT COUNT(*) AS count FROM email_verifications WHERE verified_at IS NOT NULL')).count, 0);
  await mutate(owner, 'post', '/api/auth/verify-email', { token }).expect(200);
  await mutate(owner, 'post', '/api/auth/verify-email', { token }).expect(400);
});

test('simultaneous resends reserve and mail only one valid link', async (t) => {
  const context = await fixture(t, { recoveryConfigured: true });
  const owner = supertest.agent(context.app);
  const secondSession = supertest.agent(context.app);
  await signup(owner, 'owner@example.test').expect(201);
  await context.settle();
  await login(secondSession, 'owner@example.test').expect(200);
  await context.database.run("UPDATE email_verifications SET expires_at = '2020-01-01T00:00:00.000Z'");
  const before = context.verifications.length;

  const responses = await Promise.all([
    mutate(owner, 'post', '/api/me/email-verification').expect(() => {}),
    mutate(secondSession, 'post', '/api/me/email-verification').expect(() => {}),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [202, 429]);
  await context.settle();
  assert.equal(context.verifications.length, before + 1);
  const { token } = context.verifications.at(-1);
  await mutate(owner, 'post', '/api/auth/verify-email', { token }).expect(200);
});

test('verification rechecks a session revoked after authentication', async (t) => {
  const context = await fixture(t, { recoveryConfigured: true });
  const owner = supertest.agent(context.app);
  await signup(owner, 'owner@example.test').expect(201);
  await context.settle();
  const { token } = context.verifications[0];
  const original = context.database.transaction;
  context.database.transaction = (work) => original(async (transaction) => {
    await transaction.run("UPDATE users SET password_hash = 'changed-after-authentication'");
    return work(transaction);
  });
  try {
    await mutate(owner, 'post', '/api/auth/verify-email', { token }).expect(401);
  } finally {
    context.database.transaction = original;
  }
  assert.equal((await context.database.get('SELECT verified_at FROM email_verifications')).verified_at, null);
});

test('a pending signup email is not invalidated by an immediate resend', async (t) => {
  const context = await fixture(t, { recoveryConfigured: true });
  const owner = supertest.agent(context.app);
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let started;
  const sending = new Promise((resolve) => { started = resolve; });
  context.mailer.sendEmailVerification = async (email, token) => {
    context.verifications.push({ email, token });
    started();
    await pending;
  };
  try {
    await signup(owner, 'owner@example.test').expect(201);
    await sending;
    await mutate(owner, 'post', '/api/me/email-verification').expect(429);
  } finally {
    release();
  }
  await context.settle();
  assert.equal(context.verifications.length, 1);
  await mutate(owner, 'post', '/api/auth/verify-email', { token: context.verifications[0].token }).expect(200);
});
