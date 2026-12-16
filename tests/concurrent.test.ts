import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';

test('concurrent Pi processes cold-start one WAL database and hold two extractions and a single publication', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-race-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const start = Date.now() + 700;
  const children = Array.from(
    { length: 6 },
    (_, i) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `
 import {Store,HOUR} from './src/store.ts'
 const ms=Number(process.argv[3])
 await new Promise(r=>setTimeout(r,ms-Date.now()))
 const s=new Store(process.argv[1]);s.active(ms)
 const id=process.argv[2];s.observe(id,id,ms-7*HOUR)
 console.log(Number(!!s.claim(id,ms)), Number(!!s.begin(ms)))
 s.db.close()
 `,
            root,
            String(i),
            String(start),
          ],
          { cwd: new URL('..', import.meta.url) }
        );
        let stdout = '',
          stderr = '';
        child.stderr.on('data', (x) => (stderr += x));
        child.stdout.on('data', (x) => (stdout += x));
        child.on('close', (code) => (code === 0 ? resolve(stdout.trim()) : reject(Error(stderr))));
      })
  );
  const results = await Promise.allSettled(children);
  for (const x of results) if (x.status === 'rejected') throw x.reason;
  const db = new Store(root);
  try {
    for (const [table, n] of [
      ['days', 1],
      ['sessions WHERE owner IS NOT NULL', 2],
      ['publication WHERE owner IS NOT NULL', 1],
    ] as const)
      assert.equal(db.db.prepare('SELECT count(*) n FROM ' + table).get()!.n, n);
  } finally {
    db.db.close();
  }
});
