import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { redact } from './extract.ts';
import { failureCode } from './failure.ts';
import { QuotaStop } from './quota.ts';
import { parseFrontmatter } from '@earendil-works/pi-coding-agent';
import { Store, HOUR, type Snapshot, type Row } from './store.ts';

export function describe(id: string, text: string) {
  const { frontmatter: f, body } = parseFrontmatter<{ name: string; description: string }>(text);
  if (
    !body.trim() ||
    f.name !== id ||
    typeof f.description !== 'string' ||
    !f.description.trim() ||
    /[\r\n]/.test(f.description)
  )
    throw Error('Invalid topic metadata');
  return `${id}: ${f.description}`;
}
export type Work = {
  inputs: string[];
  startedAt: number;
  directory: string;
  review: string[];
  diff: string;
  read: (id: string) => string;
  write: (id: string, text: string | null) => void;
};

function git(cwd: string, ...args: string[]) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  return execFileSync(
    'git',
    [
      '-c',
      // Git for Windows understands /dev/null, not Node's Windows device path.
      'core.hooksPath=/dev/null',
      '-c',
      'core.autocrlf=false',
      '-c',
      'user.name=pi-memory',
      '-c',
      'user.email=local@invalid',
      ...args,
    ],
    {
      cwd,
      windowsHide: true,
      env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
}
export function renderDiff(status: string, body: string) {
  const labels: Record<string, string> = { A: 'added', M: 'modified', D: 'deleted' };
  const manifest = status
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [kind, path] = line.split('\t');
      if (!labels[kind]) throw Error('Unexpected workspace status');
      return '- ' + labels[kind] + ' ' + path;
    });
  const limit = 4 * 1024 * 1024;
  if (Buffer.byteLength(body) > limit) {
    // Streaming decoding holds back an incomplete trailing UTF-8 sequence.
    body =
      new TextDecoder().decode(Buffer.from(body).subarray(0, limit), { stream: true }) +
      '\n[workspace diff truncated at ' +
      limit +
      ' bytes]\n';
  }
  return '## Status\n\n' + manifest.join('\n') + '\n\n## Diff\n\n' + body;
}
function intact(dir: string) {
  if (!existsSync(dir)) return false;
  if (lstatSync(dir).isSymbolicLink()) throw Error('Symbolic baseline');
  if (!existsSync(join(dir, '.git', 'HEAD'))) return false;
  if (lstatSync(join(dir, '.git')).isSymbolicLink()) throw Error('Symbolic repository');
  try {
    git(dir, 'rev-parse', '--verify', 'HEAD^{commit}');
    git(dir, 'fsck', '--connectivity-only', '--no-reflogs');
    return git(dir, 'status', '--porcelain') === '';
  } catch (e) {
    if (e instanceof Error && 'status' in e && typeof e.status === 'number' && e.status > 0) return false;
    throw e;
  }
}
function candidate(base: Snapshot, rows: Row[], limit: number) {
  const available = rows.filter((r) => r.strikes < 3);
  const changes = available
    .filter((r) => r.done !== r.version)
    .sort((a, b) => a.wait - b.wait || a.id.localeCompare(b.id))
    .slice(0, limit);
  const selected = new Map(changes.map((r) => [r.id, r]));
  const inputs: Record<string, number> = Object.create(null);
  for (const r of changes) inputs[r.id] = r.version;
  let count = changes.length;
  // Keep deferred versions ahead of unchanged filler.
  for (const row of rows) {
    if (count === 256) break;
    if (row.done !== row.version && !selected.has(row.id) && Object.hasOwn(base.inputs, row.id)) {
      inputs[row.id] = base.inputs[row.id];
      count++;
    }
  }
  for (const row of available) {
    if (count === 256) break;
    if (row.done === row.version) {
      selected.set(row.id, row);
      inputs[row.id] = row.version;
      count++;
    }
  }
  return { changes, selected, inputs };
}
export function renderSummary(row: Row) {
  return (
    'Session: ' +
    row.id +
    '\n' +
    (row.timing ?? 'Session created: unknown\nLast conversation activity: unknown') +
    '\nSource file modified (UTC, not event time): ' +
    new Date(row.version).toISOString() +
    '\n\n' +
    row.summary
  );
}
function file(id: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error('Invalid session id');
  return `rollout_summaries/${id}.md`;
}
export async function run(store: Store, now: number, agent: (w: Work) => Promise<void>) {
  const job = store.begin(now);
  if (!job) return;
  const start = Date.now(),
    clock = () => now + Date.now() - start;
  const { base, token, notes, batch } = job;
  const { db, root } = store;
  const { inputs, changes, selected } = candidate(
    base,
    store.searchable(60),
    batch === 0 && !notes.length ? 256 : batch
  );
  let cwd: string | undefined;
  try {
    const repo = join(root, 'workspace');
    mkdirSync(repo, { recursive: true });
    if (lstatSync(repo).isSymbolicLink()) throw Error('Symbolic workspace');
    if (base.commit && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(base.commit))
      throw Error('Invalid baseline id');
    const baseline = base.commit ? join(repo, base.commit) : undefined;
    for (const name of readdirSync(repo)) {
      if (
        name === base.commit ||
        !/^(?:draft-[a-zA-Z0-9]{6}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.test(name)
      )
        continue;
      if (!db.prepare('SELECT 1 FROM publication WHERE owner=? AND expires>?').get(token, clock()))
        throw Error('Expired ownership');
      rmSync(join(repo, name), { recursive: true, force: true });
    }
    const unchanged =
      !base.review?.length &&
      !changes.length &&
      !notes.length &&
      Object.keys(base.inputs).length === Object.keys(inputs).length &&
      Object.keys(inputs).every((id) => inputs[id] === base.inputs[id]);
    const usable =
      baseline &&
      intact(baseline) &&
      existsSync(join(baseline, 'memory_summary.md')) &&
      readFileSync(join(baseline, 'memory_summary.md'), 'utf8') === base.core &&
      Object.entries(base.topics).every(
        ([id, body]) =>
          existsSync(join(baseline, 'topics', id + '.md')) &&
          readFileSync(join(baseline, 'topics', id + '.md'), 'utf8') === body
      ) &&
      Object.keys(base.inputs).every((id) => existsSync(join(baseline, file(id))));
    if (unchanged && (!baseline || usable)) {
      db.prepare('UPDATE publication SET expires=0,owner=NULL WHERE owner=?').run(token);
      return;
    }
    cwd = mkdtempSync(join(repo, 'draft-'));
    const dir = cwd;
    git(dir, 'init', '-q');
    if (usable) {
      git(dir, 'fetch', '-q', '--depth=1', baseline, 'HEAD');
      if (/^120000 /m.test(git(dir, 'ls-tree', '-r', 'FETCH_HEAD'))) throw Error('Symbolic material');
      git(dir, 'checkout', '-q', '--detach', 'FETCH_HEAD');
    } else if (baseline) {
      mkdirSync(join(dir, 'rollout_summaries'));
      for (const [id, version] of Object.entries(base.inputs)) {
        const row = selected.get(id);
        if (row?.version === version) writeFileSync(join(dir, file(id)), renderSummary(row));
        else if (Object.hasOwn(inputs, id) && !row) delete inputs[id];
      }
      git(dir, 'add', '-A');
      git(
        dir,
        'update-ref',
        'HEAD',
        git(dir, 'commit-tree', git(dir, 'write-tree').trim(), '-m', 'Restored inputs').trim()
      );
    }
    mkdirSync(join(dir, 'rollout_summaries'), { recursive: true });
    for (const id of Object.keys(base.inputs))
      if (!Object.hasOwn(inputs, id)) rmSync(join(dir, file(id)), { force: true });
    for (const row of selected.values()) writeFileSync(join(dir, file(row.id)), renderSummary(row));
    git(dir, 'add', '-A');
    const args = ['diff', '--cached', '--no-renames'];
    const diff = renderDiff(git(dir, ...args, '--name-status'), git(dir, ...args));
    const next: Snapshot = { core: base.core, topics: { ...base.topics }, inputs, commit: token };
    const read = (id: string) => {
      if (id === 'diff') return diff;
      if (id === 'notes') return JSON.stringify(notes);
      if (id === 'core') return next.core;
      if (id === 'topics')
        return Object.entries(next.topics)
          .map(([k, v]) => describe(k, v))
          .join('\n');
      if (id.startsWith('summary:')) {
        const row = selected.get(id.slice(8));
        if (row) return renderSummary(row);
      } else if (Object.hasOwn(next.topics, id)) return next.topics[id];
      throw Error('Unknown material');
    };
    if (!unchanged)
      await agent({
        directory: dir,
        review: base.review ?? [],
        inputs: changes.map((r) => r.id),
        startedAt: now,
        diff,
        read,
        write(id, text) {
          if (text && redact(text) !== text) throw Error('Do not store credentials');
          if (id === 'core') {
            if (!text || Buffer.byteLength(text) > 10000) throw Error('Invalid core size');
            next.core = text;
            return;
          }
          if (
            !/^[\p{L}\p{N}_-]{1,64}$/u.test(id) ||
            ['topics', 'notes', 'diff', '__proto__', 'constructor'].includes(id)
          )
            throw Error('Invalid topic name');
          if (text === null) {
            delete next.topics[id];
            return;
          }
          if (Buffer.byteLength(text) > 20000) throw Error('Topic exceeds limit');
          describe(id, text);
          next.topics[id] = text;
        },
      });
    const review = Object.keys(next.topics).filter(
      (k) =>
        Buffer.byteLength(next.topics[k]) >= 15000 &&
        next.topics[k] !== base.topics[k] &&
        !base.review?.includes(k)
    );
    if (
      Buffer.byteLength(read('topics') + '\n') >= 6000 &&
      !base.review?.includes('topics') &&
      Object.entries(next.topics).some(([k, v]) => v !== base.topics[k])
    )
      review.unshift('topics');
    if (review.length) next.review = review;
    if (!next.core.trim()) throw Error('Missing core');
    writeFileSync(join(dir, 'memory_summary.md'), next.core);
    rmSync(join(dir, 'topics'), { recursive: true, force: true });
    mkdirSync(join(dir, 'topics'));
    for (const [k, v] of Object.entries(next.topics)) writeFileSync(join(dir, 'topics', k + '.md'), v);
    // Omit loose Git objects containing previous versions.
    rmSync(join(dir, '.git'), { recursive: true });
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    const tree = git(dir, 'write-tree').trim();
    const commit = git(dir, 'commit-tree', tree, '-m', 'Memory baseline').trim();
    git(dir, 'update-ref', 'HEAD', commit);
    renameSync(dir, join(repo, token));
    cwd = join(repo, token);
    store.tx(() => {
      if (store.current().commit !== base.commit) throw Error('Stale baseline');
      const stillCurrent = db.prepare('SELECT 1 FROM summaries WHERE id=? AND version=?');
      for (const r of selected.values())
        if (!stillCurrent.get(r.id, r.version)) throw Error('Stale material');
      for (const r of changes) {
        if (
          !db
            .prepare('UPDATE summaries SET done=version,strikes=0 WHERE id=? AND version=?')
            .run(r.id, r.version).changes
        )
          throw Error('Stale material');
      }
      for (const note of notes) db.prepare("UPDATE notes SET applied=1,body='' WHERE id=?").run(note.id);
      const t = clock();
      if (
        !db
          .prepare(
            `UPDATE publication SET snapshot=?,success=?,batch=NULL,retry=0,error=NULL,owner=NULL,expires=0 WHERE owner=? AND expires>?`
          )
          .run(JSON.stringify(next), t, token, t).changes
      )
        throw Error('Expired ownership');
    });
    cwd = undefined;
    if (base.commit) rmSync(join(repo, base.commit), { recursive: true, force: true });
  } catch (e) {
    const skipped = e instanceof QuotaStop || (e instanceof DOMException && e.name === 'AbortError');
    const timeout = e instanceof DOMException && e.name === 'TimeoutError';
    store.tx(() => {
      const n = db
        .prepare('UPDATE publication SET owner=NULL,expires=0,error=?,retry=?,batch=? WHERE owner=?')
        .run(
          failureCode('consolidation', e),
          skipped ? 0 : clock() + HOUR,
          timeout && notes.length
            ? 0
            : timeout && changes.length
            ? Math.max(1, Math.floor(changes.length / 2))
            : batch,
          token
        );
      if (n.changes && !skipped && changes.length === 1 && !notes.length && !base.review?.length) {
        const r = changes[0];
        db.prepare(
          'UPDATE summaries SET strikes=' + (timeout ? 'strikes+1' : '0') + ' WHERE id=? AND version=?'
        ).run(r.id, r.version);
      }
    });
    throw e;
  } finally {
    if (cwd) rmSync(cwd, { recursive: true, force: true });
  }
}
