// Serves the GitHub Pages build under /legacy/, the way a project Pages site is
// served, and checks the read-only directory in a real browser.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright';

import { buildPages } from '../../scripts/build-pages.js';

const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};
const PREFIX = '/legacy/';

const work = await mkdtemp(path.join(tmpdir(), 'legacy-pages-e2e-'));
const out = path.join(work, '_site');
await buildPages({ out });

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  const relative = pathname.startsWith(PREFIX) ? pathname.slice(PREFIX.length) || 'index.html' : null;
  const file = relative && path.resolve(out, relative);
  if (!file || !file.startsWith(out + path.sep)) {
    res.writeHead(404).end('Not found');
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}${PREFIX}`;

await mkdir('test-results', { recursive: true });
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const failedRequests = [];
page.on('response', (response) => {
  if (response.status() >= 400) failedRequests.push(`${response.status()} ${response.url()}`);
});

// Links to account pages are in the HTML but must not be shown on Pages.
async function assertHidden(locator, expected) {
  assert.equal(await locator.count(), expected);
  for (const element of await locator.all()) assert.equal(await element.isVisible(), false);
}

// Screenshots fast-forward the entrance animations to their end.
const shot = (name) => page.screenshot({ path: `test-results/${name}.png`, fullPage: true, animations: 'disabled' });

// The entrance animation of each element, with its delay in milliseconds.
function motion(locator) {
  return locator.evaluateAll((elements) =>
    elements.map((element) => {
      const style = getComputedStyle(element);
      return { name: style.animationName, delay: Math.round(parseFloat(style.animationDelay) * 1000) };
    }),
  );
}

const EXAMPLES = [
  'Ada Okonkwo (fictional example)',
  'River Okonkwo (fictional example)',
  'Tobi Okonkwo (fictional example)',
];
const cards = page.locator('[data-profile-list] .card');
const profileParts = page.locator('[data-profile-view] > *');

try {
  await page.goto(`${baseUrl}index.html`);
  await assertHidden(page.locator('a[href="login.html"], a[href="signup.html"]'), 2);
  await shot('pages-home');

  await page.getByRole('link', { name: 'Read the profiles' }).click();
  await page.getByRole('link', { name: 'River Okonkwo (fictional example)' }).waitFor();
  assert.match(await page.locator('[data-profile-list]').textContent(), /Page 1 of 1 · 3 profiles/);
  assert.deepEqual(await cards.locator('h2').allTextContents(), EXAMPLES);
  // Each card rises into place a little after the one before it.
  assert.deepEqual(await motion(cards), [
    { name: 'legacy-rise', delay: 0 },
    { name: 'legacy-rise', delay: 70 },
    { name: 'legacy-rise', delay: 140 },
  ]);
  await shot('pages-profiles');

  // Memories are searched as well as the name, introduction and story.
  await page.getByLabel('Search approved profiles').fill('outlasted three laptops');
  await page.getByRole('button', { name: 'Search' }).click();
  await page.getByRole('link', { name: 'Clear search and filters' }).waitFor();
  await page.getByRole('link', { name: 'River Okonkwo (fictional example)' }).waitFor();
  assert.equal(await page.getByLabel('Search approved profiles').inputValue(), 'outlasted three laptops');

  await page.getByLabel('Search approved profiles').fill('nobody-matches-this');
  await page.getByRole('button', { name: 'Search' }).click();
  await page.getByText('No profiles match your search.').waitFor();
  await page.getByRole('link', { name: 'Clear search and filters' }).click();
  await page.getByRole('link', { name: 'River Okonkwo (fictional example)' }).waitFor();
  assert.equal(await page.getByLabel('Search approved profiles').inputValue(), '');

  await page.goto(`${baseUrl}profiles.html?fictional=true`);
  await page.getByRole('link', { name: 'River Okonkwo (fictional example)' }).click();
  await page.getByRole('heading', { level: 1, name: 'River Okonkwo (fictional example)' }).waitFor();
  assert.match(await page.title(), /River Okonkwo/);
  // River's example fills in every section, with a drawing that says it is not a photograph.
  assert.deepEqual(await page.locator('[data-profile-view] h2').allTextContents(), [
    'My story',
    'My autobiography',
    'What I believe',
    'Things I made',
    'Where to find me',
    'Memories',
    'Family',
    'What I hope you carry forward',
  ]);
  const drawing = page.getByRole('img', { name: /^Drawing for a fictional example, not a photograph/ });
  assert.equal(await drawing.evaluate((img) => img.decode().then(() => img.naturalWidth)), 720);
  // The parts of the profile rise in one after another, and the delay stops growing after the ninth.
  assert.deepEqual(
    await motion(profileParts),
    [0, 70, 140, 210, 280, 350, 420, 490, 560, 560, 560].map((delay) => ({ name: 'legacy-rise', delay })),
  );
  await shot('pages-profile');

  // The keepsake writes out every section, with addresses as text instead of links.
  await page.getByRole('link', { name: 'Printable keepsake' }).click();
  const keepsake = page.locator('[data-keepsake]');
  await keepsake.getByRole('heading', { level: 1, name: 'River Okonkwo (fictional example)' }).waitFor();
  assert.equal(await keepsake.locator('h2').count(), 8);
  assert.equal(await keepsake.getByRole('link').count(), 1, 'only the way back is a link');
  assert.ok((await keepsake.textContent()).includes(`(${baseUrl}profile.html?slug=example-ada-okonkwo)`));
  await shot('pages-keepsake');
  await page.pdf({ path: 'test-results/pages-keepsake.pdf', preferCSSPageSize: true });
  await page.getByRole('link', { name: 'Back to the profile' }).click();
  await page.getByRole('heading', { level: 1, name: 'River Okonkwo (fictional example)' }).waitFor();
  assert.equal(await page.getByText('Report this profile').count(), 0, 'reports need the server');

  // The example family's pages link to each other.
  await page.getByRole('link', { name: 'Ada Okonkwo (fictional)', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: 'Ada Okonkwo (fictional example)' }).waitFor();
  await page.getByRole('link', { name: 'River Okonkwo (fictional)', exact: true }).waitFor();

  // A directory card opens its profile from anywhere on it, not only from the name.
  await page.goto(`${baseUrl}profiles.html`);
  await cards.filter({ hasText: 'Tobi Okonkwo' }).click({ position: { x: 10, y: 10 } });
  await page.getByRole('heading', { level: 1, name: 'Tobi Okonkwo (fictional example)' }).waitFor();
  // Tobi's shorter example leaves out the sections it does not need.
  assert.equal(await page.getByRole('heading', { name: 'Things I made' }).count(), 0);
  assert.equal(await page.getByRole('img').count(), 0);
  await shot('pages-profile-short');

  await page.goto(`${baseUrl}profile.html?slug=not-a-profile`);
  await page.getByText('This profile could not be found.').waitFor();

  await page.goto(`${baseUrl}contribute.html`);
  await page.getByText('This is a read-only copy of the archive').waitFor();
  await assertHidden(page.locator('a[href="signup.html"]'), 2);
  await page.getByText('Private removal contact is not configured.').waitFor();
  await shot('pages-contribute');

  // Visitors whose device asks for reduced motion get no entrance animation and no lift.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${baseUrl}profiles.html`);
  await cards.first().hover();
  assert.deepEqual(await motion(cards), Array(3).fill({ name: 'none', delay: 0 }));
  assert.equal(await cards.first().evaluate((card) => getComputedStyle(card).transform), 'none');
  await page.goto(`${baseUrl}profile.html?slug=example-river-okonkwo`);
  await page.getByRole('heading', { level: 1, name: 'River Okonkwo (fictional example)' }).waitFor();
  assert.deepEqual(await motion(profileParts), Array(11).fill({ name: 'none', delay: 0 }));

  assert.deepEqual(
    failedRequests.filter((request) => !request.includes('not-a-profile')),
    [],
    'every published page should load without missing files',
  );
  console.log('Static Pages browser check passed');
} finally {
  await browser.close();
  server.close();
  await rm(work, { recursive: true, force: true });
}
