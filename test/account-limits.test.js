import assert from 'node:assert/strict';
import test from 'node:test';

import supertest from 'supertest';

import { fixture, login, mutate, signup } from './support/app.js';

test('authenticated account limits are per account and do not consume sign-in attempts', async (t) => {
  const { app } = await fixture(t, { authLimit: 3 });
  const first = supertest.agent(app);
  const second = supertest.agent(app);
  await signup(first, 'first@example.test').expect(201);
  await signup(second, 'second@example.test').expect(201);

  for (let attempt = 0; attempt < 3; attempt++) {
    await mutate(first, 'post', '/api/me/email-verification').expect(503);
  }
  const limited = await mutate(first, 'post', '/api/me/email-verification').expect(429);
  assert.match(limited.body.error, /account-management/);
  await mutate(second, 'post', '/api/me/email-verification').expect(503);

  const anotherSession = supertest.agent(app);
  await login(anotherSession, 'first@example.test').expect(200);
  await mutate(anotherSession, 'post', '/api/me/email-verification').expect(429);
  await login(supertest.agent(app), 'second@example.test').expect(429);
});
