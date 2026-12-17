import type { Usage } from '@earendil-works/pi-ai';
import { DEFAULT_CLAIMS } from './config.ts';
import { readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { day, HOUR, Store } from './store.ts';
import { budget, extract, integrate, type Target } from './models.ts';
import { failureCode } from './failure.ts';
import { select, branch, sessionId, userText } from './extract.ts';
import { messageTime, lastActivity } from './time.ts';
import { QuotaStop } from './quota.ts';
import { run } from './workspace.ts';

export async function discover(store: Store, root: string, current: string, now: number) {
  if (!existsSync(root)) return;
  let floor = store.cutoff(10);
  const files: { path: string; id: string; version: number }[] = [];
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const folder = join(root, dir.name);
    for (const file of await readdir(folder, { withFileTypes: true })) {
      const id = /_([0-9a-f-]{36})\.jsonl$/i.exec(file.name)?.[1];
      if (!id || !file.isFile()) continue;
      const path = join(folder, file.name);
      try {
        const version = Math.floor((await stat(path)).mtimeMs);
        if (day(version) >= floor) files.push({ id, path, version });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
  }
  const bootstrap = floor === '0000-00-00';
  const candidates: typeof files = [];
  const aliases: typeof files = [];
  for (const file of files.sort((a, b) => b.version - a.version)) {
    if (day(file.version) < floor) break;
    if (!bootstrap && file.version > now - 6 * HOUR) continue;
    try {
      const actual = await sessionId(file.path);
      if (actual !== file.id) {
        aliases.push({ ...file });
        file.id = actual;
      }
    } catch (e) {
      // A malformed or unreadable file still needs a key for bounded retries.
      if (
        !(e instanceof SyntaxError) &&
        !['ENOENT', 'EACCES', 'EPERM', 'ELOOP'].includes((e as NodeJS.ErrnoException).code ?? '')
      )
        throw e;
      candidates.push(file);
      continue;
    }
    if (file.id === current) continue;
    candidates.push(file);
    if (bootstrap) {
      if (store.db.prepare('SELECT 1 FROM sessions WHERE id=? AND version=?').get(file.id, file.version))
        continue;
      let entries;
      try {
        entries = (await branch(file.path, file.id)).entries;
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
        // Run malformed inputs through the normal per-version failure path.
        continue;
      }
      const dates = new Set<number>();
      for (const e of entries)
        if (e.type === 'message' && e.message?.role === 'user' && userText(e)) {
          const ms = messageTime(e);
          if (ms !== null && ms <= now) dates.add(ms);
        }
      store.tx(() => {
        for (const ms of dates) store.active(ms);
      });
      floor = store.cutoff(10);
    }
  }
  store.tx(() => {
    // Only discard obsolete filename claims, never prior summaries or live leases.
    for (const alias of aliases)
      store.db
        .prepare(
          `DELETE FROM sessions WHERE id=? AND path=? AND version<=? AND expires<=?
        AND processed IS NULL AND NOT EXISTS (SELECT 1 FROM summaries WHERE id=sessions.id)`
        )
        .run(alias.id, alias.path, alias.version, now);
    for (const f of candidates)
      if (f.version <= now - 6 * HOUR && day(f.version) >= floor) store.observe(f.id, f.path, f.version);
  });
}
function tokenUsage(store: Store, stage: 'extraction' | 'consolidation', model: Target['model']) {
  let reported = false;
  let input = 0, output = 0, read = 0, write = 0, reasoning: number | null = null;
  return {
    add(usage: Usage) {
      reported = true;
      input += usage.input;
      output += usage.output;
      read += usage.cacheRead;
      write += usage.cacheWrite;
      if (usage.reasoning !== undefined) reasoning = (reasoning ?? 0) + usage.reasoning;
    },
    save() {
      if (!reported) return;
      store.db.prepare(
        'INSERT INTO token_usage(time,stage,provider,model,input,output,cache_read,cache_write,reasoning) VALUES(?,?,?,?,?,?,?,?,?)'
      ).run(Date.now(), stage, model.provider, model.id, input, output, read, write, reasoning);
    },
  };
}

export async function schedule(
  store: Store,
  root: string,
  current: string,
  targets: { extraction?: Target; consolidation?: Target; maxRolloutsPerStartup?: number },
  now: number
) {
  if (targets.extraction?.signal?.aborted || targets.consolidation?.signal?.aborted) return;
  store.prune();
  if (targets.extraction) {
    const usage = tokenUsage(store, 'extraction', targets.extraction.model);
    const t = { ...targets.extraction, onUsage: usage.add };
    const limit = targets.maxRolloutsPerStartup ?? DEFAULT_CLAIMS;
    await discover(store, root, current, now);
    const rows = store.db
      .prepare(
        `SELECT id,path FROM sessions WHERE id<>? AND processed IS NOT version AND attempts<3 AND expires<=? AND retry<=?
      AND date(coalesce(activity,version)/1000,'unixepoch','localtime')>=? AND max(version,coalesce(activity,version))<=? ORDER BY version DESC,id LIMIT ?`
      )
      .all(current, now, now, store.cutoff(10), now - 6 * HOUR, limit);
    if (t.signal?.aborted) return;
    if (rows.length && t.quota && !(await t.quota.check(t.model))) return;
    if (t.signal?.aborted) return;
    const jobs = store.tx(() =>
      rows.flatMap((row) => {
        const job = store.claim(String(row.id), Date.now(), limit);
        return job ? [{ job, path: String(row.path) }] : [];
      })
    );
    const queue = jobs.values();
    async function worker() {
      for (const { job, path } of queue) {
        const { id } = job;
        if (t.signal?.aborted || t.quota?.stopped) {
          store.db.prepare('UPDATE sessions SET owner=NULL,expires=0 WHERE owner=?').run(job.token);
          continue;
        }
        let stage = 'input';
        try {
          const source = await branch(path, id);
          if (Math.floor((await stat(path)).mtimeMs) !== job.version)
            throw Error('Session changed before extraction');
          const activity = lastActivity(source.entries) ?? source.createdAt ?? job.version;
          const eligible = source.entries.some(
            (e) => e.type === 'message' && e.message?.role === 'user' && userText(e)
          );
          if (!eligible || day(activity) < store.cutoff(10) || activity > now - 6 * HOUR) {
            store.db
              .prepare(
                'UPDATE sessions SET activity=?,processed=CASE WHEN ? THEN version ELSE processed END,owner=NULL,expires=0 WHERE owner=?'
              )
              .run(activity, Number(!eligible), job.token);
            continue;
          }
          const text = select(source.entries, budget(t));
          if (!store.startExtraction(job, activity, Date.now(), limit)) continue;
          stage = 'request';
          const value = await extract(t, text);
          stage = 'store';
          if (Math.floor((await stat(path)).mtimeMs) !== job.version)
            throw Error('Session changed during extraction');
          store.finish(job, value, Date.now(), source);
        } catch (e) {
          if (t.signal?.aborted || e instanceof QuotaStop)
            store.db.prepare('UPDATE sessions SET owner=NULL,expires=0 WHERE owner=?').run(job.token);
          else store.fail(job, Date.now(), failureCode(stage, e));
        }
      }
    }
    const results = await Promise.allSettled(Array.from({ length: Math.min(8, jobs.length) }, worker));
    usage.save();
    const failed = results.filter((result) => result.status === 'rejected');
    if (failed.length === 1) throw failed[0].reason;
    if (failed.length > 1) throw new AggregateError(failed.map((result) => result.reason), 'Extraction batch failed');
  }
  const t = targets.consolidation;
  if (t && !t.signal?.aborted && !t.quota?.stopped) {
    const usage = tokenUsage(store, 'consolidation', t.model);
    await run(store, Date.now(), (w) => integrate({ ...t, onUsage: usage.add }, w)).finally(usage.save);
  }
}
