import { sha256Bytes, toHex } from '@agent-router/provider-clients/commandcode/CommandCodeFingerprint';
import {
  COMMAND_CODE_FALLBACK_MODELS,
  extractPricingRows,
  filterModelsByPlan,
  normalizeProviderCatalog,
} from '@agent-router/provider-clients/commandcode/CommandCodeModels';
import type { CommandCodeModel, CommandCodePricingRow } from '@agent-router/provider-clients/commandcode/CommandCodeTypes';

// Provider catalogue + plan filter, mirroring the upstream proxy's
// src/models.mjs: an anonymous ETag-cached catalogue snapshot, then a
// per-key plan filter fed by the subscription planId and the pricing
// page's availability rows. Only successful refreshes are cached; failures
// retry with backoff and fall back to the last-good data (or unfiltered /
// static lists when nothing has ever succeeded).

const DEFAULT_BASE_URL = 'https://api.commandcode.ai';
const PRICING_URL = 'https://commandcode.ai/docs/resources/pricing-limits';
const PLAN_FILTER_ATTEMPTS = 3;
const PLAN_FILTER_RETRY_BASE_MS = 300;

class NonRetryableError extends Error {}

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

interface RefreshResult<T> {
  data: T | null;
  ok: boolean;
}

interface CatalogSnapshot {
  models: CommandCodeModel[];
  version: string;
  fetchedAt: number;
}

interface CommandCodeCatalogStore {
  catalog: CatalogSnapshot | null;
  planCache: Map<string, CacheEntry<string | null>>;
  planInFlight: Map<string, Promise<RefreshResult<string | null>>>;
  pricingCache: CacheEntry<CommandCodePricingRow[]> | null;
  pricingInFlight: Promise<RefreshResult<CommandCodePricingRow[]>> | null;
}

function createCatalogStore(): CommandCodeCatalogStore {
  return {
    catalog: null,
    planCache: new Map(),
    planInFlight: new Map(),
    pricingCache: null,
    pricingInFlight: null,
  };
}

const sharedCatalogStore = createCatalogStore();

interface CommandCodeCatalogDeps {
  fetchImpl: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  ttlMs: () => number;
  useProviderModels: () => boolean;
  planFilterEnabled: () => boolean;
  store?: CommandCodeCatalogStore;
}

function httpStatusError(what: string, response: Response): Error {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // A missing body handle must not mask the status error.
  }
  const message = `${what} HTTP ${response.status}`;
  const nonRetryable = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
  return nonRetryable ? new NonRetryableError(message) : new Error(message);
}

class CommandCodeCatalog {
  private readonly store: CommandCodeCatalogStore;

  constructor(private readonly deps: CommandCodeCatalogDeps) {
    this.store = deps.store ?? sharedCatalogStore;
  }

  public async listModels(secret: string, baseUrl: string | null): Promise<CommandCodeModel[]> {
    const models = await this.fetchCatalogModels(baseUrl);
    return this.applyPlanFilter(models, secret, baseUrl);
  }

  private async fetchCatalogModels(baseUrl: string | null): Promise<CommandCodeModel[]> {
    const cached = this.store.catalog;
    if (cached && this.deps.now() - cached.fetchedAt < this.deps.ttlMs()) return cached.models;
    if (!this.deps.useProviderModels()) return [...COMMAND_CODE_FALLBACK_MODELS];
    const base = (baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    const fetchCatalog = (version: string | null): Promise<Response> =>
      this.deps.fetchImpl(`${base}/provider/v1/models?view=client`, {
        headers: { accept: 'application/json', ...(version && { 'if-none-match': `"${version}"` }) },
        signal: AbortSignal.timeout(10_000),
      });
    try {
      let response = await fetchCatalog(cached?.version ?? null);
      if (response.status === 304) {
        const current = this.store.catalog;
        if (current) {
          if (current === cached) current.fetchedAt = this.deps.now();
          return current.models;
        }
        response = await fetchCatalog(null);
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const catalog = normalizeProviderCatalog((await response.json()) as unknown);
      if (!catalog) throw new Error('Empty or invalid model list');
      // A concurrent refresh may have installed a newer snapshot while this
      // request was in flight; never let the older response overwrite it.
      if (this.store.catalog !== cached) return this.store.catalog?.models ?? catalog.models;
      this.store.catalog = { models: catalog.models, version: catalog.version, fetchedAt: this.deps.now() };
      return catalog.models;
    } catch {
      return this.store.catalog?.models ?? [...COMMAND_CODE_FALLBACK_MODELS];
    }
  }

  private async applyPlanFilter(models: CommandCodeModel[], secret: string, baseUrl: string | null): Promise<CommandCodeModel[]> {
    if (!this.deps.planFilterEnabled() || !secret) return models;
    const plan = await this.fetchPlanIdCached(secret, baseUrl);
    if (!plan.ok || !plan.data) return models;
    const pricing = await this.fetchPricingRowsCached();
    if (!pricing.ok || !pricing.data) return models;
    return filterModelsByPlan(models, plan.data, pricing.data);
  }

  private async withRetry<T>(load: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await load();
      } catch (error) {
        if (error instanceof NonRetryableError || attempt >= PLAN_FILTER_ATTEMPTS) throw error;
        await this.deps.sleep(PLAN_FILTER_RETRY_BASE_MS * 2 ** (attempt - 1));
      }
    }
  }

