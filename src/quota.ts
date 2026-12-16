import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { blocked } from './config.ts';
import type { Store } from './store.ts';
import type { Target } from './models.ts';

type ResponseInfo = { status: number; headers: Record<string, string> };
type Model = Target['model'];
export class QuotaStop extends Error {}
export function observe(db: Store, provider: string, r: ResponseInfo) {
  if (!blocked(r.status, r.headers)) return;
  const h = new Headers(r.headers),
    now = Date.now();
  const retry = h.get('retry-after');
  let until = now + 60000;
  if (retry) until = (Number(retry) > 0 ? now + Number(retry) * 1000 : Date.parse(retry)) || until;
  for (const [key, v] of h.entries()) {
    if (key.endsWith('used-percent') && Number(v) > 75) {
      const reset = Number(h.get(key.replace('used-percent', 'reset-after-seconds')));
      if (Number.isFinite(reset) && reset > 0) until = Math.max(until, now + reset * 1000);
    }
  }
  db.db
    .prepare(
      'INSERT INTO limits VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET until=max(until,excluded.until)'
    )
    .run(provider, until);
}

async function available(model: Model, registry: ModelRegistry, signal: AbortSignal) {
  const p = model.provider;
  let url: string;
  if (p === 'deepseek' && model.baseUrl === 'https://api.deepseek.com')
    url = 'https://api.deepseek.com/user/balance';
  else if (
    p === 'openai-codex' &&
    model.baseUrl === 'https://chatgpt.com/backend-api' &&
    registry.isUsingOAuth(model)
  )
    url = 'https://chatgpt.com/backend-api/wham/usage';
  else if (p === 'anthropic' && model.baseUrl === 'https://api.anthropic.com' && registry.isUsingOAuth(model))
    url = 'https://api.anthropic.com/api/oauth/usage';
  else return true;
  const auth = await registry.getApiKeyAndHeaders(model);
  if (!auth.ok || !auth.apiKey || (auth.baseUrl && auth.baseUrl !== model.baseUrl)) return true;
  const headers = new Headers({ Authorization: 'Bearer ' + auth.apiKey });
  if (p === 'anthropic') headers.set('anthropic-beta', 'oauth-2025-04-20');
  try {
    if (p === 'openai-codex') {
      const jwt = auth.apiKey.split('.')[1];
      const id =
        jwt &&
        JSON.parse(Buffer.from(jwt, 'base64url').toString())?.['https://api.openai.com/auth']
          ?.chatgpt_account_id;
      if (typeof id === 'string' && id) headers.set('ChatGPT-Account-Id', id);
    }
    const response = await fetch(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return response.status !== 429 && response.status !== 402;
    }
    const body = await response.json();
    if (p === 'deepseek') return body?.is_available !== false;
    if (p === 'anthropic')
      return !Object.values(body ?? {}).some(
        (item) => item && typeof item === 'object' && 'utilization' in item && Number(item.utilization) > 75
      );
    const windows = [body?.rate_limit];
    if (Array.isArray(body?.additional_rate_limits))
      for (const x of body.additional_rate_limits) windows.push(x?.rate_limit);
    return !windows.some(
      (w) =>
        w?.limit_reached === true ||
        w?.allowed === false ||
        w?.primary_window?.used_percent > 75 ||
        w?.secondary_window?.used_percent > 75
    );
  } catch (err) {
    signal.throwIfAborted();
    if (err instanceof TypeError || err instanceof SyntaxError || err instanceof DOMException) return true;
    throw err;
  }
}

// A direct Pi call may select a different physical provider on each turn.
export function quota(db: Store, registry: ModelRegistry, signal: AbortSignal) {
  const probes = new Map<string, Promise<boolean>>();
  let stopped = false;
  const check = async (model: Model) => {
    signal.throwIfAborted();
    if (stopped) return false;
    if (db.db.prepare('SELECT 1 FROM limits WHERE provider=? AND until>?').get(model.provider, Date.now()))
      return false;
    if (model.api === 'pi-virtual') return true;
    const key = model.provider + ' ' + model.baseUrl;
    if (!probes.has(key)) probes.set(key, available(model, registry, signal));
    return probes.get(key)!;
  };
  return {
    check,
    get stopped() {
      return stopped;
    },
    async guard(model: Model) {
      if (!(await check(model))) {
        stopped = true;
        throw new QuotaStop('Quota protected');
      }
      signal.throwIfAborted();
    },
    response(r: ResponseInfo, model: Model) {
      observe(db, model.provider, r);
      if (blocked(r.status, r.headers)) stopped = true;
    },
  };
}
