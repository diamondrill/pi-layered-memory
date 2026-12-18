import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store, day, HOUR } from '../src/store.ts';
import { branch, select, decode } from '../src/extract.ts';
import { run } from '../src/workspace.ts';
import { discover } from '../src/schedule.ts';
import { sections, recall } from '../src/recall.ts';

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-'));
  const a = new Store(root),
    b = new Store(root);
  t.after(() => {
    a.db.close();
    b.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const now = new Date(2026, 10, 10, 15).getTime();
  a.active(now);
  function seed(id: string, time = now - 7 * HOUR) {
    a.observe(id, join(root, id + '.jsonl'), time);
  }
  function ready(id: string) {
    seed(id);
    const j = a.claim(id, now)!;
    a.finish(j, { summary: 'experience ' + id, slug: id }, now);
  }
  return { root, a, b, now, seed, ready };
}

test('initial discovery uses user dates, not all old files, skips nested sessions', async (t) => {
  const { root, a, now } = fixture(t);
  const dir = join(root, 'sessions', 'project');
  mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= 12; i++) {
    const id = '10111111-1111-1111-1111-' + String(i).padStart(12, '0');
    const path = join(dir, 'sample_' + id + '.jsonl');
    const time = now - 24 * HOUR * i;
    writeFileSync(
      path,
      JSON.stringify({ type: 'session', id }) +
        '\n' +
        JSON.stringify({
          type: 'message',
          id: 'u',
          parentId: null,
          timestamp: new Date(time).toISOString(),
          message: { role: 'user', content: 'text' },
        }) +
        '\n'
    );
    utimesSync(path, time / 1000, time / 1000);
  }
  await discover(a, join(root, 'sessions'), 'active', now);
  assert.equal(a.cutoff(10), day(now - 9 * 24 * HOUR));
  assert.equal(a.db.prepare('SELECT count(*) n FROM sessions').get()!.n, 9);
});

test('a separate process exits mid-claim: no duplicate work before lease expiry', (t) => {
  const { root, a, now, seed } = fixture(t);
  seed('worker');
  const worker = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `
    import {Store} from './src/store.ts'
    const db=new Store(process.argv[1])
    process.exit(db.claim('worker',Number(process.argv[2])) ? 0 : 1)
  `,
      root,
      String(now),
    ],
    { encoding: 'utf8' }
  );
  assert.equal(worker.status, 0, worker.stderr);
  assert.equal(a.claim('worker', now + HOUR - 1), undefined);
  assert.ok(a.claim('worker', now + HOUR));
});

test('multiple instances, claims, stale workers, empty success and retry exhaustion', (t) => {
  const { a, b, now, seed } = fixture(t);
  for (const i of ['a', 'b', 'c']) seed(i);
  const j = a.claim('a', now)!;
  assert.ok(j);
  assert.equal(b.claim('a', now), undefined);
  const k = b.claim('b', now)!;
  assert.equal(a.claim('c', now), undefined);
  a.finish(k, null, now);
  assert.equal(a.claim('b', now), undefined);
  for (let i = 1; i <= 3; i++) {
    const job = b.claim('a', now + i * HOUR)!;
    assert.ok(job);
    b.fail(job, now + i * HOUR, 'error');
    assert.equal(a.claim('a', now + i * HOUR + 1), undefined);
  }
  assert.equal(a.claim('a', now + 5 * HOUR), undefined);
  assert.throws(() => a.finish(j, null, now + 5 * HOUR));
  seed('a', now);
  assert.ok(b.claim('a', now + 6 * HOUR));
});

test('new observations isolate old failures and empty results from the next version', (t) => {
  const { a, b, now, seed } = fixture(t);
  for (const id of ['failed', 'empty']) {
    seed(id);
    const job = a.claim(id, now)!;
    b.observe(id, id, now);
    if (id === 'failed') a.fail(job, now, 'request:network');
    else a.finish(job, null, now);
    const row = b.db.prepare('SELECT processed,attempts,retry,owner FROM sessions WHERE id=?').get(id)!;
    assert.deepEqual({ ...row }, { processed: id === 'failed' ? null : job.version, attempts: 0, retry: 0, owner: null });
    assert.ok(b.claim(id, now + 6 * HOUR));
  }
});