  private async cachedRefresh<T>(opts: {
    getEntry: () => CacheEntry<T> | null;
    setEntry: (entry: CacheEntry<T>) => void;
    getInFlight: () => Promise<RefreshResult<T>> | null;
    setInFlight: (pending: Promise<RefreshResult<T>> | null) => void;
    load: () => Promise<T>;
  }): Promise<RefreshResult<T>> {
    const entry = opts.getEntry();
    if (entry && entry.expiresAt > this.deps.now()) return { data: entry.data, ok: true };
    const pending = opts.getInFlight();
    if (pending) return pending;
    const promise = this.withRetry(opts.load)
      .then((data) => {
        opts.setEntry({ data, expiresAt: this.deps.now() + this.deps.ttlMs() });
        return { data, ok: true as const };
      })
      .catch(() => {
        const stale = opts.getEntry();
        if (stale) return { data: stale.data, ok: true as const };
        return { data: null, ok: false as const };
      })
      .finally(() => {
        opts.setInFlight(null);
      });
    opts.setInFlight(promise);
    return promise;
  }

  private async fetchPlanIdCached(secret: string, baseUrl: string | null): Promise<RefreshResult<string | null>> {
    const cacheKey = toHex(await sha256Bytes(secret));
    const store = this.store;
    return this.cachedRefresh<string | null>({
      getEntry: () => store.planCache.get(cacheKey) ?? null,
      setEntry: (entry) => {
        store.planCache.set(cacheKey, entry);
      },
      getInFlight: () => store.planInFlight.get(cacheKey) ?? null,
      setInFlight: (pending) => {
        if (pending) store.planInFlight.set(cacheKey, pending);
        else store.planInFlight.delete(cacheKey);
      },
      load: () => this.fetchPlanId(secret, baseUrl),
    });
  }

  private async fetchPlanId(secret: string, baseUrl: string | null): Promise<string | null> {
    const base = (baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    const response = await this.deps.fetchImpl(`${base}/alpha/billing/subscriptions`, {
      headers: { 'x-api-key': secret },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw httpStatusError('subscription', response);
    const body = (await response.json()) as { data?: { planId?: unknown } };
    const planId = body.data?.planId;
    // A successful response without planId (no subscription) is a valid,
    // cacheable result — not a failure.
    return typeof planId === 'string' && planId ? planId : null;
  }

  private fetchPricingRowsCached(): Promise<RefreshResult<CommandCodePricingRow[]>> {
    const store = this.store;
    return this.cachedRefresh<CommandCodePricingRow[]>({
      getEntry: () => store.pricingCache,
      setEntry: (entry) => {
        store.pricingCache = entry;
      },
      getInFlight: () => store.pricingInFlight,
      setInFlight: (pending) => {
        store.pricingInFlight = pending;
      },
      load: () => this.fetchPricingRowsOnce(),
    });
  }

  private async fetchPricingRowsOnce(): Promise<CommandCodePricingRow[]> {
    const response = await this.deps.fetchImpl(PRICING_URL, {
      headers: { rsc: '1' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw httpStatusError('pricing', response);
    const rows = extractPricingRows(await response.text());
    if (rows.length === 0) throw new NonRetryableError('pricing model rows not recognized');
    return rows;
  }
}

export { CommandCodeCatalog, NonRetryableError, createCatalogStore, sharedCatalogStore };
export type { CommandCodeCatalogDeps, CommandCodeCatalogStore };
