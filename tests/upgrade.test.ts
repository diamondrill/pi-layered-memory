import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { fauxProvider, fauxToolCall, fauxAssistantMessage } from '@earendil-works/pi-ai';
import { Store, HOUR } from '../src/store.ts';
import { schedule } from '../src/schedule.ts';
import { core } from './core.ts';

test('reopen a pre-usage database and upgrade legacy core on the first successful consolidation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-upgrade-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = new Store(root);
  const now = Date.now();
  const topic = '---\nname: writing\ndescription: Writing workflow\n---\nKeep references.';
  const legacy = { core: '# Memory\nOld tip', topics: { writing: topic }, inputs: {}, commit: '' };
  try {
    old.active(now);
    old.observe('session', 'example', now - 8 * HOUR);
    old.finish(old.claim('session', now)!, { summary: 'Keep references.', slug: 'writing' }, now);
    old.note('legacy-note', 'Retain the tip');
    old.db.prepare('UPDATE publication SET snapshot=?').run(JSON.stringify(legacy));
    old.db.exec(`
      ALTER TABLE publication ADD COLUMN triggered INTEGER DEFAULT 100;
      DROP TABLE token_usage;
      ALTER TABLE sessions DROP COLUMN activity;
      ALTER TABLE summaries DROP COLUMN activity;
      ALTER TABLE summaries DROP COLUMN timing;
      ALTER TABLE notes DROP COLUMN action;
    `);
  } finally {
    old.db.close();
  }

  const runtime = await ModelRuntime.create({
    authPath: join(root, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(root, 'models'),
    refreshOnCreate: false,
  });
  const provider = fauxProvider({ models: [{ id: 'offline', contextWindow: 128000 }] });
  runtime.registerNativeProvider(provider.provider);
  const consolidation = {
    registry: new ModelRegistry(runtime),
    model: provider.getModel(),
    thinking: 'low' as const,
  };
  const db = new Store(root);
  try {
    assert.deepEqual(db.current(), legacy);
    const [summary] = db.searchable(60);
    assert.equal(summary.summary, 'Keep references.');
    assert.equal(Object.hasOwn(summary, 'path'), false);
    assert.equal(db.pending()[0].body, 'Retain the tip');
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM token_usage').get()!.n, 0);
    const code = `
      await tools.inspect_memory({id:"diff"});
      const old = await tools.inspect_memory({id:"core"});
      if (old !== ${JSON.stringify(legacy.core)}) throw Error('lost legacy core');
      return await tools.update_memory({id:"core", text:${JSON.stringify(core('Old tip'))}});
    `;
    provider.setResponses([
      fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'),
    ]);
    await schedule(db, root, 'active', { consolidation }, now);
  } finally {
    db.db.close();
  }

  const reopened = new Store(root);
  try {
    assert.equal(reopened.current().core, core('Old tip'));
    assert.equal(reopened.current().topics.writing, topic);
    assert.equal(reopened.pending().length, 0);
    const row = reopened.searchable(60)[0];
    assert.equal(row.done, row.version);
    assert.deepEqual(
      reopened.db
        .prepare('SELECT stage FROM token_usage')
        .all()
        .map((r) => r.stage),
      ['consolidation']
    );
  } finally {
    reopened.db.close();
  }
});
