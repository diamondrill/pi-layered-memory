import test from 'node:test';
import assert from 'node:assert/strict';
import { core } from './core.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { fauxProvider, fauxToolCall, fauxAssistantMessage } from '@earendil-works/pi-ai';
import { Store, HOUR } from '../src/store.ts';
import { integrate } from '../src/models.ts';
import { run, renderDiff } from '../src/workspace.ts';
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
async function offlineWorker(root: string) {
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
  return { provider, target };
}

test('explicit changes survive invalid writes and publish without a formatted receipt', async (t) => {
  const { root, db, now } = fixture(t);
  db.note('one', 'x'.repeat(1000), 'forget');
  assert.equal(db.pending()[0].body.length, 1000);
  db.note('two', 'Use metric units.', 'remember');
  assert.match(sections(db).memory_changes, /forget: x/);
  assert.throws(() => db.note('secret', 'API_KEY=test-123456789', 'remember'));
  const { provider, target } = await offlineWorker(root);
  for (let i = 0; i < 2; i++) {
    const code =
      'await tools.inspect_memory({id:"diff"});return await tools.update_memory({id:"core",text:' +
      JSON.stringify(i === 0 ? core('x'.repeat(10001)) : core('Use metric units.')) +
      '})';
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
      assert.equal(db.current().core, core('Use metric units.'));
      assert.equal(db.pending().length, 0);
      assert.equal(db.db.prepare("SELECT count(*) AS n FROM notes WHERE applied=1 AND body=''").get()!.n, 2);
    }
  }
});
test('headings inside fenced and indented code cannot satisfy core publication checks', async (t) => {
  const { root, db, now } = fixture(t);
  db.note('pending', 'Keep this tip.', 'remember');
  const { provider, target } = await offlineWorker(root);
  let time = now;
  const submit = (text: string) => {
    const code = `await tools.inspect_memory({id:"diff"});
      return await tools.update_memory({id:"core",text:${JSON.stringify(text)}});`;
    provider.setResponses([
      fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'),
    ]);
    time += 2 * HOUR;
    return run(db, time, (w) => integrate(target, w));
  };
  for (const fake of [
    '```md\n## General Tips\n```',
    '   ~~~~md\n~~~\n## General Tips\n~~~~',
    '```\n~~~\n## General Tips',
    '    ## General Tips',
    ' \t## General Tips',
    '- ```\n  ## General Tips\n  ```',
    '```\n```\u00a0\n## General Tips',
    '1. ~~~md\n   ## General Tips\n   ~~~',
    '- Example\n\n  ```\n  ## General Tips\n  ```',
  ]) {
    await assert.rejects(submit(core('').replace('## General Tips', fake)), /Unresolved draft write/);
    assert.equal(db.pending().length, 1);
    assert.equal(db.current().commit, '');
  }
  const valid = [
    '~~~md\n## Example\n~~~~ \t',
    '   ## User Profile',
    '- ```\n  ## Example\n  ```',
    '-\t```',
    '  ## User preferences',
    '1. ~~~md\n   content',
    '## General Tips',
    'Keep this tip.',
  ].join('\n');
  await submit(valid.replaceAll('\n', '\r\n'));
  assert.equal(db.pending().length, 0);
  assert.match(db.current().core, /Keep this tip/);
});

test('large topics and directories remain searchable without scheduling a review', async (t) => {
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
  assert.match(db.current().topics.t1, /文/);
  assert.ok(!('review' in db.current()));
  await run(db, now + 7 * HOUR, async () => assert.fail('unnecessary review'));
  await run(db, now + 14 * HOUR, async () => assert.fail('unchanged'));
});
test('diff body budget excludes the complete manifest and ends at a UTF-8 boundary', () => {
  const limit = 4 * 1024 * 1024;
  const status = 'A\trollout_summaries/a.md\nM\trollout_summaries/b.md\nD\trollout_summaries/c.md\n';
  const prefix =
    '## Status\n\n- added rollout_summaries/a.md\n- modified rollout_summaries/b.md\n- deleted rollout_summaries/c.md\n\n## Diff\n\n';
  const body = 'a'.repeat(limit - 2);
  assert.ok(renderDiff(status, body + 'ab') === prefix + body + 'ab');
  assert.ok(
    renderDiff(status, body + '测') === prefix + body + '\n[workspace diff truncated at 4194304 bytes]\n'
  );
});

test('inspect the diff first and read the full material inside Codemode', async (t) => {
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

  respond('await tools.inspect_memory({id:"diff"});return await tools.update_memory({id:"core",text:"## User Profile"})');
  await assert.rejects(run(db, now + 2 * HOUR, (w) => integrate(target, w)), /Unresolved draft write/);
  assert.equal(db.current().commit, '');

  respond('return await tools.inspect_memory({id:"diff"})');
  await assert.rejects(run(db, now + 4 * HOUR, (w) => integrate(target, w)), /Missing core headings/);
  assert.equal(db.current().commit, '');

  respond(`
    const diff = await tools.inspect_memory({id:"diff"});
    if (!diff.startsWith("## Status") || !diff.includes("## Diff") || !diff.includes("Session: s3") || !diff.slice(diff.lastIndexOf("Session: s3")).includes("x".repeat(5000))) throw Error("incomplete");
    for (const id of ["s2", "s3"]) await tools.inspect_memory({id:"summary:"+id});
    return await tools.update_memory({id:"core",text:${JSON.stringify(core('reviewed'))}});
  `);
  await run(db, now + 6 * HOUR, (w) => {
    assert.ok(w.diff.length > 16000);
    assert.ok(w.diff.includes('- added rollout_summaries/s3.md'));
    return integrate(target, w);
  });
  assert.equal(db.current().core, core('reviewed'));
  assert.ok(db.searchable(60).every((r) => r.done === r.version));
  assert.equal(db.db.prepare('SELECT batch FROM publication').get()!.batch, null);
});
