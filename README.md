# Legacy

[![Sponsor](https://img.shields.io/badge/Sponsor-charles2ke-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/charles2ke)

Legacy is a runnable, moderated digital legacy platform. People create private
accounts and drafts, explicitly consent to publication, and submit profiles for
moderator review. Only an approved revision can appear in the public directory.

It cannot promise permanent hosting, prevent all copies, verify identity, or
ensure that anyone is never forgotten. Keep independent copies of important
material.

## Features

- **Guided editor.** Owners can add as many work items, links and family
  members as the schema allows (20, 10 and 20). They can preview the profile as
  readers will see it, with any validation problems listed. Editing after a
  preview clears it and asks them to preview again. A status panel
  shows whether it is a private draft, waiting for review, published, or sent
  back with feedback. Submitting saves unsaved changes first. Fields the editor
  does not show, such as `visibility`, are kept unchanged.
- **Moderator review.** Each queued profile shows what changed since its
  published version and lists every outside address it points to. Its preview
  loads outside images only on request. A decision applies only to the revision
  the moderator saw: if the owner saves a newer one in the meantime, the
  decision is refused and the moderator reloads. When SMTP is configured, the
  owner is emailed each decision with a link to the profile or their dashboard,
  but never the feedback, which they read after signing in.
- **Audit log.** Moderators can page through profile and account events on
  `audit.html`. Private drafts appear by number, without their address.
- **Account self-service.** On `account.html` owners can:
  - change their password, which signs out their other sessions and cancels
    unused reset links;
  - download a JSON export of their data;
  - delete their account and every profile they own.
- **Public directory.** Search covers the name, introduction, story,
  autobiography, values, memories and carry-forward text of approved profiles,
  but not family names. The search box keeps the query, and a "Clear search and
  filters" link resets it. The server links a family member only when the
  address belongs to a currently published profile. A whole directory card opens
  its profile. Cards and profile sections ease into place one after another, and
  a card lifts slightly when pointed at or focused; that motion is turned off
  when the visitor's device asks to reduce motion.

## Architecture

- Node.js 24 and Express serve the site and JSON API.
- SQLite stores accounts, sessions, drafts, approved revisions, private
  feedback, recovery tokens and a minimal audit trail.
- `express-session` uses an application SQLite store. Cookies are HTTP-only,
  SameSite=Lax, and Secure in production.
- Argon2id hashes passwords. `csrf-sync` protects state-changing API requests.
- `express-rate-limit` allows 300 API requests a minute per IP address, with
  stricter limits on sign-up, sign-in, recovery, password change, account
  deletion and export routes.
- `assets/js/profile-schema.js` remains the shared profile validator used by
  the browser-era JSON checks and the backend.
- Nodemailer sends password reset links and moderation decision emails only
  when SMTP is configured. Email is sent after the reply, so a slow mail server
  never delays a request, and a send is abandoned after 30 seconds.

The application does not upload files or fetch submitted URLs server-side.
Profile content is rendered as text, and links are restricted to validated
schemes.

## Run locally

Requirements: Node.js 24 or later.

```bash
npm ci
cp .env.example .env
export SESSION_SECRET="$(openssl rand -hex 32)"
export DATABASE_PATH=data/legacy.sqlite
export APP_BASE_URL=http://localhost:3000
export DEV_RECOVERY_LOG=true
npm run migrate
npm start
```

Open <http://localhost:3000>. `.env` is an example/reference; export variables
in your shell or use your process manager's environment support. Never commit
the real values.

`DEV_RECOVERY_LOG=true` prints reset links to the server console and is rejected
in production. It is explicitly local-only, and it does not print decision
emails, which need SMTP. Without SMTP or that development flag, the recovery
page truthfully reports that delivery is not configured.

## Moderator bootstrap

There are no default credentials and users cannot promote themselves:

```bash
MODERATOR_EMAIL=moderator@example.org \
MODERATOR_PASSWORD='use-a-unique-password-manager-value' \
npm run moderator:create
```

Run this through a trusted production shell with the same `DATABASE_PATH` and
`SESSION_SECRET` configuration as the application. The command creates or
promotes only the named account and hashes its password with Argon2id.

## Commands

```bash
npm run migrate       # apply the idempotent SQLite schema
npm start             # start the application
npm test              # run all Node tests
npm run validate      # validate retained JSON archive files
npm run build         # validation and production source checks
npm run test:e2e      # browser lifecycle test (requires its documented env)
npm run build:pages   # build the read-only GitHub Pages copy into _site/
npm run test:e2e:pages # browser check of that copy, served under /legacy/
npm audit             # check runtime and development dependencies
```

## Validation status

On 2026-11-29 this version was checked locally on Node.js 26.13.0 and Node.js
24.22.3 (CI uses Node.js 24) with:

- `npm run build`: profile validation and source checks passed.
- `npm test`: all 120 tests passed.
- `npm audit --omit=dev`: 0 known runtime vulnerabilities.
- a migration smoke test (applied twice to a new database) and a JSON import
  smoke test passed; the imported profile remained unowned and unpublished.
- `npm run test:e2e` passed in Chromium three times in a row on Node.js 26 and
  once on Node.js 24, each on a new database. It covers:
  - editing with repeatable entries, then previewing (including the preview
    clearing after a later edit) and submitting;
  - a decision refused because the owner changed the profile meanwhile, then
    approval;
  - directory search and the public profile;
  - reviewing changes and sending them back with feedback;
  - the audit log;
  - data export, password change and account deletion.

  The test saves nine screenshots.
- `npm run test:e2e:pages`: the read-only GitHub Pages copy, including
  directory search, passed in Chromium.
- a manual check ran the application against a local SMTP test server that
  delivers nothing. The emailed reset link worked, and both decision emails
  arrived without the feedback. With a mail server that never answers,
  recovery still replied at once, and on `SIGTERM` the server gave up on the
  email after 30 seconds and exited cleanly.

These results do not verify delivery through a real email provider, production
TLS, persistent hosting, backups, monitoring or a real private removal contact.
Those remain unconfigured deployment responsibilities.

On 2026-12-27 this checkout was also verified on Node.js 24.22.1 with the latest
pinned dependencies:

- `npm audit` and `npm audit --omit=dev`: 0 known vulnerabilities.
- `npm run build`: passed.
- `npm test`: 122 passed, 0 failed or skipped.
- `npm run test:e2e` and `npm run test:e2e:pages`: both passed in Chromium.

## Production readiness checklist

- **Dependencies:** Direct dependencies are exactly pinned and `package-lock.json`
  supports reproducible installs. Dependabot checks npm packages and GitHub
  Actions weekly; CI runs a full `npm audit`.
- **CI and tests:** Pull requests run the build, unit tests and Chromium checks.
  There is no separate linter or coverage tool configured; source syntax checks,
  backend tests and browser lifecycle tests are used instead.
- **Secrets and security:** Runtime secrets are supplied through environment
  variables, not committed configuration. CI uses no pull-request secrets.
  Authentication, authorization, input validation, and dependency/code scanning
  are covered by application safeguards and CI; verify repository security
  alerts in GitHub since alert visibility depends on repository permissions.
- **Observability:** `/healthz` checks database readiness without disclosing
  internal errors. Structured log aggregation, metrics and error tracking are
  **N/A in this repository** because no hosting or monitoring provider is
  selected; configure them in the chosen deployment environment.
- **Environments and docs:** `.env.example`, this README, `CONTRIBUTING.md`,
  `SECURITY.md`, and `docs/DEPLOYMENT.md` document local and production setup.
  Separate staging infrastructure is **N/A** until a hosting provider and
  environment strategy are chosen.
- **Release process:** Locked installs are reproducible, but automated releases,
  changelog generation and published packages are **N/A** while this private
  application has no configured release target.
- **Reliability:** The app has graceful shutdown, rate limits and bounded email
  sends. Automatic email retries are **N/A** without a durable queue; retrying
  notifications can send duplicates. Load testing is **N/A** until a production
  host and representative workload are defined.

## Configuration

See `.env.example`.

- `SESSION_SECRET`: required, at least 32 characters; use a random secret.
- `DATABASE_PATH`: persistent SQLite path.
- `APP_BASE_URL`: public origin; HTTPS is required in production.
- `TRUST_PROXY=1`: only when one trusted reverse proxy terminates HTTPS.
- `PUBLIC_REMOVAL_URL`: optional `https://` contact form or `mailto:` link. If
  absent, the UI clearly says the private route is unconfigured.
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`,
  `SMTP_FROM`: configure all required SMTP fields together. They enable reset
  links and moderation decision emails.
- `DEV_RECOVERY_LOG`: local development only.

No email provider, hosting provider, contact address, or production deployment
is included or implied.

CI runs the same Playwright lifecycle and uploads `browser-screenshots` as a
workflow artifact on every run. The test requires `BROWSER_OWNER_EMAIL`,
`BROWSER_OWNER_PASSWORD`, `MODERATOR_EMAIL` and `MODERATOR_PASSWORD`; CI uses
non-secret, isolated test-only values.

## Data and moderation

Profile states are `draft`, `pending`, `approved`, and `rejected`. An approved
revision remains separate from later edits, so a pending or rejected edit never
leaks publicly. Owners can unpublish or delete their profiles, or delete their
account and every profile it owns. Public list, search, slug, and ID endpoints
query only `approved_revision_id`.

Profiles retain the original required fields (`slug`, `name`, `introduction`,
`story`, and `carryForward`) plus optional values, work, memories, image and
fictional label. The latest `main` additions are also supported: a longer
`autobiography`, general `links`, and consent-sensitive `family` relationships.
The shared schema validates their sizes, relationship vocabulary, related
profile slugs and URL schemes before any draft can be saved.

### Profile length limits

| Field | Maximum characters |
| --- | --- |
| `slug` | 60 |
| `name` | 80 |
| `introduction` | 280 |
| `story` | 8000 |
| `autobiography` | 20000 |
| `carryForward` | 1000 |
| each `values` line | 160 |
| `work[].title` | 120 |
| `work[].description` | 600 |
| `links[].label` | 80 |
| each `memories` entry | 1000 |
| `family[].name` | 80 |
| `family[].note` | 200 |
| `image.alt` | 300 |
| committed `image.src` path | 500 |
| each `admins` entry | 39 |
| each `allowedViewers` entry | 254 |
| any URL | 500 |

The example profiles in `profiles/` are explicitly fictional: River Okonkwo,
whose example fills in every section, and River's relatives Ada and Tobi, whose
pages link to each other and to River's. River's picture is a drawing kept in
`assets/images/examples/`. The examples are not inserted into the database
automatically. See [CONTRIBUTING.md](CONTRIBUTING.md)
for the provenance-aware import command and consent cautions.

## Documentation

- [Contributing](CONTRIBUTING.md)
- [Privacy, consent, deletion and removal](docs/PRIVACY.md)
- [Moderation](docs/MODERATION.md)
- [Security](SECURITY.md)
- [Backups and restore](docs/BACKUPS.md)
- [Deployment](docs/DEPLOYMENT.md)
- [Content rights](docs/CONTENT-LICENSE.md)

The MIT [LICENSE](LICENSE) covers repository code, not contributor stories,
photos or other profile content.
