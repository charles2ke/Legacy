// Shared by the backend tests: an application on an in-memory database with a
// mailer that records messages instead of sending them.
import argon2 from 'argon2';

import { createApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { openDatabase } from '../../src/database.js';

export const password = 'a long test password';
export const baseProfile = (slug = 'river-song', name = 'River Song') => ({
  slug,
  name,
  introduction: 'A short introduction.',
  story: 'A plain-text story.',
  carryForward: 'Keep helping.',
});

export async function fixture(t, { recoveryConfigured = false, apiLimit = 10_000, authLimit = 1000 } = {}) {
  const database = await openDatabase(':memory:');
  let app;
  // Email is sent after the response, so let it finish before the database closes.
  t.after(async () => {
    await app?.locals.drainBackgroundWork();
    await database.close();
  });
  const sent = [];
  const notified = [];
  const verifications = [];
  const contactNotices = [];
  const errors = [];
  const config = loadConfig({
    NODE_ENV: 'test',
    APP_BASE_URL: 'http://localhost:3000',
    SESSION_SECRET: 'test-session-secret-that-is-long-enough',
  });
  const mailer = {
    configured: recoveryConfigured,
    async sendPasswordReset(email, token) {
      sent.push({ email, token });
    },
    async sendProfileDecision(email, notice) {
      notified.push({ email, ...notice });
    },
    async sendEmailVerification(email, token) {
      verifications.push({ email, token });
    },
    async sendLegacyContactNotice(email, notice) {
      contactNotices.push({ email, ...notice });
    },
  };
  app = await createApp({
    config,
    database,
    mailer,
    logger: { error: (...details) => errors.push(details), info() {} },
    authLimit,
    apiLimit,
  });
  const settle = () => app.locals.drainBackgroundWork();
  return { app, database, mailer, sent, notified, verifications, contactNotices, errors, settle };
}

export async function csrf(agent) {
  return (await agent.get('/api/csrf').expect(200)).body.token;
}

export function mutate(agent, method, url, body = {}) {
  return {
    async expect(...arguments_) {
      const token = await csrf(agent);
      return agent[method](url).set('x-csrf-token', token).send(body).expect(...arguments_);
    },
  };
}

export function signup(agent, email) {
  return mutate(agent, 'post', '/api/auth/signup', {
    email,
    password,
    role: 'moderator',
  });
}

export function createProfile(agent, profile = baseProfile()) {
  return mutate(agent, 'post', '/api/me/profiles', { profile });
}

export async function createModerator(database, email = 'moderator@example.test') {
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
  await database.run(`INSERT INTO users (email, password_hash, role) VALUES (?, ?, 'moderator')`, [
    email,
    passwordHash,
  ]);
}

export function login(agent, email) {
  return mutate(agent, 'post', '/api/auth/login', { email, password });
}
