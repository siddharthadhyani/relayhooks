/**
 * SQLite access via Node's built-in `node:sqlite` driver.
 *
 * No native addon to compile, and the whole database is a single file, which
 * keeps local development and the Docker image simple. WAL mode plus a busy
 * timeout lets the HTTP server and the delivery worker share one connection
 * pool without lock errors.
 */
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync as SqliteDatabase } from 'node:sqlite';
import { MIGRATIONS } from './migrations.js';

// Loaded through `createRequire` rather than a static import: Vite's resolver
// predates the `node:sqlite` builtin and cannot bundle it, so static imports
// break the test runner.
const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => SqliteDatabase;
};

export type Database = SqliteDatabase;

export interface OpenDatabaseOptions {
  /** `:memory:` is used by tests. */
  path: string;
}

export function openDatabase({ path }: OpenDatabaseOptions): Database {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }

  const db = new DatabaseSync(path);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;
  `);

  migrate(db);
  return db;
}

export function migrate(db: Database): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((row) => Number((row as { version: number }).version)),
  );

  let count = 0;
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;

    db.exec('BEGIN');
    try {
      db.exec(migration.sql);
      db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
      ).run(migration.version, migration.name, new Date().toISOString());
      db.exec('COMMIT');
      count += 1;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return count;
}

export function currentSchemaVersion(db: Database): number {
  const row = db
    .prepare('SELECT MAX(version) AS version FROM schema_migrations')
    .get() as { version: number | null } | undefined;
  return row?.version ?? 0;
}
