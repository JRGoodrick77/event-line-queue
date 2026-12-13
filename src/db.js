import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS spots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  disp_name TEXT NOT NULL,
  size INTEGER NOT NULL,
  status TEXT NOT NULL,
  lst TEXT NOT NULL,
  ord REAL NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  skips INTEGER NOT NULL DEFAULT 0,
  not_here INTEGER NOT NULL DEFAULT 0,
  last_state TEXT NOT NULL DEFAULT 'none',
  alert_seq INTEGER NOT NULL DEFAULT 0,
  alert_kind TEXT,
  alert_text TEXT,
  headup_at INTEGER,
  on_the_way_at INTEGER,
  started_at INTEGER,
  ended_at INTEGER,
  created_at INTEGER NOT NULL,
  created_real INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS spots_status ON spots(status, lst, ord);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  spot_id INTEGER,
  text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS turnarounds (id INTEGER PRIMARY KEY AUTOINCREMENT, ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  created_real INTEGER NOT NULL
);
`;

export class Store {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'queue.db');
    this.db = new DatabaseSync(this.file);
    // WAL + synchronous=FULL: a power cut or restart never loses an acknowledged change.
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=3000;');
    this.db.exec(SCHEMA);
    this.stmts = new Map();
    this.depth = 0;
    this.cache = new Map();
    this.loadSettings();
  }

  prep(sql) {
    let s = this.stmts.get(sql);
    if (!s) { s = this.db.prepare(sql); this.stmts.set(sql, s); }
    return s;
  }
  q(sql, ...p) { return this.prep(sql).all(...p); }
  q1(sql, ...p) { return this.prep(sql).get(...p); }
  run(sql, ...p) { return this.prep(sql).run(...p); }

  loadSettings() {
    this.cache.clear();
    for (const r of this.q('SELECT k, v FROM settings')) this.cache.set(r.k, JSON.parse(r.v));
  }
  get(k, def = null) { return this.cache.has(k) ? this.cache.get(k) : def; }
  set(k, v) {
    if (v === null || v === undefined) {
      this.run('DELETE FROM settings WHERE k=?', k);
      this.cache.delete(k);
    } else {
      this.run('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, JSON.stringify(v));
      this.cache.set(k, v);
    }
  }
  meta(k) { const r = this.q1('SELECT v FROM meta WHERE k=?', k); return r ? r.v : null; }
  setMeta(k, v) { this.run('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v)); }

  /** All-or-nothing. Nested calls join the outer transaction. */
  tx(fn) {
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      this.loadSettings(); // cache may hold uncommitted values
      throw e;
    } finally {
      this.depth = 0;
    }
  }

  /** Physically remove deleted rows from the file (secure_delete + vacuum + truncate WAL). */
  scrub() {
    this.db.exec('VACUUM');
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }
  close() {
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
    this.db.close();
  }
}
