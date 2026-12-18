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

test('consolidation renews every 90 seconds beyond the original lease and stops on exit', async (t) => {
  const { s, now } = fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  const expires = () => s.db.prepare('SELECT expires FROM publication').get()!.expires;
  s.note('a', 'pending');
  await run(s, now, async (w) => {
    t.mock.timers.tick(89999);
    assert.equal(expires(), now + HOUR);
    t.mock.timers.tick(1);
    assert.equal(expires(), now + HOUR + 90000);
    for (let i = 0; i < 40; i++) t.mock.timers.tick(90000);
    assert.equal(expires(), Date.now() + HOUR);
    assert.equal(s.begin(Date.now()), undefined);
    w.write('core', 'long consolidation');
  });
  t.mock.timers.tick(90000);
  assert.equal(expires(), 0);
  assert.equal(s.current().core, 'long consolidation');
});

test('ownership loss aborts a stale worker even if it tries to return a valid draft', async (t) => {
  const { s, now } = fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  s.note('a', 'pending');
  await assert.rejects(
    run(s, now, async (w) => {
      w.write('core', 'stale');
      s.db.exec("UPDATE publication SET owner='successor', retry=42");
      t.mock.timers.tick(90000);
      assert.equal(w.signal.aborted, true);
    }),
    /Expired ownership/
  );
  assert.equal(s.current().commit, '');
  assert.equal(s.pending().length, 1);
  const row = s.db.prepare('SELECT owner,retry FROM publication').get()!;
  assert.equal(row.owner, 'successor');
  assert.equal(row.retry, 42);
});

test('an expired lease cannot publish even before the next heartbeat', async (t) => {
  const { s, now } = fixture(t);
  s.note('late', 'pending');
  await assert.rejects(
    run(s, now, async (w) => {
      w.write('core', 'late');
      s.db.exec('UPDATE publication SET expires=0');
    }),
    /Expired ownership/
  );
  assert.equal(s.current().commit, '');
  assert.equal(s.pending().length, 1);
});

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
  const success = () => s.db.prepare('SELECT success FROM publication').get()!.success;
  const publishedAt = success();
  const dir = join(repo, s.current().commit);
  rmSync(dir, { recursive: true });
  await run(s, now + 7 * HOUR, async () => assert.fail('same input'));
  assert.equal(readFileSync(join(repo, s.current().commit, 'memory_summary.md'), 'utf8'), 'old');
  assert.equal(success(), publishedAt);
  writeFileSync(join(repo, s.current().commit, 'memory_summary.md'), 'tampered');
  s.note('later', 'remember: new');
  await run(s, now + 7 * HOUR + 1000, async (w) => {
    assert.equal(w.read('core'), 'old');
    assert.doesNotMatch(w.read('diff'), /tampered/);
    w.write('core', 'new');
  });
  assert.equal(s.current().core, 'new');
  const head = join(repo, s.current().commit, '.git', 'HEAD');
  writeFileSync(head, 'broken');
  s.note('repair', 'remember: still works');
  await run(s, now + 21 * HOUR, async (w) => w.write('core', 'recovered'));
  assert.equal(s.current().core, 'recovered');
});
test('a successor after expiry rejects both late extraction and stale publication', async (t) => {
  const { s, now, save } = fixture(t);
  s.observe('v', 'v', now - 10 * HOUR);
  const old = s.claim('v', now)!;
  s.observe('v', 'v', now - 9 * HOUR);
  assert.equal(s.claim('v', now), undefined);
  const successor = s.claim('v', now + HOUR)!;
  s.finish(successor, { slug: 'v', summary: 'new' }, now + HOUR);
  assert.throws(() => s.finish(old, null, now + HOUR), /Stale/);
  assert.throws(() => s.finish(old, { slug: 'v', summary: 'old' }, now + HOUR), /Stale/);
  assert.equal(s.searchable(60)[0].summary, 'new');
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
test('old batch and isolation flags cannot exclude pending updates from a full workspace', async (t) => {
  const { s, now, save } = fixture(t);
  for (let n = 0; n < 257; n++) save('r' + String(n).padStart(3, '0'), now);
  await run(s, now, async (w) => {
    w.write('core', 'initial');
  });
  assert.equal(Object.keys(s.current().inputs).length, 256);
  assert.deepEqual(s.searchable(60).filter((r) => r.done === null).map((r) => r.id), ['r256']);
  const later = now + 8 * HOUR;
  save('r005', later, 'second');
  save('r006', later, 'third');
  s.db.exec(
    'ALTER TABLE publication ADD COLUMN batch INTEGER; ALTER TABLE summaries ADD COLUMN strikes INTEGER DEFAULT 0'
  );
  s.db.exec("UPDATE publication SET batch=1; UPDATE summaries SET strikes=3 WHERE id='r005'");
  await run(s, later, async (w) => {
    assert.ok(w.read('diff').includes('- added rollout_summaries/r256.md'));
    for (const id of ['r005', 'r006']) assert.ok(w.read('diff').includes('- modified rollout_summaries/' + id + '.md'));
    assert.match(w.read('diff'), /second/);
    assert.match(w.read('diff'), /third/);
  });
  assert.equal(Object.keys(s.current().inputs).length, 256);
});

test('a new summary clears idle failure backoff but never bypasses successful cooldown', async (t) => {
  const { s, now, save } = fixture(t);
  save('a', now);
  s.note('n', 'remember: note');
  await assert.rejects(
    run(s, now, async () => {
      throw new DOMException('limit', 'TimeoutError');
    })
  );
  assert.equal(s.pending().length, 1);
  assert.equal(s.begin(now + 1000), undefined);
  save('b', now + 2000);
  await run(s, now + 3000, async (w) => {
    w.write('core', 'note');
  });
  assert.deepEqual(Object.keys(s.current().inputs).sort(), ['a', 'b']);
  assert.equal(s.pending().length, 0);
  save('c', now + 4000);
  assert.equal(s.begin(now + 5000), undefined);
});

test('repeated failures never quarantine a single version or separate it from notes', async (t) => {
  const { s, now, save } = fixture(t);
  save('a', now);
  for (let i = 0; i < 4; i++) {
    if (i === 3) s.note('new', 'pending');
    await assert.rejects(
      run(s, now + i * 2 * HOUR, async () => {
        throw new DOMException('timeout', 'TimeoutError');
      }),
      { name: 'TimeoutError' }
    );
  }
  await run(s, now + 8 * HOUR, async (w) => {
    w.write('core', 'note');
  });
  assert.deepEqual(Object.keys(s.current().inputs), ['a']);
  assert.equal(s.pending().length, 0);
});
