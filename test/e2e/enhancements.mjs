// Photos, prompts, earlier versions, the keepsake, reports, two-step sign-in and
// legacy contacts in a real browser. It starts its own server on an in-memory
// database with a mailer that records messages, so it needs no other setup.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

import { chromium } from 'playwright';
import sharp from 'sharp';

import { codeForStep, currentStep } from '../../src/totp.js';
import { createModerator, fixture, password } from '../support/app.js';

const cleanup = [];
const { app, database, verifications, contactNotices, settle } = await fixture(
  { after: (task) => cleanup.push(task) },
  { recoveryConfigured: true },
);
await createModerator(database);
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

await mkdir('test-results', { recursive: true });
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
});
const pageErrors = [];
const outside = [];
async function newPage(name) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(`${name}: ${error.message}`));
  page.on('request', (request) => {
    if (!request.url().startsWith(baseUrl) && !request.url().startsWith('blob:')) outside.push(request.url());
  });
  page.on('dialog', (dialog) => dialog.accept());
  return page;
}
const owner = await newPage('owner');
const moderator = await newPage('moderator');
const visitor = await newPage('visitor');
const contact = await newPage('contact');
const shot = (page, name) =>
  page.screenshot({ path: `test-results/${name}.png`, fullPage: true, animations: 'disabled' });
const alert = (page, text) => page.getByRole('alert').filter({ hasText: text }).waitFor();
const press = (page, name) => page.getByRole('button', { name, exact: true }).click();

