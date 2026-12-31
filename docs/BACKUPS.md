# Database backups and restore

The SQLite database contains public profiles, private account data, every
uploaded photo and two-step sign-in secrets. Backups therefore require
encryption, access control, retention limits and secure deletion. Do not commit
database files to Git.

## Backup

```bash
DATABASE_PATH=/var/lib/legacy/legacy.sqlite npm run backup -- /var/backups/legacy/legacy-$(date +%F).sqlite
```

This is safe while the application is running. It writes a consistent copy that
only the current user can read, checks its integrity, and prints how many
accounts, profiles and photos it holds. It fails if the target already exists.
Without a path it writes to `backups/`.

Copy the backup to an encrypted location on another machine. Record a retention
period appropriate to applicable law and operational needs. The application does
not schedule backups or enforce retention. A backup on the same disk does not
protect against losing that disk.

## Restore drill

Run this after setting up backups and again regularly. Use a separate machine or
port, and leave the SMTP settings out so that no real email is sent.

1. Copy a backup to a new path, for example `/tmp/restore.sqlite`.
2. Run `DATABASE_PATH=/tmp/restore.sqlite npm run migrate`.
3. Start the application with that `DATABASE_PATH`.
4. Check that you can sign in, that a published profile and its photo appear,
   and that an unpublished profile does not.
5. Note the date and how long it took, then delete the copy.

For a real restore, stop the application, keep the current database as a
rollback copy (including any `-wal` and `-shm` files beside it), and point
`DATABASE_PATH` at the restored copy. Never leave old `-wal` or `-shm` files next
to a restored database. Reports, takedowns and deletions made after the backup
are lost, so repeat any takedown or account deletion you know of.

Deleted live records can remain in backups until those backups expire. The old
static archive may also remain in Git history, forks and clones. Backups improve
recoverability; they do not guarantee permanence.
