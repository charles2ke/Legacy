# Deployment

No provider is selected, provisioned or authorized by this repository for the
full platform. GitHub Pages cannot run Express, SQLite, sessions, migrations or
recovery email, so it only hosts a read-only copy of the public directory (see
below). Static Pages hosting is not a deployment of the full platform.

## Read-only copy on GitHub Pages

`.github/workflows/pages.yml` runs `npm run build:pages` on every push to `main`
(or a manual run on `main`) and deploys `_site/` to GitHub Pages. Pull request
code is never deployed. The copy contains:

- `index.html`, `profiles.html`, `profile.html` and `contribute.html`, marked
  with `data-legacy-static` so they read `data/profiles.json` and
  `data/config.json` instead of `/api/*`, using relative paths that work under
  a project path such as `/legacy/`;
- the browser code those pages need (not `assets/js/app.js`);
- the images committed under `assets/images/` that published profiles use, such
  as the drawing on River Okonkwo's fictional example;
- the profiles committed to `profiles/` that pass `npm run validate` as a
  **public** instance. The build always validates as public, whatever
  `LEGACY_INSTANCE` says, because a Pages site is public even when its
  repository is private. Profiles in the database — accounts, drafts, pending
  or approved revisions — are never published there.

Sign-in and sign-up links are hidden on that copy, and the contribution page
says accounts need the full platform. Search, filters and pagination run in the
browser with the same rules as `/api/profiles`.

To turn it on, a maintainer sets **Settings → Pages → Source** to
**GitHub Actions**. To show a private removal contact, set the repository
variable `PUBLIC_REMOVAL_URL` to an `https://` or `mailto:` address; anything
else fails the build. Removing a profile from `profiles/` removes it from the
next deployment, but earlier copies, forks and Git history may persist.

## Production requirements

- Node.js 24 or later
- an HTTPS reverse proxy or platform ingress
- a persistent, access-controlled volume for `DATABASE_PATH`
- durable encrypted database backups
- a random `SESSION_SECRET` of at least 32 characters
- `APP_BASE_URL` using the real HTTPS origin
- SMTP credentials if reset links, moderation decision emails and legacy
  contacts are expected to work
- a real `PUBLIC_REMOVAL_URL`, which the go-live checklist requires

Install reproducibly and initialize the schema:

```bash
npm ci --omit=dev
NODE_ENV=production npm run migrate
NODE_ENV=production npm start
```

Create the first moderator through a trusted shell as documented in the README.
Never expose moderator bootstrap variables to client code or CI logs.

If HTTPS terminates at exactly one trusted proxy, set `TRUST_PROXY=1`; otherwise
leave it off. Rate limits are counted per client IP address, so behind a proxy
without this setting every visitor shares one limit. Use one application
instance with SQLite unless the chosen platform provides a carefully tested
shared-database design. Run migrations before starting new code and back up
before upgrades.

## Example: one Linux server

This nginx configuration was rehearsed locally with a throwaway certificate.
Replace the name and certificate paths. `client_max_body_size` is needed because
nginx refuses uploads over 1 MB by default.

```nginx
server {
  listen 443 ssl;
  server_name legacy.example;
  ssl_certificate /etc/letsencrypt/live/legacy.example/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/legacy.example/privkey.pem;
  client_max_body_size 6m;

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

The application listens on all interfaces, so block its port from outside with a
firewall. This systemd unit has not been tested. `/etc/legacy.env` holds the
settings from `.env.example` and must be readable by root only:

```ini
[Service]
User=legacy
WorkingDirectory=/opt/legacy
EnvironmentFile=/etc/legacy.env
Environment=NODE_ENV=production TRUST_PROXY=1
ExecStart=/usr/bin/node src/server.js
Restart=on-failure
TimeoutStopSec=45

[Install]
WantedBy=multi-user.target
```

## Go-live checklist

The repository cannot do these for you. Each needs your real infrastructure.

1. Run `npm run deploy:check -- https://legacy.example --send-test=you@example.org`
   with the production settings in the environment. It checks HTTPS, health,
   security headers, the session cookie, that a removal contact is set, and the
   mail server. Confirm that the test email arrives and is not marked as spam.
2. With a test account, use a real password reset email, then have a moderator
   approve a test profile and confirm that the decision email arrives.
3. Open the test profile and follow the removal contact in its footer. Confirm
   that somebody receives and answers it.
4. Schedule `npm run backup`, copy the result to another machine, and complete
   the [restore drill](BACKUPS.md#restore-drill).
5. Point an uptime monitor at `/api/health`. It answers 200 when the application
   can read its database. Confirm that stopping the application alerts you.

## Email

Configure every required SMTP field in `.env.example`. The application then
emails password reset and address confirmation links, legacy contact notices
and, after each moderation decision, a notice to the profile's owner. Email is sent after the reply, and a send that has not
finished after 30 seconds is abandoned and logged. On `SIGTERM` or `SIGINT`
the server waits for sends in progress before closing the database, so allow
at least 30 seconds before forcing it to stop, or an email may be lost.

A successful local test with `DEV_RECOVERY_LOG` does not verify SMTP delivery.
Test the selected provider, sender authorization, bounce behavior and abuse
controls before claiming recovery or decision email works.

## CI and external blockers

CI installs locked dependencies, audits runtime packages, validates JSON,
checks production source and runs tests with read-only repository permission.
It also runs three browser checks in Chromium: the GitHub Pages copy, the main
owner and moderator flow, and the photo, prompt, version, keepsake, report,
two-step sign-in and legacy-contact features. It uses no pull-request secrets and does not deploy. Actual hosting, TLS,
persistent storage, SMTP delivery, monitoring and a private removal route remain
external configuration work.
