# Privacy, consent, deletion and removal

## What is public

Only a moderator-approved profile revision is public. Public list, search,
direct ID and slug responses contain profile fields only. Authentication email,
password hashes, account IDs, sessions, drafts, reset tokens, moderation
feedback and audit records are not public API fields.

Approved profiles may include a public name, introduction, story, values, work
links, memories, image URL/description, carry-forward message and a fictional
label. Public identity is not independently verified.

A photo is public only while an approved profile shows it. Readers can print or
save a copy of a public profile, so unpublishing does not recall those copies.

## What is private

SQLite stores normalized authentication email, Argon2id password hash, session
records, private drafts, moderation feedback, consent timestamp, recovery token
hashes and a minimal action audit trail. Reset tokens expire after 30 minutes
and are single-use. Raw passwords and raw reset tokens are not stored.

It also stores uploaded photos, whether writing prompts are on, two-step sign-in
secrets and hashed recovery codes, the email address of a named legacy contact
with any handover request, and unresolved reports. Location and camera details
inside a photo file are removed on upload. What the picture itself shows is not.
Moderators can see photos in profiles submitted for review.

A report can include the reader's email address if they give one. Moderators see
it; the profile's owner does not. Reports are deleted once resolved.

Operators with database or backup access can access private data and must limit
that access. Do not submit sensitive evidence of consent, identity, death,
relationship or authority through public issues.

## Email

When SMTP is configured, the application sends a password reset link when one is
requested, a link to confirm an account's address, notices to an owner and their
legacy contact about being named and about handover requests, and a notice when a moderator approves the account's profile or asks
for changes, or unpublishes it after a report. A decision notice contains the profile's name and a link, never the
moderator's feedback or identity. The SMTP provider receives these messages
and addresses.

## Your copy of your data

Signed-in owners can download a JSON file from the Account page
(`GET /api/me/export`). It contains:

- the account email, role and creation date;
- every saved revision of each profile they own, with its draft and approved
  versions and consent time;
- the moderation decisions and feedback about those profiles;
- the audit events the account performed;
- photo details and addresses (not the image files), the writing prompt setting,
  and legacy contact details.

It does not identify which moderator made a decision, and it never includes
password hashes, two-step secrets, sessions or reset tokens.

Changing a password from the Account page requires the current password. It
signs out every other session and cancels unused reset links.

## Consent and review

Submitting requires an explicit publication-consent checkbox. A moderator must
approve that exact revision before it is public. Editing approved content
creates a separate draft; unapproved edits never replace the public revision.
The platform cannot determine whether a submitter is truthful or legally
authorized, so moderation remains necessary.

## Removal and deletion

Owners can unpublish immediately or delete their profile and revisions from the
live database. Deleting a profile also deletes its moderation decisions,
feedback and audit events. One audit event remains, recording that profile
number N was deleted and whether it was public at that moment. Photos referenced
by any saved version, including earlier versions, cannot be deleted individually.
Deleting a profile removes its photos unless another profile's saved versions
still reference them. Unused uploads can be deleted separately.

Owners can also delete their whole account from the Account page after
re-entering their password and confirming. This deletes, from the live
database:

- the account and its sessions, reset tokens and two-step sign-in settings;
- every photo it uploaded;
- its legacy contact, and any role as someone else's legacy contact;
- every profile it owns, published or not, with the revisions, decisions,
  feedback and audit events that belong to those profiles.

What remains in the audit log:

- one event saying that an account was deleted and how many profiles it owned,
  with no email address or account link;
- earlier events not about one of its profiles, such as password changes and
  earlier profile deletions, with their link to the account removed.

## Legacy contacts

An owner with a confirmed address can name one person by email. Confirmation
requires signing in to the account for that address and opening its email link;
do not confirm an account you did not create. That person accepts with their own
confirmed account. Later they can ask to take over, giving
a reason that the owner and moderators can read. The owner is emailed and has 30
days to decline. After that a moderator may approve or refuse with a note.

After handover the contact can unpublish or delete the owner's profiles. They
cannot read drafts, edit, or publish anything, so nothing the owner did not
consent to can become public. Every step is in the audit log. The owner can
remove the contact at any time.

## Other deletions

Moderator accounts cannot delete themselves, because their decisions must stay
attributable. An operator handles those under the applicable policy.

Every public profile on the full platform has a **Report this profile** form,
which needs no account. `PUBLIC_REMOVAL_URL` may also expose a public email link or contact form. No real
contact route is supplied by this repository. When it is not configured, the
site says so and points people to the repository's public issue guidance:
describe the request without posting sensitive evidence.

Deletion removes data from the live database, but not necessarily from retained
backups, browser/search caches, screenshots, exports, or third-party copies.
Backup retention is an operator policy; deleted records disappear only as old
backups expire. Profiles previously committed to the old public JSON archive
can remain in Git history, forks and clones even after the live application
deletes them. Never promise that publication is permanent or that all copies
can be erased.
