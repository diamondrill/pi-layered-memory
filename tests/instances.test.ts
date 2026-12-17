import test from 'node:test';
import assert from 'node:assert/strict';
import { core } from './core.ts';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createCodemodeExtension,
} from '@earendil-works/pi-coding-agent';
import {
  InMemoryCredentialStore,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from '@earendil-works/pi-ai';
import { Store, HOUR } from '../src/store.ts';

test('two persistent Pi agents: only two extractions, one publication, reinjection after compaction and on reopen', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-instances-'));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  const db = new Store(join(root, 'pi-memory'));
  const sessions = join(root, 'sessions', 'project');
  mkdirSync(sessions, { recursive: true });
  const running: Awaited<ReturnType<typeof createAgentSession>>['session'][] = [];
  t.after(async () => {
    for (const s of running) {
      await s.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      s.dispose();
    }
    db.db.close();
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    rmSync(root, { recursive: true, force: true });
  });
  const now = Date.now();
  for (const i of [1, 2]) {
    const id = '00000000-0000-0000-0000-00000000000' + i;
    const file = join(sessions, 'prior_' + id + '.jsonl');
    const time = now - 8 * HOUR;
    writeFileSync(
      file,
      JSON.stringify({ type: 'session', id, timestamp: new Date(time).toISOString() }) +
        '\n' +
        JSON.stringify({
          type: 'message',
          id: 'abc' + i,
          parentId: null,
          message: { role: 'user', content: 'please keep item' + i, timestamp: time },
        }) +
        '\n'
    );
    utimesSync(file, time / 1000, time / 1000);
  }
  const timeouts: unknown[][] = [];
  const extractions: string[] = [],
    workers: string[][] = [],
    prompts: string[] = [];
  async function open(resume?: string) {
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      modelsStorePath: join(root, 'catalog'),
      refreshOnCreate: false,
    });
    const faux = fauxProvider({ models: [{ id: 'offline', contextWindow: 128000, maxTokens: 8192 }] });
    runtime.registerNativeProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 15 }, () => async (c, options) => {
        const message = JSON.stringify(c.messages);
        const tools = (getCurrentTools(c.messages) ?? []).map((t) => t.name);
        if (message.includes('Pi transcript format:') || message.includes('Consolidation time:')) {
          timeouts.push([options?.timeoutMs, options?.websocketConnectTimeoutMs, options?.maxRetries]);
        }
        if (message.includes('Pi transcript format:')) {
          assert.deepEqual(tools, []);
          const id = message.includes('item1') ? '1' : '2';
          extractions.push(id);
          await delay(30);
          return fauxAssistantMessage(
            JSON.stringify({ rollout_summary: 'item' + id + ' [msg:abc' + id + ']', rollout_slug: 'sample' })
          );
        }
        if (message.includes('Consolidation time:')) {
          workers.push(tools);
          if (c.messages.some((x) => x.role === 'toolResult')) return fauxAssistantMessage('done');
          return fauxAssistantMessage(
            fauxToolCall('codemode', {
              code: `const d=await tools.inspect_memory({id:"diff"}); if(!JSON.stringify(d).includes("item1")||!JSON.stringify(d).includes("item2"))throw Error("incomplete");return await tools.update_memory({id:"core",text:${JSON.stringify(core('two historical items'))}})`,
            }),
            { stopReason: 'toolUse' }
          );
        }
        prompts.push(getCurrentSystemPrompt(c.messages) ?? '');
        return fauxAssistantMessage('ok');
      })
    );
    const sm = resume ? SessionManager.open(resume, sessions) : SessionManager.create(root, sessions);
    const settingsManager = SettingsManager.inMemory({
      httpIdleTimeoutMs: 41000,
      websocketConnectTimeoutMs: 7300,
      retry: { provider: { timeoutMs: 37000, maxRetries: 3 } },
    });
    const options = { cwd: root, agentDir: root, settingsManager };
    const loader = new DefaultResourceLoader({
      ...options,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [createCodemodeExtension({ models: false })],
      additionalExtensionPaths: [
        process.env.MEMORY_TEST_PACKAGE ?? fileURLToPath(new URL('../src/index.ts', import.meta.url)),
      ],
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      ...options,
      resourceLoader: loader,
      model: faux.getModel(),
      modelRuntime: runtime,
      sessionManager: sm,
    });
    running.push(session);
    await session.bindExtensions({ mode: 'tui' });
    return { session, sm };
  }
  const [a, b] = await Promise.all([open(), open()]);
  assert.equal(extractions.length, 0);
  await Promise.all([a.session.prompt('first input'), b.session.prompt('second input')]);
  for (let i = 0; i < 120 && !db.current().commit; i++) await delay(25);
  assert.deepEqual(extractions.sort(), ['1', '2']);
  assert.deepEqual(workers, [['codemode'], ['codemode']]);
  assert.equal(db.current().core, core('two historical items'));
  assert.deepEqual(timeouts, Array.from({ length: 4 }, () => [37000, 7300, 0]));
  assert.ok(prompts.slice(0, 2).every((p) => !p.includes('two historical items')));
  const entry = a.sm.appendCompaction('fixture compaction', null, 9000);
  assert.ok(entry);
  db.note('late', 'pending after compaction', 'correct');
  const resumed = await open(a.sm.getSessionFile()!);
  assert.match(JSON.stringify(resumed.session.messages), /fixture compaction/);
  await resumed.session.prompt('continue after compaction');
  assert.match(prompts.at(-1)!, /two historical items/);
  assert.match(prompts.at(-1)!, /pending after compaction/);
  const next = await open();
  await next.session.prompt('fresh session');
  assert.match(prompts.at(-1)!, /two historical items/);
  assert.equal(workers.length, 2);
  assert.equal(db.searchable(60).length, 2);
});