test('queued jobs refresh once and a successor invalidates late results', (t) => {
  const { a, b, now, seed } = fixture(t);
  for (const id of ['a', 'b', 'c']) seed(id);
  const job = a.claim('a', now)!;
  assert.ok(a.startExtraction(job, now - 7 * HOUR, now + HOUR / 2));
  assert.equal(b.claim('a', now + HOUR), undefined);
  a.finish(job, { summary: 'late', slug: 'a' }, now + 2 * HOUR);
  const old = a.claim('b', now)!;
  const successor = b.claim('b', now + HOUR)!;
  assert.equal(a.startExtraction(old, now - 7 * HOUR, now + HOUR), false);
  assert.throws(() => a.finish(old, null, now + HOUR), /Stale/);
  b.finish(successor, null, now + 3 * HOUR);
  const queued = a.claim('c', now)!;
  assert.ok(a.startExtraction(queued, now - 7 * HOUR, now + 2 * HOUR));
  assert.equal(b.claim('c', now + 2 * HOUR), undefined);
});

test('activity stops aging during a long holiday; never age a new install from wall time', (t) => {
  const { a, now, ready } = fixture(t);
  ready('a');
  a.active(now + 70 * 24 * HOUR);
  assert.equal(a.cutoff(30), '0000-00-00');
  for (let i = 1; i <= 30; i++) a.active(now + i * 24 * HOUR);
  assert.equal(a.cutoff(30), day(now + 2 * 24 * HOUR));
  assert.equal(a.searchable(30).length, 0);
  assert.equal(a.searchable(60).length, 1);
});

test('only the active branch, no tool injection or thought, strict empty output', async (t) => {
  const entries = [
    { id: 'a', parentId: null, type: 'message', message: { role: 'user', content: '真实问题' } },
    { id: 'b', parentId: 'a', type: 'message', message: { role: 'user', content: 'abandoned' } },
    { id: 'c', parentId: 'a', type: 'compaction', summary: 'discard' },
    {
      id: 'd',
      parentId: 'c',
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'secret' },
          { type: 'text', text: '回答' },
        ],
      },
    },
  ];
  const file = join(fixture(t).root, 'fork.jsonl');
  writeFileSync(file, [{ type: 'session', id: 'fork' }, ...entries].map((e) => JSON.stringify(e)).join('\n'));
  const text = select((await branch(file, 'fork')).entries, 400000);
  assert.match(text, /真实问题.*回答/s);
  assert.doesNotMatch(text, /abandoned|discard|secret/);
  assert.equal(decode('{"rollout_summary":"","rollout_slug":""}'), null);
  assert.throws(() => decode('{}'));
  assert.throws(() => decode('{"rollout_summary":"x","rollout_slug":"../escape"}'));
});

test('publication, late note, cooldown and rollback across instances', async (t) => {
  const { a, b, now, ready } = fixture(t);
  ready('a');
  a.note('first', 'prefer Chinese');
  assert.match(JSON.stringify(sections(b)), /prefer Chinese/);
  await run(a, now, async (w) => {
    assert.match(w.read('diff'), /experience a/);
    const stamp = new Date(now - 7 * HOUR).toISOString();
    assert.ok(w.read('diff').includes(stamp));
    assert.ok(w.read('summary:a').includes(stamp));
    w.write('core', 'new preference');
    w.write('study', '---\nname: study\ndescription: lessons\n---\nbody');
    b.note('late', 'newer correction');
    assert.doesNotMatch(JSON.stringify(sections(b)), /new preference/);
  });
  const visible = JSON.stringify(sections(b));
  assert.match(visible, /new preference/);
  assert.match(visible, /study: lessons/);
  assert.match(visible, /newer correction/);
  assert.doesNotMatch(visible, /prefer Chinese/);
  assert.match(recall(b, 'memory_read', { id: 'study' }), /body/);
  await run(b, now + 1000, async () => assert.fail('cooldown'));
  await assert.rejects(
    run(b, now + 6 * HOUR + 10000, async (w) => {
      w.write('core', 'bad output');
      w.write('../outside', 'danger');
    })
  );
  assert.equal(JSON.stringify(sections(a)), visible);
});

