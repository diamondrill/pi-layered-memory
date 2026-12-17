import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { branch, select } from '../src/extract.ts';
import { Store, HOUR } from '../src/store.ts';
import { run } from '../src/workspace.ts';
import { original, recall } from '../src/recall.ts';

test('Shanghai midnight: a late write, fallback timestamp, session header and publication are distinct', async (t) => {
  const tz = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  const root = mkdtempSync(join(tmpdir(), 'pi-memory-clock-'));
  const db = new Store(root);
  t.after(() => {
    db.db.close();
    rmSync(root, { recursive: true, force: true });
    if (tz) process.env.TZ = tz;
    else delete process.env.TZ;
  });
  const path = join(root, 'sid.jsonl');
  const data = [
    { type: 'session', id: 'sid', timestamp: '2026-12-08T11:22:33Z' },
    {
      type: 'message',
      id: 'early',
      parentId: null,
      timestamp: '2026-12-08T16:00:01Z',
      message: { role: 'user', timestamp: Date.parse('2026-12-08T15:59:59.123Z'), content: '今天安装了。' },
    },
    {
      type: 'message',
      id: 'late',
      parentId: 'early',
      timestamp: '2026-12-08T16:01:02Z',
      message: { role: 'assistant', content: '昨晚安装，今天迁移。' },
    },
    {
      type: 'message',
      id: 'tool',
      parentId: 'late',
      timestamp: '2026-12-09T17:00:00Z',
      message: { role: 'toolResult', content: 'ignored' },
    },
  ];
  writeFileSync(path, data.map((x) => JSON.stringify(x)).join('\n'));
  const { entries, createdAt } = await branch(path, 'sid');
  const input = select(entries, 10000);
  assert.match(input, /Asia\/Shanghai/);
  assert.match(input, /early user.*2026-12-08T23:59:59.123\+08:00/);
  assert.match(input, /late assistant.*2026-12-09T00:01:02.000\+08:00/);
  const now = Date.parse('2026-12-14T00:00:00Z');
  db.observe('sid', path, now - 7 * HOUR);
  db.finish(
    db.claim('sid', now)!,
    { slug: 'two-days', summary: 'installed [msg:early], migrated [msg:late]' },
    now,
    { createdAt, entries }
  );
  await run(db, now, async (w) => {
    const text = w.read('summary:sid');
    for (const stamp of [
      'Session created: 2026-12-08T19:22:33.000+08:00',
      'Last conversation activity: 2026-12-09T00:01:02.000+08:00',
      'early=2026-12-08T23:59:59.123+08:00',
      'late=2026-12-09T00:01:02.000+08:00',
    ]) {
      assert.ok(text.includes(stamp), stamp);
      assert.ok(w.read('diff').includes(stamp), stamp);
    }
    assert.equal(recall(db, 'memory_read', { id: 'summary:sid' }), text);
    assert.ok(!text.includes('2026-12-14'));
    w.write('core', 'Memory');
  });
  assert.match(await original(db, 'sid', 'early'), /23:59:59.123\+08:00/);
});

test('unknown time stays unknown, and the transcript budget includes time labels', () => {
  const input = select(
    [
      {
        id: 'u',
        parentId: null,
        type: 'message',
        timestamp: 'invalid',
        message: { role: 'user', content: 'hi' },
      },
    ],
    300
  );
  assert.match(input, /unknown/);
  assert.ok(Buffer.byteLength(input) <= 300);
});

test('daylight saving fold preserves two distinct local offsets', (t) => {
  const tz = process.env.TZ;
  process.env.TZ = 'America/New_York';
  t.after(() => {
    if (tz) process.env.TZ = tz;
    else delete process.env.TZ;
  });
  const s = select(
    ['05', '06'].map((h, i) => ({
      id: String(i),
      parentId: i ? '0' : null,
      type: 'message',
      timestamp: '2026-11-01T' + h + ':30:00Z',
      message: { role: 'user', content: 'time' },
    })),
    500
  );
  assert.match(s, /01:30:00.000-04:00/);
  assert.match(s, /01:30:00.000-05:00/);
});
