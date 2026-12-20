import test from 'node:test';
import assert from 'node:assert/strict';
import { core } from './core.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ModelRuntime, ModelRegistry } from '@earendil-works/pi-coding-agent';
import { run } from '../src/workspace.ts';
import { integrate } from '../src/models.ts';
import {
  InMemoryCredentialStore,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import { schedule } from '../src/schedule.ts';
import { writeFileSync, utimesSync } from 'node:fs';
import { budget, extract, type Target } from '../src/models.ts';
import { offlineWorker } from './offline.ts';
import { blocked, settings } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { quota } from '../src/quota.ts';

test('mixed-case, fixed windows, 25 percent boundary, unrelated headers', () => {
  assert.ok(blocked(200, { 'X-RateLimit-Limit-Tokens': '100', 'x-ratelimit-remaining-tokens': '24' }));
  assert.ok(!blocked(200, { 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '25' }));
  assert.ok(blocked(200, { 'anthropic-ratelimit-unified-5h-utilization': '0.81' }));
  assert.ok(blocked(200, { 'X-Codex-Secondary-Used-Percent': '75.01' }));
  assert.ok(!blocked(200, { 'x-ratelimit-limit-requests': '', 'x-ratelimit-remaining-requests': '' }));
});
test('only official endpoints are queried and limits expire with the run', async (t) => {
  const registry = {
    isUsingOAuth: () => true,
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
  } as unknown as ModelRegistry;
  let body: unknown,
    urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, o: RequestInit) => {
    urls.push(String(url));
    assert.equal(o.redirect, 'error');
    if (body === null) throw new TypeError('offline');
    return Response.json(body);
  });
  const allowed = async (provider: string, baseUrl: string) => {
    const model = { provider, baseUrl, id: 'test' } as Target['model'];
    return quota(settings('{}'), { registry, model }, new AbortController().signal).check(model);
  };
  body = { rate_limit: { primary_window: { used_percent: 75 }, secondary_window: { used_percent: 76 } } };
  assert.equal(await allowed('openai-codex', 'https://chatgpt.com/backend-api'), false);
  body = { rate_limit: { primary_window: { used_percent: 75 } } };
  assert.equal(await allowed('openai-codex', 'https://chatgpt.com/backend-api'), true);
  body = { five_hour: { utilization: 88 } };
  assert.equal(await allowed('anthropic', 'https://api.anthropic.com'), false);
  body = { is_available: false };
  assert.equal(await allowed('deepseek', 'https://api.deepseek.com'), false);
  body = null;
  assert.equal(await allowed('deepseek', 'https://api.deepseek.com'), true);
  assert.equal(await allowed('deepseek', 'https://api.deepseek.com.invalid'), true);
  assert.equal(await allowed('other', 'https://api.anthropic.com'), true);
  assert.deepEqual(urls, [
    'https://chatgpt.com/backend-api/wham/usage',
    'https://chatgpt.com/backend-api/wham/usage',
    'https://api.anthropic.com/api/oauth/usage',
    'https://api.deepseek.com/user/balance',
    'https://api.deepseek.com/user/balance',
  ]);
  const model = { provider: 'other', baseUrl: 'https://example.com', id: 'test' } as Target['model'];
  const batch = quota(settings('{}'), { registry, model }, new AbortController().signal);
  batch.response({ status: 200, headers: {} }, model);
  assert.equal(batch.stopped, false);
  batch.response({ status: 429, headers: { 'Retry-After': '120' } }, model);
  batch.response({ status: 200, headers: {} }, model);
  assert.equal(batch.stopped, true);
  assert.equal(await allowed('other', 'https://example.com'), true);
});
test('each run checks current windows and applies the selected model threshold', async (t) => {
  const cfg = settings(JSON.stringify({
    minRateLimitRemainingPercent: 20,
    modelOverrides: {
      'openai-codex/low': { minRateLimitRemainingPercent: 10 },
      'openai-codex/zero': { minRateLimitRemainingPercent: 0 },
    },
  }));
  const registry = {
    isUsingOAuth: () => true,
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: 'test-key' }),
  } as unknown as ModelRegistry;
  let used = 90, denied = false, probes = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    probes++;
    return Response.json({ rate_limit: { allowed: !denied, primary_window: { used_percent: used } } });
  });
  const run = async (id: string) => {
    const model = { provider: 'openai-codex', id, baseUrl: 'https://chatgpt.com/backend-api' } as Target['model'];
    const guard = quota(cfg, { registry, model }, new AbortController().signal);
    const first = await guard.check(model);
    assert.equal(await guard.check(model), first);
    return first;
  };
  assert.equal(await run('default'), false);
  assert.equal(await run('low'), true);
  used = 91;
  assert.equal(await run('low'), false);
  used = 101;
  assert.equal(await run('zero'), true);
  denied = true;
  assert.equal(await run('zero'), false);
  denied = false;
  used = 0;
  assert.equal(await run('default'), true);
  assert.equal(probes, 6);
});

