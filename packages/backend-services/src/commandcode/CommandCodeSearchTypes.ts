// Shared state shapes for Command Code's CC-native Anthropic web_search
// serving. The converter registers server tools, the translator records
// pending calls per round, and the search loop executes them — all three
// stages share these types.

interface CommandCodeServerToolState {
  name: string;
  kind: 'web_search';
  maxUses: number;
  allowedDomains: string[] | null;
  blockedDomains: string[] | null;
  used: number;
}

interface CommandCodePendingSearch {
  /**
  Id sent to the client in the server_tool_use block (replayed verbatim).
  */
  id: string;
  name: string;
  input: Record<string, unknown>;
  /**
  Id the upstream model used; history replay must reuse it.
  */
  upstreamToolCallId: string;
}

const DEFAULT_WEB_SEARCH_MAX_USES = 5;

/**
Terminal upstream failure carried across the fetch/search-loop boundary.
*/
interface CommandCodeFailureInfo {
  status: number;
  message: string;
  code: string | null;
  retryable: boolean;
  minVersion?: string | null;
  docs?: string | null;
  retryAfter?: number;
}

class CommandCodeUpstreamError extends Error {
  constructor(public readonly failure: CommandCodeFailureInfo) {
    super(failure.message);
    this.name = 'CommandCodeUpstreamError';
  }
}

export { DEFAULT_WEB_SEARCH_MAX_USES, CommandCodeUpstreamError };
export type { CommandCodeFailureInfo, CommandCodePendingSearch, CommandCodeServerToolState };
