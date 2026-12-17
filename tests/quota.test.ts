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
import { blocked } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { quota, observe } from '../src/quota.ts';

test('mixed-case, fixed windows, 25 percent boundary, unrelated headers', () => {
  assert.ok(blocked(200, { 'X-RateLimit-Limit-Tokens': '100', 'x-ratelimit-remaining-tokens': '24' }));
  assert.ok(!blocked(200, { 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '25' }));
  assert.ok(blocked(200, { 'anthropic-ratelimit-unified-5h-utilization': '0.81' }));
  assert.ok(blocked(200, { 'X-Codex-Secondary-Used-Percent': '75.01' }));
  assert.ok(!blocked(200, { 'x-ratelimit-limit-requests': '', 'x-ratelimit-remaining-requests': '' }));
});
test('official quota endpoints only; query failure is not a rate limit; another instance sees 429', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-quota-')),
    a = new Store(root),
    b = new Store(root);
  t.after(() => {
    a.db.close();
    b.db.close();
    rmSync(root, { recursive: true, force: true });
  });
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
  const allowed = async (provider: string, baseUrl: string) =>
    quota(a, registry, new AbortController().signal).check({ provider, baseUrl } as Target['model']);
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
  const batch = quota(b, registry, new AbortController().signal);
  const model = { provider: 'other', baseUrl: 'https://example.com' } as Target['model'];
  batch.response({ status: 200, headers: {} }, model);
  assert.equal(batch.stopped, false);
  batch.response({ status: 429, headers: { 'Retry-After': '120' } }, model);
  batch.response({ status: 200, headers: {} }, model);
  assert.equal(batch.stopped, true);
  assert.equal(await allowed('other', 'https://example.com'), false);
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
  observe(store, 'test', { status: 429, headers: {} });
  const target: Target = {
    model,
    registry,
    thinking: 'low',
    quota: quota(store, registry, ctrl.signal),
    signal: ctrl.signal,
  };
  for (let i = 0; i < 2; i++) {
    await schedule(store, root, 'active', { extraction: target, consolidation: target }, now);
    const row = store.db.prepare('SELECT * FROM sessions').get()!;
    assert.equal(row.attempts, 0);
    assert.equal(row.owner, null);
    assert.equal(store.pending().length, 1);
    assert.equal(store.db.prepare('SELECT retry FROM publication').get()!.retry, 0);
    store.db.exec('DELETE FROM limits');
    ctrl.abort();
  }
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
