import { UUIDUtil } from '@rexezuge/shared';
import { CommandCodeAccumulator, anthropicInputTokens } from '@agent-router/provider-clients/commandcode/CommandCodeEvents';
import { fakeThinkingSignature, mapAnthropicStopReason, sse } from './CommandCodeTranslator';
import type { CommandCodeTranslator } from './CommandCodeTranslator';
import type { CommandCodeServerToolState } from './CommandCodeSearchTypes';
import type { CommandCodePendingSearch } from './CommandCodeSearchTypes';
import type { CommandCodeEvent, CommandCodeMappedError } from '@agent-router/provider-clients/commandcode/CommandCodeTypes';

interface AnthropicTranslatorOptions {
  serverTools?: Map<string, CommandCodeServerToolState> | null;
}

interface SearchResultFrameInput {
  id: string;
  content: unknown;
}

interface UsageCarry {
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
}

class CommandCodeAnthropicTranslator implements CommandCodeTranslator {
  public readonly accumulator = new CommandCodeAccumulator();
  /**
  Server-tool calls from the current round awaiting execution by the search loop.
  */
  public pendingSearches: CommandCodePendingSearch[] = [];
  /**
  Text emitted in the current round (history replay for the next round).
  */
  public roundText = '';
  /**
  Thinking emitted in the current round (history replay; CC requires it back).
  */
  public roundThinking = '';
  /**
  Executed server-tool calls in this message so far.
  */
  public searchCount = 0;
  private started = false;
  private blockIndex = -1;
  private blockType: 'text' | 'thinking' | 'tool_use' | null = null;
  private blockThinkingText = '';
  private usageCarry: UsageCarry = { input: 0, output: 0, cached: 0, cacheWrite: 0 };
  private roundNoCacheTokens: number | undefined;

  constructor(
    private readonly model: string,
    private readonly messageId: string,
    private readonly opts: AnthropicTranslatorOptions = {},
  ) {}