test('reject missing or invented source pointers even when text looks valid', () => {
  const input = '[ab12cd34 user] example';
  const data = (s: string) => JSON.stringify({ rollout_summary: s, rollout_slug: 'example' });
  assert.throws(() => decode(data('no evidence'), input));
  assert.throws(() => decode(data('[msg:bad00000]'), input));
  assert.ok(decode(data('ok [msg:ab12cd34]'), input));
});

test('pending notes can retry after a crashed claim expires during cooldown', (t) => {
  const { a, now } = fixture(t);
  a.db.prepare('UPDATE publication SET success=?').run(now);
  for (let i = 0; i < 4; i++) a.note('n' + i, 'x'.repeat(1000), 'remember');
  const claim = a.begin(now)!;
  assert.equal(claim.notes.length, 4);
  assert.equal(a.begin(now + HOUR - 1), undefined);
  a.db.prepare('UPDATE publication SET retry=?').run(now + HOUR + 1000);
  assert.equal(a.begin(now + HOUR), undefined);
  const next = a.begin(now + HOUR + 1000)!;
  assert.ok(next);
  assert.notEqual(next.token, claim.token);
  assert.deepEqual(next.notes, claim.notes);
});

test('pending notes bypass cooldown at 4000 bytes; empty re-extraction removes only summary', async (t) => {
  const { a, now, ready, seed } = fixture(t);
  ready('a');
  await run(a, now, async (w) => w.write('core', 'retained'));
  assert.throws(() => a.note('too-long', '文'.repeat(334)));
  for (let i = 0; i < 4; i++) a.note('source' + i, 'x'.repeat(1000));
  await run(a, now + 100, async (w) => {
    assert.equal(JSON.parse(w.read('notes')).length, 4);
    w.write('core', 'corrected');
  });
  assert.equal(a.pending().length, 0);
  seed('a', now);
  a.finish(a.claim('a', now + 7 * HOUR)!, null, now + 7 * HOUR);
  await run(a, now + 7 * HOUR, async (w) => {
    assert.ok(w.read('diff').includes('- deleted rollout_summaries/a.md'));
    assert.match(w.read('diff'), /deleted file/);
    assert.equal(w.read('core'), 'corrected');
  });
  assert.equal(a.searchable(60).length, 0);
  assert.equal(a.current().core, 'corrected');
});

test('timeouts preserve the entire pending batch and do not isolate summaries', async (t) => {
  const { a, now, ready } = fixture(t);
  for (const id of ['a', 'b', 'c', 'd']) ready(id);
  const counts: number[] = [];
  for (let i = 0; i < 5; i++) {
    await assert.rejects(
      run(a, now + i * (HOUR + 10000), async (w) => {
        counts.push(w.read('diff').match(/^- added rollout_summaries\//gm)?.length ?? 0);
        throw new DOMException('exceeded', 'TimeoutError');
      })
    );
  }
  assert.deepEqual(counts, [4, 4, 4, 4, 4]);
  await run(a, now + 5 * (HOUR + 10000), async (w) => {
    assert.ok(w.read('diff').includes('- added rollout_summaries/a.md'));
    w.write('core', 'others');
  });
  assert.equal(a.searchable(60).length, 4);
  a.observe('a', 'new', now + 5 * HOUR);
  const updated = now + 13 * HOUR;
  a.finish(a.claim('a', updated)!, { slug: 'revised', summary: 'replacement' }, updated);
  await run(a, updated, async (w) => {
    assert.ok(w.read('diff').includes('- modified rollout_summaries/a.md'));
    assert.match(w.read('summary:a'), /replacement/);
  });
  assert.equal(a.searchable(60).find((r) => r.id === 'a')!.version, now + 5 * HOUR);
});
