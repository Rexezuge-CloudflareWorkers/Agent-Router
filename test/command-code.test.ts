import { describe, expect, it, vi } from 'vitest';
import { AppConfiguration } from '@agent-router/backend-runtime/config';
import {
  buildCommandCodeEnvelope,
  buildCommandCodeHeaders,
  convertAnthropicRequest,
  convertAnthropicToChat,
  convertResponsesToChat,
  generateFingerprint,
  CommandCodeService,
} from '@agent-router/backend-services/commandcode';
import { buildCommandCodeInitHeaders } from '@agent-router/provider-clients/commandcode/CommandCodeWire';
import { sha256SyncBytes, toHex } from '@agent-router/provider-clients/commandcode/CommandCodeFingerprint';
import { fakeThinkingSignature } from '@agent-router/backend-services/commandcode/CommandCodeTranslator';
import {
  CommandCodeAccumulator,
  mapCcError,
  mapCcEventError,
  parseLine,
  toOpenAiFinishReason,
} from '@agent-router/provider-clients/commandcode/CommandCodeEvents';
import { CommandCodeChatTranslator } from '@agent-router/backend-services/commandcode/CommandCodeChatTranslator';
import { CommandCodeAnthropicTranslator } from '@agent-router/backend-services/commandcode/CommandCodeAnthropicTranslator';
import { CommandCodeResponsesTranslator } from '@agent-router/backend-services/commandcode/CommandCodeResponsesTranslator';

const config = AppConfiguration.fromEnv({});

