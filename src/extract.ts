import { open, type FileHandle } from 'node:fs/promises';
import { constants } from 'node:fs';
import { entryTime, localTime, messageTime, zone } from './time.ts';

export type Entry = {
  id: string;
  parentId: string | null;
  type: string;
  timestamp?: string;
  customType?: string;
  content?: string;
  details?: { name?: string; status?: string; exitCode?: number };
  message?: {
    role: string;
    timestamp?: number;
    content: string | { type: string; text?: string; id?: string; name?: string; arguments?: unknown }[];
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
  };
};
function parseHeader(line: string) {
  const header = JSON.parse(line);
  if (header?.type !== 'session' || typeof header.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(header.id))
    throw new SyntaxError('Unexpected session header');
  return header;
}

// Match Pi's 1 MiB discovery limit. Positional reads leave the transcript at offset zero.
async function readHeader(handle: FileHandle) {
  const limit = 1024 * 1024;
  const parts: Buffer[] = [];
  let scanned = 0;
  while (scanned < limit) {
    const block = Buffer.allocUnsafe(Math.min(4096, limit - scanned));
    const { bytesRead } = await handle.read(block, 0, block.length, scanned);
    if (!bytesRead) break;
    const data = block.subarray(0, bytesRead);
    const end = data.indexOf(10);
    parts.push(end < 0 ? data : data.subarray(0, end));
    if (end >= 0) break;
    scanned += bytesRead;
  }
  // At the exact limit only EOF is valid; do not include the probe in the header.
  if (scanned === limit && (await handle.read(Buffer.alloc(1), 0, 1, scanned)).bytesRead)
    throw new SyntaxError('Session header too large');
  return parseHeader(Buffer.concat(parts).toString('utf8'));
}

