import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store, HOUR } from '../src/store.ts';
import { branch, sessionId } from '../src/extract.ts';
import { schedule } from '../src/schedule.ts';
import { run } from '../src/workspace.ts';
import type { Target } from '../src/models.ts';
import { original } from '../src/recall.ts';

const name = '11111111-1111-1111-1111-111111111111';
const actual = '22222222-2222-2222-2222-222222222222';
function setup(t: test.TestContext, header: string, result: () => unknown) {
  const root = mkdtempSync(join(tmpdir(), 'pi-discovery-'));
  const store = new Store(root);
  t.after(() => {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const sessions = join(root, 'sessions'),
    dir = join(sessions, 'project');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'old_' + name + '.jsonl'),
    now = Date.now(),
    stamp = now - 8 * HOUR;
  writeFileSync(
    path,
    header +
      '\n' +
      JSON.stringify({
        type: 'message',
        id: 'u',
        parentId: null,
        message: { role: 'user', content: 'test material', timestamp: stamp },
      }) +
      '\n'
  );
  utimesSync(path, stamp / 1000, stamp / 1000);
  const target = {
    registry: { streamSimple: () => ({ result }) },
    model: { provider: 'fixture', id: 'offline', contextWindow: 128000, maxTokens: 8192 },
    thinking: 'low',
  } as unknown as Target;
  return {
    store,
    sessions,
    now,
    path,
    target,
    dispatch: (id = 'active', maxRolloutsPerStartup = 2) =>
      schedule(store, sessions, id, { extraction: target, maxRolloutsPerStartup }, now),
  };
}
test('a recent edit replaces an exhausted version without spending the only claim', async (t) => {
  const { store, path, now, dispatch } = setup(t, JSON.stringify({ type: 'session', id: name }), () =>
    reply('{"rollout_summary":"","rollout_slug":""}')
  );
  for (let i = 0; i < 10; i++) store.active(now - i * 24 * HOUR);
  addSecondSession(path);
  store.observe(name, path, now - 7 * HOUR);
  store.db.exec("UPDATE sessions SET attempts=3,error='input:changed'");
  utimesSync(path, now / 1000, now / 1000);
  await dispatch('active', 1);
  const row = store.db.prepare('SELECT version,attempts,error,owner FROM sessions WHERE id=?').get(name)!;
  assert.deepEqual({ ...row }, { version: Math.floor(statSync(path).mtimeMs), attempts: 0, error: null, owner: null });
  assert.equal(store.db.prepare('SELECT id FROM sessions WHERE processed=version').get()!.id, actual);
});

test('a file updated after discovery is deferred without a request or failure', async (t) => {
  const { store, path, now, dispatch } = setup(t, JSON.stringify({ type: 'session', id: name }), () =>
    assert.fail('a changed input must not reach the model')
  );
  const claim = store.claim.bind(store);
  t.mock.method(store, 'claim', (...args: Parameters<typeof claim>) => {
    const job = claim(...args);
    utimesSync(path, now / 1000, now / 1000);
    return job;
  });
  await dispatch();
  const row = store.db.prepare('SELECT version,attempts,error,owner FROM sessions').get()!;
  assert.deepEqual({ ...row }, { version: Math.floor(statSync(path).mtimeMs), attempts: 0, error: null, owner: null });
});

test('skipping an ineligible snapshot releases its lease without processing a newer version', async (t) => {
  const { store, path, now, dispatch } = setup(t, JSON.stringify({ type: 'session', id: name }), () =>
    assert.fail('an empty session must not reach the model')
  );
  writeFileSync(path, JSON.stringify({ type: 'session', id: name }) + '\n');
  utimesSync(path, (now - 8 * HOUR) / 1000, (now - 8 * HOUR) / 1000);
  const claim = store.claim.bind(store);
  t.mock.method(store, 'claim', (...args: Parameters<typeof claim>) => {
    const job = claim(...args);
    store.observe(name, path, now);
    return job;
  });
  await dispatch();
  const row = store.db.prepare('SELECT version,processed,owner,activity FROM sessions').get()!;
  assert.deepEqual({ ...row }, { version: now, processed: null, owner: null, activity: null });
});

for (const observed of [false, true]) {
  test('an in-flight response keeps its source version; concurrent discovery: ' + observed, async (t) => {
    let calls = 0;
    const { store, sessions, path, now, dispatch, target } = setup(t, JSON.stringify({ type: 'session', id: name }), () => {
      if (++calls === 1) {
        utimesSync(path, now / 1000, now / 1000);
        if (observed) {
          const peer = new Store(store.root);
          try {
            peer.observe(name, path, Math.floor(statSync(path).mtimeMs));
          } finally {
            peer.db.close();
          }
        }
      }
      return reply(JSON.stringify({ rollout_summary: 'snapshot ' + calls + ' [msg:u]', rollout_slug: 'snapshot' }));
    });
    const initial = Math.floor(statSync(path).mtimeMs);
    await dispatch();
    await dispatch();
    const latest = Math.floor(statSync(path).mtimeMs);
    assert.equal(calls, 1);
    const row = store.db.prepare('SELECT version,processed,owner,attempts FROM sessions').get()!;
    assert.deepEqual({ ...row }, { version: latest, processed: initial, owner: null, attempts: 0 });
    assert.equal(store.searchable(60)[0].version, initial);
    assert.equal(store.db.prepare('SELECT activity FROM summaries').get()!.activity, now - 8 * HOUR);
    t.mock.method(Date, 'now', () => now + 7 * HOUR);
    await schedule(store, sessions, 'active', { extraction: target }, Date.now());
    assert.equal(calls, 2);
    assert.equal(store.searchable(60)[0].version, latest);
    assert.equal(store.db.prepare('SELECT processed FROM sessions').get()!.processed, latest);
  });
}

test('newest jobs are claimed first, queued jobs occupy slots and only eight requests run', async (t) => {
  let calls = 0,
    live = 0,
    peak = 0,
    claimed = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { store, now, path, dispatch } = setup(t, JSON.stringify({ type: 'session', id: name }), async () => {
    if (!calls++) {
      claimed = Number(
        store.db.prepare('SELECT count(*) AS n FROM sessions WHERE owner IS NOT NULL').get()!.n
      );
      setTimeout(release, 1000).unref();
    }
    peak = Math.max(peak, ++live);
    if (live === 8) release();
    await gate;
    live--;
    return reply('{"rollout_summary":"","rollout_slug":""}');
  });
  for (let i = 1; i <= 10; i++) {
    const id = name.slice(0, -2) + String(i).padStart(2, '0');
    const file = path.replace(name, id);
    const stamp = now - 8 * HOUR + i * 1000;
    writeFileSync(
      file,
      JSON.stringify({ type: 'session', id }) +
        '\n' +
        JSON.stringify({
          type: 'message',
          id: 'u',
          parentId: null,
          message: { role: 'user', content: 'test', timestamp: stamp },
        }) +
        '\n'
    );
    utimesSync(file, stamp / 1000, stamp / 1000);
  }
  await dispatch('active', 10);
  assert.deepEqual([claimed, peak, calls], [10, 8, 10]);
  assert.equal(store.db.prepare('SELECT id FROM sessions WHERE processed IS NULL').get()!.id, name);
});

test('header scan counts UTF-8 bytes including newline, with exact EOF allowed', async (t) => {
  const limit = 1024 * 1024;
  const prefix = JSON.stringify({ type: 'session', id: name, cwd: '测' });
  const full = prefix + ' '.repeat(limit - Buffer.byteLength(prefix));
  const { path } = setup(t, full, () => assert.fail());
  await assert.rejects(sessionId(path), /Session header too large/);
  await assert.rejects(branch(path, name), /Session header too large/);
  writeFileSync(path, full);
  assert.equal(await sessionId(path), name);
  assert.equal((await branch(path, name)).entries.length, 0);
  writeFileSync(path, full + ' ');
  await assert.rejects(sessionId(path), /Session header too large/);
  const entry = {
    type: 'message',
    id: 'u',
    parentId: null,
    message: { role: 'user', content: 'a'.repeat(limit + 10) },
  };
  writeFileSync(path, full.slice(0, -1) + '\n' + JSON.stringify(entry) + '\n');
  assert.equal(await sessionId(path), name);
  assert.equal((await branch(path, name)).entries.length, 1);
});
test('oversized header fails before model work on the retry path', async (t) => {
  let calls = 0;
  const { store, dispatch } = setup(
    t,
    JSON.stringify({ type: 'session', id: name, cwd: '测'.repeat(350000) }),
    () => {
      calls++;
      return reply('{}');
    }
  );
  await dispatch();
  assert.equal(calls, 0);
  assert.equal(store.db.prepare('SELECT error FROM sessions').get()!.error, 'input:header_too_large');
});
const reply = (text: string) => ({ stopReason: 'stop', content: [{ type: 'text', text }] });
test('explicit zero usage is a measurement; missing usage and idle checks are not', async (t) => {
  for (const reported of [false, true]) {
    const { store, dispatch } = setup(t, JSON.stringify({ type: 'session', id: name }), () => ({
      ...reply('{"rollout_summary":"","rollout_slug":""}'),
      usage: reported ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 } : undefined,
    }));
    await dispatch();
    await dispatch();
    const rows = store.db.prepare('SELECT input,output,cache_read,cache_write,reasoning FROM token_usage').all();
    assert.deepEqual(rows.map((row) => Object.values(row)), reported ? [[0, 0, 0, 0, 0]] : []);
  }
});

