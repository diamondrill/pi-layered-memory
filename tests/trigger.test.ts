import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import memory from '../src/index.ts';
import { Store } from '../src/store.ts';
test('only persisted interactive TUI input starts scheduling; shutdown and child processes do not', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-profile-trigger-'));
  t.after(() => {
    delete process.env.PI_CODING_AGENT_DIR;
    delete process.env.PI_SUBAGENT_CHILD;
    rmSync(root, { recursive: true, force: true });
  });
  process.env.PI_CODING_AGENT_DIR = root;
  const hooks = new Map<string, Function>();
  const pi = {
    on: (name: string, fn: Function) => hooks.set(name, fn),
    registerTool: () => {},
    getSettings: () => {
      checks++;
      return {};
    },
  } as unknown as ExtensionAPI;
  process.env.PI_SUBAGENT_CHILD = '1';
  memory(pi);
  assert.equal(hooks.size, 0);
  delete process.env.PI_SUBAGENT_CHILD;
  memory(pi);
  const rootdb = join(root, 'pi-memory');
  const ctx = {
    mode: 'tui',
    hasUI: true,
    modelRegistry: {},
    ui: { notify: () => count++ },
    sessionManager: { getSessionId: () => 'active', getSessionFile: () => 'active.jsonl' },
  };
  let count = 0,
    checks = 0;
  const emit = (name: string, event: unknown, more = {}) => hooks.get(name)!(event, { ...ctx, ...more });
  emit('session_start', { reason: 'resume' });
  assert.equal(count, 0);
  emit('session_start', { reason: 'startup' });
  emit('session_start', { reason: 'startup' });
  assert.equal(count, 1);
  for (const mode of ['print', 'json', 'rpc'])
    emit('input', { source: mode === 'rpc' ? 'rpc' : 'interactive', text: 'auto' }, { mode });
  emit('input', { source: 'extension', text: 'auto' });
  emit('input', { source: 'interactive', text: '  ' });
  emit(
    'input',
    { source: 'interactive', text: 'memory only' },
    { sessionManager: { getSessionFile: () => undefined } }
  );
  assert.equal(existsSync(join(rootdb, 'state.sqlite')), false);
  emit('input', { source: 'interactive', text: 'user' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  emit('input', { source: 'interactive', text: 'same session' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(checks, 1);
  await emit('session_shutdown', { reason: 'new' });
  emit('session_start', { reason: 'new' });
  emit('input', { source: 'interactive', text: 'first turn after switch' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(checks, 2);
  await emit('session_shutdown', { reason: 'quit' });
  const db = new Store(rootdb);
  try {
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM days').get()!.n, 1);
  } finally {
    db.db.close();
  }
});