function ndjson(events: unknown[]): string {
  return `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
}

function framesOf(output: string): Array<Record<string, unknown>> {
  return output
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

function serviceFetch(body: string): typeof fetch {
  return vi.fn(
    async () => new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } }),
  ) as unknown as typeof fetch;
}

function makeService(fetchImpl: typeof fetch): CommandCodeService {
  return new CommandCodeService(
    { DB: {} as never },
    {
      config,
      fetchImpl,
      keyStateDAO: () =>
        Promise.resolve({
          get: async () => null,
          markInitialized: async () => {},
        } as never),
      salt: async () => 'test-salt',
    },
  );
}

describe('Command Code fingerprint', () => {
  it('is deterministic per key and salt', async () => {
    const first = await generateFingerprint('user_secret', 'salt-a');
    const second = await generateFingerprint('user_secret', 'salt-a');
    const other = await generateFingerprint('user_secret', 'salt-b');
    expect(first).toEqual(second);
    expect(first.thumbmark).not.toBe(other.thumbmark);
  });

  it('never exposes the raw key through the components', async () => {
    const fingerprint = await generateFingerprint('user_super_secret_value', 'salt');
    expect(JSON.stringify(fingerprint)).not.toContain('user_super_secret_value');
    expect(fingerprint.components.machineIdHash).toHaveLength(64);
    expect(fingerprint.components.runtime).toBe('cli');
  });
});

describe('Command Code wire format', () => {
  it('builds the CLI envelope with system blocks, tools and capped max_tokens', () => {
    const envelope = buildCommandCodeEnvelope(
      {
        model: 'claude-sonnet-4-6',
        max_tokens: 999_999,
        messages: [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', function: { name: 'lookup', arguments: '{"q":1}' } }] },
          { role: 'tool', tool_call_id: 'call_1', content: 'result' },
        ],
        tools: [{ type: 'function', function: { name: 'lookup', description: '', parameters: { type: 'object' } } }],
      },
      {
        protocolVersion: '1.53.1',
        deviceProjectDir: 'C:\\Users\\dev\\app',
        cliMode: 'agent',
        emptySystemPlaceholder: true,
        zdr: false,
        sessionId: null,
      },
    );
    const params = envelope.params as Record<string, unknown>;
    expect(params.max_tokens).toBe(200_000);
    expect((params.system as unknown[])[0]).toMatchObject({ type: 'text', text: 'Be brief.' });
    expect((params.tools as unknown[])[0]).toMatchObject({ name: 'lookup' });
    const messages = params.messages as Array<Record<string, unknown>>;
    expect(messages[2]).toMatchObject({ role: 'tool' });
  });

  it('builds CLI headers and honours ZDR', () => {
    const headers = buildCommandCodeHeaders({
      secret: 'user_key',
      sessionId: '00000000-0000-4000-8000-000000000000',
      projectDir: 'C:\\Users\\dev\\app',
      protocolVersion: '1.53.1',
      zdr: true,
    });
    expect(headers.authorization).toBe('Bearer user_key');
    expect(headers['x-command-code-version']).toBe('1.53.1');
    expect(headers['x-cli-surface']).toBe('cli');
    expect(headers['x-project-slug']).toBe('c-users-dev-app');
    expect(headers['x-cmd-zdr']).toBe('1');
    const initHeaders = buildCommandCodeInitHeaders({ secret: 'user_key', protocolVersion: '1.96.2', zdr: false });
    expect(Object.keys(initHeaders).sort()).toStrictEqual([
      'authorization',
      'content-type',
      'user-agent',
      'x-cli-environment',
      'x-cli-surface',
      'x-command-code-version',
    ]);
  });
});

describe('Command Code request conversion', () => {
  it('converts Responses requests to chat with reasoning and tool calls', () => {
    const chat = convertResponsesToChat({
      model: 'gpt-5.4',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking' }] },
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":1}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
      ],
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
    });
    const messages = chat.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toMatchObject({ role: 'user' });
    expect(messages[1]).toMatchObject({ role: 'assistant', reasoning_content: 'thinking' });
    expect(messages[2]).toMatchObject({ role: 'tool', content: 'ok' });
  });

  it('converts Anthropic requests to chat', () => {
    const chat = convertAnthropicToChat({
      model: 'claude-sonnet-4-6',
      system: 'system prompt',
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm' },
            { type: 'tool_use', id: 'tu1', name: 'lookup', input: { q: 1 } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu1', content: 'result' },
            { type: 'text', text: 'next' },
          ],
        },
      ],
    });
    const messages = chat.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toMatchObject({ role: 'system', content: 'system prompt' });
    expect(messages[1]).toMatchObject({ role: 'assistant', reasoning_content: 'hmm' });
    expect(messages[2]).toMatchObject({ role: 'tool', content: 'result' });
  });

  it('keeps plain-string Anthropic message content', () => {
    const chat = convertAnthropicToChat({
      model: 'recursive/flint-v1.0:free',
      system: 'be nice',
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'hi there' },
        { role: 'user', content: 'bye' },
      ],
    });
    expect(chat.messages).toEqual([
      { role: 'system', content: 'be nice' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' },
      { role: 'user', content: 'bye' },
    ]);
  });
});

describe('Command Code events and translators', () => {
  it('parses NDJSON lines and accumulates usage', () => {
    expect(parseLine('not-json')).toBeNull();
    const accumulator = new CommandCodeAccumulator();
    accumulator.add({ type: 'text-delta', text: 'Hi' });
    accumulator.add({ type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 4, outputTokens: 2 } });
    expect(accumulator.text).toBe('Hi');
    expect(accumulator.usage).toMatchObject({ inputTokens: 4, outputTokens: 2 });
    expect(accumulator.incomplete()).toBeNull();
  });

  it('translates chat streams to OpenAI SSE', () => {
    const translator = new CommandCodeChatTranslator('chatcmpl-1', 1, 'm');
    const chunks = [
      ...translator.feed({ type: 'text-delta', text: 'Hel' }),
      ...translator.feed({ type: 'text-delta', text: 'lo' }),
      ...translator.feed({ type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 3, outputTokens: 1 } }),
      ...translator.finalize(),
    ].join('');
    expect(chunks).toContain('data: [DONE]');
    expect(translator.finalJson().usage).toMatchObject({ prompt_tokens: 3, completion_tokens: 1 });
  });

  it('translates Anthropic and Responses streams', () => {
    const anthropic = new CommandCodeAnthropicTranslator('m', 'msg_1');
    const anthropicOutput = [
      ...anthropic.feed({ type: 'text-delta', text: 'Hi' }),
      ...anthropic.feed({ type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 1, outputTokens: 1 } }),
      ...anthropic.finalize(),
    ].join('');
    expect(anthropicOutput).toContain('event: message_start');
    expect(anthropicOutput).toContain('event: message_stop');

    const responses = new CommandCodeResponsesTranslator('m', 'resp_1', 1);
    const responsesOutput = [
      ...responses.feed({ type: 'text-delta', text: 'Hi' }),
      ...responses.feed({ type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 1, outputTokens: 1 } }),
      ...responses.finalize(),
    ].join('');
    expect(responsesOutput).toContain('event: response.output_text.delta');
    expect(responsesOutput).toContain('event: response.content_part.added');
    expect(responsesOutput).toContain('event: response.content_part.done');
    expect(responsesOutput).toContain('event: response.output_item.done');
    expect(responsesOutput).toContain('event: response.completed');
  });

  it('emits a monotonically increasing sequence_number on every Responses event', () => {
    const responses = new CommandCodeResponsesTranslator('m', 'resp_1', 1);
    const frames = framesOf(
      [
        ...responses.start(),
        ...responses.feed({ type: 'reasoning-delta', text: 'think' }),
        ...responses.feed({ type: 'text-delta', text: 'Hi' }),
        ...responses.feed({ type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 1, outputTokens: 1 } }),
        ...responses.finalize(),
      ].join(''),
    );
    expect(frames.map((frame) => frame.type)).toStrictEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.reasoning_summary_part.added',
      'response.reasoning_summary_text.delta',
      'response.reasoning_summary_text.done',
      'response.reasoning_summary_part.done',
      'response.output_item.done',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.output_text.done',
      'response.content_part.done',
      'response.output_item.done',
      'response.completed',
    ]);
    expect(frames.map((frame) => frame.sequence_number)).toStrictEqual(frames.map((_, index) => index));
  });

  it('emits reasoning summary and function-call completion events', () => {
    const responses = new CommandCodeResponsesTranslator('m', 'resp_1', 1);
    const frames = framesOf(
      [
        ...responses.feed({ type: 'reasoning-delta', text: 'think' }),
        ...responses.feed({ type: 'tool-call', toolCallId: 'call_1', toolName: 'lookup', input: { q: 1 } }),
        ...responses.feed({ type: 'finish', finishReason: 'tool_calls', totalUsage: { inputTokens: 1, outputTokens: 1 } }),
        ...responses.finalize(),
      ].join(''),
    );
    const types = frames.map((frame) => frame.type);
    expect(types).toContain('response.reasoning_summary_text.delta');
    expect(types).toContain('response.reasoning_summary_part.added');
    expect(types).toContain('response.reasoning_summary_text.done');
    expect(types).toContain('response.reasoning_summary_part.done');
    expect(types).toContain('response.function_call_arguments.done');
    expect(types).toContain('response.output_item.done');
    expect(types).not.toContain('response.reasoning_text.delta');
    expect(frames.at(-1)?.type).toBe('response.completed');
  });

  it('marks length and pause_turn finishes as incomplete', () => {
    for (const [finishReason, reason] of [
      ['length', 'max_output_tokens'],
      ['pause_turn', 'pause_turn'],
    ] as const) {
      const responses = new CommandCodeResponsesTranslator('m', 'resp_1', 1);
      const frames = framesOf(
        [
          ...responses.feed({ type: 'text-delta', text: 'Hi' }),
          ...responses.feed({ type: 'finish', finishReason, totalUsage: { inputTokens: 1, outputTokens: 1 } }),
          ...responses.finalize(),
        ].join(''),
      );
      const terminal = frames.at(-1);
      expect(terminal?.type).toBe('response.incomplete');
      expect(terminal?.response).toMatchObject({ status: 'incomplete', incomplete_details: { reason } });
      expect(responses.finalJson()).toMatchObject({ status: 'incomplete', incomplete_details: { reason } });
    }
  });

  it('fails a zero-output Responses stream instead of reporting completion', () => {
    const responses = new CommandCodeResponsesTranslator('m', 'resp_1', 1);
    const frames = framesOf(
      [
        ...responses.start(),
        ...responses.feed({ type: 'finish', finishReason: 'stop', totalUsage: { outputTokens: 0 } }),
        ...responses.finalize(),
      ].join(''),
    );
    expect(frames.at(-1)?.type).toBe('response.failed');
    expect(frames.at(-1)?.response).toMatchObject({ status: 'failed', error: { code: 'rate_limit_error' } });
    expect(frames.some((frame) => frame.type === 'response.completed')).toBe(false);
  });
});

describe('CommandCodeService', () => {
  it('returns a buffered OpenAI response with usage', async () => {
    const body = ndjson([
      { type: 'text-delta', text: 'Hello' },
      { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 3, outputTokens: 2 } },
    ]);
    const svc = makeService(serviceFetch(body));
    const result = await svc.call({
      endpoint: 'chat',
      baseUrl: null,
      secret: 'user_key',
      keyId: 'k1',
      body: { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'Hi' }] },
      incomingHeaders: {},
      stream: false,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    if (!('bodyText' in result.result)) throw new Error('expected buffered result');
    const json = JSON.parse(result.result.bodyText) as {
      choices: Array<{ message: { content: string } }>;
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    expect(json.choices[0].message.content).toBe('Hello');
    expect(json.usage).toMatchObject({ prompt_tokens: 3, completion_tokens: 2 });
  });

  it('streams translated SSE and resolves usage', async () => {
    const body = ndjson([
      { type: 'text-delta', text: 'Hello' },
      { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 5, outputTokens: 2 } },
    ]);
    const svc = makeService(serviceFetch(body));
    const result = await svc.call({
      endpoint: 'chat',
      baseUrl: null,
      secret: 'user_key',
      keyId: 'k1',
      body: { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'Hi' }] },
      incomingHeaders: {},
      stream: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    if (!('bodyStream' in result.result)) throw new Error('expected stream result');
    const text = await new Response(result.result.bodyStream).text();
    expect(text).toContain('Hello');
    expect(text).toContain('[DONE]');
    await expect(result.result.usagePromise).resolves.toMatchObject({ promptTokens: 5, completionTokens: 2 });
  });

  it('rejects previous_response_id with a non-retryable 400', async () => {
    const svc = makeService(serviceFetch(''));
    const result = await svc.call({
      endpoint: 'responses',
      baseUrl: null,
      secret: 'user_key',
      keyId: 'k1',
      body: { model: 'gpt-5.4', input: 'hi', previous_response_id: 'resp_prev' },
      incomingHeaders: {},
      stream: false,
    });
    expect(result).toMatchObject({ ok: false, status: 400, retryable: false });
  });

  it('ignores store:true instead of rejecting the request', async () => {
    const body = ndjson([
      { type: 'text-delta', text: 'Hello' },
      { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 3, outputTokens: 2 } },
    ]);
    let sentBody: Record<string, unknown> | null = null;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const raw = typeof init.body === 'string' ? init.body : '';
      const parsed = JSON.parse(raw) as { params?: { messages?: unknown } };
      sentBody = parsed.params as Record<string, unknown>;
      return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
    }) as unknown as typeof fetch;
    const svc = makeService(fetchImpl);
    const result = await svc.call({
      endpoint: 'responses',
      baseUrl: null,
      secret: 'user_key',
      keyId: 'k1',
      body: { model: 'gpt-5.4', input: 'hi', store: true },
      incomingHeaders: {},
      stream: false,
    });
    expect(result.ok).toBe(true);
    const captured = sentBody as Record<string, unknown> | null;
    expect(captured).not.toHaveProperty('store');
    expect(JSON.stringify(captured?.messages)).toContain('hi');
  });

  it('keeps client disconnect and the total timeout bridged to a returned stream', async () => {
    const encoder = new TextEncoder();
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"type":"start"}\n'));
        },
      }),
    );
    let upstreamSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      upstreamSignal = init.signal as AbortSignal;
      return upstream;
    }) as unknown as typeof fetch;
    const controller = new AbortController();
    const result = await makeService(fetchImpl).call({
      endpoint: 'chat',
      baseUrl: null,
      secret: 'user_key',
      keyId: 'k1',
      body: { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'Hi' }] },
      incomingHeaders: {},
      stream: true,
      signal: controller.signal,
    });
    expect(result.ok).toBe(true);
    controller.abort();
    expect(upstreamSignal?.aborted).toBe(true);
    if (!result.ok || !('bodyStream' in result.result)) return;
    await expect(result.result.bodyStream.getReader().read()).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('Command Code upstream parity (errors, finish reasons, signatures)', () => {
  it('sync SHA-256 matches the async helper vectors', async () => {
    expect(toHex(sha256SyncBytes('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(toHex(sha256SyncBytes(''))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    const { sha256Bytes } = await import('@agent-router/provider-clients/commandcode/CommandCodeFingerprint');
    expect(toHex(await sha256Bytes('abc'))).toBe(toHex(sha256SyncBytes('abc')));
    const signature = fakeThinkingSignature('some thinking');
    const raw = atob(signature);
    expect(raw.charCodeAt(0)).toBe(0x12);
    expect(fakeThinkingSignature('some thinking')).toBe(signature);
    expect(fakeThinkingSignature('other thinking')).not.toBe(signature);
  });

  it('maps plain 403 to permission_error instead of authentication_error', () => {
    const mapped = mapCcError(403, JSON.stringify({ error: { message: 'Forbidden by plan' } }));
    expect(mapped).toMatchObject({ status: 403, type: 'permission_error', code: null, retryable: false });
  });

  it('surfaces upgrade_required 403s with code, minVersion and docs', () => {
    const mapped = mapCcError(
      403,
      JSON.stringify({
        error: { message: 'Upgrade required', code: 'upgrade_required', minVersion: '1.96.0', docs: 'https://example.com/up' },
      }),
    );
    expect(mapped).toMatchObject({
      status: 403,
      type: 'upgrade_required',
      code: 'upgrade_required',
      minVersion: '1.96.0',
      docs: 'https://example.com/up',
      retryable: false,
    });
  });

  it('marks Meta region-restricted 403s retryable with their own code', () => {
    const mapped = mapCcError(
      403,
      JSON.stringify({
        error: { message: 'This model is not available in your region. See ai.developer.meta.com/legal/geographic-use-policy' },
      }),
    );
    expect(mapped).toMatchObject({ status: 403, type: 'region_restricted', code: 'region_restricted', retryable: true });
  });

  it('maps 402 to 429 and attaches retry_after to rate limits', () => {
    expect(mapCcError(402, '{}')).toMatchObject({ status: 429, type: 'rate_limit_error', retryAfter: 30 });
    expect(mapCcError(429, '{}')).toMatchObject({ status: 429, retryAfter: 30 });
    const fromEvent = mapCcEventError({ type: 'error', error: { message: '<429> slow down', statusCode: 503 } });
    expect(fromEvent).toMatchObject({ status: 429, reportedStatus: 429, retryAfter: 30 });
  });

  it('folds finish reasons like the upstream proxy', () => {
    expect(toOpenAiFinishReason('pause_turn')).toBe('length');
    expect(toOpenAiFinishReason('content_filter')).toBe('content_filter');
    expect(toOpenAiFinishReason('other')).toBe('stop');
    expect(toOpenAiFinishReason('upstream_error')).toBe('upstream_error');
  });

  it('does not emit a finish chunk for upstream_error finishes', () => {
    const translator = new CommandCodeChatTranslator('chatcmpl-1', 1, 'm');
    const chunks = [
      ...translator.feed({ type: 'text-delta', text: 'partial' }),
      ...translator.feed({ type: 'finish', finishReason: 'error', totalUsage: { inputTokens: 1, outputTokens: 1 } }),
      ...translator.finalize(),
    ].join('');
    expect(chunks).not.toContain('"finish_reason":"error"');
    expect(chunks).not.toContain('[DONE]');
    expect(chunks).toContain('without a completion finish');
    expect(translator.failure()).toMatchObject({ status: 502 });
  });

  it('passes pause_turn through as the Anthropic stop_reason', () => {
    const anthropic = new CommandCodeAnthropicTranslator('m', 'msg_1');
    const output = [
      ...anthropic.feed({ type: 'text-delta', text: 'Hi' }),
      ...anthropic.feed({ type: 'finish', finishReason: 'pause_turn', totalUsage: { inputTokens: 1, outputTokens: 1 } }),
      ...anthropic.finalize(),
    ].join('');
    expect(output).toContain('"stop_reason":"pause_turn"');
    expect(anthropic.finalJson().stop_reason).toBe('pause_turn');
  });

  it('signs buffered thinking blocks and emits signature_delta when streaming', () => {
    const anthropic = new CommandCodeAnthropicTranslator('m', 'msg_1');
    const streamed = [
      ...anthropic.feed({ type: 'reasoning-delta', text: 'pondering' }),
      ...anthropic.feed({ type: 'text-delta', text: 'answer' }),
      ...anthropic.feed({ type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 1, outputTokens: 1 } }),
      ...anthropic.finalize(),
    ].join('');
    expect(streamed).toContain('"type":"signature_delta"');
    const buffered = new CommandCodeAnthropicTranslator('m', 'msg_2');
    buffered.feed({ type: 'reasoning-delta', text: 'pondering' });
    buffered.feed({ type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 1, outputTokens: 1 } });
    const content = buffered.finalJson().content as Array<Record<string, unknown>>;
    expect(content[0]).toMatchObject({ type: 'thinking', signature: fakeThinkingSignature('pondering') });
  });
});

describe('Command Code converter parity (images, thinking, server tools)', () => {
  it('keeps object-form and input_image user images', () => {
    const chat = convertResponsesToChat({
      model: 'm',
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'look' },
            { type: 'input_image', image_url: { url: 'data:image/png;base64,AAA' } },
            { image_url: 'data:image/jpeg;base64,BBB' },
          ],
        },
      ],
    });
    const messages = chat.messages as Array<Record<string, unknown>>;
    expect(messages[0].content).toStrictEqual([
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBB' } },
    ]);
  });

  it('lifts inline data-URL screenshots out of tool output text', () => {
    const big = `data:image/png;base64,${'A'.repeat(300_000)}`;
    const chat = convertResponsesToChat({
      model: 'm',
      input: [
        { type: 'function_call', call_id: 'c1', name: 'shot', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: `before ${big} after` },
      ],
    });
    const messages = chat.messages as Array<Record<string, unknown>>;
    const tool = messages.find((m) => m.role === 'tool');
    expect(tool?.content).toContain('[image]');
    expect(tool?.content).not.toContain('data:image');
    const imageMessage = messages.find(
      (m) => Array.isArray(m.content) && (m.content as Array<Record<string, unknown>>).some((p) => p.type === 'image_url'),
    );
    expect(imageMessage).toBeTruthy();
  });

  it('trims oldest tool screenshots beyond the byte budget, keeping the newest', () => {
    const url = (seed: string): string => `data:image/png;base64,${seed.repeat(40)}`;
    const chat = convertResponsesToChat(
      {
        model: 'm',
        input: [
          { type: 'function_call_output', call_id: 'a', output: [{ type: 'input_image', image_url: url('A') }] },
          { type: 'function_call_output', call_id: 'b', output: [{ type: 'input_image', image_url: url('B') }] },
        ],
      },
      { maxToolImageBytes: url('A').length + 10 },
    );
    const messages = chat.messages as Array<Record<string, unknown>>;
    const imageMessage = messages.at(-1);
    expect(imageMessage?.role).toBe('user');
    const parts = imageMessage?.content as Array<Record<string, unknown>>;
    expect(parts[1]).toMatchObject({ type: 'text', text: '[older tool screenshot omitted: image budget exceeded]' });
    expect(parts[2]).toMatchObject({ type: 'image_url', image_url: { url: url('B') } });
  });

  it('maps Anthropic thinking budgets to reasoning_effort', () => {
    const chat = convertAnthropicToChat({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      thinking: { type: 'enabled', budget_tokens: 12_000 },
    });
    expect(chat.reasoning_effort).toBe('high');
  });

  it('strips Anthropic server tools by default and registers them when web search is on', () => {
    const request = {
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'web_search_20250305', name: 'web_search', max_uses: 3 },
        { type: 'custom', name: 'lookup', input_schema: { type: 'object' } },
      ],
    };
    const stripped = convertAnthropicToChat(request);
    const strippedTools = stripped.tools as Array<{ function: { name: string } }>;
    expect(strippedTools.map((t) => t.function.name)).toStrictEqual(['lookup']);
    const enabled = convertAnthropicRequest(request, { webSearchEnabled: true });
    const enabledTools = enabled.chat.tools as Array<{ function: Record<string, unknown> }>;
    expect(enabledTools.map((t) => t.function.name)).toStrictEqual(['web_search', 'lookup']);
    expect(enabled.serverTools?.get('web_search')).toMatchObject({ maxUses: 3, kind: 'web_search', used: 0 });
  });

  it('replays server_tool_use / web_search_tool_result history blocks', () => {
    const encrypted = Buffer.from(JSON.stringify({ s: 'snippet one' }), 'utf8').toString('base64');
    const chat = convertAnthropicToChat({
      model: 'm',
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'server_tool_use', id: 'srv1', name: 'web_search', input: { query: 'q' } },
            {
              type: 'web_search_tool_result',
              tool_use_id: 'srv1',
              content: [{ type: 'web_search_result', url: 'https://e.test', title: 'T', encrypted_content: encrypted, page_age: null }],
            },
          ],
        },
        { role: 'user', content: 'continue' },
      ],
    });
    const messages = chat.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toMatchObject({ role: 'assistant', tool_calls: [{ id: 'srv1', function: { name: 'web_search' } }] });
    expect(messages[1]).toMatchObject({ role: 'tool', tool_call_id: 'srv1' });
    expect(messages[1].content).toContain('snippet one');
    expect(messages[2]).toMatchObject({ role: 'user', content: 'continue' });
  });

  it('builds data URLs from base64 Anthropic image sources', () => {
    const chat = convertAnthropicToChat({
      model: 'm',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } },
            { type: 'text', text: 'describe' },
          ],
        },
      ],
    });
    const messages = chat.messages as Array<Record<string, unknown>>;
    expect(JSON.stringify(messages[0].content)).toContain('data:image/jpeg;base64,QUJD');
  });
});

describe('CommandCodeService upstream parity (endpoints, retries)', () => {
  const lowConfig = AppConfiguration.fromEnv({
    COMMAND_CODE_PROTOCOL_VERSION: '1.96.2',
    COMMAND_CODE_UPSTREAM_RETRY_BASE_MS: '1',
  });

  function parityService(fetchImpl: typeof fetch): CommandCodeService {
    return new CommandCodeService(
      { DB: {} as never },
      {
        config: lowConfig,
        fetchImpl,
        sleep: async () => {},
        keyStateDAO: () =>
          Promise.resolve({
            get: async () => null,
            markInitialized: async () => {},
          } as never),
        salt: async () => 'test-salt',
      },
    );
  }

  const okInit = (): Response => Response.json({});
  const successEvents = [
    { type: 'text-delta', text: 'Hello' },
    { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 3, outputTokens: 2 } },
  ];
  const nd = (): Response => new Response(ndjson(successEvents), { status: 200, headers: { 'content-type': 'application/x-ndjson' } });

  it('posts generation and init pre-requests to the /v1 endpoints', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(url);
      return url.includes('/v1/generate') ? nd() : okInit();
    }) as unknown as typeof fetch;
    const result = await parityService(fetchImpl).call({
      endpoint: 'chat',
      baseUrl: null,
      secret: 'user_key',
      keyId: 'k1',
      body: { model: 'm', messages: [{ role: 'user', content: 'Hi' }] },
      incomingHeaders: {},
      stream: false,
    });
    expect(result.ok).toBe(true);
    expect(urls.some((u) => u.endsWith('/v1/generate'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/v1/fingerprint/record'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/v1/lifecycle-events'))).toBe(true);
    expect(urls.some((u) => u.includes('/alpha/'))).toBe(false);
  });

  it('retries region-restricted 403s on a fresh attempt before succeeding', async () => {
    let generateCalls = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (!url.includes('/v1/generate')) return okInit();
      generateCalls += 1;
      if (generateCalls === 1) {
        return Response.json({ error: { message: 'Not available in your region' } }, { status: 403 });
      }
      return nd();
    }) as unknown as typeof fetch;
    const result = await parityService(fetchImpl).call({
      endpoint: 'chat',
      baseUrl: null,
      secret: 'user_key',
      keyId: 'k1',
      body: { model: 'm', messages: [{ role: 'user', content: 'Hi' }] },
      incomingHeaders: {},
      stream: false,
    });
    expect(result.ok).toBe(true);
    expect(generateCalls).toBe(2);
  });

  it('surfaces a persistent region-restricted 403 with its code after retries', async () => {
    let generateCalls = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (!url.includes('/v1/generate')) return okInit();
      generateCalls += 1;
      return Response.json({ error: { message: 'Not available in your region' } }, { status: 403 });
    }) as unknown as typeof fetch;
    const result = await parityService(fetchImpl).call({
      endpoint: 'chat',
      baseUrl: null,
      secret: 'user_key',
      keyId: 'k1',
      body: { model: 'm', messages: [{ role: 'user', content: 'Hi' }] },
      incomingHeaders: {},
      stream: false,
    });
    expect(result).toMatchObject({ ok: false, status: 403, code: 'region_restricted', retryable: true });
    expect(generateCalls).toBe(4);
  });

  it('retries a transport drop before the first byte', async () => {
    let generateCalls = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (!url.includes('/v1/generate')) return okInit();
      generateCalls += 1;
      if (generateCalls === 1) throw new TypeError('fetch failed');
      return nd();
    }) as unknown as typeof fetch;
    const result = await parityService(fetchImpl).call({
      endpoint: 'chat',
      baseUrl: null,
      secret: 'user_key',
      keyId: 'k1',
      body: { model: 'm', messages: [{ role: 'user', content: 'Hi' }] },
      incomingHeaders: {},
      stream: false,
    });
    expect(result.ok).toBe(true);
    expect(generateCalls).toBe(2);
  });
});
