-- New tables only: this file runs on every start, after 001_initial.sql, and
-- must leave existing databases and rows untouched.

CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER PRIMARY KEY,
  prompts_enabled INTEGER NOT NULL DEFAULT 0 CHECK (prompts_enabled IN (0, 1)),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Uploaded photos live in the database: never under the web root, included in
-- every backup, and removed together with the account that owns them.
CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY,
  owner_user_id INTEGER NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS email_verifications (
  user_id INTEGER PRIMARY KEY,
  token_hash TEXT UNIQUE,
  expires_at TEXT,
  verified_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS two_factor (
  user_id INTEGER PRIMARY KEY,
  secret TEXT NOT NULL,
  enabled_at TEXT,
  last_step INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  window_started INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS recovery_codes (
  user_id INTEGER NOT NULL,
  code_hash TEXT NOT NULL,
  PRIMARY KEY (user_id, code_hash),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- AUTOINCREMENT, unlike the older tables, so that a number in the audit log
-- never comes to mean a different report or legacy contact.
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id INTEGER NOT NULL,
  revision_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  details TEXT NOT NULL,
  reporter_email TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS legacy_contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER NOT NULL UNIQUE,
  contact_email TEXT NOT NULL,
  contact_user_id INTEGER,
  status TEXT NOT NULL DEFAULT 'invited'
    CHECK (status IN ('invited', 'accepted', 'requested', 'handed_over')),
  request_reason TEXT,
  requested_at TEXT,
  handed_over_at TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (contact_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS media_owner_idx ON media(owner_user_id);
CREATE INDEX IF NOT EXISTS reports_profile_idx ON reports(profile_id);
CREATE INDEX IF NOT EXISTS legacy_contacts_email_idx ON legacy_contacts(contact_email);

-- A profile's numeric primary key may be reused after deletion. Keep a
-- separately allocated identity for destructive legacy-contact actions.
CREATE TABLE IF NOT EXISTS profile_identity_tokens (
  identity INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id INTEGER NOT NULL UNIQUE,
  FOREIGN KEY (profile_id) REFERENCES profiles(id) ON DELETE CASCADE
);

INSERT INTO profile_identity_tokens (profile_id)
SELECT p.id FROM profiles p
LEFT JOIN profile_identity_tokens i ON i.profile_id = p.id
WHERE i.profile_id IS NULL ORDER BY p.id;

CREATE TRIGGER IF NOT EXISTS profile_identity_tokens_after_insert
AFTER INSERT ON profiles
BEGIN
  INSERT INTO profile_identity_tokens (profile_id) VALUES (NEW.id);
END;

-- An owner-notice delivery is retained independently of the HTTP request so
-- failed sends can be retried and handover timing starts at actual notice.
CREATE TABLE IF NOT EXISTS legacy_contact_notices (
  contact_id INTEGER PRIMARY KEY,
  requested_at TEXT NOT NULL,
  owner_email TEXT NOT NULL,
  contact_email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'failed', 'sent', 'manual')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT,
  sent_at TEXT,
  manual_at TEXT,
  manual_note TEXT,
  last_error TEXT,
  FOREIGN KEY (contact_id) REFERENCES legacy_contacts(id) ON DELETE CASCADE
);

INSERT OR IGNORE INTO legacy_contact_notices
  (contact_id, requested_at, owner_email, contact_email, status)
SELECT l.id, l.requested_at, o.email, l.contact_email, 'pending'
  FROM legacy_contacts l JOIN users o ON o.id = l.owner_user_id
 WHERE l.status = 'requested' AND l.requested_at IS NOT NULL;
