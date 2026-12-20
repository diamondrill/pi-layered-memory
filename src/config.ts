import { parse, type ParseError } from 'jsonc-parser';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Target } from './models.ts';

export const DEFAULT_CLAIMS = 2;
const DEFAULT_RESERVE = 25;
const modelId = /^\S+\/\S+$/;

function reserve(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100)
    throw Error('Expected minRateLimitRemainingPercent to be an integer from 0 to 100');
  return value;
}
type Stage = { model: string | null; thinking: Target['thinking'] };
export function settings(text: string) {
  const errors: ParseError[] = [];
  const data = parse(text, errors, { allowTrailingComma: true });
  if (
    errors.length ||
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.keys(data).some(
      (k) => !['extraction', 'consolidation', 'minRateLimitRemainingPercent', 'modelOverrides'].includes(k)
    )
  )
    throw Error('Invalid memory config');
  const minRateLimitRemainingPercent = reserve(
    data.minRateLimitRemainingPercent === undefined ? DEFAULT_RESERVE : data.minRateLimitRemainingPercent
  );
  const modelOverrides: Record<string, { minRateLimitRemainingPercent?: number }> =
    data.modelOverrides === undefined ? {} : data.modelOverrides;
  if (!modelOverrides || typeof modelOverrides !== 'object' || Array.isArray(modelOverrides))
    throw Error('Invalid modelOverrides');
  for (const [key, entry] of Object.entries(modelOverrides)) {
    if (
      !modelId.test(key) || !entry || typeof entry !== 'object' || Array.isArray(entry) ||
      Object.keys(entry).some((k) => k !== 'minRateLimitRemainingPercent')
    )
      throw Error('Expected a provider/model quota override');
    if (entry.minRateLimitRemainingPercent !== undefined) reserve(entry.minRateLimitRemainingPercent);
  }
  function stage(name: string, level: string): Stage {
    const entry = data[name] === undefined ? {} : data[name];
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      Object.keys(entry).some(
        (k) => !['model', 'thinking'].includes(k) && !(name === 'extraction' && k === 'maxRolloutsPerStartup')
      )
    )
      throw Error('Invalid ' + name + ' configuration');
    const model = entry.model ?? null,
      thinking = entry.thinking ?? level;
    if (model !== null && (typeof model !== 'string' || !modelId.test(model)))
      throw Error('Expected provider/model');
    if (!['low', 'medium', 'high'].includes(thinking)) throw Error('Invalid thinking level');
    return { model, thinking };
  }
  const extraction = stage('extraction', 'low');
  const limit = data.extraction?.maxRolloutsPerStartup;
  const maxRolloutsPerStartup = limit === undefined ? DEFAULT_CLAIMS : limit;
  if (!Number.isInteger(maxRolloutsPerStartup) || maxRolloutsPerStartup < 1 || maxRolloutsPerStartup > 128)
    throw Error('Expected extraction.maxRolloutsPerStartup to be an integer from 1 to 128');
  return {
    minRateLimitRemainingPercent,
    modelOverrides,
    extraction: { ...extraction, maxRolloutsPerStartup },
    consolidation: stage('consolidation', 'medium'),
  };
}
export function initializeConfig(file: string) {
  if (existsSync(file)) return;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  const defaults = settings('{}');
  writeFileSync(
    tmp,
    `{
  // Reserve 0-100 percent. Model overrides use "provider/model" keys.
  "minRateLimitRemainingPercent": ${defaults.minRateLimitRemainingPercent},
  "modelOverrides": {},
  // null uses the current Pi model and its quota. Set "provider/model" to override.
  // Choose a lightweight model with reliable structured output.
  // maxRolloutsPerStartup limits claims per check and across instances (1-128).
  "extraction": ${JSON.stringify(defaults.extraction)},
  // Choose a model with strong reasoning and reliable tool use.
  "consolidation": ${JSON.stringify(defaults.consolidation)}
}
`,
    { flag: 'wx', mode: 0o600 }
  );
  // Publish complete contents exclusively, even on simultaneous first launches.
  try {
    linkSync(tmp, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  } finally {
    unlinkSync(tmp);
  }
}
export function config(file: string) {
  return settings(existsSync(file) ? readFileSync(file, 'utf8') : '{}');
}
export function target(ctx: ExtensionContext, stage: Stage): Target | undefined {
  const key = stage.model,
    registry = ctx.modelRegistry;
  const model = key
    ? registry.find(key.slice(0, key.indexOf('/')), key.slice(key.indexOf('/') + 1))
    : ctx.model;
  if (!model) return undefined;
  return { model, registry, thinking: stage.thinking };
}
export function blocked(status: number, headers: Record<string, string>, minimum = DEFAULT_RESERVE) {
  if (status === 429 || status === 402) return true;
  if (minimum === 0) return false;
  const h = new Headers(headers);
  for (const [key, value] of h.entries()) {
    if (/^x-codex-.+-used-percent$/.test(key) && Number(value) > 100 - minimum) return true;
    if (/^anthropic-ratelimit-unified-.+-utilization$/.test(key) && Number(value) > (100 - minimum) / 100) return true;
    if (
      /^(?:x|anthropic)-ratelimit-remaining-(?:tokens|requests)(?:-.+)?$/.test(key) ||
      /^anthropic-ratelimit-(?:tokens|requests)-remaining$/.test(key)
    ) {
      const limit = Number(h.get(key.replace('remaining', 'limit')));
      if (limit > 0 && value.trim() && Number(value) * 100 < limit * minimum) return true;
    }
  }
  return false;
}
