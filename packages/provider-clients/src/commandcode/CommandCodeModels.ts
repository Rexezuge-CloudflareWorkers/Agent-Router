import type { CommandCodeModel, CommandCodePricingRow } from './CommandCodeTypes';

// Static catalogue used before the first successful provider fetch and as the
// cold-start fallback when the provider catalogue endpoint is unreachable.
const COMMAND_CODE_FALLBACK_MODELS: readonly CommandCodeModel[] = [
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
  { id: 'claude-opus-4-8', name: 'Claude Opus 4.8' },
  { id: 'claude-opus-4-7', name: 'Claude Opus 4.7' },
  { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5' },
  { id: 'gpt-5.5', name: 'GPT-5.5' },
  { id: 'gpt-5.4', name: 'GPT-5.4' },
  { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
  { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' },
  { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
  { id: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
  { id: 'moonshotai/Kimi-K2.6', name: 'Kimi K2.6' },
  { id: 'moonshotai/Kimi-K2.5', name: 'Kimi K2.5' },
  { id: 'zai-org/GLM-5.1', name: 'GLM 5.1' },
  { id: 'zai-org/GLM-5', name: 'GLM 5' },
  { id: 'MiniMaxAI/MiniMax-M3', name: 'MiniMax M3' },
  { id: 'MiniMaxAI/MiniMax-M2.7', name: 'MiniMax M2.7' },
  { id: 'MiniMaxAI/MiniMax-M2.5', name: 'MiniMax M2.5' },
  { id: 'Qwen/Qwen3.6-Max-Preview', name: 'Qwen 3.6 Max Preview' },
  { id: 'Qwen/Qwen3.6-Plus', name: 'Qwen 3.6 Plus' },
  { id: 'Qwen/Qwen3.7-Max', name: 'Qwen 3.7 Max' },
  { id: 'stepfun/Step-3.7-Flash', name: 'Step 3.7 Flash' },
  { id: 'stepfun/Step-3.5-Flash', name: 'Step 3.5 Flash' },
  { id: 'xiaomi/mimo-v2.5-pro', name: 'MiMo V2.5 Pro' },
  { id: 'xiaomi/mimo-v2.5', name: 'MiMo V2.5' },
  { id: 'google/gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
  { id: 'google/gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite' },
];

interface ProviderCatalog {
  models: CommandCodeModel[];
  version: string;
}

// The catalog doubles as an ETag: the version must be usable inside quotes,
// so anything with whitespace, quotes or control characters rejects the
// whole payload rather than poisoning the next conditional request.
const CATALOG_VERSION_RE = /^[\x21\x23-\x7E]+$/;

/**
Strict provider-catalog validation. One malformed row invalidates the whole
payload: the caller keeps its last-good snapshot instead of silently
serving a truncated catalogue.
*/
function normalizeProviderCatalog(payload: unknown): ProviderCatalog | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const record = payload as { data?: unknown; catalogVersion?: unknown };
  const version = record.catalogVersion;
  if (typeof version !== 'string' || !CATALOG_VERSION_RE.test(version) || !Array.isArray(record.data) || record.data.length === 0)
    return null;
  const models: CommandCodeModel[] = [];
  for (const raw of record.data) {
    if (typeof raw !== 'object' || raw === null) return null;
    const row = raw as { id?: unknown; name?: unknown; hidden?: unknown };
    if (typeof row.id !== 'string' || !row.id.trim()) return null;
    models.push({
      id: row.id,
      name: typeof row.name === 'string' && row.name ? row.name : row.id,
      hidden: row.hidden === true,
    });
  }
  return { models, version };
}

function normalizeProviderModels(payload: unknown): CommandCodeModel[] | null {
  return normalizeProviderCatalog(payload)?.models ?? null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPricingRow(value: unknown): value is CommandCodePricingRow {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.availability === 'object' &&
    value.availability !== null &&
    !Array.isArray(value.availability)
  );
}

function findPricingRows(value: unknown): CommandCodePricingRow[] {
  if (Array.isArray(value)) {
    for (const child of value) {
      const nested = findPricingRows(child);
      if (nested.length > 0) return nested;
    }
    return [];
  }
  if (isRecord(value)) {
    const rows = value.rows;
    if (Array.isArray(rows)) {
      const valid = rows.filter(isPricingRow);
      if (valid.length === rows.length && valid.length > 0) return valid;
    }
    for (const child of Object.values(value)) {
      const nested = findPricingRows(child);
      if (nested.length > 0) return nested;
    }
  }
  return [];
}

/**
Extracts availability rows from one line of the pricing page's RSC payload
(lines are `idx:{json}`; most are not JSON at all and are skipped).
*/
function extractPricingRows(text: string): CommandCodePricingRow[] {
  for (const line of text.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator === -1) continue;
    try {
      const rows = findPricingRows(JSON.parse(line.slice(separator + 1)) as unknown);
      if (rows.length > 0) return rows;
    } catch {
      // RSC streams also carry non-JSON control records.
    }
  }
  return [];
}

function modelKey(id: string): string {
  return (
    id
      .split('/')
      .pop()
      ?.toLowerCase()
      .replaceAll(/[^a-z0-9]/g, '') ?? ''
  );
}

/**
Hides catalog entries the caller's plan cannot use. A model missing from
the pricing table stays visible (fail open by construction); `hidden`
catalog entries are dropped whenever a plan id is known.
*/
function filterModelsByPlan(
  models: readonly CommandCodeModel[],
  planId: string | null,
  rows: readonly CommandCodePricingRow[],
): CommandCodeModel[] {
  if (!planId) return [...models];
  const keysFor = (item: { id: string; name?: string }): string[] => [item.id, item.name ?? ''].map(modelKey);
  const availability = new Map<string, Record<string, boolean>>();
  for (const row of rows) {
    for (const key of keysFor(row)) availability.set(key, row.availability);
  }
  return models.filter((model) => !model.hidden && keysFor(model).every((key) => availability.get(key)?.[planId] !== false));
}

export {
  COMMAND_CODE_FALLBACK_MODELS,
  extractPricingRows,
  filterModelsByPlan,
  findPricingRows,
  isPricingRow,
  normalizeProviderCatalog,
  normalizeProviderModels,
};
export type { ProviderCatalog };
