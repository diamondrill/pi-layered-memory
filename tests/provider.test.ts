import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { ModelRuntime, ModelRegistry, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { settings, target } from '../src/config.ts';
import { quota, observe, QuotaStop } from '../src/quota.ts';
import { extract } from '../src/models.ts';
import { Store } from '../src/store.ts';

test('Pi routing protects a limited physical endpoint before POST, honors a real 429, never substitutes providers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-http-')),
    store = new Store(root);
  let hits = 0,
    status = 429;
  const server = createServer((req, res) => {
    hits++;
    req.resume();
    res.writeHead(status, { 'retry-after': '90', 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'quota' } }));
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(root, 'catalog'),
    refreshOnCreate: false,
  });
  runtime.registerProvider('loopback-fixture', {
    baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
    apiKey: 'fixture',
    api: 'openai-completions',
    models: [
      {
        id: 'test',
        name: 'test',
        input: ['text'],
        contextWindow: 128000,
        maxTokens: 8192,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
      },
    ],
  });
  await runtime.refresh({ allowNetwork: false });
  const registry = new ModelRegistry(runtime);
  const model = registry.find('loopback-fixture', 'test')!;
  registry.registerVirtualModel({
    provider: 'virtual',
    id: 'test',
    name: 'test',
    route: () => ({ model, thinkingLevel: 'off' }),
  });
  const ctx = { model, modelRegistry: registry } as ExtensionContext;
  const cfg = settings('{"extraction":{"model":"virtual/test"},"consolidation":{"model":"no-such/model"}}');
  assert.equal(target(ctx, cfg.consolidation), undefined);
  assert.equal(target(ctx, settings('{}').extraction)?.model, model);
  const t0 = target(ctx, cfg.extraction)!;
  const request = () =>
    extract(
      { ...t0, quota: quota(store, registry, new AbortController().signal) },
      '[usr user unknown] fixture'
    );
  // Keep the limit active through provider startup; the test explicitly clears it below.
  observe(store, model.provider, { status: 429, headers: { 'retry-after': '90' } });
  await assert.rejects(request(), QuotaStop);
  assert.equal(hits, 0);
  store.db.exec('DELETE FROM limits');
  await assert.rejects(request(), QuotaStop);
  assert.equal(hits, 1);
  assert.ok(
    Number(store.db.prepare('SELECT until FROM limits WHERE provider=?').get(model.provider)?.until) >
      Date.now() + 85000
  );
  await assert.rejects(request(), QuotaStop);
  assert.equal(hits, 1);
  store.db.exec('DELETE FROM limits');
  status = 503;
  await assert.rejects(request(), /Extraction HTTP 503/);
});