test('cancellation after a response records known usage without publishing or charging an attempt', async (t) => {
  const controller = new AbortController();
  const { store, target, dispatch } = setup(t, JSON.stringify({ type: 'session', id: name }), () => {
    controller.abort();
    return { stopReason: 'aborted', usage: { input: 13, output: 2, cacheRead: 1, cacheWrite: 0 } };
  });
  target.signal = controller.signal;
  await dispatch();
  await dispatch();
  const rows = store.db.prepare('SELECT input,output,cache_read FROM token_usage').all();
  assert.deepEqual(rows.map((row) => Object.values(row)), [[13, 2, 1]]);
  const session = store.db.prepare('SELECT owner,attempts,processed FROM sessions').get()!;
  assert.deepEqual({ ...session }, { owner: null, attempts: 0, processed: null });
  assert.equal(store.searchable(60).length, 0);
});

function addSecondSession(path: string) {
  const second = path.replace(name, actual);
  const stamp = statSync(path).mtime;
  writeFileSync(second, JSON.stringify({ type: 'session', id: actual }) + '\n' +
    JSON.stringify({ type: 'message', id: 'u', parentId: null, message: {
      role: 'user', content: 'second', timestamp: stamp.getTime(),
    } }) + '\n');
  utimesSync(second, stamp, stamp);
}

