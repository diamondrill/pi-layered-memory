import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Store, HOUR } from '../src/store.ts';
import { recall } from '../src/recall.ts';
import { schedule } from '../src/schedule.ts';
import { ModelRuntime, ModelRegistry } from '@earendil-works/pi-coding-agent';
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai';
test('search 30/60 day windows, pagination, purge after 60 active days only', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-retain-')),
    db = new Store(root),
    now = Date.UTC(2026, 9, 30, 6);
  t.after(() => {
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (let i = 0; i < 61; i++) {
    const v = now - i * 24 * HOUR;
    db.active(v);
    db.observe('s' + i, 'ignore', v);
    db.finish(db.claim('s' + i, now + 9 * HOUR)!, { summary: 'term ' + i, slug: 'match' }, now + 9 * HOUR);
  }
  const find = (all: boolean, offset: number) =>
    JSON.parse(recall(db, 'memory_search', { query: 'TERM', all, offset }));
  assert.equal(find(false, 20).next, null);
  assert.equal(find(false, 30).matches.length, 0);
  assert.equal(find(true, 50).matches.at(-1).id, 'summary:s59');
  assert.equal(find(true, 60).matches.length, 0);
  db.prune();
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM summaries').get()!.n, 60);
  assert.throws(() => recall(db, 'memory_read', { id: 'summary:s60' }));
});
test('old file touched yesterday and generated handoff have no paid work; a just-active file waits', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-activity-')),
    db = new Store(root),
    now = Date.now();
  t.after(() => {
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const sessions = join(root, 'sessions'),
    project = join(sessions, 'project');
  mkdirSync(project, { recursive: true });
  for (let i = 0; i < 11; i++) db.active(now - i * 24 * HOUR);
  for (const [i, event] of [now - 20 * 24 * HOUR, now - 7 * HOUR, now - HOUR].entries()) {
    const id = '00000000-0000-0000-0000-00000000000' + i;
    const file = join(project, 'sample_' + id + '.jsonl');
    writeFileSync(
      file,
      JSON.stringify({ id, type: 'session' }) +
        '\n' +
        JSON.stringify({
          type: 'message',
          id: 'a',
          parentId: null,
          message: {
            role: 'user',
            timestamp: event,
            content: i === 1 ? 'Inspect subagent updates above. Answer now' : 'hi',
          },
        }) +
        '\n'
    );
    utimesSync(file, (now - 7 * HOUR) / 1000, (now - 7 * HOUR) / 1000);
  }
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(root, 'auth.json'),
    modelsStorePath: join(root, 'catalog'),
    refreshOnCreate: false,
  });
  const provider = fauxProvider({ models: [{ id: 'f', contextWindow: 120000 }] });
  runtime.registerNativeProvider(provider.provider);
  provider.setResponses([fauxAssistantMessage('{"rollout_summary":"","rollout_slug":""}')]);
  const targets = {
    extraction: {
      registry: new ModelRegistry(runtime),
      model: provider.getModel(),
      thinking: 'low' as const,
    },
  };
  await schedule(db, sessions, 'active', targets, now);
  await schedule(db, sessions, 'active', targets, now);
  assert.equal(provider.state.callCount, 0);
  assert.equal(db.db.prepare('SELECT count(*) n FROM sessions WHERE attempts>0').get()!.n, 0);
});
