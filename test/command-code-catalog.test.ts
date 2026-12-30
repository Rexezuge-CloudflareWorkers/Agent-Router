import { describe, expect, it, vi } from 'vitest';
import { CommandCodeCatalog, createCatalogStore } from '@agent-router/backend-services/commandcode/CommandCodeCatalog';
import { ProtocolVersionResolver, createProtocolVersionState } from '@agent-router/backend-services/commandcode/CommandCodeVersion';

/**
Upstream parity for /v1/models: anonymous ETag catalog with strict
validation, plan-filtered by subscription + pricing rows, fail-open on
every failure path.
*/

const CATALOG_V1 = {
  catalogVersion: 'v1',
  data: [
    { id: 'm1', name: 'M1' },
    { id: 'm2', name: 'M2' },
    { id: 'm3', name: 'M3', hidden: true },
    { id: 'm4', name: 'M4' },
  ],
};

const PRICING_RSC = `0:{"rows":[{"id":"m1","availability":{"pro":true}},{"id":"m2","availability":{"pro":false}}]}`;

interface Harness {
  catalog: CommandCodeCatalog;
  calls: string[];
  catalogHeaders: Array<Record<string, string>>;
  setNow: (value: number) => void;
  setCatalogHandler: (handler: () => Response) => void;
}

function makeHarness(overrides: { pricingStatus?: number; planFilter?: boolean } = {}): Harness {
  const calls: string[] = [];
  const catalogHeaders: Array<Record<string, string>> = [];
  let now = 1000;
  let catalogHandler: (() => Response) | null = null;
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (url.includes('/provider/v1/models')) {
      catalogHeaders.push((init?.headers ?? {}) as Record<string, string>);
      if (catalogHandler) return catalogHandler();
      const ifNoneMatch = (init?.headers as Record<string, string> | undefined)?.['if-none-match'];
      if (ifNoneMatch === '"v1"') return new Response(null, { status: 304 });
      return Response.json(CATALOG_V1, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/alpha/billing/subscriptions')) {
      return Response.json({ data: { planId: 'pro' } }, { status: 200 });
    }
    if (url.includes('commandcode.ai/docs/resources/pricing-limits')) {
      return new Response(PRICING_RSC, { status: overrides.pricingStatus ?? 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;
  const catalog = new CommandCodeCatalog({
    fetchImpl,
    now: () => now,
    sleep: async () => {},
    ttlMs: () => 300_000,
    useProviderModels: () => true,
    planFilterEnabled: () => overrides.planFilter ?? true,
    store: createCatalogStore(),
  });
  return {
    catalog,
    calls,
    catalogHeaders,
    setNow: (value) => {
      now = value;
    },
    setCatalogHandler: (handler) => {
      catalogHandler = handler;
    },
  };
}

describe('CommandCodeCatalog', () => {
  it('filters by plan: denied and hidden models dropped, unlisted models kept', async () => {
    const harness = makeHarness();
    const models = await harness.catalog.listModels('user_secret', null);
    expect(models.map((m) => m.id)).toStrictEqual(['m1', 'm4']);
    expect(harness.calls.some((u) => u.includes('/provider/v1/models?view=client'))).toBe(true);
    expect(harness.calls.some((u) => u.includes('/alpha/billing/subscriptions'))).toBe(true);
  });

  it('reuses the ETag snapshot on the next refresh and caches plan data within the TTL', async () => {
    const harness = makeHarness();
    await harness.catalog.listModels('user_secret', null);
    const cached = await harness.catalog.listModels('user_secret', null);
    expect(cached.map((m) => m.id)).toStrictEqual(['m1', 'm4']);
    expect(harness.calls.filter((u) => u.includes('billing/subscriptions')).length).toBe(1);
    expect(harness.calls.filter((u) => u.includes('pricing-limits')).length).toBe(1);
    harness.setNow(1000 + 300_001);
    const refreshed = await harness.catalog.listModels('user_secret', null);
    expect(refreshed.map((m) => m.id)).toStrictEqual(['m1', 'm4']);
    expect(harness.catalogHeaders.at(-1)?.['if-none-match']).toBe('"v1"');
  });

  it('fails open to the unfiltered catalog when pricing keeps failing', async () => {
    const harness = makeHarness({ pricingStatus: 500 });
    const models = await harness.catalog.listModels('user_secret', null);
    expect(models.map((m) => m.id)).toStrictEqual(['m1', 'm2', 'm3', 'm4']);
    expect(harness.calls.filter((u) => u.includes('pricing-limits')).length).toBe(3);
  });

  it('keeps the last-good snapshot when a refresh returns an invalid catalog', async () => {
    const harness = makeHarness();
    await harness.catalog.listModels('user_secret', null);
    harness.setNow(1000 + 300_001);
    harness.setCatalogHandler(() =>
      Response.json(
        { catalogVersion: 'bad version', data: [{ id: 'x1', name: 'X1' }] },
        {
          status: 200,
        },
      ),
    );
    const models = await harness.catalog.listModels('user_secret', null);
    expect(models.map((m) => m.id)).toStrictEqual(['m1', 'm4']);
    harness.setCatalogHandler(() => Response.json({ catalogVersion: 'v2', data: [{ id: 'm9', name: 'M9' }] }, { status: 200 }));
    const refreshed = await harness.catalog.listModels('user_secret', null);
    expect(refreshed.map((m) => m.id)).toStrictEqual(['m9']);
  });

  it('returns hidden models again when the plan filter is disabled', async () => {
    const harness = makeHarness({ planFilter: false });
    const models = await harness.catalog.listModels('user_secret', null);
    expect(models.map((m) => m.id)).toStrictEqual(['m1', 'm2', 'm3', 'm4']);
    expect(harness.calls.some((u) => u.includes('billing/subscriptions'))).toBe(false);
  });
});

describe('ProtocolVersionResolver', () => {
  it('refreshes from the npm registry and then reports the new version', async () => {
    const urls: string[] = [];
    const resolver = new ProtocolVersionResolver(createProtocolVersionState(), {
      pinned: null,
      refreshMs: 86_400_000,
      url: '',
      fetchImpl: vi.fn(async (url: string) => {
        urls.push(url);
        return Response.json({ version: '1.97.0' }, { status: 200 });
      }) as unknown as typeof fetch,
      now: () => 5000,
    });
    expect(resolver.current()).toBe('1.96.2');
    await resolver.refresh();
    expect(resolver.current()).toBe('1.97.0');
    expect(urls[0]).toContain('registry.npmjs.org/command-code/latest');
  });

  it('keeps the fallback when the registry answer is malformed', async () => {
    const resolver = new ProtocolVersionResolver(createProtocolVersionState(), {
      pinned: null,
      refreshMs: 86_400_000,
      url: '',
      fetchImpl: vi.fn(async () => Response.json({ version: 'nope' }, { status: 200 })) as unknown as typeof fetch,
      now: () => 5000,
    });
    await resolver.refresh();
    expect(resolver.current()).toBe('1.96.2');
  });

  it('never fetches when a version is pinned', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('must not be called');
    }) as unknown as typeof fetch;
    const resolver = new ProtocolVersionResolver(createProtocolVersionState(), {
      pinned: '1.80.0',
      refreshMs: 86_400_000,
      url: '',
      fetchImpl,
      now: () => 5000,
    });
    await resolver.refresh();
    expect(resolver.current()).toBe('1.80.0');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