test('a failed lease update waits for the other request before saving usage and rejecting', { timeout: 5000 }, async (t) => {
  let start!: () => void, release!: () => void;
  const both = new Promise<void>((resolve) => { start = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const { store, path, dispatch } = setup(t, JSON.stringify({ type: 'session', id: name }), async () => {
    const n = ++calls;
    if (n === 2) start();
    await both;
    if (n === 2) await blocked;
    return {
      ...reply(n === 1 ? 'invalid' : '{"rollout_summary":"","rollout_slug":""}'),
      usage: { input: n * 10, output: 2, cacheRead: 0, cacheWrite: 0 },
    };
  });
  addSecondSession(path);
  store.db.exec(`CREATE TRIGGER fail_record BEFORE UPDATE OF attempts ON sessions
    WHEN new.attempts > old.attempts BEGIN SELECT RAISE(ABORT,'record failed'); END;`);
  const rows = () => store.db.prepare('SELECT input,output FROM token_usage').all();
  let settled = false;
  const task = assert.rejects(dispatch().finally(() => { settled = true; }), /record failed/);
  await both;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const early = { settled, records: rows().length };
  release();
  await task;
  assert.deepEqual(early, { settled: false, records: 0 });
  assert.deepEqual(rows().map((r) => ({ ...r })), [{ input: 30, output: 4 }]);
});

test('a batch counts reported tokens once, including failed decoding but not idle checks', async (t) => {
  let calls = 0;
  const { path, store, dispatch } = setup(t, JSON.stringify({ type: 'session', id: name }), () => ({
    ...reply(++calls === 1 ? 'invalid' : '{"rollout_summary":"","rollout_slug":""}'),
    usage: { input: 11, output: 7, reasoning: 2, cacheRead: 3, cacheWrite: 5 },
  }));
  addSecondSession(path);
  await dispatch();
  await dispatch();
  assert.equal(calls, 2);
  const rows = store.db.prepare('SELECT * FROM token_usage').all();
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], time: 0 }, {
    time: 0, stage: 'extraction', provider: 'fixture', model: 'offline', input: 22,
    output: 14, reasoning: 4, cache_read: 6, cache_write: 10,
  });
});

