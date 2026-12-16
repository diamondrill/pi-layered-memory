import test from 'node:test';
import assert from 'node:assert/strict';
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
import { ModelRuntime, ModelRegistry } from '@earendil-works/pi-coding-agent';
import { integrate, extract } from '../src/models.ts';
import { run } from '../src/workspace.ts';
import { Store, HOUR, day } from '../src/store.ts';

test('unknown model outputs do not publish, and the worker stops after ten model turns', async (t) => {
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
  const faux = fauxProvider({ models: [{ id: 'local', contextWindow: 128000 }] });
  runtime.registerNativeProvider(faux.provider);
  faux.setResponses(
    Array.from({ length: 11 }, (_, i) =>
      fauxAssistantMessage(
        fauxToolCall('codemode', { code: 'return await tools.inspect_memory({id:"diff"})' }, { id: 'x' + i }),
        { stopReason: 'toolUse' }
      )
    )
  );
  db.note('req', 'remember it');
  await assert.rejects(
    run(db, Date.now(), (w) =>
      integrate({ registry: new ModelRegistry(runtime), model: faux.getModel(), thinking: 'low' }, w)
    ),
    { name: 'TimeoutError' }
  );
  assert.equal(faux.state.callCount, 10);
  assert.equal(db.pending().length, 1);
  assert.equal(db.current().commit, '');
  const steps = Array.from({ length: 9 }, (_, i) =>
    fauxAssistantMessage(
      fauxToolCall(
        'codemode',
        {
          code:
            i === 8
              ? 'return await tools.update_memory({id:"core",text:"turn ten"})'
              : 'return await tools.inspect_memory({id:"diff"})',
        },
        { id: 'y' + i }
      ),
      { stopReason: 'toolUse' }
    )
  );
  faux.setResponses([...steps, fauxAssistantMessage('done')]);
  await run(db, Date.now() + 2 * HOUR, (w) =>
    integrate({ registry: new ModelRegistry(runtime), model: faux.getModel(), thinking: 'low' }, w)
  );
  assert.equal(db.current().core, 'turn ten');
  assert.equal(db.pending().length, 0);
});

test('the 30-minute deadline aborts the worker, retaining published state and notes', async (t) => {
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
  const real = globalThis.setTimeout;
  let armed = 0;
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 1800000) {
      armed++;
      return real(fn, 15);
    }
    return real(fn, ms, ...args);
  });
  provider.setResponses([
    async () => {
      await new Promise((r) => real(r, 100));
      return fauxAssistantMessage('late');
    },
  ]);
  db.note('deadline', 'pending', 'correct');
  await assert.rejects(
    run(db, Date.now(), (w) =>
      integrate({ registry: new ModelRegistry(runtime), model: provider.getModel(), thinking: 'low' }, w)
    ),
    { name: 'TimeoutError' }
  );
  assert.equal(armed, 1);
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
    streamSimple(m, c) {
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
                    code: 'await tools.inspect_memory({id:"diff"}); return await tools.update_memory({id:"core",text:"remember this"})',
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
      stream.push({ type: 'done', reason: msg.stopReason, message: msg });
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
  assert.equal(db.current().core, 'remember this');
  assert.ok(requests[0].includes('Required output check:'));
  assert.ok(requests[0].includes('[msg:ab12cd34]'));
  assert.ok(requests[1].includes('Consolidation time:'));
  assert.ok(requests[1].includes(Intl.DateTimeFormat().resolvedOptions().timeZone));
  assert.ok(requests[1].includes(day(now)));
  assert.deepEqual(seen, [[], ['codemode'], ['codemode']]);
});