// Pi can keep an explicit file path when creating a new session.
export async function sessionId(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return (await readHeader(handle)).id;
  } finally {
    await handle.close();
  }
}
export async function branch(path: string, id: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let lines: string[];
  try {
    // A retry or direct recall can bypass discovery.
    if ((await readHeader(handle)).id !== id) throw new SyntaxError('Unexpected session header');
    lines = (await handle.readFile('utf8')).trimEnd().split('\n');
  } finally {
    await handle.close();
  }
  const header = parseHeader(lines.shift()!);
  if (header.id !== id) throw new SyntaxError('Unexpected session header');
  return {
    createdAt: entryTime(header.timestamp),
    entries: activeBranch(lines.map((line) => JSON.parse(line))),
  };
}
function evidence(e: Entry): Entry {
  if (e.type !== 'custom_message') return e;
  if (e.customType === 'subagent-notify' && typeof e.content === 'string')
    return { ...e, type: 'message', message: { role: 'other-agent', content: e.content } };
  if (e.customType === 'background-task-notification' && e.details) {
    const { name, status, exitCode } = e.details;
    if (name && status)
      return {
        ...e,
        type: 'message',
        message: { role: 'context', content: JSON.stringify({ name, status, exitCode }) },
      };
  }
  return e;
}
function activeBranch(entries: Entry[]) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const out: Entry[] = [];
  let e = entries.at(-1);
  while (e) {
    out.push(evidence(e));
    byId.delete(e.id);
    if (!e.parentId) break;
    e = byId.get(e.parentId);
    if (!e) throw new SyntaxError('Invalid session ancestry');
  }
  return out.reverse();
}
export function plain(e: Entry) {
  const content = e.message?.content;
  return typeof content === 'string'
    ? content
    : (content ?? [])
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
}
export function redact(text: string) {
  return text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      '[redacted]'
    )
    .replace(/\b(?:Bearer|Basic)\s+[\w.+/=-]{8,}/gi, '[redacted]')
    .replace(
      /(\b(?:[\w-]*api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization|cookie|token|signature|x-amz-signature)\b["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&}]+)/gi,
      '$1[redacted]'
    )
    .replace(/\b(?:sk-[\w-]{14,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|AKIA[A-Z0-9]{16})\b/g, '[redacted]')
    .replace(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi, '$1[redacted]@');
}
export function userText(e: Entry) {
  const s = plain(e).trim();
  if (
    /^(?:The conversation history before this point was compacted|# AGENTS\.md instructions|Inspect subagent updates above\.)/.test(
      s
    )
  )
    return '';
  if (s.startsWith('<skill ')) return s.replace(/^<skill [^\n]+>\n[\s\S]*?\n<\/skill>\s*/, '').trim();
  if (s.includes('<!-- pi-goal-prompt:'))
    return s.match(/<goal_objective>\s*([\s\S]*?)\s*<\/goal_objective>/)?.[1] ?? '';
  return s;
}
function clip(text: string, max: number) {
  const buf = Buffer.from(text);
  if (buf.length <= max) return text;
  const size = Math.floor((max - 48) / 2);
  let left = size,
    right = buf.length - size;
  while ((buf[left] & 192) === 128) left--;
  while ((buf[right] & 192) === 128) right++;
  return buf.subarray(0, left).toString() + '\n[... omitted ...]\n' + buf.subarray(right).toString();
}
export function select(entries: Entry[], budget: number) {
  const header =
    'Message timestamps in ' +
    zone() +
    ' (display timezone). Resolve relative dates against each message, not the extraction date.\n';
  budget -= Buffer.byteLength(header);
  const rows: { index: number; rank: number; line: string }[] = [];
  const calls = new Map<string, { source: string; name?: string; question?: string }>();
  const goals = new Set<string>();
  for (const [index, e] of activeBranch(entries).entries()) {
    const m = e.message;
    if (e.type !== 'message' || !m) continue;
    let rank = 0,
      label = m.role,
      question = '';
    if (m.role === 'assistant') {
      const tools = Array.isArray(m.content) ? m.content.filter((x) => x.type === 'toolCall') : [];
      for (const t of tools)
        if (
          t.id &&
          ![
            'memory_note',
            'memory_read',
            'memory_search',
            'session_read',
            'memory_write',
            'memory_forget',
            'memory_status',
            'memory_restore',
            'scratchpad',
          ].includes(t.name ?? '')
        )
          calls.set(t.id, {
            name: t.name,
            source: `${e.id}:${t.name}`,
            question: t.name === 'ask_user_question' ? JSON.stringify(t.arguments) : undefined,
          });
      rank = tools.length ? 3 : 1;
    } else if (m.role === 'toolResult') {
      const source = calls.get(m.toolCallId ?? '');
      if (!source || (m.toolName && source.name !== m.toolName)) continue;
      calls.delete(m.toolCallId!);
      rank = source.question ? 0 : 5;
      label +=
        ' for ' + source.source + (m.isError === true ? ' error' : m.isError === false ? ' success' : '');
      if (source.question) question = source.question + '\n';
    } else if (m.role === 'other-agent') rank = 2;
    else if (m.role === 'context') rank = 4;
    else if (m.role !== 'user') continue;
    if (!/^[\w-]+$/.test(e.id)) throw new SyntaxError('Invalid message id');
    const body = m.role === 'user' ? userText(e) : plain(e);
    if (!body.trim()) continue;
    if (m.role === 'user' && plain(e).includes('<!-- pi-goal-prompt:')) {
      if (goals.has(body)) continue;
      goals.add(body);
    }
    const text = redact(question + body)
      .replace(/[\r\u2028\u2029]\n?/g, '\n')
      .replace(/\n\[/g, '\n [');
    rows.push({
      index,
      rank,
      line:
        '[' +
        e.id +
        ' ' +
        label +
        ' ' +
        localTime(messageTime(e)) +
        '] ' +
        clip(text, m.role === 'toolResult' ? 8000 : 15000) +
        '\n',
    });
  }
  let remainingTools = 100000;
  const kept = [];
  for (const row of rows.sort((a, b) => a.rank - b.rank || b.index - a.index)) {
    const n = Buffer.byteLength(row.line);
    if (n > budget || (row.rank === 5 && n > remainingTools)) continue;
    if (row.rank === 5) remainingTools -= n;
    kept.push(row);
    budget -= n;
  }
  if (!kept.some((x) => x.rank === 0)) throw Error('No user messages fit the extraction window');
  return (
    header +
    kept
      .sort((a, b) => a.index - b.index)
      .map((x) => x.line)
      .join('')
  );
}
export function decode(text: string, input?: string) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    if (e instanceof SyntaxError) throw new SyntaxError('Invalid extraction JSON');
    throw e;
  }
  if (
    !obj ||
    Object.keys(obj).length !== 2 ||
    typeof obj.rollout_summary !== 'string' ||
    typeof obj.rollout_slug !== 'string'
  )
    throw Error('Invalid extraction schema');
  const { rollout_summary: summary, rollout_slug: slug } = obj;
  if (summary === '' && slug === '') return null;
  if (!summary.trim() || !slug.trim() || /[\\/\x00-\x1f]|^\./.test(slug))
    throw Error('Invalid extraction result');
  if (redact(summary) !== summary || redact(slug) !== slug) throw Error('Possible secret in summary');
  const retained = clip(summary, 9000);
  if (input !== undefined) {
    const ids = new Set(Array.from(input.matchAll(/^\[([\w-]+) /gm), (m) => m[1]));
    const refs = Array.from(retained.matchAll(/\[msg:([\w-]+)\]/g), (m) => m[1]);
    if (refs.length !== retained.split('[msg:').length - 1) throw Error('Malformed message citation');
    if (!refs.length || refs.some((id) => !ids.has(id))) throw Error('Missing or unknown source message id');
  }
  return { summary: retained, slug };
}
