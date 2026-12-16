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
    model: { contextWindow: 128000, maxTokens: 8192 },
    thinking: 'low',
  } as unknown as Target;
  return {
    store,
    now,
    path,
    dispatch: (id = 'active', maxRolloutsPerStartup = 2) =>
      schedule(store, sessions, id, { extraction: target, maxRolloutsPerStartup }, now),
  };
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
      throw Error('Unresolved draft write');
    })
  );
  assert.equal(store.db.prepare('SELECT error FROM publication').get()!.error, 'consolidation:write_failed');
});
