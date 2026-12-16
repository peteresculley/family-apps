import { MIGRATIONS } from './schema.js';

// The Durable Object's SQLite storage behind the small part of the better-sqlite3 interface the apps use. It is
// synchronous, and nothing else runs between the statements of a synchronous function.

export type Row = Record<string, SqlStorageValue>;

class Statement {
  constructor(
    private db: DB,
    private sql: string,
  ) {}

  // Rows are typed by whoever asks for them, as with better-sqlite3.
  all(...params: unknown[]): unknown[] {
    return this.db.query(this.sql, params);
  }

  get(...params: unknown[]): unknown {
    return this.all(...params)[0];
  }

  /** changes: rows the statement itself changed (not those changed by ON DELETE rules). */
  run(...params: unknown[]): { changes: number; lastInsertRowid: number } {
    this.all(...params);
    const r = this.db.query('SELECT changes() AS changes, last_insert_rowid() AS id', [])[0];
    return { changes: Number(r.changes), lastInsertRowid: Number(r.id) };
  }
}

export class DB {
  constructor(private storage: DurableObjectStorage) {}

  query(sql: string, params: unknown[]): Row[] {
    return this.storage.sql.exec(sql, ...(params as SqlStorageValue[])).toArray();
  }

  prepare(sql: string) {
    return new Statement(this, sql);
  }

  exec(sql: string) {
    this.storage.sql.exec(sql);
  }

  /** Like better-sqlite3: returns a function that runs `fn` in a transaction, rolled back if it throws. Can be nested. */
  transaction<A extends unknown[], T>(fn: (...args: A) => T): (...args: A) => T {
    return (...args) => this.storage.transactionSync(() => fn(...args));
  }

  /** Small values kept next to the data (the schema version, the last daily clean-up). */
  getMeta(key: string): string | null {
    return (this.query('SELECT value FROM _meta WHERE key = ?', [key])[0]?.value as string) ?? null;
  }

  setMeta(key: string, value: string) {
    this.query('INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [key, value]);
  }
}

export function openDb(storage: DurableObjectStorage): DB {
  const db = new DB(storage);
  db.exec('CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (let v = Number(db.getMeta('schema_version') ?? 0); v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.setMeta('schema_version', String(v + 1));
    })();
  }
  return db;
}