test('headers respect model overrides, hard limits and unknown local quotas', async () => {
  const cfg = settings('{"modelOverrides":{"local/a":{"minRateLimitRemainingPercent":10}}}');
  const model = { provider: 'local', id: 'a', baseUrl: 'http://localhost' } as Target['model'];
  const batch = quota(cfg, { model, registry: {} as ModelRegistry }, new AbortController().signal);
  assert.equal(await batch.check(model), true);
  batch.response({ status: 200, headers: { 'x-codex-primary-used-percent': '90' } }, model);
  assert.equal(batch.stopped, false);
  batch.response({ status: 200, headers: { 'x-codex-primary-used-percent': '91' } }, model);
  assert.equal(batch.stopped, true);
  const route = { ...model, api: 'pi-virtual', id: 'route' } as Target['model'];
  const routed = quota(
    settings(JSON.stringify({ modelOverrides: {
      'local/route': { minRateLimitRemainingPercent: 5 },
      'local/a': { minRateLimitRemainingPercent: 10 },
    } })),
    { model: route, registry: {} as ModelRegistry },
    new AbortController().signal
  );
  const response = { status: 200, headers: { 'x-codex-primary-used-percent': '91' } };
  routed.response(response, { ...model, id: 'other' });
  assert.equal(routed.stopped, false);
  routed.response(response, model);
  assert.equal(routed.stopped, true);
  assert.equal(blocked(200, { 'anthropic-ratelimit-unified-5h-utilization': '0.9' }, 10), false);
  assert.equal(blocked(200, { 'x-ratelimit-limit-tokens': '100', 'x-ratelimit-remaining-tokens': '9' }, 10), true);
  assert.equal(blocked(200, { 'x-codex-primary-used-percent': '100' }, 0), false);
  for (const status of [402, 429]) assert.equal(blocked(status, {}, 0), true);
});

test('quota denial and shutdown do not spend attempts, publish drafts or call a provider', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-denied-')),
    store = new Store(root);
  t.after(() => {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const now = Date.now(),
    file = join(root, 's.jsonl'),
    version = now - 8 * 3600000;
  writeFileSync(
    file,
    JSON.stringify({ type: 'session', id: 'a' }) +
      '\\n' +
      JSON.stringify({
        type: 'message',
        id: 'p',
        parentId: null,
        message: { role: 'user', content: 'remember this fact' },
      }) +
      '\\n'
  );
  utimesSync(file, version / 1000, version / 1000);
  store.observe('a', file, Math.floor((await import('node:fs')).statSync(file).mtimeMs));
  store.note('q', 'remember: example');
  const ctrl = new AbortController();
  const registry = {} as ModelRegistry;
  const model = {
    provider: 'test',
    baseUrl: 'test',
    contextWindow: 128000,
    maxTokens: 8192,
  } as Target['model'];
  const guard = quota(settings('{}'), { model, registry }, ctrl.signal);
  guard.response({ status: 429, headers: {} }, model);
  const target: Target = {
    model,
    registry,
    thinking: 'low',
    quota: guard,
    signal: ctrl.signal,
  };
  await schedule(store, root, 'active', { extraction: target, consolidation: target }, now);
  const row = store.db.prepare('SELECT * FROM sessions').get()!;
  assert.equal(row.attempts, 0);
  assert.equal(row.owner, null);
  assert.equal(store.pending().length, 1);
  assert.equal(store.db.prepare('SELECT retry FROM publication').get()!.retry, 0);
  const { provider, target: consolidation } = await offlineWorker(root);
  const code = `await tools.inspect_memory({id:"diff"});
    return await tools.update_memory({id:"core",text:${JSON.stringify(core('other model'))}});`;
  provider.setResponses([
    fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done'),
  ]);
  await schedule(store, root, 'active', {
    extraction: target,
    consolidation: { ...consolidation, quota: quota(settings('{}'), consolidation, ctrl.signal) },
  }, now);
  assert.equal(store.current().core, core('other model'));
  ctrl.abort();
  await schedule(store, root, 'active', { extraction: target }, now);
  assert.equal(store.db.prepare('SELECT attempts FROM sessions').get()!.attempts, 0);
});
test('zero advertised limits on Pi virtual models must not erase a session or pass zero output tokens', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-virtual-'));
  const store = new Store(root);
  t.after(() => {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const credentials = new InMemoryCredentialStore();
  await credentials.modify('faux', async () => ({ type: 'api_key', key: 'mock' }));
  const runtime = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    modelsStorePath: join(root, 'models'),
    refreshOnCreate: false,
  });
  const faux = fauxProvider({ models: [{ id: 'mock-route', contextWindow: 128000 }] });
  runtime.registerNativeProvider(faux.provider);
  await runtime.refresh({ allowNetwork: false });
  const registry = new ModelRegistry(runtime);
  let routed = 0;
  registry.registerVirtualModel({
    provider: 'virtual',
    id: 'choice',
    name: 'choice',
    thinkingLevels: ['low'],
    route(req) {
      assert.equal(req.reason, 'direct');
      routed++;
      return { model: faux.getModel(), thinkingLevel: 'off' };
    },
  });
  const model = registry.find('virtual', 'choice')!;
  const target = { model, registry, thinking: 'low' as const };
  assert.ok(budget(target) > 10000);
  faux.setResponses([fauxAssistantMessage('{"rollout_slug":"pref","rollout_summary":"fact [msg:abc]"}')]);
  assert.ok(await extract(target, '[abc user unknown] hello'));
  assert.equal(routed, 1);
  store.note('operation', 'remember: virtual works');
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall('codemode', {
        code: `await tools.inspect_memory({id:"diff"});return await tools.update_memory({id:"core",text:${JSON.stringify(core('virtual works'))}})`,
      }),
      { stopReason: 'toolUse' }
    ),
    fauxAssistantMessage('Done'),
  ]);
  await run(store, Date.now(), (w) => integrate(target, w));
  assert.equal(store.current().core, core('virtual works'));
  assert.equal(routed, 3);
});