test('use header identity for exclusion, legacy failed alias cleanup, extraction and recall', async (t) => {
  let calls = 0;
  const { store, path, dispatch } = setup(
    t,
    JSON.stringify({ type: 'session', cwd: '测'.repeat(2000), id: actual }),
    () => {
      calls++;
      return reply(JSON.stringify({ rollout_summary: 'supported [msg:u]', rollout_slug: 'supported' }));
    }
  );
  store.observe(name, path, Math.floor(statSync(path).mtimeMs));
  store.db.exec("UPDATE sessions SET attempts=3,error='SyntaxError'");
  await dispatch(actual);
  assert.equal(calls, 0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM sessions').get()!.n, 0);
  await dispatch();
  await dispatch();
  assert.equal(calls, 1);
  assert.equal(store.db.prepare('SELECT id FROM summaries').get()!.id, actual);
  assert.match(await original(store, actual, 'u'), /test material/);
});
for (const [expected, result] of [
  ['input:invalid_header', () => assert.fail('invalid input must never reach provider')],
  ['output:invalid_json', () => reply('private response')],
  ['output:invalid_schema', () => reply('{}')],
  ['output:invalid_citation', () => reply('{"rollout_summary":"[msg:unknown]","rollout_slug":"x"}')],
  [
    'request:http_503',
    () => {
      throw Error('Extraction HTTP 503');
    },
  ],
  [
    'request:network',
    () => {
      throw Object.assign(Error('private host'), { code: 'ECONNRESET' });
    },
  ],
  ['request:length', () => ({ stopReason: 'length' })],
  [
    'request:provider',
    () => {
      throw Object.assign(Error('private response'), { name: 'private name' });
    },
  ],
] as const)
  test('persist safe failure code ' + expected, async (t) => {
    const { store, dispatch } = setup(
      t,
      expected.startsWith('input') ? '{}' : JSON.stringify({ type: 'session', id: name }),
      result
    );
    await dispatch();
    const row = store.db.prepare('SELECT attempts,error FROM sessions').get()!;
    assert.equal(row.error, expected);
    assert.equal(row.attempts, 1);
  });
test('consolidation stores a bounded diagnostic instead of provider text', async (t) => {
  const { store, now } = setup(t, '{}', () => null);
  store.note('x', 'pending');
  await assert.rejects(
    run(store, now, async () => {
      throw Error('Missing core headings');
    })
  );
  assert.equal(store.db.prepare('SELECT error FROM publication').get()!.error, 'consolidation:missing_headings');
});