async function signUp(page, email) {
  await page.goto(`${baseUrl}/signup.html`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password (at least 12 characters)').fill(password);
  await press(page, 'Create account');
  await page.waitForURL('**/dashboard.html');
  await settle();
  const { token } = verifications.findLast((sent) => sent.email === email);
  const verificationUrl = `${baseUrl}/verify.html?token=${token}`;
  await visitor.goto(verificationUrl);
  const anonymousVerification = visitor.waitForResponse(
    (response) =>
      response.url().includes('/api/auth/verify-email') && response.request().method() === 'POST',
  );
  await press(visitor, 'Confirm my email');
  assert.equal((await anonymousVerification).status(), 401);
  await alert(visitor, 'Sign in to the account for this email address');

  await page.goto(verificationUrl);
  await press(page, 'Confirm my email');
  await alert(page, 'Your email address is verified.');
}

async function signIn(page, email) {
  await page.goto(`${baseUrl}/login.html`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await press(page, 'Sign in');
}

const firstStory = 'I kept the lighthouse for thirty years.';

try {
  await signUp(owner, 'owner@example.test');
  await signIn(moderator, 'moderator@example.test');
  await moderator.waitForURL('**/dashboard.html');

  // A photo, a prompt answer, and a draft that is only published after review.
  await owner.goto(`${baseUrl}/editor.html`);
  await owner.getByLabel('Profile address', { exact: true }).fill('mara-light');
  await owner.locator('#name').fill('Mara Light');
  await owner.getByLabel('Short introduction').fill('Lighthouse keeper and baker.');
  await owner.locator('#story').fill(firstStory);
  await owner.getByLabel('What should readers carry forward?').fill('Leave a light on.');
  await owner.getByRole('button', { name: 'Add a link' }).click();
  await owner.keyboard.type('Harbour notes');
  await owner.getByRole('group', { name: 'Link 1' }).getByLabel('URL').fill('https://example.com/harbour');
  await owner.getByRole('button', { name: 'Add a family member' }).click();
  await owner.getByRole('group', { name: 'Family member 1' }).getByLabel('Public name').fill('Finn Light');
  await owner.getByRole('group', { name: 'Family member 1' }).getByLabel(/^Existing Legacy/).fill('finn-light');

  await owner.locator('#photoFile').setInputFiles({
    name: 'notes.png',
    mimeType: 'image/png',
    buffer: Buffer.from('not a picture'),
  });
  await press(owner, 'Upload and use this photo');
  await owner.locator('[data-photo-message].error').waitFor();
  const picture = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#2f6f8f' } })
    .jpeg()
    .toBuffer();
  await owner.locator('#photoFile').setInputFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: picture });
  await press(owner, 'Upload and use this photo');
  await alert(owner, 'Photo uploaded.');
  assert.match(await owner.locator('#imageSrc').inputValue(), /^media\/[0-9a-f]{32}$/);
  await owner.getByLabel('Image description').fill('A calm blue sea');

  await press(owner, 'Turn on writing prompts');
  const question = await owner.locator('[data-prompt-question]').textContent();
  await press(owner, 'Another question');
  assert.notEqual(await owner.locator('[data-prompt-question]').textContent(), question);
  const asked = await owner.locator('[data-prompt-question]').textContent();
  await owner.getByLabel('Your answer').fill('The smell of bread at four in the morning.');
  await shot(owner, 'editor-prompts-and-photo');
  await press(owner, 'Add to my draft');
  await alert(owner, 'Added to “Story”.');
  assert.equal(
    await owner.locator('#story').inputValue(),
    `${firstStory}\n\n${asked}\n\nThe smell of bread at four in the morning.`,
  );
  await press(owner, 'Preview profile');
  await owner.locator('[data-profile-preview]').getByText(/^No problems found\./).waitFor();
  await press(owner, 'Save private draft');
  await alert(owner, 'Private draft saved.');
  const photoUrl = `${baseUrl}/${await owner.locator('#imageSrc').inputValue()}`;
  assert.equal((await visitor.request.get(photoUrl)).status(), 404, 'an unpublished photo is private');

  // Earlier versions are loaded into the form, not saved or published.
  const answered = await owner.locator('#story').inputValue();
  await owner.locator('#story').fill('A worse story.');
  await press(owner, 'Save private draft');
  const versions = owner.locator('[data-versions]');
  await versions.getByRole('listitem').nth(1).waitFor();
  await versions.getByRole('listitem').nth(1).getByRole('button', { name: /^View/ }).click();
  await versions.getByRole('heading', { name: 'Mara Light' }).waitFor();
  await shot(owner, 'editor-earlier-versions');
  await versions.getByRole('listitem').nth(1).getByRole('button', { name: /^Load into editor/ }).click();
  await alert(owner, 'Loaded the version from');
  assert.equal(await owner.locator('#story').inputValue(), answered);
  await owner.getByLabel(/I explicitly consent/).check();
  await press(owner, 'Submit for moderator review');
  await alert(owner, 'Saved your latest changes and submitted them');

  await moderator.goto(`${baseUrl}/moderator.html`);
  await moderator.getByRole('button', { name: 'Load image' }).click();
  const reviewed = moderator.getByRole('img', { name: 'A calm blue sea' });
  assert.equal(await reviewed.evaluate((img) => img.decode().then(() => img.naturalWidth)), 900);
  await moderator.getByRole('button', { name: 'Approve Mara Light' }).click();
  await alert(moderator, 'Approved Mara Light.');

  // The keepsake has every part, the photo, links as text and no outside requests.
  await visitor.goto(`${baseUrl}/profile.html?slug=mara-light`);
  await visitor.getByRole('link', { name: 'Printable keepsake' }).click();
  const keepsake = visitor.locator('[data-keepsake]');
  await keepsake.getByRole('heading', { name: 'Mara Light', level: 1 }).waitFor();
  const text = await keepsake.textContent();
  for (const part of [
    firstStory,
    asked,
    'Harbour notes (https://example.com/harbour)',
    // Finn has no published profile, so the server leaves the address out.
    'Parent: Finn Light',
    'Leave a light on.',
    `from ${baseUrl}/profile.html?slug=mara-light`,
  ]) {
    assert.ok(text.includes(part), `the keepsake should include: ${part}`);
  }
  await keepsake.getByRole('img', { name: 'A calm blue sea' }).evaluate((img) => img.decode());
  await shot(visitor, 'keepsake');
  const pdf = await visitor.pdf({ path: 'test-results/keepsake.pdf', format: 'A4', preferCSSPageSize: true });
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.deepEqual(outside, [], 'no page should fetch anything from another site');

  // Two-step sign-in.
  await owner.goto(`${baseUrl}/account.html`);
  await owner.getByText('owner@example.test is confirmed.').waitFor();
  await owner.getByLabel('Your password').fill(password);
  await press(owner, 'Set up two-step sign-in');
  const secret = (await owner.locator('[data-two-factor] code').textContent()).replaceAll(' ', '');
  // The next step's code is accepted too, so this does not depend on the time.
  const step = currentStep();
  await owner.getByLabel('Six-digit code from the app').fill(codeForStep(secret, step));
  await press(owner, 'Turn on two-step sign-in');
  await alert(owner, 'Two-step sign-in is on.');
  assert.equal(await owner.locator('.code-list li').count(), 10);
  const recoveryCode = await owner.locator('.code-list code').first().textContent();
  await press(owner, 'I have saved them');
  await owner.getByText('You have 10 unused recovery codes.').waitFor();

  // Naming a legacy contact, who needs an account of their own.
  await owner.getByLabel('Email address of your legacy contact').fill('contact@example.test');
  await press(owner, 'Name this person');
  await alert(owner, 'They need an account with that address');
  await settle();
  assert.equal(contactNotices.at(-1).email, 'contact@example.test');
  await signUp(contact, 'contact@example.test');
  await contact.goto(`${baseUrl}/account.html`);
  await press(contact, 'Accept');
  await alert(contact, 'You are now their legacy contact.');
  await contact.getByLabel('Why are you asking to take over?').fill('Mara died in November.');
  await press(contact, 'Ask to take over');
  await alert(contact, 'Request sent.');
  await owner.reload();
  await owner.getByText('contact@example.test has asked to take over').waitFor();
  await shot(owner, 'account-security-and-legacy-contact');

  await moderator.reload();
  const handover = moderator.locator('[data-handovers]').getByRole('article');
  assert.equal(await handover.getByRole('button', { name: /^Approve handover/ }).isDisabled(), true);
  const oldRequest = new Date(Date.now() - 31 * 864e5).toISOString();
  await database.run('UPDATE legacy_contacts SET requested_at = ?', [oldRequest]);
  await database.run('UPDATE legacy_contact_notices SET requested_at = ?, sent_at = ?', [oldRequest, oldRequest]);

  // A reader's report reaches the moderator, who can take the profile down.
  await visitor.goto(`${baseUrl}/profile.html?slug=mara-light`);
  await visitor.getByText('Report this profile').click();
  await visitor.getByLabel('What is wrong?').selectOption('privacy');
  await visitor.getByLabel(/^Details/).fill('It names my child.');
  await shot(visitor, 'report-form');
  await press(visitor, 'Send report');
  await alert(visitor, 'A moderator will look at your report.');
  await moderator.reload();
  const report = moderator.locator('[data-reports]').getByRole('article');
  await report.getByText('It names my child.').waitFor();
  await handover.getByRole('button', { name: /^Approve handover/ }).waitFor();
  await shot(moderator, 'moderation-reports-and-handovers');
  await handover.getByLabel(/^How you checked this/).fill('Saw the death certificate.');
  await handover.getByRole('button', { name: /^Approve handover/ }).click();
  await alert(moderator, 'Handover approved.');

  await contact.reload();
  await contact.getByText('You cannot read drafts or publish anything.').waitFor();
  await contact.getByRole('button', { name: 'Unpublish Mara Light' }).waitFor();
  await shot(contact, 'legacy-contact-handed-over');

  await report.getByLabel(/^Explanation for the owner/).fill('Please remove the child’s name.');
  await report.getByRole('button', { name: /^Unpublish profile/ }).click();
  await alert(moderator, 'Unpublished Mara Light.');
  await visitor.reload();
  await visitor.getByText('This profile could not be found.').waitFor();
  assert.equal((await visitor.request.get(photoUrl)).status(), 404, 'the photo is taken down too');
  await moderator.goto(`${baseUrl}/audit.html`);
  for (const event of ['Report received', 'Unpublished by a moderator after a report', 'Legacy handover approved', 'Two-step sign-in turned on', 'Photo uploaded']) {
    await moderator.getByRole('cell', { name: event }).first().waitFor();
  }
  await shot(moderator, 'audit-log');

  // Deleting a profile also deletes its own audit rows; one record of the deletion stays.
  await contact.reload();
  await contact.getByRole('button', { name: /^Delete Unpublished profile #\d+/ }).click();
  await alert(contact, 'Profile deleted.');
  await moderator.reload();
  await moderator.getByRole('row', { name: /Profile deleted.*By the owner’s legacy contact/ }).waitFor();

  // Signing in again needs the second step.
  await owner.goto(`${baseUrl}/account.html`);
  await press(owner, 'Sign out');
  await owner.waitForURL('**/index.html');
  await signIn(owner, 'owner@example.test');
  await owner.getByLabel(/^Code from your authenticator app/).fill(recoveryCode);
  await shot(owner, 'login-second-step');
  await press(owner, 'Sign in');
  await owner.waitForURL('**/dashboard.html');
  await owner.goto(`${baseUrl}/account.html`);
  await owner.getByText('You have 9 unused recovery codes.').waitFor();

  // Both moderation queues page through the API, and fall back when the last page empties.
  // Mocked responses avoid creating 21 real reports and handovers.
  const queues = [
    {
      key: 'reports',
      heading: 'Report',
      action: /^Dismiss report/,
      notice: 'Report dismissed.',
      item: (id) => ({
        id,
        reason: 'privacy',
        details: `Report details ${id}`,
        reporterEmail: null,
        createdAt: '2026-01-01 00:00:00',
        profileId: id,
        publishedRevisionId: null,
        changedSinceReport: false,
        profile: null,
      }),
    },
    {
      key: 'handovers',
      heading: 'Handover request',
      note: /^How you checked this/,
      action: /^Refuse handover/,
      notice: 'Handover refused.',
      item: (id) => ({
        id,
        ownerEmail: `owner${id}@example.test`,
        contactEmail: `contact${id}@example.test`,
        reason: `Handover reason ${id}`,
        requestedAt: '2026-01-01T00:00:00.000Z',
        readyAt: '2026-02-01T00:00:00.000Z',
        ownerNoticeStatus: 'sent',
      }),
    },
  ];
  for (const queue of queues) {
    queue.items = Array.from({ length: 21 }, (_, index) => queue.item(index + 1));
    queue.requested = [];
    queue.pattern = new RegExp(`/api/moderation/${queue.key}([/?]|$)`);
    await moderator.route(queue.pattern, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === 'POST') {
        const id = Number(url.pathname.split('/').at(-2));
        queue.items = queue.items.filter((item) => item.id !== id);
        await route.fulfill({ json: { id } });
        return;
      }
      const page = Number(url.searchParams.get('page') || 1);
      const total = queue.items.length;
      queue.requested.push(page);
      await route.fulfill({
        json: {
          [queue.key]: queue.items.slice((page - 1) * 20, page * 20),
          pagination: { page, limit: 20, total, pages: Math.ceil(total / 20) },
        },
      });
    });
  }
  await moderator.goto(`${baseUrl}/moderator.html`);
  for (const queue of queues) {
    const section = moderator.locator(`[data-${queue.key}]`);
    const cards = section.getByRole('article');
    const last = section.getByRole('heading', { name: new RegExp(`^${queue.heading} 21\\b`) });
    await cards.nth(19).waitFor();
    assert.equal(await cards.count(), 20);
    await section.getByRole('button', { name: /^Next/ }).click();
    await alert(moderator, 'Showing page 2.');
    await last.waitFor();
    assert.equal(await cards.count(), 1);
    await section.getByText('Page 2 of 2', { exact: true }).waitFor();
    if (queue.note) await section.getByLabel(queue.note).fill('Checked by phone.');
    await section.getByRole('button', { name: queue.action }).click();
    await alert(moderator, queue.notice);
    assert.equal(await cards.count(), 20);
    assert.equal(await last.count(), 0);
    assert.equal(await section.getByRole('navigation').count(), 0);
    assert.deepEqual(queue.requested, [1, 2, 2, 1]);
    await moderator.unroute(queue.pattern);
  }

  // Notification failure must not make an otherwise old handover approvable.
  const noticeHandover = {
    ...queues[1].item(99),
    readyAt: null,
    ownerNoticeStatus: 'failed',
    ownerNoticeAttempts: 1,
  };
  const noticeActions = [];
  const noticePattern = /\/api\/moderation\/handovers([/?]|$)/;
  await moderator.route(noticePattern, async (route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      const action = new URL(request.url()).pathname.split('/').at(-1);
      const data = request.postDataJSON();
      assert.equal(data.requestedAt, noticeHandover.requestedAt);
      noticeActions.push(action);
      if (action === 'record-owner-notified') {
        assert.equal(data.note, 'Notified the owner directly by phone.');
        noticeHandover.ownerNoticeStatus = 'manual';
        noticeHandover.readyAt = new Date(Date.now() + 30 * 864e5).toISOString();
      }
      await route.fulfill({ status: action === 'retry-owner-notice' ? 202 : 200, json: {} });
      return;
    }
    await route.fulfill({
      json: {
        handovers: [noticeHandover],
        pagination: { page: 1, limit: 20, total: 1, pages: 1 },
      },
    });
  });
  await moderator.reload();
  const noticeCard = moderator.locator('[data-handovers]').getByRole('article');
  await noticeCard.getByText(/waiting period has not started/).waitFor();
  assert.equal(await noticeCard.getByRole('button', { name: /^Approve handover/ }).isDisabled(), true);
  await noticeCard.getByRole('button', { name: /^Retry owner email/ }).click();
  await alert(moderator, 'Owner email queued.');
  await noticeCard.getByLabel(/^How you notified the owner/).fill('Notified the owner directly by phone.');
  await noticeCard.getByRole('button', { name: /^Record owner as notified/ }).click();
  await alert(moderator, 'Owner notification recorded.');
  await noticeCard.getByText(/Owner notice: recorded by a moderator/).waitFor();
  assert.equal(await noticeCard.getByRole('button', { name: /^Approve handover/ }).isDisabled(), true);
  assert.deepEqual(noticeActions, ['retry-owner-notice', 'record-owner-notified']);
  await moderator.unroute(noticePattern);

  assert.deepEqual(pageErrors, [], 'no page should throw');
  console.log('Browser check of photos, prompts, versions, keepsake, reports and account features passed');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  for (const task of cleanup) await task();
}
