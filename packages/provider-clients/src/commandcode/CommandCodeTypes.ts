export type CommandCodeEndpoint = 'chat' | 'responses' | 'anthropic';

export interface CommandCodeUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  inputTokenDetails?: {
    noCacheTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

export interface CommandCodeToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface CommandCodeEvent {
  type?: string;
  text?: string;
  delta?: string;
  toolCallId?: string;
  toolName?: string;
  input?: unknown;
  finishReason?: string;
  usage?: CommandCodeUsage;
  totalUsage?: CommandCodeUsage;
  error?: { message?: string; code?: string; statusCode?: number; isRetryable?: boolean; minVersion?: string; docs?: string };
  message?: string;
  code?: string;
  minVersion?: string;
  docs?: string;
}

export interface CommandCodeMappedError {
  status: number;
  type: string;
  message: string;
  code: string | null;
  reportedStatus: number | null;
  retryable: boolean;
  /**
  Set only on upgrade_required errors (upstream 403 responses).
  */
  minVersion?: string | null;
  /**
  Documentation URL carried by upgrade_required errors, when upstream sends one.
  */
  docs?: string | null;
  /**
  Suggested client backoff (seconds) for rate-limit mappings.
  */
  retryAfter?: number;
}

export interface CommandCodeResult {
  bodyText: string;
  contentType: string;
  promptTokens: number;
  completionTokens: number;
  estimated: boolean;
}

export interface CommandCodeStreamResult {
  bodyStream: ReadableStream<Uint8Array>;
  contentType: string;
  promptTokens: number;
  completionTokens: number;
  estimated: boolean;
  usagePromise: Promise<{ promptTokens: number; completionTokens: number; estimated: boolean; failed?: boolean }>;
}

export type CommandCodeCallResult =
  | { ok: true; result: CommandCodeResult | CommandCodeStreamResult }
  | {
      ok: false;
      status: number;
      message: string;
      retryable: boolean;
      code: string | null;
      minVersion?: string | null;
      docs?: string | null;
      retryAfter?: number;
    };

export interface CommandCodeModel {
  id: string;
  name: string;
  created?: number;
  ownedBy?: string;
  /**
  Upstream catalog flag: hidden models are excluded by the plan filter.
  */
  hidden?: boolean;
}

/**
One availability row from the upstream pricing page (plan filter input).
*/
export interface CommandCodePricingRow {
  id: string;
  name?: string;
  availability: Record<string, boolean>;
}
