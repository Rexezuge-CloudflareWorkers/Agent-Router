import type { CommandCodeEvent, CommandCodeMappedError, CommandCodeUsage } from './CommandCodeTypes';
import { COMMAND_CODE_RETRYABLE_STATUSES } from '../shared/retryable';

// Mirrors the upstream commandcode-proxy error taxonomy (src/errors.mjs):
// upstream 403 is "authenticated but not allowed", never an auth failure, and
// the 403 family splits into upgrade_required (CLI too old) and the Meta
// region_restricted case (egress-IP roulette, safe to retry on a fresh
// connection). Everything downstream keys off CommandCodeMappedError.

const CC_STATUS_MAP: Record<number, { status: number; type: string }> = {
  400: { status: 400, type: 'invalid_request_error' },
  401: { status: 401, type: 'authentication_error' },
  402: { status: 429, type: 'rate_limit_error' },
  403: { status: 403, type: 'permission_error' },
  404: { status: 404, type: 'not_found' },
  422: { status: 400, type: 'invalid_request_error' },
  429: { status: 429, type: 'rate_limit_error' },
  500: { status: 502, type: 'upstream_error' },
  502: { status: 502, type: 'upstream_error' },
  503: { status: 503, type: 'temporarily_unavailable' },
};

const RETRYABLE = COMMAND_CODE_RETRYABLE_STATUSES;

const REGION_RESTRICTED_RE = /not available in your region|Geographic Use Policy|ai\.developer\.meta\.com\/legal\/geographic-use-policy/i;

function isRegionRestrictedMessage(message: string): boolean {
  return REGION_RESTRICTED_RE.test(message);
}

/**
Distinguishes transport-level drops (safe to retry before the first client
byte) from semantic errors. STREAM_IDLE_TIMEOUT is a deliberate
"reduce your context" signal and is never retryable at this layer.
*/
function isRetryableUpstreamError(error: unknown): boolean {
  if (!error) return false;
  const record = error as { message?: string; code?: string; cause?: { message?: string; code?: string } };
  const blob = [record.message, record.code, record.cause?.message, record.cause?.code].filter(Boolean).join(' | ');
  if (/STREAM_IDLE_TIMEOUT/.test(blob)) return false;
  return /terminated|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|socket hang up|other side closed|fetch failed/i.test(blob);
}

function mapFinishReason(reason: unknown): string {
  const value = (typeof reason === 'string' ? reason : '').trim().toLowerCase();
  if (!value) return 'stop';
  if (['tool-calls', 'tool_calls', 'tool_use'].includes(value)) return 'tool_calls';
  if (['length', 'max_tokens', 'max_output_tokens', 'model_context_window_exceeded'].includes(value)) {
    return 'length';
  }
  return value === 'error' || /^(?:network|connection|upstream)[-_\s]?error$/.test(value) ? 'upstream_error' : value;
}

const OPENAI_FINISH_REASONS: ReadonlySet<string> = new Set(['stop', 'length', 'tool_calls', 'content_filter', 'function_call']);

/**
Internal finish vocabulary → wire-safe OpenAI finish_reason. `upstream_error`
passes through as a sentinel (the chat translator must not emit it as a
chunk; the stream tail reports it as a retryable 502 instead). `pause_turn`
has no OpenAI equivalent and folds to `length` so a truncated answer is
never reported as a complete one. Unknown values fold to `stop`: the
upstream did finish, the reason is just outside the standard vocabulary.
*/
function toOpenAiFinishReason(reason: string): string {
  if (reason === 'pause_turn') return 'length';
  if (reason === 'upstream_error') return reason;
  return OPENAI_FINISH_REASONS.has(reason) ? reason : 'stop';
}

function normalizeUsage(usage: CommandCodeUsage | null | undefined): CommandCodeUsage {
  if (!usage) return {};
  const normalized: CommandCodeUsage = { ...usage };
  if (!Number(normalized.outputTokens)) {
    normalized.inputTokens = 0;
    normalized.cachedInputTokens = 0;
  }
  return normalized;
}

function anthropicInputTokens(usage: CommandCodeUsage | null | undefined, noCacheOverride?: number): number {
  if (typeof noCacheOverride === 'number' && noCacheOverride >= 0) return noCacheOverride;
  const value = usage ?? {};
  const noCache = value.inputTokenDetails?.noCacheTokens;
  if (typeof noCache === 'number' && noCache >= 0) return noCache;
  const cacheRead = value.cachedInputTokens ?? value.inputTokenDetails?.cacheReadTokens ?? 0;
  const cacheWrite = value.inputTokenDetails?.cacheWriteTokens ?? 0;
  return Math.max(0, (value.inputTokens ?? 0) - cacheRead - cacheWrite);
}

function mappedStatus(ccStatus: number): { status: number; type: string } {
  return CC_STATUS_MAP[ccStatus] ?? { status: 502, type: 'upstream_error' };
}

interface ForbiddenParts {
  message: string;
  code: string | null;
  minVersion: string | null;
  docs: string | null;
  reportedStatus: number | null;
}

