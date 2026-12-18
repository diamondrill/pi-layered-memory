import type { Entry } from './extract.ts';

export function zone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
export function localTime(ms: number | null) {
  if (ms === null) return 'unknown';
  const instant = new Date(ms);
  const offset = -instant.getTimezoneOffset();
  const local = new Date(ms + offset * 60000).toISOString().slice(0, -1);
  const hh = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
  const mm = String(Math.abs(offset) % 60).padStart(2, '0');
  return local + (offset >= 0 ? '+' : '-') + hh + ':' + mm;
}
export function entryTime(value: unknown) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
// Pi records the message itself before appending its JSONL envelope.
export function messageTime(e: Entry) {
  const ms = e.message?.timestamp;
  if (typeof ms === 'number' && Number.isFinite(new Date(ms).getTime())) return ms;
  return entryTime(e.timestamp);
}
export type SessionSource = { createdAt: number | null; entries: Entry[] };
export function lastActivity(entries: Entry[]) {
  let latest: number | null = null;
  for (const e of entries) {
    if (e.type !== 'message' || !e.message || !['user', 'assistant'].includes(e.message.role)) continue;
    const ms = messageTime(e);
    if (ms !== null) latest = Math.max(latest ?? ms, ms);
  }
  return latest;
}
export function summaryTimes(source: SessionSource, summary: string) {
  const refs = new Set(Array.from(summary.matchAll(/\[msg:([\w-]+)\]/g), (m) => m[1]));
  const evidence: string[] = [];
  const latest = lastActivity(source.entries);
  for (const e of source.entries) {
    if (e.type !== 'message' || !e.message) continue;
    const ms = messageTime(e);
    if (refs.has(e.id)) evidence.push(e.id + '=' + localTime(ms));
  }
  const timing = [
    'Display timezone: ' + zone(),
    'Session created: ' + localTime(source.createdAt),
    'Last conversation activity: ' + localTime(latest),
    'Cited message times: ' + evidence.join('; '),
  ].join('\n');
  return { timing, activity: latest ?? source.createdAt };
}