  public feed(event: CommandCodeEvent): string[] {
    this.accumulator.add(event);
    const output: string[] = [];
    switch (event.type) {
      case 'text-delta': {
        const text = event.text ?? event.delta ?? '';
        if (!text) return output;
        this.roundText += text;
        this.ensureStart(output);
        if (this.blockType !== 'text') this.openBlock(output, 'text', { type: 'text', text: '' });
        output.push(
          sse('content_block_delta', { type: 'content_block_delta', index: this.blockIndex, delta: { type: 'text_delta', text } }),
        );

        break;
      }
      case 'reasoning-delta': {
        const text = event.text ?? event.delta ?? '';
        if (!text) return output;
        this.roundThinking += text;
        this.ensureStart(output);
        if (this.blockType !== 'thinking') this.openBlock(output, 'thinking', { type: 'thinking', thinking: '' });
        this.blockThinkingText += text;
        output.push(
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: this.blockIndex,
            delta: { type: 'thinking_delta', thinking: text },
          }),
        );

        break;
      }
      case 'tool-call': {
        const call = this.accumulator.toolCalls.at(-1);
        if (!call) return output;
        this.ensureStart(output);
        if (this.opts.serverTools?.has(call.name)) {
          this.emitServerToolCall(output, call.name, call.id, call.arguments);
          break;
        }
        this.openBlock(output, 'tool_use', { type: 'tool_use', id: call.id, name: call.name, input: {} });
        output.push(
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: this.blockIndex,
            delta: { type: 'input_json_delta', partial_json: call.arguments },
          }),
        );

        break;
      }
      case 'finish-step':
      case 'finish': {
        const usage = event.type === 'finish' ? (event.totalUsage ?? event.usage) : event.usage;
        const noCache = usage?.inputTokenDetails?.noCacheTokens;
        if (typeof noCache === 'number' && noCache >= 0) this.roundNoCacheTokens = noCache;
        break;
      }
      case 'error': {
        const error = this.accumulator.error;
        if (error) {
          output.push(
            sse('error', {
              type: 'error',
              error: { type: error.type, message: error.message },
              ...(error.status === 429 && { retry_after: 30 }),
              ...(error.code && { code: error.code }),
            }),
          );
        }

        break;
      }
      // No default
    }
    return output;
  }

  public finalize(): string[] {
    // With server tools registered, a round ending in pending searches is
    // not terminal: the search loop drains it via endRound() and continues
    // the same message. Finalizing here would drop the continuation.
    if (this.accumulator.error || this.pendingSearches.length > 0) return [];
    const incomplete = this.accumulator.incomplete();
    if (incomplete) {
      return [
        sse('error', {
          type: 'error',
          error: {
            type: 'upstream_error',
            message: `Upstream stream ended without a completion finish (${incomplete}) — response was truncated`,
          },
          retry_after: 10,
        }),
      ];
    }
    if (!this.accumulator.hasOutput() && this.searchCount === 0) {
      return [
        sse('error', {
          type: 'error',
          error: { type: 'rate_limit_error', message: 'Empty response from upstream (zero output tokens)' },
          retry_after: 10,
        }),
      ];
    }
    const output: string[] = [];
    this.ensureStart(output);
    this.closeBlock(output);
    output.push(
      sse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: mapAnthropicStopReason(this.accumulator.finishReason) },
        usage: this.usage(),
      }),
      sse('message_stop', { type: 'message_stop' }),
    );
    return output;
  }

  /**
Ends a non-terminal search round: closes the open block, folds this
round's usage into the carry the terminal message_delta will report, and
resets per-round buffers. Block numbering and `started` carry over.
*/
  public endRound(): string[] {
    const output: string[] = [];
    this.closeBlock(output);
    const usage = this.accumulator.usage;
    this.usageCarry.input += anthropicInputTokens(usage, this.roundNoCacheTokens);
    this.usageCarry.output += usage.outputTokens ?? 0;
    this.usageCarry.cached += usage.cachedInputTokens ?? 0;
    this.usageCarry.cacheWrite += usage.inputTokenDetails?.cacheWriteTokens ?? 0;
    this.roundNoCacheTokens = undefined;
    this.roundText = '';
    this.roundThinking = '';
    return output;
  }

  /**
  Emits web_search_tool_result block pairs for executed searches.
  */
  public searchResultFrames(items: SearchResultFrameInput[]): string[] {
    const output: string[] = [];
    for (const item of items) {
      this.blockIndex += 1;
      this.blockType = null;
      output.push(
        sse('content_block_start', {
          type: 'content_block_start',
          index: this.blockIndex,
          content_block: { type: 'web_search_tool_result', tool_use_id: item.id, content: item.content },
        }),
        sse('content_block_stop', { type: 'content_block_stop', index: this.blockIndex }),
      );
    }
    return output;
  }

  /**
  Removes and returns the pending searches recorded for this round.
  */
  public takePendingSearches(): CommandCodePendingSearch[] {
    const pending = this.pendingSearches;
    this.pendingSearches = [];
    return pending;
  }

  /**
  Terminal frames when the search loop stops generating rounds locally.
  */
  public finalizeLocally(): string[] {
    const output: string[] = [];
    this.ensureStart(output);
    this.closeBlock(output);
    const carry = this.usageCarry;
    output.push(
      sse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: {
          output_tokens: carry.output,
          input_tokens: carry.input,
          cache_read_input_tokens: carry.cached,
          cache_creation_input_tokens: carry.cacheWrite,
          ...(this.searchCount > 0 && { server_tool_use: { web_search_requests: this.searchCount } }),
        },
      }),
      sse('message_stop', { type: 'message_stop' }),
    );
    return output;
  }

  public finalJson(): Record<string, unknown> {
    const accumulator = this.accumulator;
    const content: Array<Record<string, unknown>> = [];
    if (accumulator.reasoning) {
      content.push({ type: 'thinking', thinking: accumulator.reasoning, signature: fakeThinkingSignature(accumulator.reasoning) });
    }
    if (accumulator.text) content.push({ type: 'text', text: accumulator.text });
    for (const call of accumulator.toolCalls) {
      let input: unknown = {};
      try {
        input = JSON.parse(call.arguments);
      } catch {
        input = {};
      }
      content.push({ type: 'tool_use', id: call.id, name: call.name, input });
    }
    if (content.length === 0) content.push({ type: 'text', text: '' });
    const usage = this.usage();
    return {
      id: this.messageId,
      type: 'message',
      role: 'assistant',
      model: this.model,
      content,
      stop_reason: mapAnthropicStopReason(accumulator.finishReason),
      stop_sequence: null,
      usage,
    };
  }

  public failure(): CommandCodeMappedError | { status: number; type: string; message: string } | null {
    if (this.accumulator.error) return this.accumulator.error;
    const incomplete = this.accumulator.incomplete();
    if (incomplete) {
      return {
        status: 502,
        type: 'upstream_error',
        message: `Upstream stream ended without a completion finish (${incomplete}) — response was truncated`,
      };
    }
    return this.accumulator.hasOutput()
      ? null
      : { status: 429, type: 'rate_limit_error', message: 'Empty response from upstream (zero output tokens)' };
  }

  /**
  Ledger totals across all rounds (carry + current round).
  */
  public usageTotals(): { promptTokens: number; completionTokens: number; estimated: boolean } {
    const usage = this.usage();
    return {
      promptTokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
      completionTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
      estimated: !this.accumulator.sawFinish,
    };
  }

  private emitServerToolCall(output: string[], name: string, upstreamToolCallId: string, argumentsJson: string): void {
    this.closeBlock(output);
    let input: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(argumentsJson);
      if (typeof parsed === 'object' && parsed !== null) input = parsed as Record<string, unknown>;
    } catch {
      input = {};
    }
    const srvId = `srvtoolu_${UUIDUtil.getRandomUUID().slice(0, 12)}`;
    this.blockIndex += 1;
    this.blockType = null;
    output.push(
      sse('content_block_start', {
        type: 'content_block_start',
        index: this.blockIndex,
        content_block: { type: 'server_tool_use', id: srvId, name, input: {} },
      }),
      sse('content_block_delta', {
        type: 'content_block_delta',
        index: this.blockIndex,
        delta: { type: 'input_json_delta', partial_json: argumentsJson },
      }),
      sse('content_block_stop', { type: 'content_block_stop', index: this.blockIndex }),
    );
    this.pendingSearches.push({ id: srvId, name, input, upstreamToolCallId });
  }

  private usage(): Record<string, unknown> {
    const usage = this.accumulator.usage;
    const carry = this.usageCarry;
    return {
      input_tokens: anthropicInputTokens(usage, this.roundNoCacheTokens) + carry.input,
      output_tokens: (usage.outputTokens ?? 0) + carry.output,
      cache_read_input_tokens: (usage.cachedInputTokens ?? 0) + carry.cached,
      cache_creation_input_tokens: (usage.inputTokenDetails?.cacheWriteTokens ?? 0) + carry.cacheWrite,
      ...(this.searchCount > 0 && { server_tool_use: { web_search_requests: this.searchCount } }),
    };
  }

  private ensureStart(output: string[]): void {
    if (this.started) return;
    this.started = true;
    output.push(
      sse('message_start', {
        type: 'message_start',
        message: {
          id: this.messageId,
          type: 'message',
          role: 'assistant',
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }),
      sse('ping', { type: 'ping' }),
    );
  }

  private closeBlock(output: string[]): void {
    if (!this.blockType) return;
    if (this.blockType === 'thinking') {
      output.push(
        sse('content_block_delta', {
          type: 'content_block_delta',
          index: this.blockIndex,
          delta: { type: 'signature_delta', signature: fakeThinkingSignature(this.blockThinkingText) },
        }),
      );
      this.blockThinkingText = '';
    }
    output.push(sse('content_block_stop', { type: 'content_block_stop', index: this.blockIndex }));
    this.blockType = null;
  }

  private openBlock(output: string[], type: 'text' | 'thinking' | 'tool_use', block: Record<string, unknown>): void {
    this.closeBlock(output);
    this.blockIndex += 1;
    this.blockType = type;
    if (type === 'thinking') this.blockThinkingText = '';
    output.push(sse('content_block_start', { type: 'content_block_start', index: this.blockIndex, content_block: block }));
  }
}

export { CommandCodeAnthropicTranslator };
export type { AnthropicTranslatorOptions, SearchResultFrameInput };
