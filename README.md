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
- **Photo upload.** Owners upload a JPEG, PNG or WebP photo (up to 5 MB, 50 per
  account) from the editor. The server re-encodes it, which removes embedded
  location and camera details. A photo is public only while an approved profile
  shows it.
- **Writing prompts.** Off until the owner turns them on. The editor then shows
  a new question each week and adds the answer to the draft form. Nothing is
  saved, submitted or published by answering, and prompts are not emailed.
- **Earlier versions.** Owners can view every saved version of a profile and
  load one back into the editor.
- **Printable keepsake.** Every public profile has a print layout with all its
  sections, its picture, and links written out as text. The reader saves it as a
  PDF from the browser's print dialog. A picture hosted on another site is
  described with its address instead of being loaded.
- **Moderator review.** Each queued profile shows what changed since its
  published version and lists every outside address it points to. Its preview
  loads outside images only on request. A decision applies only to the revision
  the moderator saw: if the owner saves a newer one in the meantime, the
  decision is refused and the moderator reloads. When SMTP is configured, the
  owner is emailed each decision with a link to the profile or their dashboard,
  but never the feedback, which they read after signing in.
- **Reports.** Readers can report a public profile. Moderators see reports in a
  queue and can unpublish the profile with an explanation to its owner.
- **Audit log.** Moderators can page through profile and account events on
  `audit.html`. Private drafts appear by number, without their address.
- **Account self-service.** On `account.html` owners can:
  - change their password, which signs out their other sessions and cancels
    unused reset links;
  - confirm their email address;
  - turn on two-step sign-in with an authenticator app and recovery codes;
  - name a legacy contact, who can ask to look after their profiles. After 30
    days without an objection and a moderator's approval, the contact can
    unpublish or delete the profiles. They can never read drafts or publish;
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
- SQLite stores accounts, sessions, drafts, approved revisions, photos, private
  feedback, reports, recovery tokens and a minimal audit trail.
- `express-session` uses an application SQLite store. Cookies are HTTP-only,
  SameSite=Lax, and Secure in production.
- Argon2id hashes passwords. `csrf-sync` protects state-changing API requests.
- `express-rate-limit` allows 300 API requests a minute per IP address, with
  stricter limits on sign-up, sign-in, recovery, two-step sign-in, legacy
  contact, report, password change, account deletion and export routes. Pages,
  scripts and photos have their own limit of 600 a minute.
- `sharp` decodes and re-encodes uploaded photos.
- `assets/js/profile-schema.js` remains the shared profile validator used by
  the browser-era JSON checks and the backend.
- Nodemailer sends password reset and email confirmation links, moderation
  decision emails and legacy contact notices only when SMTP is configured. Email is sent after the reply, so a slow mail server
  never delays a request, and a send is abandoned after 30 seconds.

The application accepts only photo uploads and does not fetch submitted URLs
server-side.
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
npm run test:e2e:enhancements # browser test of photos, prompts, keepsake, reports and accounts
npm run backup        # write a verified copy of the live database
npm run deploy:check  # check a running deployment and its mail server
npm run two-factor:reset -- owner@example.org # for an owner who lost their device
npm run build:pages   # build the read-only GitHub Pages copy into _site/
npm run test:e2e:pages # browser check of that copy, served under /legacy/
npm audit --omit=dev  # check runtime dependencies
```

## Validation status

On 2026-12-29 this version was checked locally on Node.js 24.22.1 with:

- `npm run build`: profile validation and source checks passed.
- `npm test`: all 142 tests passed.
- `npm run test:e2e`, `npm run test:e2e:enhancements` and
  `npm run test:e2e:pages` passed in Chromium.
- a deployment rehearsal on one machine, in production mode behind nginx with
  HTTPS from a throwaway certificate authority and an authenticated local mail
  server. The emailed reset link worked, the approval email arrived, and
  `npm run deploy:check` passed. A backup taken while the server was running was
  restored into a new instance, where sign-in, the public profile and its photo
  worked.

`npm audit --omit=dev` reports one high-severity entry: `tar` 7, used by
`sqlite3` and `node-gyp` when the native module is installed. No fixed 7.x
release exists, and forcing `tar` 8 breaks building `sqlite3` from source. The
running application does not use it, but the audit step in CI fails until
`sqlite3` updates.

These results do not verify delivery through a real email provider, a publicly
trusted certificate, persistent hosting, monitoring or a real private removal
contact. Those remain unconfigured deployment responsibilities. Follow the
checklist in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#go-live-checklist).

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
  links, email confirmation, decision emails and legacy contacts.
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
