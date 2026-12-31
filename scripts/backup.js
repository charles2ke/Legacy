// Writes a verified copy of the live database, photos included. It is safe to
// run while the application is running.
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import sqlite3 from 'sqlite3';

function open(filename, mode) {
  return new Promise((resolve, reject) => {
    const database = new sqlite3.Database(filename, mode, (error) => (error ? reject(error) : resolve(database)));
  });
}
const all = (database, sql, params = []) =>
  new Promise((resolve, reject) => {
    database.all(sql, params, (error, rows) => (error ? reject(error) : resolve(rows)));
  });
const close = (database) =>
  new Promise((resolve, reject) => database.close((error) => (error ? reject(error) : resolve())));

/** Checks that a database file is intact and returns what it holds. */
export async function checkBackup(filename) {
  const database = await open(filename, sqlite3.OPEN_READONLY);
  try {
    const [{ integrity_check: integrity }] = await all(database, 'PRAGMA integrity_check');
    if (integrity !== 'ok') throw new Error(`Integrity check failed: ${integrity}`);
    if ((await all(database, 'PRAGMA foreign_key_check')).length) throw new Error('Foreign key check failed');
    const [counts] = await all(
      database,
      `SELECT (SELECT COUNT(*) FROM users) AS accounts, (SELECT COUNT(*) FROM profiles) AS profiles,
              (SELECT COUNT(*) FROM profiles WHERE approved_revision_id IS NOT NULL) AS published,
              (SELECT COUNT(*) FROM media) AS photos`,
    );
    return counts;
  } finally {
    await close(database);
  }
}

export async function backupDatabase(source, target) {
  if (await stat(target).catch(() => null)) throw new Error(`${target} already exists`);
  // The copy holds private data, so only this user may read it.
  const previousMask = process.umask(0o077);
  try {
    await mkdir(path.dirname(target), { recursive: true });
    const database = await open(source, sqlite3.OPEN_READWRITE);
    try {
      database.configure('busyTimeout', 5000);
      await all(database, 'VACUUM INTO ?', [target]);
    } finally {
      await close(database);
    }
  } finally {
    process.umask(previousMask);
  }
  return checkBackup(target);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const source = path.resolve(process.env.DATABASE_PATH || 'data/legacy.sqlite');
  const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
  const target = path.resolve(process.argv[2] || `backups/legacy-${stamp}.sqlite`);
  const counts = await backupDatabase(source, target);
  console.log(`Backup written and checked: ${target}`);
  console.log(Object.entries(counts).map(([name, count]) => `${name}: ${count}`).join(', '));
}
