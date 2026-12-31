import assert from 'node:assert/strict';
import test from 'node:test';

import sharp from 'sharp';
import supertest from 'supertest';

import { renderKeepsakeParts } from '../assets/js/profile-view.js';
import {
  baseProfile,
  createModerator,
  createProfile,
  fixture,
  login,
  mutate,
  signup,
} from './support/app.js';

const photo = () =>
  sharp({ create: { width: 40, height: 40, channels: 3, background: '#336699' } })
    .png()
    .toBuffer();

async function upload(agent) {
  const token = (await agent.get('/api/csrf').expect(200)).body.token;
  return agent
    .post('/api/me/media')
    .set('x-csrf-token', token)
    .set('content-type', 'image/png')
    .send(await photo())
    .expect(201);
}

async function ownerFixture(t) {
  const context = await fixture(t);
  const owner = supertest.agent(context.app);
  await signup(owner, 'owner@example.test').expect(201);
  return { ...context, owner };
}

test('same-origin upload URLs are canonicalized and ownership checked', async (t) => {
  const { app, database, owner } = await ownerFixture(t);
  const { id } = (await upload(owner)).body;
  const source = `http://localhost:3000/media/${id}`;
  const profile = { ...baseProfile(), image: { src: source, alt: 'A portrait' } };

  const created = await createProfile(owner, profile).expect(201);
  const revision = await database.get('SELECT content_json FROM profile_revisions WHERE profile_id = ?', [
    created.body.id,
  ]);
  assert.equal(JSON.parse(revision.content_json).image.src, `media/${id}`);

  const listed = await owner.get('/api/me/media').expect(200);
  assert.equal(listed.body.media[0].inUse, true);
  await mutate(owner, 'delete', `/api/me/media/${id}`).expect(409);

  const other = supertest.agent(app);
  await signup(other, 'other@example.test').expect(201);
  await createProfile(other, { ...profile, slug: 'other-profile' }).expect(400);

  const external = `https://images.example/media/${id}`;
  await mutate(owner, 'put', `/api/me/profiles/${created.body.id}`, {
    profile: { ...profile, image: { ...profile.image, src: external } },
  }).expect(200);
  const latest = await database.get(
    'SELECT content_json FROM profile_revisions WHERE profile_id = ? ORDER BY id DESC LIMIT 1',
    [created.body.id],
  );
  assert.equal(JSON.parse(latest.content_json).image.src, external);
});

test('historical profile revisions protect media in both listing and deletion', async (t) => {
  const { owner } = await ownerFixture(t);
  const { id, src } = (await upload(owner)).body;
  const created = await createProfile(owner, {
    ...baseProfile(),
    image: { src, alt: 'A portrait' },
  }).expect(201);

  await mutate(owner, 'put', `/api/me/profiles/${created.body.id}`, {
    profile: baseProfile(),
  }).expect(200);

  const listed = await owner.get('/api/me/media').expect(200);
  assert.equal(listed.body.media[0].inUse, true);
  await mutate(owner, 'delete', `/api/me/media/${id}`).expect(409);
});

for (const [change, sql] of [
  ['demoted', "UPDATE users SET role = 'owner' WHERE email = 'moderator@example.test'"],
  ['session revoked', "UPDATE users SET password_hash = 'revoked' WHERE email = 'moderator@example.test'"],
]) {
  test(`a pending photo is not returned when the moderator is ${change} before the read transaction`, async (t) => {
    const { app, database, owner } = await ownerFixture(t);
    const moderator = supertest.agent(app);
    await createModerator(database);
    await login(moderator, 'moderator@example.test').expect(200);
    const { src } = (await upload(owner)).body;
    const { id } = (await createProfile(owner, {
      ...baseProfile(),
      image: { src, alt: 'A portrait' },
    }).expect(201)).body;
    await mutate(owner, 'post', `/api/me/profiles/${id}/submit`, { consent: true }).expect(200);
    await moderator.get(`/${src}`).expect(200);
    const original = database.transaction;
    database.transaction = (work) => original(async (transaction) => {
      await transaction.run(sql);
      return work(transaction);
    });
    try {
      await moderator.get(`/${src}`).expect(404);
    } finally {
      database.transaction = original;
    }
    await owner.get(`/${src}`).expect(200);
  });
}

class TestElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
  }

  append(...nodes) {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes) {
    this.children = nodes;
  }

  addEventListener() {}

  focus() {}
}

test('keepsakes render same-origin images and never load external images', () => {
  const originalDocument = globalThis.document;
  globalThis.document = { createElement: (tagName) => new TestElement(tagName) };
  try {
    const profile = {
      ...baseProfile(),
      image: { src: 'https://legacy.example/media/0123456789abcdef0123456789abcdef', alt: 'A portrait' },
    };
    const figure = renderKeepsakeParts(profile, 'https://legacy.example/site/keepsake.html')[1];
    assert.equal(figure.children[0].tagName, 'img');
    assert.equal(figure.children[0].src, profile.image.src);

    profile.image.src = 'https://legacy.example/assets/images/photo.jpg';
    const localAsset = renderKeepsakeParts(profile, 'https://legacy.example/site/keepsake.html')[1];
    assert.equal(localAsset.children[0].tagName, 'img');
    assert.equal(localAsset.children[0].src, profile.image.src);

    profile.image.src = 'https://images.example/photo.jpg';
    const externalFigure = renderKeepsakeParts(profile, 'https://legacy.example/site/keepsake.html')[1];
    assert.equal(externalFigure.children.some((child) => child.tagName === 'img'), false);
    assert.match(externalFigure.children[0].textContent, /Picture kept on another site/);

    profile.image.src = '//images.example/photo.jpg';
    const protocolRelative = renderKeepsakeParts(profile, 'https://legacy.example/site/keepsake.html');
    assert.equal(protocolRelative.some((part) => part.tagName === 'figure'), false);
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
});
