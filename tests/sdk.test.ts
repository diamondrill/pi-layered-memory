import test from 'node:test';
import assert from 'node:assert/strict';
import { core } from './core.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createAssistantMessageEventStream,
  getCurrentTools,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import { ModelRuntime, ModelRegistry, SettingsManager } from '@earendil-works/pi-coding-agent';
import { integrate, extract, requestTimeouts } from '../src/models.ts';
import { schedule } from '../src/schedule.ts';
import { run } from '../src/workspace.ts';
import { Store, HOUR, day } from '../src/store.ts';

test('direct requests respect Pi idle settings and disabled timeouts', () => {
  assert.equal(requestTimeouts(SettingsManager.inMemory({ httpIdleTimeoutMs: 42000 })).timeoutMs, 42000);
  const settings = SettingsManager.inMemory({
    httpIdleTimeoutMs: 'disabled',
    websocketConnectTimeoutMs: 'disabled',
  });
  assert.deepEqual(requestTimeouts(settings), { timeoutMs: 2147483647, websocketConnectTimeoutMs: 0 });
});

test('schedule records the completed response once when the next consolidation request is cancelled', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-cancel-'));
  const db = new Store(root);
  t.after(() => {
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.note('cancel', 'Keep this pending.', 'remember');
  const before = db.current();
  const pending = db.pending();
  const runtime = await ModelRuntime.create({
    authPath: join(root, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(root, 'models'),
    refreshOnCreate: false,
  });
  const provider = fauxProvider({ models: [{ id: 'offline', contextWindow: 128000 }] });
  runtime.registerNativeProvider(provider.provider);
  const registry = new ModelRegistry(runtime);
  const controller = new AbortController();
  const code = `await tools.inspect_memory({id:"diff"});
    return await tools.update_memory({id:"core",text:${JSON.stringify(core('Draft only'))}});`;
  let calls = 0;
  let draftSaved = false;
  t.mock.method(registry, 'streamSimple', (...[, context]: Parameters<typeof registry.streamSimple>) => {
    const stream = createAssistantMessageEventStream();
    if (++calls === 1) {
      const message = fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' });
      message.usage = { ...message.usage, input: 13, output: 5, cacheRead: 2, cacheWrite: 3, totalTokens: 23 };
      stream.push({ type: 'done', reason: 'toolUse', message });
    } else {
      draftSaved = JSON.stringify(context.messages).includes('Saved draft');
      controller.abort();
      const error = fauxAssistantMessage('', { stopReason: 'aborted' });
      stream.push({ type: 'error', reason: 'aborted', error });
    }
    stream.end();
    return stream;
  });
  const consolidation = {
    registry,
    model: provider.getModel(),
    thinking: 'low' as const,
    signal: controller.signal,
  };
  await assert.rejects(schedule(db, root, 'active', { consolidation }, Date.now()), { name: 'AbortError' });
  assert.equal(calls, 2);
  assert.ok(draftSaved);
  assert.deepEqual(db.current(), before);
  assert.deepEqual(db.pending(), pending);
  const rows = db.db.prepare('SELECT stage,input,output,cache_read,cache_write FROM token_usage').all();
  assert.deepEqual(rows.map((row) => ({ ...row })), [
    { stage: 'consolidation', input: 13, output: 5, cache_read: 2, cache_write: 3 },
  ]);
});

test('consolidation compacts long tool results and publishes after more than ten model turns', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-limit-'));
  const db = new Store(root);
  t.after(() => {
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const runtime = await ModelRuntime.create({
    authPath: join(root, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(root, 'models'),
    refreshOnCreate: false,
  });
  const faux = fauxProvider({ models: [{ id: 'local', contextWindow: 48000, maxTokens: 4096 }] });
  runtime.registerNativeProvider(faux.provider);
  // Four large tool results cross the SDK threshold before the next response.
  const steps = Array.from({ length: 10 }, (_, i) => {
    const code = i < 4
      ? 'await tools.inspect_memory({id:"diff"}); return "x".repeat(32000)'
      : i === 9
      ? `return await tools.update_memory({id:"core",text:${JSON.stringify(core('after compaction'))}})`
      : 'return await tools.inspect_memory({id:"core"})';
    return fauxAssistantMessage(fauxToolCall('codemode', { code }, { id: 'step' + i }), {
      stopReason: 'toolUse',
    });
  });
  faux.setResponses([
    ...steps.slice(0, 4),
    (context) => {
      assert.match(JSON.stringify(context.messages[0]), /context summarization assistant/);
      return fauxAssistantMessage('Summary of earlier tool results');
    },
    (context) => {
      assert.match(JSON.stringify(context.messages), /Summary of earlier tool results/);
      return steps[4];
    },
    ...steps.slice(5),
    fauxAssistantMessage('done'),
  ]);
  db.note('req', 'remember it');
  const calls: number[] = [];
  const registry = new ModelRegistry(runtime);
  const stream = registry.streamSimple.bind(registry);
  t.mock.method(registry, 'streamSimple', (...args: Parameters<typeof stream>) => {
    const result = stream(...args);
    void result.result().then((message) => calls.push(message.usage.totalTokens));
    return result;
  });
  const consolidation = { registry, model: faux.getModel(), thinking: 'low' as const };
  await schedule(db, root, 'active', { consolidation }, Date.now());
  assert.equal(calls.length, 12);
  const rows = db.db.prepare('SELECT stage,input+output+cache_read+cache_write AS tokens,reasoning FROM token_usage').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stage, 'consolidation');
  assert.equal(rows[0].tokens, calls.reduce((a, b) => a + b));
  assert.equal(rows[0].reasoning, null);
  assert.equal(faux.state.callCount, 12);
  assert.equal(db.current().core, core('after compaction'));
  assert.equal(db.pending().length, 0);

  db.note('later', 'x'.repeat(1000), 'correct');
  for (let i = 0; i < 3; i++) db.note('extra' + i, 'y'.repeat(1000), 'remember');
  faux.setResponses([fauxAssistantMessage('stopped before inspecting the diff')]);
  await assert.rejects(schedule(db, root, 'active', { consolidation }, Date.now()), /Incomplete consolidation/);
  assert.equal(db.pending().length, 4);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM token_usage').get()!.n, 2);
});

test('losing a consolidation lease cancels the SDK worker and preserves pending notes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-deadline-'));
  const db = new Store(root);
  t.after(() => {
    db.db.close();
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
  const interval = globalThis.setInterval;
  let heartbeat: (() => void) | undefined;
  t.mock.method(globalThis, 'setInterval', (fn: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 90000) heartbeat = fn;
    return interval(fn, ms, ...args);
  });
  provider.setResponses([
    async () => {
      db.db.exec("UPDATE publication SET owner='replacement'");
      heartbeat!();
      return fauxAssistantMessage('late');
    },
  ]);
  db.note('deadline', 'pending', 'correct');
  await assert.rejects(
    run(db, Date.now(), (w) =>
      integrate({ registry: new ModelRegistry(runtime), model: provider.getModel(), thinking: 'low' }, w)
    ),
    /Expired ownership/
  );
  assert.ok(heartbeat);
  assert.equal(db.pending().length, 1);
  assert.equal(db.current().commit, '');
});
test('real Pi SDK: mock provider, no network; extraction, restricted codemode, publish', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-sdk-'));
  const db = new Store(root);
  t.after(() => {
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const runtime = await ModelRuntime.create({
    authPath: join(root, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(root, 'models'),
    refreshOnCreate: false,
  });
  const seen: string[][] = [];
  const timeouts: (number | undefined)[] = [];
  const requests: string[] = [];
  const model = {
    id: 'offline',
    name: 'offline',
    reasoning: true,
    input: ['text'] as ['text'],
    contextWindow: 128000,
    maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  runtime.registerProvider('fixture', {
    api: 'openai-completions',
    apiKey: 'fake',
    baseUrl: 'https://invalid.invalid',
    models: [model],
    streamSimple(m, c, options) {
      timeouts.push(options?.timeoutMs);
      seen.push((getCurrentTools(c.messages) ?? []).map((x) => x.name));
      requests.push(JSON.stringify(c.messages));
      const stream = createAssistantMessageEventStream();
      const n = seen.length;
      const msg: any = {
        role: 'assistant',
        api: m.api,
        model: m.id,
        provider: m.provider,
        timestamp: Date.now(),
        stopReason: n === 2 ? 'toolUse' : 'stop',
        usage: {
          input: 2,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 4,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content:
          n === 2
            ? [
                {
                  type: 'toolCall',
                  id: 'x',
                  name: 'codemode',
                  arguments: {
                    code: `await tools.inspect_memory({id:"diff"}); return await tools.update_memory({id:"core",text:${JSON.stringify(core('remember this'))}})`,
                  },
                },
              ]
            : [
                {
                  type: 'text',
                  text:
                    n === 1
                      ? '{"rollout_summary":"remember this [msg:ab12cd34]","rollout_slug":"test"}'
                      : 'done',
                },
              ],
      };
      stream.push({ type: 'start', partial: msg });
      if (n === 4) {
        msg.stopReason = 'error';
        msg.errorMessage = 'fixture stream error';
        stream.push({ type: 'error', reason: 'error', error: msg });
      } else stream.push({ type: 'done', reason: msg.stopReason, message: msg });
      stream.end();
      return stream;
    },
  });
  const registry = new ModelRegistry(runtime);
  const target = { model: registry.find('fixture', 'offline')!, registry, thinking: 'low' as const };
  const now = Date.now();
  db.active(now);
  db.observe('sid', 'example', now - 8 * HOUR);
  const summary = await extract(target, '[ab12cd34 user] remember this');
  assert.equal(summary?.slug, 'test');
  db.finish(db.claim('sid', now)!, summary, now);
  await run(db, now, (w) => integrate(target, w));
  assert.equal(db.current().core, core('remember this'));
  assert.ok(requests[0].includes('Required output check:'));
  assert.ok(requests[0].includes('[msg:ab12cd34]'));
  assert.ok(requests[1].includes('Consolidation time:'));
  assert.ok(requests[1].includes(Intl.DateTimeFormat().resolvedOptions().timeZone));
  assert.ok(requests[1].includes(day(now)));
  assert.deepEqual(seen, [[], ['codemode'], ['codemode']]);
  assert.deepEqual(timeouts, [300000, 300000, 300000]);
  db.note('failed', 'keep pending', 'remember');
  db.db.exec('UPDATE publication SET success=0');
  await assert.rejects(schedule(db, root, 'active', { consolidation: target }, Date.now()));
  assert.equal(db.pending().length, 1);
  assert.equal(db.db.prepare('SELECT output FROM token_usage').get()!.output, 2);
});
