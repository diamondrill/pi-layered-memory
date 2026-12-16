import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { fauxProvider, fauxToolCall, fauxAssistantMessage } from '@earendil-works/pi-ai';
import { Store, HOUR } from '../src/store.ts';
import { integrate } from '../src/models.ts';
import { run } from '../src/workspace.ts';
import { sections, recall } from '../src/recall.ts';
function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-integrity-'));
  const db = new Store(root),
    now = Date.now();
  t.after(() => {
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, db, now };
}
test('explicit changes survive invalid writes and publish without a formatted receipt', async (t) => {
  const { root, db, now } = fixture(t);
  db.note('one', 'x'.repeat(1000), 'forget');
  assert.equal(db.pending()[0].body.length, 1000);
  db.note('two', 'Use metric units.', 'remember');
  assert.match(sections(db).memory_changes, /forget: x/);
  assert.throws(() => db.note('secret', 'API_KEY=test-123456789', 'remember'));
  const runtime = await ModelRuntime.create({
    authPath: join(root, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(root, 'models'),
    refreshOnCreate: false,
  });
  const provider = fauxProvider({ models: [{ id: 'offline', contextWindow: 128000 }] });
  runtime.registerNativeProvider(provider.provider);
  const target = {
    registry: new ModelRegistry(runtime),
    model: provider.getModel(),
    thinking: 'low' as const,
  };
  for (let i = 0; i < 2; i++) {
    const code =
      'await tools.inspect_memory({id:"diff"});return await tools.update_memory({id:"core",text:"' +
      (i === 0 ? 'x'.repeat(10001) : '# Memory: Use metric units.') +
      '"})';
    provider.setResponses([
      fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('已处理。'),
    ]);
    const promise = run(db, now + i * 2 * HOUR, (w) => integrate(target, w));
    if (i === 0) {
      await assert.rejects(promise, /Unresolved draft write/);
      assert.equal(db.pending().length, 2);
      assert.equal(db.current().commit, '');
    } else {
      await promise;
      assert.equal(db.current().core, '# Memory: Use metric units.');
      assert.equal(db.pending().length, 0);
      assert.equal(db.db.prepare("SELECT count(*) AS n FROM notes WHERE applied=1 AND body=''").get()!.n, 2);
    }
  }
});
test('topic review triggers once, oversized topics and directory are discoverable, unrelated changes do not reschedule', async (t) => {
  const { db, now } = fixture(t);
  db.note('first', 'build');
  const topic = (id: string, body: string) =>
    '---\nname: ' + id + '\ndescription: ' + '研究主题'.repeat(10) + '\n---\n' + body;
  await run(db, now, async (w) => {
    w.write('core', '研究');
    for (let i = 0; i < 75; i++)
      w.write('t' + i, topic('t' + i, i === 1 ? '文'.repeat(5000) : '独立主题' + i));
    assert.throws(() => w.write('long', topic('long', '文'.repeat(6667))));
    assert.throws(() => w.write('../evil', 'test'));
    assert.throws(() => w.write('blank', topic('blank', '')));
  });
  const d = sections(db).memory_topics;
  assert.ok(Buffer.byteLength(d) <= 8000 && !d.includes('t74:'));
  assert.match(recall(db, 'memory_search', { query: '独立主题74' }), /t74/);
  let reviews = 0;
  await run(db, now + 7 * HOUR, async (w) => {
    reviews++;
    assert.match(w.read('topics'), /t74/);
    assert.match(w.read('t1'), /文/);
  });
  assert.equal(reviews, 1);
  await run(db, now + 14 * HOUR, async () => assert.fail('unchanged'));
});
test('inspect the diff first, then allow targeted reads instead of replaying every page', async (t) => {
  const { db, now, root } = fixture(t);
  for (let i = 0; i < 4; i++) {
    db.observe('s' + i, 'path', now - 8 * HOUR);
    db.finish(db.claim('s' + i, now)!, { slug: 'ok', summary: '测'.repeat(1000) + 'x'.repeat(5000) }, now);
  }
  const runtime = await ModelRuntime.create({
    authPath: join(root, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(root, 'models'),
    refreshOnCreate: false,
  });
  const provider = fauxProvider({ models: [{ id: 'fixture' }] });
  runtime.registerNativeProvider(provider.provider);
  const target = {
    registry: new ModelRegistry(runtime),
    model: provider.getModel(),
    thinking: 'low' as const,
  };
  const respond = (code: string) =>
    provider.setResponses([
      fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'),
    ]);
  respond('return await tools.update_memory({id:"core",text:"unsafe"})');
  await assert.rejects(
    run(db, now, (w) => integrate(target, w)),
    /Incomplete consolidation/
  );
  assert.ok(db.searchable(60).every((r) => r.done === null));

  respond(`
    await tools.inspect_memory({id:"diff"});
    for (const id of ["s2", "s3"]) await tools.inspect_memory({id:"summary:"+id});
    return await tools.update_memory({id:"core",text:"reviewed"});
  `);
  await run(db, now + 2 * HOUR, (w) => {
    assert.ok(w.diff.length > 16000);
    return integrate(target, w);
  });
  assert.equal(db.current().core, 'reviewed');
  assert.ok(db.searchable(60).every((r) => r.done === r.version));
  assert.equal(db.db.prepare('SELECT batch FROM publication').get()!.batch, null);
});
