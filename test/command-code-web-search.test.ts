import { describe, expect, it, vi } from 'vitest';
import { AppConfiguration } from '@agent-router/backend-runtime/config';
import { CommandCodeService } from '@agent-router/backend-services/commandcode/CommandCodeService';
import { createCatalogStore } from '@agent-router/backend-services/commandcode/CommandCodeCatalog';
import { createProtocolVersionState } from '@agent-router/backend-services/commandcode/CommandCodeVersion';
import { WebSearchRoutingService } from '@agent-router/backend-services/search/WebSearchRoutingService';

/**
CC-native Anthropic web_search serving: the service executes the server
tool against /v1/web-search and loops generations until the model answers,
for both buffered and streaming clients.
*/

function ndjson(events: unknown[]): Response {
  return new Response(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  });
}

function json(body: unknown): Response {
  return Response.json(body);
}

const SEARCH_RESULTS = {
  results: [
    { url: 'https://example.com/a', title: 'A', snippet: 'snip-a' },
    { url: 'https://ads.example.com/x?ad_type=banner', title: 'Ad', snippet: 'buy things' },
    { url: 'https://example.com/b', title: 'B', snippet: 'snip-b' },
  ],
};

interface Harness {
  service: CommandCodeService;
  generateBodies: Array<Record<string, unknown>>;
  searchCalls: number;
  generateCalls: number;
}

function makeHarness(generateQueue: Response[]): Harness {
  const generateBodies: Array<Record<string, unknown>> = [];
  let searchCalls = 0;
  let generateCalls = 0;
  const queue = [...generateQueue];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const target = url;
    if (target.includes('/v1/fingerprint/record') || target.includes('/v1/lifecycle-events')) return json({});
    if (target.includes('/v1/web-search')) {
      searchCalls += 1;
      return json(SEARCH_RESULTS);
    }
    if (target.includes('/v1/generate')) {
      generateCalls += 1;
      generateBodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>);
      const next = queue.shift();
      if (!next) throw new Error('unexpected extra generate call');
      return next;
    }
    throw new Error(`unexpected fetch: ${target}`);
  }) as unknown as typeof fetch;
  const config = AppConfiguration.fromEnv({
    COMMAND_CODE_PROTOCOL_VERSION: '1.96.2',
    COMMAND_CODE_WEB_SEARCH: 'true',
    COMMAND_CODE_UPSTREAM_RETRY_BASE_MS: '1',
  });
  const service = new CommandCodeService(
    { DB: {} as never },
    {
      config,
      fetchImpl,
      sleep: async () => {},
      versionState: createProtocolVersionState(),
      catalogStore: createCatalogStore(),
      keyStateDAO: () =>
        Promise.resolve({
          get: async () => null,
          markInitialized: async () => {},
        } as never),
      salt: async () => 'test-salt',
    },
  );
  return {
    service,
    generateBodies,
    get searchCalls() {
      return searchCalls;
    },
    get generateCalls() {
      return generateCalls;
    },
  };
}

const anthropicBody = (maxUses = 5) => ({
  model: 'claude-sonnet-4-6',
  max_tokens: 1000,
  messages: [{ role: 'user', content: 'weather today?' }],
  tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: maxUses }],
});

const callInput = (stream: boolean) => ({
  endpoint: 'anthropic' as const,
  baseUrl: null,
  secret: 'user_key',
  keyId: 'k1',
  body: anthropicBody(),
  incomingHeaders: {},
  stream,
});

