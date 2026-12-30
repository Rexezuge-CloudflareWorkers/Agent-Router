import { UUIDUtil } from '@rexezuge/shared';
import { asRecord, asString } from '@agent-router/provider-clients/shared/coercion';
import {
  CommandCodeAccumulator,
  anthropicInputTokens,
  isRetryableUpstreamError,
  mapCcError,
  parseLine,
} from '@agent-router/provider-clients/commandcode/CommandCodeEvents';
import type {
  CommandCodeCallResult,
  CommandCodeEvent,
  CommandCodeMappedError,
} from '@agent-router/provider-clients/commandcode/CommandCodeTypes';
import type { CommandCodeWebSearchOutcome } from '@agent-router/provider-clients/commandcode/CommandCodeWebSearch';
import { CommandCodeAnthropicTranslator } from './CommandCodeAnthropicTranslator';
import { CommandCodeUpstreamError } from './CommandCodeSearchTypes';
import type { CommandCodeFailureInfo, CommandCodePendingSearch, CommandCodeServerToolState } from './CommandCodeSearchTypes';
import { fakeThinkingSignature, mapAnthropicStopReason, sse } from './CommandCodeTranslator';
import { RETRYABLE_STATUSES, abortError, isIdle, readBufferedEvents, readWithIdle } from './CommandCodeStream';

// CC-native Anthropic web_search serving, mirroring the upstream proxy's
// search loop: the model calls the rewritten web_search function tool, this
// loop executes it against CC's /v1/web-search, streams the
// server_tool_use / web_search_tool_result blocks back in the same message,
// appends the call+result to history, and re-generates. max_uses, the round
// cap, and exhausted-tool removal keep the loop bounded; a model that keeps
// calling an exhausted tool is finalized locally with the carried usage.

interface SearchLoopDeps {
  model: string;
  fetchGenerateWithRetry: (envelope: unknown) => Promise<Response>;
  buildEnvelope: (chatBody: Record<string, unknown>) => unknown;
  executeSearch: (input: {
    query: unknown;
    allowedDomains: string[] | null;
    blockedDomains: string[] | null;
  }) => Promise<CommandCodeWebSearchOutcome>;
  sleep: (ms: number) => Promise<void>;
  regionRetryMax: number;
  upstreamRetryBaseMs: number;
  idleMs: number;
  heartbeatMs: number;
  signal?: AbortSignal;
}

interface ExecutedSearches {
  resultBlocks: Array<{ id: string; content: unknown }>;
  assistantToolCalls: Array<Record<string, unknown>>;
  toolMessages: Array<Record<string, unknown>>;
  allExhausted: boolean;
  executedCount: number;
}

interface RoundReaderState {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  decoder: TextDecoder;
  buffer: string;
}

const zeroOutputMessage = 'Empty response from upstream (zero output tokens)';

function maxSearchRounds(serverTools: Map<string, CommandCodeServerToolState>): number {
  let total = 0;
  for (const tool of serverTools.values()) total += tool.maxUses;
  return Math.min(10, total);
}

function failureFromMapped(error: CommandCodeMappedError): CommandCodeCallResult {
  return {
    ok: false,
    status: error.status,
    message: error.message,
    retryable: error.retryable,
    code: error.code,
    minVersion: error.minVersion ?? null,
    docs: error.docs ?? null,
    retryAfter: error.retryAfter,
  };
}

function failureFromPlain(status: number, message: string, code: string | null = null): CommandCodeCallResult {
  return {
    ok: false,
    status,
    message,
    retryable: RETRYABLE_STATUSES.has(status),
    code,
    ...(code === 'STREAM_IDLE_TIMEOUT' && { retryAfter: 10 }),
  };
}

function errorFrame(failure: CommandCodeFailureInfo): string {
  return sse('error', {
    type: 'error',
    error: {
      type: failure.status === 429 ? 'rate_limit_error' : failure.status === 403 ? 'permission_error' : 'upstream_error',
      message: failure.message,
      ...(failure.code && { code: failure.code }),
    },
    ...(failure.retryAfter && { retry_after: failure.retryAfter }),
  });
}

