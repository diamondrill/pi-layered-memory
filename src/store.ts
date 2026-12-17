import { DEFAULT_CLAIMS } from './config.ts';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { redact } from './extract.ts';
import { summaryTimes, type SessionSource } from './time.ts';

export const HOUR = 3600000;
export function day(ms: number) {
  const d = new Date(ms);
  return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
export type Summary = { summary: string; slug: string };
export type Row = Summary & {
  id: string;
  version: number;
  done: number | null;
  timing: string | null;
  path: string;
  wait: number;
};
export type Job = { id: string; version: number; token: string };
export type Snapshot = {
  commit: string;
  core: string;
  topics: Record<string, string>;
  inputs: Record<string, number>;
};
export type Note = { id: number; body: string; action: 'remember' | 'correct' | 'forget' | null };

export class Store {
  root: string;
  db: DatabaseSync;
  constructor(root: string) {
    this.root = root;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(root, 'state.sqlite'));
    this.db.exec('PRAGMA busy_timeout=3000');
    // Two connections upgrading an empty database to WAL can get SQLITE_BUSY
    // without invoking the busy handler. Only retry this startup transition.
    const deadline = Date.now() + 3000;
    for (;;) {
      try {
        this.db.exec('PRAGMA journal_mode=WAL');
        break;
      } catch (e) {
        if (!(e instanceof Error && 'errcode' in e && e.errcode === 5) || Date.now() >= deadline) {
          this.db.close();
          throw e;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS token_usage(time INTEGER,stage TEXT,provider TEXT,model TEXT,
        input INTEGER,output INTEGER,cache_read INTEGER,cache_write INTEGER,reasoning INTEGER);
      CREATE TABLE IF NOT EXISTS limits(provider TEXT PRIMARY KEY,until INTEGER);
      CREATE TABLE IF NOT EXISTS days(d TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,path TEXT,version INTEGER,processed INTEGER,
        owner TEXT,expires INTEGER DEFAULT 0,attempts INTEGER DEFAULT 0,retry INTEGER DEFAULT 0,error TEXT);
      CREATE TABLE IF NOT EXISTS summaries(id TEXT PRIMARY KEY,version INTEGER,summary TEXT,slug TEXT,
        wait INTEGER,done INTEGER);
      CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY,source TEXT UNIQUE,body TEXT,applied INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS publication(id INTEGER PRIMARY KEY,snapshot TEXT,owner TEXT,expires INTEGER DEFAULT 0,
        success INTEGER,retry INTEGER DEFAULT 0,error TEXT,triggered INTEGER DEFAULT 0);
      INSERT OR IGNORE INTO publication(id) VALUES(1);`);
    this.tx(() => {
      for (const table of ['sessions', 'summaries']) {
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='activity'").get(table))
          this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN activity INTEGER');
      }
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('notes') WHERE name='action'").get())
        this.db.exec('ALTER TABLE notes ADD COLUMN action TEXT');
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('summaries') WHERE name='timing'").get()) {
        this.db.exec('ALTER TABLE summaries ADD COLUMN timing TEXT');
      }
    });
  }
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const v = fn();
      this.db.exec('COMMIT');
      return v;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  active(now: number) {
    this.db.prepare('INSERT OR IGNORE INTO days VALUES(?)').run(day(now));
  }
  cutoff(n: number) {
    return String(
      this.db.prepare('SELECT d FROM days ORDER BY d DESC LIMIT 1 OFFSET ?').get(n - 1)?.d ?? '0000-00-00'
    );
  }
  observe(id: string, path: string, version: number) {
    this.db
      .prepare(
        `INSERT INTO sessions(id,path,version) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
      version=excluded.version,path=excluded.path,owner=NULL,expires=0,activity=NULL,attempts=0,retry=0,error=NULL WHERE excluded.version>sessions.version`
      )
      .run(id, path, version);
  }
  claim(id: string, now: number, limit = DEFAULT_CLAIMS): Job | undefined {
    const token = randomUUID();
    const row = this.db
      .prepare(
        `UPDATE sessions SET owner=?,expires=? WHERE id=? AND processed IS NOT version
      AND version<=? AND expires<=? AND attempts<3 AND retry<=? AND (SELECT count(*) FROM sessions WHERE expires>?)<? RETURNING version`
      )
      .get(token, now + HOUR, id, now - 6 * HOUR, now, now, now, limit);
    if (row) return { id, token, version: Number(row.version) };
  }
  startExtraction(job: Job, activity: number, now: number, limit = DEFAULT_CLAIMS) {
    // Expired queued claims may resume only if no successor took over and a slot is free.
    return !!this.db
      .prepare(
        `UPDATE sessions SET activity=?,expires=? WHERE id=? AND version=? AND owner=?
       AND (expires>? OR (SELECT count(*) FROM sessions WHERE expires>?)<?)`
      )
      .run(activity, now + HOUR, job.id, job.version, job.token, now, now, limit).changes;
  }
  finish(job: Job, value: Summary | null, now: number, source?: SessionSource) {
    const timing = source && value ? summaryTimes(source, value.summary) : null;
    this.tx(() => {
      const n = this.db
        .prepare(
          `UPDATE sessions SET processed=version,owner=NULL,expires=0,error=NULL WHERE id=? AND version=? AND owner=?`
        )
        .run(job.id, job.version, job.token);
      if (!n.changes) throw Error('Stale extraction');
      if (value) {
        this.db
          .prepare(
            'INSERT OR REPLACE INTO summaries(id,version,summary,slug,wait,timing,activity) SELECT ?,?,?,?,?,?,activity FROM sessions WHERE id=?'
          )
          .run(job.id, job.version, value.summary, value.slug, now, timing, job.id);
        this.db.prepare('UPDATE publication SET retry=0 WHERE id=1 AND owner IS NULL AND retry>0').run();
      } else this.db.prepare('DELETE FROM summaries WHERE id=?').run(job.id);
    });
  }
  fail(job: Job, now: number, error: string) {
    this.db
      .prepare(
        `UPDATE sessions SET owner=NULL,expires=0,retry=?,attempts=attempts+1,error=? WHERE id=? AND version=? AND owner=?`
      )
      .run(now + HOUR, error, job.id, job.version, job.token);
  }
  searchable(days: number) {
    return this.db
      .prepare(
        `SELECT s.*,p.path FROM summaries s JOIN sessions p USING(id)
      WHERE date(coalesce(s.activity,s.version)/1000,'unixepoch','localtime')>=? ORDER BY s.version DESC,s.id`
      )
      .all(this.cutoff(days)) as Row[];
  }
  prune() {
    this.db
      .prepare(`DELETE FROM summaries WHERE date(coalesce(activity,version)/1000,'unixepoch','localtime')<?`)
      .run(this.cutoff(60));
  }
  current(): Snapshot {
    const s = this.db.prepare('SELECT snapshot FROM publication WHERE id=1').get()!.snapshot;
    return s ? JSON.parse(String(s)) : { core: '', commit: '', topics: {}, inputs: {} };
  }
  pending() {
    return this.db.prepare('SELECT id,body,action FROM notes WHERE applied=0 ORDER BY id').all() as Note[];
  }
  note(source: string, body: string, action: Note['action'] = null) {
    if (redact(body) !== body) throw Error('Do not store credentials');
    if (!body.trim() || Buffer.byteLength(body) > 1000)
      throw Error('Provide a nonempty concise note of at most 1,000 UTF-8 bytes');
    this.db
      .prepare('INSERT OR IGNORE INTO notes(source,body,action) VALUES(?,?,?)')
      .run(source, body, action);
  }
  begin(now: number) {
    return this.tx(() => {
      const row = this.db.prepare('SELECT * FROM publication WHERE id=1').get()!;
      const notes = this.pending(),
        last = notes.at(-1)?.id ?? 0;
      const urgent =
        last > 0 &&
        (last > Number(row.triggered) || row.error !== null) &&
        notes.reduce((n, x) => n + Buffer.byteLength(x.body), 0) >= 4000;
      if (
        Number(row.expires) > now ||
        Number(row.retry) > now ||
        (!urgent && row.success != null && Number(row.success) + 6 * HOUR > now)
      )
        return;
      const token = randomUUID();
      this.db
        .prepare('UPDATE publication SET owner=?,expires=?,triggered=? WHERE id=1')
        .run(token, now + HOUR, urgent ? last : row.triggered);
      return { token, notes, base: this.current() };
    });
  }
}