function forbiddenCcError(parts: ForbiddenParts): CommandCodeMappedError {
  let type = 'permission_error';
  let code = parts.code;
  let retryable = false;
  if (parts.code === 'upgrade_required') {
    type = 'upgrade_required';
  } else if (isRegionRestrictedMessage(parts.message)) {
    type = 'region_restricted';
    code = 'region_restricted';
    retryable = true;
  }
  return {
    status: 403,
    type,
    message: parts.message,
    code,
    reportedStatus: parts.reportedStatus,
    retryable,
    minVersion: parts.minVersion,
    docs: parts.docs,
  };
}

function mapCcError(ccStatus: number, bodyText: string): CommandCodeMappedError {
  const mapped = mappedStatus(ccStatus);
  let message = `Command Code API error (${ccStatus})`;
  let code: string | null = null;
  let minVersion: string | null = null;
  let docs: string | null = null;
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: string; code?: string; minVersion?: string; docs?: string };
      message?: string;
      code?: string;
      minVersion?: string;
      docs?: string;
    };
    message = parsed.error?.message ?? parsed.message ?? message;
    code = parsed.error?.code ?? parsed.code ?? null;
    minVersion = parsed.error?.minVersion ?? parsed.minVersion ?? null;
    docs = parsed.error?.docs ?? parsed.docs ?? null;
  } catch {
    message = bodyText.slice(0, 200) || message;
  }
  if (ccStatus === 403) {
    return forbiddenCcError({ message, code, minVersion, docs, reportedStatus: ccStatus });
  }
  const result: CommandCodeMappedError = {
    status: mapped.status,
    type: mapped.type,
    message,
    code,
    reportedStatus: ccStatus,
    retryable: RETRYABLE.has(mapped.status),
    minVersion,
    docs,
  };
  if (mapped.status === 429) result.retryAfter = 30;
  return result;
}

function mapCcEventError(event: CommandCodeEvent): CommandCodeMappedError {
  const message = event.error?.message ?? event.message ?? 'Unknown Command Code error';
  const code = event.error?.code ?? event.code ?? null;
  const minVersion = event.error?.minVersion ?? event.minVersion ?? null;
  const docs = event.error?.docs ?? event.docs ?? null;
  const statusMatch = /^<(\d{3})>/.exec(message);
  const reportedStatus = statusMatch
    ? Number(statusMatch[1])
    : Number.isSafeInteger(event.error?.statusCode)
      ? (event.error?.statusCode as number)
      : null;
  const ccStatus = reportedStatus ?? 502;
  if (ccStatus === 403) {
    return forbiddenCcError({ message, code, minVersion, docs, reportedStatus });
  }
  const mapped = mappedStatus(ccStatus);
  const result: CommandCodeMappedError = {
    status: mapped.status,
    type: mapped.type,
    message,
    code,
    reportedStatus,
    retryable: RETRYABLE.has(mapped.status),
    minVersion,
    docs,
  };
  if (mapped.status === 429) result.retryAfter = 30;
  return result;
}

function incompleteDetail(sawFinish: boolean, finishReason: string): string | null {
  if (!sawFinish) return 'no finish event';
  return finishReason === 'upstream_error' ? 'provider reported an upstream connection failure' : null;
}

function parseLine(line: string): CommandCodeEvent | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed === '[DONE]' || trimmed.startsWith(':')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const event = parsed as CommandCodeEvent;
    return event.type ? event : null;
  } catch {
    return null;
  }
}

class CommandCodeAccumulator {
  public text = '';
  public reasoning = '';
  public toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  public usage: CommandCodeUsage = {};
  public finishReason = 'stop';
  public sawFinish = false;
  public error: CommandCodeMappedError | null = null;
  public lastEvent = '';

  public add(event: CommandCodeEvent): void {
    this.lastEvent = event.type ?? this.lastEvent;
    switch (event.type) {
      case 'text-delta': {
        this.text += event.text ?? event.delta ?? '';
        break;
      }
      case 'reasoning-delta': {
        this.reasoning += event.text ?? event.delta ?? '';
        break;
      }
      case 'tool-call': {
        const input = event.input ?? {};
        this.toolCalls.push({
          id: event.toolCallId ?? `call_${this.toolCalls.length}`,
          name: event.toolName ?? '',
          arguments: typeof input === 'string' ? input : JSON.stringify(input),
        });
        break;
      }
      case 'finish-step': {
        this.sawFinish = true;
        this.finishReason = mapFinishReason(event.finishReason ?? this.finishReason);
        if (event.usage) this.usage = event.usage;
        break;
      }
      case 'finish': {
        this.sawFinish = true;
        this.finishReason = mapFinishReason(event.finishReason ?? this.finishReason);
        this.usage = normalizeUsage(event.totalUsage ?? event.usage ?? this.usage);
        break;
      }
      case 'error': {
        this.error = mapCcEventError(event);
        break;
      }
      default: {
        break;
      }
    }
  }

  public incomplete(): string | null {
    return incompleteDetail(this.sawFinish, this.finishReason);
  }

  public hasOutput(): boolean {
    return this.text.length > 0 || this.reasoning.length > 0 || this.toolCalls.length > 0;
  }
}

export {
  CC_STATUS_MAP,
  OPENAI_FINISH_REASONS,
  REGION_RESTRICTED_RE,
  CommandCodeAccumulator,
  anthropicInputTokens,
  incompleteDetail,
  isRegionRestrictedMessage,
  isRetryableUpstreamError,
  mapCcError,
  mapCcEventError,
  mapFinishReason,
  normalizeUsage,
  parseLine,
  toOpenAiFinishReason,
};