class CommandCodeAnthropicSearchLoop {
  constructor(private readonly deps: SearchLoopDeps) {}

  public async runBuffered(
    firstResponse: Response,
    chatBody: Record<string, unknown>,
    serverTools: Map<string, CommandCodeServerToolState>,
    messageId: string,
  ): Promise<CommandCodeCallResult> {
    const content: Array<Record<string, unknown>> = [];
    const agg = { input: 0, output: 0, cached: 0, cacheWrite: 0 };
    let searchCount = 0;
    let exhaustedRounds = 0;
    // Every break path assigns before the loop exits; 'stop' is the safe
    // default should a future path exit without one.
    // eslint-disable-next-line sonarjs/no-dead-store
    let finishReason = 'stop';
    let regionRetries = 0;
    const maxRounds = maxSearchRounds(serverTools);
    let response = firstResponse;
    let round = 0;
    for (;;) {
      let events: CommandCodeEvent[];
      try {
        events = await readBufferedEvents({ upstream: response, idleMs: this.deps.idleMs, signal: this.deps.signal });
      } catch (error) {
        return this.classifyThrown(error);
      }
      const acc = new CommandCodeAccumulator();
      for (const event of events) acc.add(event);
      if (acc.error) {
        const regionRetry =
          acc.error.code === 'region_restricted' &&
          !acc.hasOutput() &&
          content.length === 0 &&
          searchCount === 0 &&
          regionRetries < this.deps.regionRetryMax;
        if (!regionRetry) return failureFromMapped(acc.error);
        regionRetries += 1;
        await this.sleepBeforeRetry(regionRetries);
        try {
          response = await this.deps.fetchGenerateWithRetry(this.deps.buildEnvelope(chatBody));
        } catch (error) {
          return this.classifyThrown(error);
        }
        continue;
      }
      const incomplete = acc.incomplete();
      if (incomplete) {
        return failureFromPlain(502, `Upstream stream ended without a completion finish (${incomplete}) — response was truncated`);
      }
      const usage = acc.usage;
      const estimatedOut =
        Math.max(1, Math.ceil((acc.text.length + acc.reasoning.length) / 4)) + (acc.toolCalls.length > 0 ? acc.toolCalls.length * 20 : 0);
      agg.input += anthropicInputTokens(usage);
      agg.output += usage.outputTokens || estimatedOut;
      agg.cached += usage.cachedInputTokens ?? 0;
      agg.cacheWrite += usage.inputTokenDetails?.cacheWriteTokens ?? 0;
      finishReason = acc.finishReason;
      if (acc.reasoning) content.push({ type: 'thinking', thinking: acc.reasoning, signature: fakeThinkingSignature(acc.reasoning) });
      if (acc.text) content.push({ type: 'text', text: acc.text });
      const pending: CommandCodePendingSearch[] = [];
      for (const call of acc.toolCalls) {
        let input: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(call.arguments);
          if (typeof parsed === 'object' && parsed !== null) input = parsed as Record<string, unknown>;
        } catch {
          input = {};
        }
        const tool = serverTools.get(call.name);
        if (tool) {
          const srvId = `srvtoolu_${UUIDUtil.getRandomUUID().slice(0, 12)}`;
          content.push({ type: 'server_tool_use', id: srvId, name: call.name, input });
          pending.push({ id: srvId, name: call.name, input, upstreamToolCallId: call.id });
        } else {
          content.push({ type: 'tool_use', id: call.id, name: call.name, input });
        }
      }
      if (pending.length === 0) break;
      if (round > maxRounds) {
        for (const p of pending) {
          content.push({
            type: 'web_search_tool_result',
            tool_use_id: p.id,
            content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' },
          });
        }
        finishReason = 'stop';
        break;
      }
      const executed = await this.executePending(pending, serverTools);
      searchCount += executed.executedCount;
      for (const block of executed.resultBlocks) {
        content.push({ type: 'web_search_tool_result', tool_use_id: block.id, content: block.content });
      }
      if (this.deps.signal?.aborted) throw abortError();
      if (executed.allExhausted) {
        exhaustedRounds += 1;
        if (exhaustedRounds >= 2) {
          finishReason = 'stop';
          break;
        }
      } else {
        exhaustedRounds = 0;
      }
      this.appendHistory(chatBody, acc.text, acc.reasoning, executed);
      this.removeExhaustedTools(chatBody, serverTools);
      try {
        response = await this.deps.fetchGenerateWithRetry(this.deps.buildEnvelope(chatBody));
      } catch (error) {
        return this.classifyThrown(error);
      }
      round += 1;
    }
    if (content.length === 0) return failureFromPlain(429, zeroOutputMessage);
    const usage: Record<string, unknown> = {
      input_tokens: agg.input,
      output_tokens: agg.output,
      cache_read_input_tokens: agg.cached,
      cache_creation_input_tokens: agg.cacheWrite,
    };
    if (searchCount > 0) usage.server_tool_use = { web_search_requests: searchCount };
    return {
      ok: true,
      result: {
        bodyText: JSON.stringify({
          id: messageId,
          type: 'message',
          role: 'assistant',
          model: this.deps.model,
          content,
          stop_reason: mapAnthropicStopReason(finishReason),
          stop_sequence: null,
          usage,
        }),
        contentType: 'application/json',
        promptTokens: agg.input,
        completionTokens: agg.output,
        estimated: false,
      },
    };
  }

  public async runStreaming(
    firstResponse: Response,
    chatBody: Record<string, unknown>,
    serverTools: Map<string, CommandCodeServerToolState>,
    messageId: string,
  ): Promise<CommandCodeCallResult> {
    // Probe phase: buffer the first round until its first content frame so
    // pre-output failures can still become HTTP errors (and region-limited
    // first rounds can be re-asked on a fresh translator, like upstream).
    let regionRetries = 0;
    let translator = new CommandCodeAnthropicTranslator(this.deps.model, messageId, { serverTools });
    let state = this.roundState(firstResponse);
    let buffered: string[] = [];
    for (;;) {
      const probe = await this.probeRound(state, translator).catch((error: unknown) => {
        if (this.deps.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw abortError();
        return { kind: 'failed' as const, failure: this.classifyThrown(error) };
      });
      if (probe.kind === 'failed') return probe.failure;
      if (probe.kind === 'committed') {
        buffered = probe.buffered;
        state = probe.state;
        break;
      }
      // EOF during probe.
      const acc = translator.accumulator;
      const hasContentFrame = probe.buffered.some((frame) => !frame.startsWith('event: message_start') && !frame.startsWith('event: ping'));
      if (acc.error && !hasContentFrame) {
        if (acc.error.code === 'region_restricted' && regionRetries < this.deps.regionRetryMax) {
          regionRetries += 1;
          await this.sleepBeforeRetry(regionRetries);
          try {
            const retry = await this.deps.fetchGenerateWithRetry(this.deps.buildEnvelope(chatBody));
            translator = new CommandCodeAnthropicTranslator(this.deps.model, messageId, { serverTools });
            state = this.roundState(retry);
            buffered = [];
            continue;
          } catch (error) {
            return this.classifyThrown(error);
          }
        }
        return failureFromMapped(acc.error);
      }
      const failure = translator.failure();
      if (failure && !hasContentFrame) {
        // accumulator.error was handled above, so this is the plain
        // incomplete / zero-output failure shape.
        return failureFromPlain(failure.status, failure.message);
      }
      break;
    }
    return this.streamFrom(state, chatBody, serverTools, translator, buffered);
  }

  private streamFrom(
    initialState: RoundReaderState,
    chatBody: Record<string, unknown>,
    serverTools: Map<string, CommandCodeServerToolState>,
    translator: CommandCodeAnthropicTranslator,
    buffered: string[],
  ): CommandCodeCallResult {
    let resolveUsage!: (usage: { promptTokens: number; completionTokens: number; estimated: boolean; failed?: boolean }) => void;
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
    const usagePromise = new Promise<{ promptTokens: number; completionTokens: number; estimated: boolean; failed?: boolean }>(
      (resolve) => {
        resolveUsage = resolve;
      },
    );
    const initialUsage = translator.usageTotals();
    let cancelled = false;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start: async (controller) => {
        const encoder = new TextEncoder();
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const stopHeartbeat = (): void => {
          if (!heartbeat) {
            return;
          }

          clearInterval(heartbeat);
          heartbeat = undefined;
        };
        const emit = (frames: string[]): void => {
          for (const frame of frames) {
            if (cancelled) return;
            if (!frame.startsWith(':')) stopHeartbeat();
            try {
              controller.enqueue(encoder.encode(frame));
            } catch {
              cancelled = true;
              stopHeartbeat();
            }
          }
        };
        if (this.deps.heartbeatMs > 0) {
          heartbeat = setInterval(() => {
            if (!cancelled) {
              try {
                controller.enqueue(encoder.encode(': keepalive\n\n'));
              } catch {
                cancelled = true;
                stopHeartbeat();
              }
            }
          }, this.deps.heartbeatMs);
        }
        let state = initialState;
        activeReader = state.reader;
        try {
          emit(buffered);
          let exhaustedRounds = 0;
          const maxRounds = maxSearchRounds(serverTools);
          for (let round = 0; ; round += 1) {
            await this.pumpToEof(state, translator, emit);
            if (this.deps.signal?.aborted) throw abortError();
            if (translator.accumulator.error) break;
            if (translator.pendingSearches.length === 0) {
              emit(translator.finalize());
              break;
            }
            if (round > maxRounds) {
              emit(translator.endRound());
              const items = translator.takePendingSearches().map((p) => ({
                id: p.id,
                content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' },
              }));
              emit(translator.searchResultFrames(items));
              emit(translator.finalizeLocally());
              break;
            }
            const roundText = translator.roundText;
            const roundThinking = translator.roundThinking;
            emit(translator.endRound());
            const pending = translator.takePendingSearches();
            const executed = await this.executePending(pending, serverTools);
            translator.searchCount += executed.executedCount;
            emit(translator.searchResultFrames(executed.resultBlocks));
            if (this.deps.signal?.aborted) throw abortError();
            if (executed.allExhausted) {
              exhaustedRounds += 1;
              if (exhaustedRounds >= 2) {
                emit(translator.finalizeLocally());
                break;
              }
            } else {
              exhaustedRounds = 0;
            }
            this.appendHistory(chatBody, roundText, roundThinking, executed);
            this.removeExhaustedTools(chatBody, serverTools);
            let next: Response;
            try {
              next = await this.deps.fetchGenerateWithRetry(this.deps.buildEnvelope(chatBody));
            } catch (error) {
              if (this.deps.signal?.aborted) throw abortError();
              emit([this.errorFrameForThrown(error)]);
              break;
            }
            if (!next.ok) {
              const mapped = mapCcError(next.status, await next.text().catch(() => ''));
              emit([
                errorFrame({
                  status: mapped.status,
                  message: mapped.message,
                  code: mapped.code,
                  retryable: mapped.retryable,
                  retryAfter: mapped.retryAfter,
                }),
              ]);
              break;
            }
            if (!next.body) {
              emit([errorFrame({ status: 502, message: 'Upstream response had no body', code: null, retryable: true })]);
              break;
            }
            state = this.roundState(next);
            activeReader = state.reader;
          }
          stopHeartbeat();
          resolveUsage({ ...translator.usageTotals() });
          controller.close();
        } catch (error) {
          stopHeartbeat();
          if (this.deps.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
            resolveUsage({ ...translator.usageTotals(), failed: true });
            if (!cancelled) controller.error(abortError());
            return;
          }
          emit([this.errorFrameForThrown(error)]);
          resolveUsage({ ...translator.usageTotals(), failed: true });
          try {
            controller.close();
          } catch {
            // Already closed by a disconnect.
          }
        }
      },
      cancel: () => {
        cancelled = true;
        resolveUsage({ ...translator.usageTotals(), failed: true });
        void (activeReader ?? initialState.reader).cancel().catch(() => {});
      },
    });
    return {
      ok: true,
      result: { bodyStream: stream, contentType: 'text/event-stream', ...initialUsage, usagePromise },
    };
  }

  private roundState(response: Response): RoundReaderState {
    return {
      reader: response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array>,
      decoder: new TextDecoder(),
      buffer: '',
    };
  }

  private async probeRound(
    state: RoundReaderState,
    translator: CommandCodeAnthropicTranslator,
  ): Promise<{ kind: 'committed'; state: RoundReaderState; buffered: string[] } | { kind: 'eof'; buffered: string[] }> {
    const buffered: string[] = [];
    let committed = false;
    const emit = (frames: string[]): void => {
      for (const frame of frames) {
        buffered.push(frame);
        if (!frame.startsWith('event: message_start') && !frame.startsWith('event: ping')) committed = true;
      }
    };
    await this.pumpToEof(state, translator, emit, () => committed);
    return committed ? { kind: 'committed', state, buffered } : { kind: 'eof', buffered };
  }

  private async pumpToEof(
    state: RoundReaderState,
    translator: CommandCodeAnthropicTranslator,
    emit: (frames: string[]) => void,
    shouldStop?: () => boolean,
  ): Promise<void> {
    const feedChunk = (chunkText: string): void => {
      state.buffer += chunkText;
      if (!state.buffer.includes('\n')) return;
      const lines = state.buffer.split('\n');
      state.buffer = lines.pop() ?? '';
      for (const line of lines) {
        const event = parseLine(line);
        if (event) emit(translator.feed(event));
      }
    };
    for (;;) {
      const read = await readWithIdle(state.reader, this.deps.idleMs, this.deps.signal);
      if (read.done) break;
      if (read.value) feedChunk(state.decoder.decode(read.value, { stream: true }));
      if (shouldStop?.()) return;
    }
    state.buffer += state.decoder.decode();
    if (!state.buffer.trim()) return;
    const event = parseLine(state.buffer);
    state.buffer = '';
    if (event) emit(translator.feed(event));
  }

  private async executePending(
    pending: CommandCodePendingSearch[],
    serverTools: Map<string, CommandCodeServerToolState>,
  ): Promise<ExecutedSearches> {
    const resultBlocks: ExecutedSearches['resultBlocks'] = [];
    const assistantToolCalls: Array<Record<string, unknown>> = [];
    const toolMessages: Array<Record<string, unknown>> = [];
    let executedCount = 0;
    for (const p of pending) {
      const tool = serverTools.get(p.name);
      if (!tool) continue;
      let outcome: CommandCodeWebSearchOutcome | { errorCode: 'max_uses_exceeded' };
      if (tool.used >= tool.maxUses) {
        outcome = { errorCode: 'max_uses_exceeded' };
      } else {
        tool.used += 1;
        executedCount += 1;
        outcome = await this.deps.executeSearch({
          query: p.input.query,
          allowedDomains: tool.allowedDomains,
          blockedDomains: tool.blockedDomains,
        });
      }
      const content = 'errorCode' in outcome ? { type: 'web_search_tool_result_error', error_code: outcome.errorCode } : outcome.blocks;
      resultBlocks.push({ id: p.id, content });
      assistantToolCalls.push({
        id: p.upstreamToolCallId,
        type: 'function',
        function: { name: p.name, arguments: JSON.stringify(p.input || {}) },
      });
      toolMessages.push({
        role: 'tool',
        tool_call_id: p.upstreamToolCallId,
        name: p.name,
        content: 'errorCode' in outcome ? `Search failed: ${outcome.errorCode}` : outcome.textForModel,
      });
      if (this.deps.signal?.aborted) throw abortError();
    }
    const allExhausted =
      toolMessages.length > 0 && toolMessages.every((m) => asString(m.content).startsWith('Search failed: max_uses_exceeded'));
    return { resultBlocks, assistantToolCalls, toolMessages, allExhausted, executedCount };
  }

  private appendHistory(chatBody: Record<string, unknown>, text: string, reasoning: string, executed: ExecutedSearches): void {
    const messages = chatBody.messages as Array<Record<string, unknown>>;
    const assistant: Record<string, unknown> = { role: 'assistant', content: text || null, tool_calls: executed.assistantToolCalls };
    if (reasoning) assistant.reasoning_content = reasoning;
    messages.push(assistant, ...executed.toolMessages);
  }

  private removeExhaustedTools(chatBody: Record<string, unknown>, serverTools: Map<string, CommandCodeServerToolState>): void {
    const exhausted = new Set([...serverTools.values()].filter((tool) => tool.used >= tool.maxUses).map((tool) => tool.name));
    if (exhausted.size === 0 || !Array.isArray(chatBody.tools)) return;
    chatBody.tools = (chatBody.tools as unknown[]).filter((tool) => !exhausted.has(asString(asRecord(asRecord(tool).function).name)));
    const toolChoice = chatBody.tool_choice;
    if (toolChoice === 'required') {
      chatBody.tool_choice = 'auto';
    } else if (typeof toolChoice === 'object' && toolChoice !== null) {
      const name = asString(asRecord(asRecord(toolChoice).function).name);
      if (exhausted.has(name)) chatBody.tool_choice = 'auto';
    }
    if ((chatBody.tools as unknown[]).length > 0) {
      return;
    }

    delete chatBody.tools;
    delete chatBody.tool_choice;
  }

  private async sleepBeforeRetry(attempt: number): Promise<void> {
    if (this.deps.signal?.aborted) throw abortError();
    await this.deps.sleep(this.deps.upstreamRetryBaseMs * attempt);
    if (this.deps.signal?.aborted) throw abortError();
  }

  private classifyThrown(error: unknown): CommandCodeCallResult {
    if (error instanceof CommandCodeUpstreamError) {
      const f = error.failure;
      return {
        ok: false,
        status: f.status,
        message: f.message,
        retryable: f.retryable,
        code: f.code,
        minVersion: f.minVersion ?? null,
        docs: f.docs ?? null,
        retryAfter: f.retryAfter,
      };
    }
    if (isIdle(error)) {
      return failureFromPlain(504, error instanceof Error ? error.message : 'Upstream stream idle timeout', 'STREAM_IDLE_TIMEOUT');
    }
    const message = error instanceof Error ? error.message : 'Upstream request failed';
    return {
      ok: false,
      status: 502,
      message,
      retryable: isRetryableUpstreamError(error),
      code: null,
    };
  }

  private errorFrameForThrown(error: unknown): string {
    if (error instanceof CommandCodeUpstreamError) return errorFrame(error.failure);
    if (isIdle(error)) {
      return errorFrame({
        status: 429,
        message: error instanceof Error ? error.message : 'Upstream stream idle timeout',
        code: 'STREAM_IDLE_TIMEOUT',
        retryable: false,
        retryAfter: 10,
      });
    }
    return errorFrame({
      status: 502,
      message: error instanceof Error ? error.message : 'Upstream request failed',
      code: null,
      retryable: isRetryableUpstreamError(error),
    });
  }
}

export { CommandCodeAnthropicSearchLoop };
export type { SearchLoopDeps };
