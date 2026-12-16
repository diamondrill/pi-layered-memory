import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { writeFileSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
const [bin, root] = process.argv.slice(2);
const fixture = root + '/agent/extensions/fixture.ts';
writeFileSync(
  fixture,
  `
import {fauxProvider,fauxAssistantMessage,fauxToolCall,getCurrentSystemPrompt} from '@earendil-works/pi-ai'
export default function(pi){
 const f=fauxProvider({models:[{id:'pair',contextWindow:128000}]})
 pi.registerProvider(f.provider)
 f.setResponses([fauxAssistantMessage(fauxToolCall('memory_note',{action:'remember',body:process.env.MARK},{id:'memo'+process.pid}),{stopReason:'toolUse'}),fauxAssistantMessage('saved'),ctx=>{
 const s=getCurrentSystemPrompt(ctx.messages)??''
 return fauxAssistantMessage(s.includes('pair-first')&&s.includes('pair-second')?'both-visible':'missing')
 }])
}
`
);
writeFileSync(root + '/agent/auth.json', JSON.stringify({ faux: { type: 'api_key', key: 'mock' } }));
const clients = [];
function open(mark) {
  const c = spawn(bin, ['--mode', 'rpc', '--model', 'faux/pair'], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: root + '/home',
      PI_CODING_AGENT_DIR: root + '/agent',
      PI_OFFLINE: '1',
      MARK: mark,
    },
    timeout: 20000,
  });
  clients.push(c);
  const lines = createInterface({ input: c.stdout })[Symbol.asyncIterator]();
  c.stderr.on('data', (x) => process.stderr.write(x));
  return async (message) => {
    c.stdin.write(JSON.stringify({ type: 'prompt', message }) + '\n');
    let result = '';
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw Error('CLI terminated before agent_settled');
      const e = JSON.parse(value);
      if (e.type === 'response' && !e.success) throw Error(JSON.stringify(e));
      if (e.type === 'message_end' && e.message.role === 'assistant')
        result = e.message.content.map((x) => x.text ?? '').join('');
      if (e.type === 'agent_settled') return result;
    }
  };
}
try {
  const pair = ['pair-first', 'pair-second'].map(open);
  assert.deepEqual(await Promise.all(pair.map((c) => c('remember this label'))), ['saved', 'saved']);
  assert.deepEqual(await Promise.all(pair.map((c) => c('are both labels visible?'))), [
    'both-visible',
    'both-visible',
  ]);
  const db = new DatabaseSync(root + '/agent/pi-memory/state.sqlite', { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM notes WHERE applied=0').get().n, 2);
    assert.equal(db.prepare('SELECT count(*) n FROM days').get().n, 0);
  } finally {
    db.close();
  }
  console.log('two CLI processes: both notes visible to both clients; RPC scheduled no inference');
} finally {
  await Promise.all(
    clients.map(
      (c) =>
        new Promise((resolve) => {
          if (c.exitCode !== null || c.signalCode) return resolve();
          c.once('close', resolve);
          c.stdin.end();
        })
    )
  );
  unlinkSync(fixture);
}
