import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import memory from '../src/index.ts';
import { settings } from '../src/config.ts';
import { Store } from '../src/store.ts';

test('first launch writes editable defaults once and explains missing Git without starting paid work', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-profile-初次 使用-'));
  const prev = process.env.PI_CODING_AGENT_DIR,
    path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
    rmSync(root, { force: true, recursive: true });
  });
  process.env.PI_CODING_AGENT_DIR = root;
  const dir = join(root, 'pi-memory'),
    file = join(dir, 'config.jsonc');
  const hooks = new Map<string, Function>(),
    notices: string[] = [];
  const pi = {
    on: (key: string, fn: Function) => hooks.set(key, fn),
    registerTool: () => {},
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: 'tui',
    hasUI: true,
    ui: { notify: (s: string) => notices.push(s) },
    sessionManager: { getSessionId: () => 'session', getSessionFile: () => 'session.jsonl' },
    modelRegistry: {
      find() {
        throw Error('should not run');
      },
    },
  };
  const start = () => hooks.get('session_start')!({ reason: 'startup' }, ctx);
  memory(pi);
  await start();
  await start();
  assert.deepEqual(settings(readFileSync(file, 'utf8')), settings('{}'));
  assert.equal(notices.length, 1);
  assert.ok(notices[0].includes(file));
  assert.equal(existsSync(join(dir, 'state.sqlite')), false);
  const custom = '{// mine\n"extraction":{"model":"other/model"}}';
  writeFileSync(file, custom);
  process.env.PATH = root;
  notices.length = 0;
  memory(pi);
  await start();
  await start();
  assert.equal(notices.length, 1);
  assert.match(notices[0], /Git/);
  assert.match(notices[0], /reload/i);
  assert.equal(readFileSync(file, 'utf8'), custom);
  hooks.get('input')!({ source: 'interactive', text: 'hello' }, ctx);
  await hooks.get('session_shutdown')!();
  const s = new Store(dir);
  try {
    assert.equal(s.db.prepare('SELECT error FROM publication').get()!.error, null);
    assert.equal(s.db.prepare('SELECT count(*) n FROM days').get()!.n, 1);
  } finally {
    s.db.close();
  }
  process.env.PATH = path;
  notices.length = 0;
  memory(pi);
  await start();
  assert.deepEqual(notices, []);
  assert.equal(readFileSync(file, 'utf8'), custom);
});
