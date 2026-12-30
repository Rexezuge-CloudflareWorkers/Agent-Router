import { bytesToBase64 } from './CommandCodeFingerprint';
import { buildCommandCodeHeaders } from './CommandCodeWire';

// Command Code's own /v1/web-search execution, ported from the upstream
// proxy's src/web-search.mjs. This is the backend the official CLI's built-in
// search calls, authenticated with the same user key as /v1/generate; the
// Anthropic-facing loop that drives it lives in backend-services.

const DEFAULT_BASE_URL = 'https://api.commandcode.ai';
const WEB_SEARCH_ROUTE = '/v1/web-search';
const WEB_SEARCH_AD_RE = /duckduckgo\.com\/y\.js|[?&]ad_type=|[?&]ad_provider=/i;

interface WebSearchResultBlock {
  type: 'web_search_result';
  url: string;
  title: string;
  encrypted_content: string;
  page_age: null;
}

type WebSearchErrorCode = 'invalid_input' | 'too_many_requests' | 'unavailable';

type CommandCodeWebSearchOutcome = { blocks: WebSearchResultBlock[]; textForModel: string } | { errorCode: WebSearchErrorCode };

interface CommandCodeWebSearchInput {
  query: unknown;
  secret: string;
  baseUrl: string | null;
  protocolVersion: string;
  projectDir: string;
  sessionId: string;
  zdr: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  allowedDomains?: string[] | null;
  blockedDomains?: string[] | null;
  fetchImpl?: typeof fetch;
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function domainMatches(hostname: string, domain: string): boolean {
  const normalized = domain.toLowerCase().replace(/^\*\./, '');
  return normalized !== '' && (hostname === normalized || hostname.endsWith(`.${normalized}`));
}

function encodeBase64Utf8(value: string): string {
  return bytesToBase64(new TextEncoder().encode(value));
}

function decodeBase64Utf8(value: string): string {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new TextDecoder().decode(bytes);
}

/**
Result rows kept after ad/domain filtering, before request-count slicing.
*/
interface SearchRow {
  url: string;
  title: string;
  snippet: string;
}

const combined = (signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = (): void => {
    controller.abort();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
};

async function executeCommandCodeWebSearch(input: CommandCodeWebSearchInput): Promise<CommandCodeWebSearchOutcome> {
  if (typeof input.query !== 'string' || !input.query.trim()) return { errorCode: 'invalid_input' };
  const query = input.query.trim();
  const base = (input.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
  const headers = buildCommandCodeHeaders({
    secret: input.secret,
    sessionId: input.sessionId,
    projectDir: input.projectDir,
    protocolVersion: input.protocolVersion,
    zdr: input.zdr,
  });
  const fetchImpl = input.fetchImpl ?? fetch;
  const timed = combined(input.signal, input.timeoutMs);
  let payload: unknown;
  try {
    const response = await fetchImpl(`${base}${WEB_SEARCH_ROUTE}`, {
      method: 'POST',
      headers,
      signal: timed.signal,
      // Ask for a few extra rows to absorb sponsored results filtered below.
      body: JSON.stringify({ query, numResults: 8 }),
    });
    if (!response.ok) return { errorCode: response.status === 429 ? 'too_many_requests' : 'unavailable' };
    payload = (await response.json()) as unknown;
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return { errorCode: 'unavailable' };
  } finally {
    timed.cleanup();
  }
  const results = (payload as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return { errorCode: 'unavailable' };
  const rows: SearchRow[] = [];
  for (const raw of results) {
    if (typeof raw !== 'object' || raw === null) continue;
    const row = raw as { url?: unknown; title?: unknown; snippet?: unknown };
    if (typeof row.url !== 'string' || row.url === '' || WEB_SEARCH_AD_RE.test(row.url)) continue;
    const host = hostnameOf(row.url);
    if (input.allowedDomains?.length && input.allowedDomains.every((domain) => !domainMatches(host, domain))) continue;
    if (input.blockedDomains?.length && input.blockedDomains.some((domain) => domainMatches(host, domain))) continue;
    rows.push({
      url: row.url,
      title: typeof row.title === 'string' ? row.title : '',
      snippet: typeof row.snippet === 'string' ? row.snippet : '',
    });
    if (rows.length >= 5) break;
  }
  // encrypted_content is Anthropic's opaque payload slot; the upstream proxy
  // stores the snippet there (base64 JSON) because only its own history
  // replay (decodeWebSearchResultBlocks) ever reads it back.
  const blocks = rows.map((row) => ({
    type: 'web_search_result' as const,
    url: row.url,
    title: row.title,
    encrypted_content: encodeBase64Utf8(JSON.stringify({ s: row.snippet })),
    page_age: null,
  }));
  const textForModel =
    `Search results for: ${query}\n\n` +
    (rows.length > 0
      ? rows.map((row, index) => `${index + 1}. **${row.title || row.url}**\n   ${row.url}\n   ${row.snippet}`).join('\n\n')
      : '(no results)');
  return { blocks, textForModel };
}

/**
History replay: turns the web_search_tool_result content a client sends back
verbatim into model-readable text, mirroring the upstream proxy.
*/
function decodeWebSearchResultBlocks(content: unknown): string {
  if (!Array.isArray(content)) {
    const code = (content as { error_code?: unknown } | null)?.error_code;
    return `Search failed: ${typeof code === 'string' && code ? code : 'unavailable'}`;
  }
  if (content.length === 0) return '(no results)';
  return content
    .map((raw, index) => {
      const item = (typeof raw === 'object' && raw !== null ? raw : {}) as {
        title?: unknown;
        url?: unknown;
        encrypted_content?: unknown;
      };
      let snippet = '';
      try {
        const encoded = typeof item.encrypted_content === 'string' ? item.encrypted_content : '';
        const parsed = JSON.parse(decodeBase64Utf8(encoded)) as { s?: unknown };
        snippet = typeof parsed.s === 'string' ? parsed.s : '';
      } catch {
        snippet = '';
      }
      return `${index + 1}. **${typeof item.title === 'string' ? item.title : typeof item.url === 'string' ? item.url : ''}**\n   ${typeof item.url === 'string' ? item.url : ''}\n   ${snippet}`;
    })
    .join('\n\n');
}

export { WEB_SEARCH_ROUTE, decodeWebSearchResultBlocks, domainMatches, executeCommandCodeWebSearch, hostnameOf };
export type { CommandCodeWebSearchInput, CommandCodeWebSearchOutcome, WebSearchErrorCode, WebSearchResultBlock };
