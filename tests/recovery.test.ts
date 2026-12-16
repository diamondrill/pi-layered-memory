import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { Store, HOUR } from '../src/store.ts';
import { run } from '../src/workspace.ts';
function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-publish-'));
  const s = new Store(root),
    now = Date.now(),
    repo = join(root, 'workspace');
  t.after(() => {
    s.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const save = (id: string, ms: number, summary = id) => {
    s.observe(id, id, ms - 8 * HOUR);
    s.finish(s.claim(id, ms)!, { slug: id, summary }, ms);
  };
  return { root, repo, s, now, save };
}

test('refuse symbolic workspace roots without touching the link target', async (t) => {
  const { root, repo, s, now, save } = fixture(t);
  const target = join(root, 'elsewhere');
  mkdirSync(target);
  symlinkSync(target, repo, process.platform === 'win32' ? 'junction' : 'dir');
  save('a', now);
  await assert.rejects(
    run(s, now, async (w) => w.write('core', 'bad')),
    /symbolic/i
  );
  assert.deepEqual(readdirSync(target), []);
});
test('SIGKILL during worker, after rename and after transaction: only committed version is recoverable', async (t) => {
  const { root, s, now, save, repo } = fixture(t);
  save('a', now);
  await run(s, now, async (w) => w.write('core', 'old'));
  for (const [i, phase] of ['worker', 'rename', 'commit'].entries()) {
    const start = now + (i + 1) * 16 * HOUR;
    s.note(phase, 'remember: ' + phase);
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
 import {Store} from './src/store.ts';import {run} from './src/workspace.ts';
 import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module'
 const db=new Store(process.argv[1]),phase=process.argv[2],die=()=>process.kill(process.pid,'SIGKILL')
 const rename=fs.renameSync
 fs.renameSync=(...a)=>{rename(...a);if(phase==='rename')die()}
 syncBuiltinESMExports()
 const tx=db.tx.bind(db)
 db.tx=fn=>{const x=tx(fn);if(phase==='commit'&&db.current().core===phase)die();return x}
 await run(db,Number(process.argv[3]),async w=>{w.write('core',phase);if(phase==='worker')die()})
 `,
        root,
        phase,
        String(start),
      ],
      { encoding: 'utf8', cwd: new URL('..', import.meta.url) }
    );
    if (process.platform === 'win32') assert.equal(child.status, 1, child.stderr);
    else assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.equal(s.current().core, phase === 'commit' ? phase : 'old');
    assert.equal(s.pending().length, phase === 'commit' ? 0 : 1);
    await run(s, start + 10, async () => assert.fail('live lease or cooldown'));
    await run(s, start + 7 * HOUR, async (w) => {
      assert.equal(w.read('core'), 'old');
      w.write('core', 'old');
    });
    assert.deepEqual(readdirSync(repo), [s.current().commit]);
  }
});
test('lost backing files regenerate from SQLite without feeding old material as new', async (t) => {
  const { s, now, save, repo } = fixture(t);
  save('a', now);
  await run(s, now, async (w) => w.write('core', 'old'));
  const dir = join(repo, s.current().commit);
  rmSync(dir, { recursive: true });
  await run(s, now + 7 * HOUR, async () => assert.fail('same input'));
  assert.equal(readFileSync(join(repo, s.current().commit, 'memory_summary.md'), 'utf8'), 'old');
  writeFileSync(join(repo, s.current().commit, 'memory_summary.md'), 'tampered');
  s.note('later', 'remember: new');
  await run(s, now + 14 * HOUR, async (w) => {
    assert.equal(w.read('core'), 'old');
    assert.doesNotMatch(w.diff, /tampered/);
    w.write('core', 'new');
  });
  assert.equal(s.current().core, 'new');
  const head = join(repo, s.current().commit, '.git', 'HEAD');
  writeFileSync(head, 'broken');
  s.note('repair', 'remember: still works');
  await run(s, now + 21 * HOUR, async (w) => w.write('core', 'recovered'));
  assert.equal(s.current().core, 'recovered');
});
test('superseding a leased version permits replacement and rejects late publication', async (t) => {
  const { s, now, save } = fixture(t);
  s.observe('v', 'v', now - 10 * HOUR);
  const old = s.claim('v', now)!;
  save('v', now);
  assert.throws(() => s.finish(old, null, now));
  await run(s, now, async (w) => w.write('core', 'first'));
  s.note('change', 'remember: update');
  await assert.rejects(
    run(s, now + 8 * HOUR, async (w) => {
      w.write('core', 'wrong');
      save('v', now + 8 * HOUR, 'changed');
    }),
    /Stale/
  );
  assert.equal(s.current().core, 'first');
  assert.equal(s.pending().length, 1);
});
test('shrinking a full workspace preserves deferred old versions before unrelated filler', async (t) => {
  const { s, now, save, repo } = fixture(t);
  for (let n = 0; n < 257; n++) save('r' + String(n).padStart(3, '0'), now);
  await run(s, now, async (w) => {
    assert.equal(w.inputs.length, 256);
    w.write('core', 'initial');
  });
  const later = now + 8 * HOUR;
  save('r005', later, 'second');
  save('r006', later, 'third');
  s.db.exec('UPDATE publication SET batch=1');
  await run(s, later, async (w) => {
    assert.deepEqual(w.inputs, ['r256']);
    assert.doesNotMatch(w.diff, /r005|r006/);
  });
  assert.equal(Object.keys(s.current().inputs).length, 256);
  assert.match(readFileSync(join(repo, s.current().commit, 'rollout_summaries', 'r006.md'), 'utf8'), /r006$/);
  await run(s, later + 7 * HOUR, async (w) => {
    assert.deepEqual(w.inputs, ['r005', 'r006']);
    assert.match(w.diff, /second/);
    assert.match(w.diff, /third/);
  });
});
test('an unrelated failure breaks a timeout streak, and notes are not blamed on a single summary', async (t) => {
  const { s, now, save } = fixture(t);
  save('a', now);
  const fail = (i: number, name = 'TimeoutError') =>
    assert.rejects(
      run(s, now + i * 2 * HOUR, async () => {
        throw new DOMException('limit', name);
      })
    );
  await fail(0);
  await fail(1);
  await fail(2, 'NetworkError');
  assert.equal(s.searchable(60)[0].strikes, 0);
  s.note('n', 'remember: note');
  await fail(3);
  assert.equal(s.searchable(60)[0].strikes, 0);
  await run(s, now + 8 * HOUR, async (w) => {
    assert.deepEqual(w.inputs, []);
    w.write('core', 'note');
  });
  assert.equal(s.pending().length, 0);
  await run(s, now + 15 * HOUR, async (w) => {
    assert.deepEqual(w.inputs, ['a']);
  });
});
