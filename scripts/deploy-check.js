// Checks a running deployment from the outside, and the mail server from here.
//   npm run deploy:check -- https://legacy.example --send-test=you@example.org
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../src/config.js';
import { createMailer } from '../src/mailer.js';

/** Runs every check and returns [{ name, ok, detail }]. */
export async function checkDeployment(origin, { mailer = null, testRecipient = null, request = fetch } = {}) {
  const results = [];
  const check = async (name, work) => {
    try {
      results.push({ name, ok: true, detail: (await work()) || '' });
    } catch (error) {
      results.push({ name, ok: false, detail: error.cause?.message || error.message });
    }
  };
  const need = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const get = (path) =>
    request(new URL(path, origin), { redirect: 'manual', signal: AbortSignal.timeout(10_000) });

  await check('HTTPS with a trusted certificate', async () => {
    need(new URL(origin).protocol === 'https:', 'the address does not use https');
    await get('/');
  });
  await check('Application and database healthy', async () => {
    const response = await get('/api/health');
    need(response.status === 200, `/api/health answered ${response.status}`);
  });
  await check('Security headers', async () => {
    const { headers } = await get('/');
    for (const name of ['strict-transport-security', 'content-security-policy', 'x-content-type-options']) {
      need(headers.get(name), `${name} is missing`);
    }
  });
  await check('Secure session cookie', async () => {
    const cookie = (await get('/api/csrf')).headers.get('set-cookie') || '';
    need(cookie.includes('legacy.sid='), 'no session cookie was set; behind a proxy, set TRUST_PROXY=1');
    need(/;\s*secure/i.test(cookie), 'the cookie is not marked Secure; set NODE_ENV=production');
  });
  await check('Removal contact configured', async () => {
    const { removalContact } = await (await get('/api/config')).json();
    need(removalContact, 'PUBLIC_REMOVAL_URL is not set');
    return removalContact;
  });
  await check('Mail server accepts the sign-in', async () => {
    need(mailer, 'SMTP settings are not in this environment');
    await mailer.verify();
  });
  if (testRecipient) {
    await check('Test email handed to the mail server', async () => {
      need(mailer, 'SMTP settings are not in this environment');
      await mailer.sendTest(testRecipient);
      return `check that it reached ${testRecipient}`;
    });
  }
  return results;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const origin = process.argv.slice(2).find((argument) => !argument.startsWith('--')) || config.appBaseUrl;
  const testArgument = process.argv.find((argument) => argument.startsWith('--send-test='));
  const results = await checkDeployment(origin, {
    mailer: config.smtp ? createMailer(config) : null,
    testRecipient: testArgument?.slice('--send-test='.length) || null,
  });
  for (const { name, ok, detail } of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `: ${detail}` : ''}`);
  console.log('Not checked here: backups, monitoring, and whether the removal contact is answered.');
  if (results.some(({ ok }) => !ok)) process.exitCode = 1;
}
