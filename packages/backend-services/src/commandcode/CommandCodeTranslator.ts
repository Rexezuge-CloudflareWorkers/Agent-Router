import { bytesToBase64, sha256SyncBytes } from '@agent-router/provider-clients/commandcode/CommandCodeFingerprint';
import type { CommandCodeAccumulator } from '@agent-router/provider-clients/commandcode/CommandCodeEvents';
import type { CommandCodeEvent, CommandCodeMappedError } from '@agent-router/provider-clients/commandcode/CommandCodeTypes';

interface CommandCodeTranslator {
  readonly accumulator: CommandCodeAccumulator;
  // Optional protocol preamble emitted as soon as the upstream responds.
  start?(): string[];
  feed(event: CommandCodeEvent): string[];
  finalize(): string[];
  finalJson(): Record<string, unknown>;
  // Set when `finalize` should not be written to the client because the upstream
  // stream failed before any output.
  failure(): CommandCodeMappedError | { status: number; type: string; message: string } | null;
  // Optional protocol-specific frame for a fatal stream error.
  errorEvent?(message: string): string[];
}

function sse(event: string | null, data: unknown): string {
  return `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`;
}

function openAiChunk(
  id: string,
  created: number,
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null,
  usage?: Record<string, unknown>,
): string {
  const chunk: Record<string, unknown> = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage) chunk.usage = usage;
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

function usageRecord(accumulator: CommandCodeAccumulator): Record<string, unknown> {
  return {
    prompt_tokens: accumulator.usage.inputTokens ?? 0,
    completion_tokens: accumulator.usage.outputTokens ?? 0,
    total_tokens: (accumulator.usage.inputTokens ?? 0) + (accumulator.usage.outputTokens ?? 0),
    prompt_tokens_details: { cached_tokens: accumulator.usage.cachedInputTokens ?? 0 },
  };
}

/**
Anthropic validates thinking signatures cryptographically, so a third-party
proxy cannot mint a real one. Claude Code's shallow check only requires a
base64 payload whose first byte is 0x12; deriving the seed from the
thinking text keeps every block's signature distinct, like the upstream
proxy's fakeThinkingSignature.
*/
function fakeThinkingSignature(thinkingText: string): string {
  const seed = sha256SyncBytes(thinkingText || 'dsh-proxy-thinking');
  const raw = new Uint8Array(seed.length + 2);
  raw[0] = 0x12;
  raw[1] = seed.length;
  raw.set(seed, 2);
  return bytesToBase64(raw);
}

function mapAnthropicStopReason(finishReason: string): string {
  switch (finishReason) {
    case 'tool_calls': {
      return 'tool_use';
    }
    case 'length': {
      return 'max_tokens';
    }
    case 'pause_turn': {
      // Native Anthropic enum: the turn was paused with more to come.
      // Folding to end_turn would report a partial answer as complete.
      return 'pause_turn';
    }
    case 'refusal': {
      return 'refusal';
    }
    default: {
      return 'end_turn';
    }
  }
}

export { fakeThinkingSignature, mapAnthropicStopReason, openAiChunk, sse, usageRecord };
export type { CommandCodeTranslator };
