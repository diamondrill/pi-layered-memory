import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { run } from '../src/workspace.ts';
import { ModelRegistry, ModelRuntime, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import memory from '../src/index.ts';
import { Store } from '../src/store.ts';

test('a late worker failure cannot replace the status of an already published successor', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-late-worker-'));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const db = new Store(join(root, 'pi-memory'));
  const hooks = new Map<string, Function>();
  memory({
    on: (name: string, fn: Function) => hooks.set(name, fn),
    registerTool: () => {},
    getSettings: () => ({}),
  } as unknown as ExtensionAPI);
  t.after(() => {
    db.db.close();
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    rmSync(root, { recursive: true, force: true });
  });
  const runtime = await ModelRuntime.create({
    authPath: join(root, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(root, 'catalog'),
    refreshOnCreate: false,
  });
  const provider = fauxProvider({ models: [{ id: 'test', contextWindow: 128000 }] });
  runtime.registerNativeProvider(provider.provider);
  const ctx = {
    mode: 'tui',
    hasUI: false,
    model: provider.getModel(),
    modelRegistry: new ModelRegistry(runtime),
    sessionManager: { getSessionId: () => 'active', getSessionFile: () => 'active.jsonl' },
  };
  let notify!: () => void;
  const published = new Promise<void>((resolve) => {
    notify = resolve;
  });
  provider.setResponses([
    async () => {
      db.db.exec('UPDATE publication SET expires=0');
      await run(db, Date.now(), async (w) => w.write('core', 'successor'));
      notify();
      return fauxAssistantMessage('late, without inspecting the diff');
    },
  ]);
  db.note('n', 'pending', 'remember');
  hooks.get('session_start')!({ reason: 'startup' }, ctx);
  hooks.get('input')!({ source: 'interactive', text: 'start' }, ctx);
  await published;
  await new Promise<void>((resolve) => setImmediate(resolve));
  await hooks.get('session_shutdown')!();
  assert.equal(db.current().core, 'successor');
  assert.equal(db.db.prepare('SELECT error FROM publication').get()!.error, null);
});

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
