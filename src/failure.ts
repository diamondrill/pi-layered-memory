// Never persist arbitrary exception text, names, provider payloads or paths.
const known = new Map([
  ['Session header too large', 'input:header_too_large'],
  ['Unexpected session header', 'input:invalid_header'],
  ['Invalid session ancestry', 'input:invalid_ancestry'],
  ['Invalid message id', 'input:invalid_message_id'],
  ['No user messages fit the extraction window', 'input:budget'],
  ['Session changed before extraction', 'input:changed'],
  ['Session changed during extraction', 'store:changed'],
  ['Stale extraction', 'store:stale'],
  ['Extraction did not finish: length', 'request:length'],
  ['Extraction did not finish: aborted', 'request:aborted'],
  ['Invalid extraction JSON', 'output:invalid_json'],
  ['Invalid extraction schema', 'output:invalid_schema'],
  ['Invalid extraction result', 'output:invalid_result'],
  ['Possible secret in summary', 'output:secret'],
  ['Malformed message citation', 'output:malformed_citation'],
  ['Missing or unknown source message id', 'output:invalid_citation'],
  ['Incomplete consolidation', 'consolidation:incomplete'],
  ['Incomplete diff coverage', 'consolidation:partial_diff'],
  ['Incomplete topic review', 'consolidation:partial_review'],
  ['Unresolved draft write', 'consolidation:write_failed'],
  ['Missing request acknowledgment', 'consolidation:missing_receipt'],
  ['Missing core', 'consolidation:missing_core'],
  ['Consolidation limit', 'consolidation:limit'],
  ['Turn limit', 'consolidation:limit'],
  ['Expired ownership', 'consolidation:expired'],
  ['Stale material', 'consolidation:stale'],
  ['Stale baseline', 'consolidation:stale'],
]);

export function failureCode(stage: string, error: unknown) {
  if (error instanceof Error) {
    const code = known.get(error.message);
    if (code) return code;
    const http = /^Extraction HTTP ([45]\d\d)$/.exec(error.message);
    if (http) return 'request:http_' + http[1];
    if (
      'code' in error &&
      ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT'].includes(String(error.code))
    )
      return stage + ':network';
    if ('code' in error && error.code === 'ERR_SQLITE_ERROR') return stage + ':sqlite';
    if ('code' in error && error.code === 'ENOENT') return stage + ':not_found';
    if ('code' in error && error.code === 'EACCES') return stage + ':access_denied';
    if (error instanceof DOMException && error.name === 'TimeoutError') return stage + ':timeout';
    if (error instanceof SyntaxError) return stage + ':invalid_json';
  }
  return stage === 'request' ? 'request:provider' : stage + ':unknown';
}