describe('Command Code CC-native web search (buffered)', () => {
  it('executes the search, replays history, and sums usage across rounds', async () => {
    const round1 = ndjson([
      { type: 'reasoning-delta', text: 'thinking' },
      { type: 'tool-call', toolCallId: 'call_cc1', toolName: 'web_search', input: { query: 'weather today' } },
      {
        type: 'finish',
        finishReason: 'tool_calls',
        totalUsage: {
          inputTokens: 100,
          outputTokens: 10,
          cachedInputTokens: 40,
          inputTokenDetails: { noCacheTokens: 60, cacheWriteTokens: 0 },
        },
      },
    ]);
    const round2 = ndjson([
      { type: 'text-delta', text: 'Sunny.' },
      {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: {
          inputTokens: 200,
          outputTokens: 5,
          cachedInputTokens: 0,
          inputTokenDetails: { noCacheTokens: 200, cacheWriteTokens: 0 },
        },
      },
    ]);
    const harness = makeHarness([round1, round2]);
    const result = await harness.service.call(callInput(false));
    expect(result.ok).toBe(true);
    if (!result.ok || !('bodyText' in result.result)) throw new Error('expected buffered success');
    const body = JSON.parse(result.result.bodyText) as {
      content: Array<Record<string, unknown>>;
      usage: Record<string, unknown>;
      stop_reason: string;
    };
    expect(body.content.map((b) => b.type)).toStrictEqual(['thinking', 'server_tool_use', 'web_search_tool_result', 'text']);
    expect(body.usage).toMatchObject({ input_tokens: 260, output_tokens: 15, server_tool_use: { web_search_requests: 1 } });
    expect(harness.searchCalls).toBe(1);
    expect(harness.generateCalls).toBe(2);
    const secondParams = harness.generateBodies[1].params as { messages: Array<Record<string, unknown>> };
    const wire = JSON.stringify(secondParams.messages);
    expect(wire).toContain('Search results for: weather today');
    expect(wire).toContain('snip-a');
    expect(wire).not.toContain('buy things');
    expect(wire).toContain('thinking');
  });

  it('answers max_uses_exceeded locally without calling the search endpoint again', async () => {
    const toolCall = (id: string) =>
      ndjson([
        { type: 'tool-call', toolCallId: id, toolName: 'web_search', input: { query: 'again' } },
        { type: 'finish', finishReason: 'tool_calls', totalUsage: { inputTokens: 10, outputTokens: 2 } },
      ]);
    const final = ndjson([
      { type: 'text-delta', text: 'final answer' },
      { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 10, outputTokens: 2 } },
    ]);
    const harness = makeHarness([toolCall('c1'), toolCall('c2'), final]);
    const result = await harness.service.call({
      ...callInput(false),
      body: anthropicBody(1),
    });
    expect(result.ok).toBe(true);
    if (!result.ok || !('bodyText' in result.result)) throw new Error('expected buffered success');
    const body = JSON.parse(result.result.bodyText) as { content: Array<Record<string, unknown>> };
    const results = body.content.filter((b) => b.type === 'web_search_tool_result');
    expect(results).toHaveLength(2);
    expect(results[1].content).toMatchObject({ type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' });
    expect(harness.searchCalls).toBe(1);
    expect(harness.generateCalls).toBe(3);
  });
});

describe('Command Code CC-native web search (streaming)', () => {
  it('streams server_tool_use and result blocks inside one message', async () => {
    const round1 = ndjson([
      { type: 'tool-call', toolCallId: 'call_cc1', toolName: 'web_search', input: { query: 'weather today' } },
      { type: 'finish', finishReason: 'tool_calls', totalUsage: { inputTokens: 100, outputTokens: 10 } },
    ]);
    const round2 = ndjson([
      { type: 'text-delta', text: 'Done.' },
      { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 50, outputTokens: 3 } },
    ]);
    const harness = makeHarness([round1, round2]);
    const result = await harness.service.call(callInput(true));
    expect(result.ok).toBe(true);
    if (!result.ok || !('bodyStream' in result.result)) throw new Error('expected stream success');
    const text = await new Response(result.result.bodyStream).text();
    expect(text).toContain('"type":"server_tool_use"');
    expect(text).toContain('"type":"web_search_tool_result"');
    expect(text).toContain('Done.');
    expect(text.split('event: message_stop').length - 1).toBe(1);
    expect(text).toContain('"web_search_requests":1');
    await expect(result.result.usagePromise).resolves.toMatchObject({ promptTokens: 150, completionTokens: 13 });
  });
});

describe('native-mode gateway routing for Command Code', () => {
  function routingService(enabled: boolean) {
    const proxy = vi.fn(async () => ({
      status: 200,
      bodyText: '{}',
      contentType: 'application/json',
      promptTokens: 0,
      completionTokens: 0,
      estimated: false,
      providerKeyId: 'k1',
      attempts: 1,
    }));
    const service = new WebSearchRoutingService({
      settings: { getSettings: async () => ({ mode: 'native', selectedProviderId: null }) } as never,
      router: { proxy } as never,
      keyPool: {} as never,
      commandCodeWebSearchEnabled: () => enabled,
    });
    return { service, proxy };
  }

  const request = {
    userEmail: 'dev@example.com',
    gatewayKeyId: null,
    providerId: 'p1',
    providerKind: 'COMMAND_CODE',
    providerBaseUrl: null,
    upstreamPath: '/v1/messages',
    upstreamBody: { model: 'm', messages: [] },
    upstreamModel: null,
    bodyBytes: 10,
  } as never;

  it('delegates to the router when CC-native web search is enabled', async () => {
    const { service, proxy } = routingService(true);
    await service.proxy(request, 'anthropic');
    expect(proxy).toHaveBeenCalledTimes(1);
  });

  it('still refuses native mode on Command Code when the gate is off', async () => {
    const { service, proxy } = routingService(false);
    await expect(service.proxy(request, 'anthropic')).rejects.toThrow(/Native web search is not available on Command Code/);
    expect(proxy).not.toHaveBeenCalled();
  });
});
