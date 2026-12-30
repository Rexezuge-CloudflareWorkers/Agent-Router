// Lazy CLI-version resolution, mirroring the upstream proxy's npm refresh:
// the effective protocol version follows the latest `command-code` release
// on npm, checked at most once per refresh window per isolate. Workers have
// no long-lived process to run a timer in, so the check is driven from the
// request path (fire-and-forget, deduped in flight) instead of startup +
// setInterval. A pinned COMMAND_CODE_PROTOCOL_VERSION disables fetching
// entirely; failed or malformed lookups keep the last known version.

const FALLBACK_VERSION = '1.96.2';
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Z.-]+)?(?:\+[0-9A-Z.-]+)?$/i;
const DEFAULT_VERSION_URLS = ['https://registry.npmjs.org/command-code/latest', 'https://registry.npmmirror.com/command-code/latest'];

interface ProtocolVersionState {
  current: string;
  lastCheckedAt: number;
  inFlight: Promise<void> | null;
}

function createProtocolVersionState(): ProtocolVersionState {
  return { current: FALLBACK_VERSION, lastCheckedAt: 0, inFlight: null };
}

interface ProtocolVersionResolverDeps {
  pinned: string | null;
  refreshMs: number;
  url: string;
  fetchImpl: typeof fetch;
  now: () => number;
}

class ProtocolVersionResolver {
  constructor(
    private readonly state: ProtocolVersionState,
    private readonly deps: ProtocolVersionResolverDeps,
  ) {}

  /**
  Effective version for headers; kicks off a refresh when one is due.
  */
  public current(): string {
    if (this.deps.pinned) return this.deps.pinned;
    void this.refresh();
    return this.state.current;
  }

  /**
  Refreshes from the registry when due; concurrent calls share one fetch.
  */
  public refresh(): Promise<void> {
    if (this.deps.pinned || this.deps.refreshMs === 0) return Promise.resolve();
    if (this.state.inFlight) return this.state.inFlight;
    const now = this.deps.now();
    if (this.state.lastCheckedAt > 0 && now - this.state.lastCheckedAt < this.deps.refreshMs) {
      return Promise.resolve();
    }
    this.state.lastCheckedAt = now;
    const urls = this.deps.url ? [this.deps.url] : DEFAULT_VERSION_URLS;
    this.state.inFlight = this.fetchLatest(urls)
      .then((latest) => {
        if (latest) this.state.current = latest;
      })
      .catch(() => {
        // Keep the current version; the next window retries.
      })
      .finally(() => {
        this.state.inFlight = null;
      });
    return this.state.inFlight;
  }

  private async fetchLatest(urls: string[]): Promise<string | null> {
    for (const url of urls) {
      try {
        const response = await this.deps.fetchImpl(url, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) continue;
        const payload = (await response.json()) as { version?: unknown };
        const latest = typeof payload.version === 'string' ? payload.version.trim() : '';
        if (VERSION_RE.test(latest)) return latest;
      } catch {
        // Try the next mirror / keep the current version.
      }
    }
    return null;
  }
}

export { FALLBACK_VERSION, ProtocolVersionResolver, createProtocolVersionState };
export type { ProtocolVersionResolverDeps, ProtocolVersionState };
