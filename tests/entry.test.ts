import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentSystemPrompt,
} from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { settings, blocked } from '../src/config.ts';

test('extraction claim limit defaults to two and only accepts integers from 1 to 128', () => {
  assert.equal(settings('{}').extraction.maxRolloutsPerStartup, 2);
  for (const value of [1, 128])
    assert.equal(
      settings(JSON.stringify({ extraction: { maxRolloutsPerStartup: value } })).extraction
        .maxRolloutsPerStartup,
      value
    );
  for (const value of [0, 129, 1.5, '8', null, false])
    assert.throws(() => settings(JSON.stringify({ extraction: { maxRolloutsPerStartup: value } })));
  assert.throws(() => settings('{"consolidation":{"maxRolloutsPerStartup":8}}'));
});
test('quota defaults and model overrides use integer percentages from 0 to 100', () => {
  assert.equal(settings('{}').minRateLimitRemainingPercent, 25);
  for (const n of [0, 10, 100]) {
    const cfg = settings(JSON.stringify({
      minRateLimitRemainingPercent: n,
      modelOverrides: { 'test/a/b': { minRateLimitRemainingPercent: n } },
    }));
    assert.equal(cfg.minRateLimitRemainingPercent, n);
    assert.equal(cfg.modelOverrides['test/a/b'].minRateLimitRemainingPercent, n);
  }
  for (const n of [-1, 101, 1.5, '8', null, false]) {
    assert.throws(() => settings(JSON.stringify({ minRateLimitRemainingPercent: n })));
    assert.throws(() => settings(JSON.stringify({ modelOverrides: { 'p/m': { minRateLimitRemainingPercent: n } } })));
  }
  for (const modelOverrides of [null, [], { invalid: {} }, { 'p/m': null }, { 'p/m': { unexpected: 1 } }])
    assert.throws(() => settings(JSON.stringify({ modelOverrides })));
});

test('Flash example, no implicit substitution and quota threshold', () => {
  const cfg = settings(readFileSync(new URL('../config.example.jsonc', import.meta.url), 'utf8'));
  assert.equal(cfg.extraction.model, 'deepseek/deepseek-flash');
  assert.equal(cfg.consolidation.model, cfg.extraction.model);
  assert.equal(settings('{}').consolidation.thinking, 'medium');
  assert.throws(() => settings('{"extraction":{"thinking":"invalid"}}'));
  assert.equal(blocked(200, { 'x-codex-primary-used-percent': '75' }), false);
  assert.equal(blocked(200, { 'x-codex-secondary-used-percent': '76' }), true);
  assert.equal(blocked(429, {}), true);
});

test('Pi loads packaged extension in a blank profile and injects memory without starting paid inference', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-profile-'));
  process.env.PI_CODING_AGENT_DIR = root;
  let active: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  t.after(async () => {
    if (active) {
      await active.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      active.dispose();
    }
    delete process.env.PI_CODING_AGENT_DIR;
    rmSync(root, { recursive: true, force: true });
  });
  const settingsManager = SettingsManager.inMemory();
  const options = { cwd: root, agentDir: root, settingsManager };
  const loader = new DefaultResourceLoader({
    ...options,
    additionalExtensionPaths: [
      process.env.MEMORY_TEST_PACKAGE ?? fileURLToPath(new URL('../src/index.ts', import.meta.url)),
    ],
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const runtime = await ModelRuntime.create({
    authPath: join(root, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(root, 'models'),
    refreshOnCreate: false,
  });
  const faux = fauxProvider();
  runtime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({
    ...options,
    modelRuntime: runtime,
    model: faux.getModel(),
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(root),
  });
  active = session;
  await session.bindExtensions({});
  for (const name of ['memory_read', 'memory_search', 'session_read', 'memory_note'])
    assert.ok(session.getActiveToolNames().includes(name), name);
  let prompt = '';
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('memory_note', { action: 'remember', body: 'test-notice' }), {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage('saved'),
    (ctx) => {
      prompt = getCurrentSystemPrompt(ctx.messages) ?? '';
      return fauxAssistantMessage('ok');
    },
  ]);
  await session.prompt('Please remember test-notice');
  await session.prompt('What preferences?');
  assert.match(prompt, /memory_core/);
  assert.match(prompt, /remember: test-notice/);
});
