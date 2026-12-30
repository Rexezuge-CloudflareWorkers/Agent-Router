import { BadRequestError } from '@rexezuge/errors';
import type { D1Queryable } from '@rexezuge/d1';
import type { AppConfiguration } from '@agent-router/backend-runtime/config';
import { TimestampUtil, UUIDUtil } from '@rexezuge/shared';
import { CommandCodeKeyStateDAO } from '@agent-router/backend-data/dao';
import { generateFingerprint, sha256Bytes, toHex } from '@agent-router/provider-clients/commandcode/CommandCodeFingerprint';
import {
  buildCommandCodeEnvelope,
  buildCommandCodeHeaders,
  buildCommandCodeInitHeaders,
  resolveSessionId,
} from '@agent-router/provider-clients/commandcode/CommandCodeWire';
import { isRetryableUpstreamError, mapCcError } from '@agent-router/provider-clients/commandcode/CommandCodeEvents';
import type { CommandCodeAccumulator } from '@agent-router/provider-clients/commandcode/CommandCodeEvents';
import { executeCommandCodeWebSearch } from '@agent-router/provider-clients/commandcode/CommandCodeWebSearch';
import { CommandCodeCatalog, sharedCatalogStore } from './CommandCodeCatalog';
import type { CommandCodeCatalogStore } from './CommandCodeCatalog';
import { ProtocolVersionResolver, createProtocolVersionState } from './CommandCodeVersion';
import type { ProtocolVersionState } from './CommandCodeVersion';
import { CommandCodeAnthropicSearchLoop } from './CommandCodeSearchLoop';
import { CommandCodeUpstreamError } from './CommandCodeSearchTypes';
import type { CommandCodeFailureInfo } from './CommandCodeSearchTypes';
import { convertAnthropicRequest, convertResponsesToChat } from './CommandCodeConverters';
import { abortError, isIdle, readBufferedEvents, relayStream } from './CommandCodeStream';
import { CommandCodeChatTranslator } from './CommandCodeChatTranslator';
import { CommandCodeAnthropicTranslator } from './CommandCodeAnthropicTranslator';
import { CommandCodeResponsesTranslator } from './CommandCodeResponsesTranslator';
import type { CommandCodeTranslator } from './CommandCodeTranslator';
import type {
  CommandCodeCallResult,
  CommandCodeEndpoint,
  CommandCodeModel,
  CommandCodeResult,
  CommandCodeStreamResult,
} from '@agent-router/provider-clients/commandcode/CommandCodeTypes';

interface CommandCodeServiceEnv {
  DB: D1Queryable;
  COMMAND_CODE_FINGERPRINT_SALT?: { get(): Promise<string> };
}

interface CommandCodeServiceDeps {
  config: AppConfiguration;
  keyStateDAO?: () => Promise<CommandCodeKeyStateDAO>;
  fetchImpl?: typeof fetch;
  salt?: () => Promise<string>;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  versionState?: ProtocolVersionState;
  catalogStore?: CommandCodeCatalogStore;
}

interface CommandCodeCallInput {
  endpoint: CommandCodeEndpoint;
  baseUrl: string | null;
  secret: string;
  keyId: string;
  body: unknown;
  incomingHeaders: Record<string, string | undefined>;
  stream: boolean;
  signal?: AbortSignal;
}

const DEFAULT_BASE_URL = 'https://api.commandcode.ai';
const INIT_REFRESH_MS = 8 * 60 * 60 * 1000;
const INIT_JITTER_MS = 2 * 60 * 60 * 1000;

const fingerprintCache = new Map<string, { fingerprint: Awaited<ReturnType<typeof generateFingerprint>>; key: string }>();
const sharedVersionState = createProtocolVersionState();

function stringField(value: unknown, field: string): string {
  const candidate = (value as Record<string, unknown> | null)?.[field];
  return typeof candidate === 'string' ? candidate : '';
}

type RetryKind = 'region' | 'transport' | null;

class CommandCodeService {
  private readonly deps: Required<Omit<CommandCodeServiceDeps, 'versionState' | 'catalogStore'>>;
  private readonly versionResolver: ProtocolVersionResolver;
  private readonly catalog: CommandCodeCatalog;

  constructor(
    private readonly env: CommandCodeServiceEnv,
    deps: CommandCodeServiceDeps,
  ) {
    this.deps = {
      keyStateDAO: () => Promise.resolve(new CommandCodeKeyStateDAO(env.DB)),
      // eslint-disable-next-line unicorn/no-unnecessary-global-this
      fetchImpl: globalThis.fetch.bind(globalThis),
      salt: async () => {
        return env.COMMAND_CODE_FINGERPRINT_SALT ? env.COMMAND_CODE_FINGERPRINT_SALT.get() : '';
      },
      now: () => Date.now(),
      // Non-security jitter for the 8h fingerprint refresh window.
      // eslint-disable-next-line sonarjs/pseudo-random
      random: () => Math.random(),
      sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      ...deps,
    };
    const config = this.deps.config;
    this.versionResolver = new ProtocolVersionResolver(deps.versionState ?? sharedVersionState, {
      pinned: config.getCommandCodePinnedProtocolVersion(),
      refreshMs: config.getCommandCodeVersionRefreshMs(),
      url: config.getCommandCodeVersionUrl(),
      fetchImpl: this.deps.fetchImpl,
      now: this.deps.now,
    });
    this.catalog = new CommandCodeCatalog({
      fetchImpl: this.deps.fetchImpl,
      now: this.deps.now,
      sleep: this.deps.sleep,
      ttlMs: () => config.getCommandCodeModelsTtlMs(),
      useProviderModels: () => config.isCommandCodeUseProviderModelsEnabled(),
      planFilterEnabled: () => config.isCommandCodeModelsPlanFilterEnabled(),
      store: deps.catalogStore ?? sharedCatalogStore,
    });
  }

  /**
  Effective CLI protocol version (pinned value or lazily refreshed latest).
  */
  public refreshProtocolVersion(): Promise<void> {
    return this.versionResolver.refresh();
  }

  private protocolVersion(): string {
    return this.versionResolver.current();
  }

  public async ensureInitialized(secret: string, keyId: string, baseUrl: string | null, signal?: AbortSignal): Promise<void> {
    const now = this.deps.now();
    const dao = await this.deps.keyStateDAO();
    const state = await dao.get(keyId).catch(() => null);
    if (state && state.next_init_at > now) return;

    const fingerprint = await this.fingerprintFor(secret, keyId);
    const headers = buildCommandCodeInitHeaders({
      secret,
      protocolVersion: this.protocolVersion(),
      zdr: this.deps.config.isCommandCodeZdrEnabled(),
    });
    const base = (baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    const attempt = async (path: string, body: unknown): Promise<void> => {
      try {
        await this.deps.fetchImpl(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal });
      } catch {
        // Pre-requests are best-effort; each failure is swallowed so the
        // pair settles and the next-refresh schedule below still applies,
        // mirroring the upstream proxy.
      }
    };
    await Promise.all([
      attempt('/v1/fingerprint/record', fingerprint),
      attempt('/v1/lifecycle-events', {
        eventType: 'cli_session_exists',
        metadata: {
          sessionId: `sess_${toHex(crypto.getRandomValues(new Uint8Array(8)))}`,
          cliVersion: this.protocolVersion(),
          mode: this.deps.config.getCommandCodeCliSessionMode(),
          os: 'win32-x64',
        },
      }),
    ]);
    const jitter = Math.floor(this.deps.random() * INIT_JITTER_MS);
    await dao.markInitialized(keyId, now + INIT_REFRESH_MS + jitter, TimestampUtil.getCurrentUnixTimestampInSeconds()).catch(() => {});
  }

  public async call(input: CommandCodeCallInput): Promise<CommandCodeCallResult> {
    let chatBody: Record<string, unknown>;
    let serverTools: ReturnType<typeof convertAnthropicRequest>['serverTools'] = null;
    try {
      const converted = this.toChatRequest(input);
      chatBody = converted.chatBody;
      serverTools = converted.serverTools;
    } catch (error) {
      return {
        ok: false,
        status: 400,
        message: error instanceof Error ? error.message : 'Invalid request body',
        retryable: false,
        code: null,
      };
    }
    const sessionId = await resolveSessionId(
      input.incomingHeaders,
      input.secret,
      buildCommandCodeEnvelope(chatBody, this.wireOptions(null)),
      stringField(chatBody, 'prompt_cache_key'),
    );
    const buildEnvelope = (body: Record<string, unknown>): unknown => buildCommandCodeEnvelope(body, this.wireOptions(sessionId));
    const envelope = buildEnvelope(chatBody);
    const base = (input.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.deps.config.getCommandCodeTimeoutMs());
    const onAbort = (): void => controller.abort();
    input.signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = (): void => {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
    };
    let streamUsage: Promise<unknown> | undefined;
    try {
      await this.ensureInitialized(input.secret, input.keyId, input.baseUrl, controller.signal);
      const fetchWithRetry = (env: unknown): Promise<Response> => this.fetchGenerateWithRetry(env, base, input, sessionId, controller);
      let firstResponse: Response;
      try {
        firstResponse = await fetchWithRetry(envelope);
      } catch (error) {
        if (error instanceof CommandCodeUpstreamError) return this.failureResult(error.failure);
        throw error;
      }
      if (serverTools && input.endpoint === 'anthropic') {
        const loop = new CommandCodeAnthropicSearchLoop({
          model: stringField(chatBody, 'model'),
          fetchGenerateWithRetry: fetchWithRetry,
          buildEnvelope,
          executeSearch: ({ query, allowedDomains, blockedDomains }) =>
            this.executeWebSearch(input, sessionId, controller, query, allowedDomains, blockedDomains),
          sleep: this.deps.sleep,
          regionRetryMax: this.deps.config.getCommandCodeRegionRetryMax(),
          upstreamRetryBaseMs: this.deps.config.getCommandCodeUpstreamRetryBaseMs(),
          idleMs: input.stream ? this.deps.config.getCommandCodeStreamIdleMs() : this.deps.config.getCommandCodeNonStreamIdleMs(),
          heartbeatMs: this.deps.config.getCommandCodeStreamHeartbeatMs(),
          signal: controller.signal,
        });
        const messageId = `msg_${UUIDUtil.getRandomUUID().slice(0, 12)}`;
        const result = input.stream
          ? await loop.runStreaming(firstResponse, chatBody, serverTools, messageId)
          : await loop.runBuffered(firstResponse, chatBody, serverTools, messageId);
        if (result.ok && 'usagePromise' in result.result) streamUsage = result.result.usagePromise;
        return result;
      }
      if (input.stream) {
        const streamed = await this.translateStreamWithRetry(
          firstResponse,
          input,
          chatBody,
          buildEnvelope,
          fetchWithRetry,
          controller.signal,
        );
        if (streamed.ok && 'usagePromise' in streamed.result) streamUsage = streamed.result.usagePromise;
        return streamed;
      }
      return await this.translateBufferedWithRetry(firstResponse, input, chatBody, buildEnvelope, fetchWithRetry, controller.signal);
    } finally {
      // A returned stream outlives this call: keep the total timeout and the
      // client-disconnect bridge armed until the relay settles its usage.
      if (streamUsage) void streamUsage.then(cleanup).catch(cleanup);
      else cleanup();
    }
  }

  public async listModels(_providerId: string, secret: string, baseUrl: string | null): Promise<CommandCodeModel[]> {
    return this.catalog.listModels(secret, baseUrl);
  }

  private async fetchGenerateWithRetry(
    envelope: unknown,
    base: string,
    input: CommandCodeCallInput,
    sessionId: string,
    controller: AbortController,
  ): Promise<Response> {
    const transportMax = this.deps.config.getCommandCodeUpstreamRetryMax();
    const regionMax = this.deps.config.getCommandCodeRegionRetryMax();
    const maxAttempts = Math.max(transportMax, regionMax) + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if ((input.signal?.aborted || controller.signal.aborted) && input.signal?.aborted) throw abortError();
      let response: Response;
      try {
        response = await this.deps.fetchImpl(`${base}/v1/generate`, {
          method: 'POST',
          headers: this.generateHeaders(input, sessionId),
          body: JSON.stringify(envelope),
          signal: controller.signal,
        });
      } catch (error) {
        if (input.signal?.aborted) throw abortError();
        if (isRetryableUpstreamError(error) && attempt <= transportMax) {
          await this.sleepBackoff(attempt, input);
          continue;
        }
        const message = error instanceof Error ? error.message : 'Upstream request failed';
        throw new CommandCodeUpstreamError({
          status: 502,
          message,
          code: null,
          retryable: isRetryableUpstreamError(error),
        });
      }
      if (response.ok) return response;
      const text = await response.text().catch(() => '');
      const mapped = mapCcError(response.status, text);
      if (mapped.code === 'region_restricted' && mapped.retryable && attempt <= regionMax && !input.signal?.aborted) {
        await this.sleepBackoff(attempt, input);
        continue;
      }
      if (input.signal?.aborted) throw abortError();
      throw new CommandCodeUpstreamError({
        status: mapped.status,
        message: mapped.message,
        code: mapped.code,
        retryable: mapped.retryable,
        minVersion: mapped.minVersion ?? null,
        docs: mapped.docs ?? null,
        retryAfter: mapped.retryAfter,
      });
    }
    throw new CommandCodeUpstreamError({ status: 502, message: 'Upstream request failed', code: null, retryable: true });
  }

  private async sleepBackoff(attempt: number, input: CommandCodeCallInput): Promise<void> {
    if (input.signal?.aborted) throw abortError();
    await this.deps.sleep(this.deps.config.getCommandCodeUpstreamRetryBaseMs() * attempt);
    if (input.signal?.aborted) throw abortError();
  }

  private async translateBufferedWithRetry(
    firstResponse: Response,
    input: CommandCodeCallInput,
    chatBody: Record<string, unknown>,
    buildEnvelope: (body: Record<string, unknown>) => unknown,
    fetchWithRetry: (env: unknown) => Promise<Response>,
    signal: AbortSignal,
  ): Promise<CommandCodeCallResult> {
    let response = firstResponse;
    let transportRetries = 0;
    let regionRetries = 0;
    for (;;) {
      const translator = this.translatorFor(input, chatBody);
      if (!translator) return { ok: false, status: 400, message: 'Unsupported Command Code endpoint', retryable: false, code: null };
      const result = await this.translateBuffered(response, translator, signal, input);
      if (result.ok) return result;
      const failure = this.failureInfoOf(result);
      const kind = this.retryKindFor(failure);
      if (kind === 'region' && regionRetries < this.deps.config.getCommandCodeRegionRetryMax()) {
        regionRetries += 1;
        await this.sleepBackoff(regionRetries, input);
      } else if (kind === 'transport' && transportRetries < this.deps.config.getCommandCodeUpstreamRetryMax()) {
        transportRetries += 1;
        await this.sleepBackoff(transportRetries, input);
      } else {
        return result;
      }
      try {
        response = await fetchWithRetry(buildEnvelope(chatBody));
      } catch (error) {
        if (error instanceof CommandCodeUpstreamError) return this.failureResult(error.failure);
        throw error;
      }
    }
  }

  private async translateStreamWithRetry(
    firstResponse: Response,
    input: CommandCodeCallInput,
    chatBody: Record<string, unknown>,
    buildEnvelope: (body: Record<string, unknown>) => unknown,
    fetchWithRetry: (env: unknown) => Promise<Response>,
    signal: AbortSignal,
  ): Promise<CommandCodeCallResult> {
    let response = firstResponse;
    let transportRetries = 0;
    let regionRetries = 0;
    for (;;) {
      const translator = this.translatorFor(input, chatBody);
      if (!translator) return { ok: false, status: 400, message: 'Unsupported Command Code endpoint', retryable: false, code: null };
      const result = await this.translateStream(response, translator, signal);
      if (result.ok) return result;
      const failure = this.failureInfoOf(result);
      const kind = this.retryKindFor(failure);
      if (kind === 'region' && regionRetries < this.deps.config.getCommandCodeRegionRetryMax()) {
        regionRetries += 1;
        await this.sleepBackoff(regionRetries, input);
      } else if (kind === 'transport' && transportRetries < this.deps.config.getCommandCodeUpstreamRetryMax()) {
        transportRetries += 1;
        await this.sleepBackoff(transportRetries, input);
      } else {
        return result;
      }
      try {
        response = await fetchWithRetry(buildEnvelope(chatBody));
      } catch (error) {
        if (error instanceof CommandCodeUpstreamError) return this.failureResult(error.failure);
        throw error;
      }
    }
  }

  private retryKindFor(failure: CommandCodeFailureInfo): RetryKind {
    if (failure.code === 'region_restricted') return 'region';
    if (failure.code === 'STREAM_IDLE_TIMEOUT') return null;
    if (failure.message.includes('without a completion finish') || isRetryableUpstreamError(new Error(failure.message))) return 'transport';
    return null;
  }

  private failureInfoOf(result: CommandCodeCallResult): CommandCodeFailureInfo {
    if (result.ok) return { status: 200, message: '', code: null, retryable: false };
    return {
      status: result.status,
      message: result.message,
      code: result.code,
      retryable: result.retryable,
      minVersion: result.minVersion ?? null,
      docs: result.docs ?? null,
      retryAfter: result.retryAfter,
    };
  }

  private failureResult(failure: CommandCodeFailureInfo): CommandCodeCallResult {
    return {
      ok: false,
      status: failure.status,
      message: failure.message,
      retryable: failure.retryable,
      code: failure.code,
      minVersion: failure.minVersion ?? null,
      docs: failure.docs ?? null,
      retryAfter: failure.retryAfter,
    };
  }

  private async translateBuffered(
    upstream: Response,
    translator: CommandCodeTranslator,
    signal: AbortSignal,
    input: CommandCodeCallInput,
  ): Promise<CommandCodeCallResult> {
    let events;
    try {
      events = await readBufferedEvents({
        upstream,
        idleMs: this.deps.config.getCommandCodeNonStreamIdleMs(),
        signal,
      });
    } catch (error) {
      if (input.signal?.aborted) throw abortError();
      if (isIdle(error)) {
        return {
          ok: false,
          status: 504,
          message: error instanceof Error ? error.message : 'Upstream stream idle timeout',
          retryable: true,
          code: 'STREAM_IDLE_TIMEOUT',
          retryAfter: 10,
        };
      }
      const message = error instanceof Error ? error.message : 'Upstream request failed';
      return { ok: false, status: 502, message, retryable: isRetryableUpstreamError(error), code: null };
    }
    for (const event of events) translator.feed(event);
    const failure = translator.failure();
    if (failure) {
      const mapped = failure as { code?: string | null; minVersion?: string | null; docs?: string | null; retryAfter?: number };
      return {
        ok: false,
        status: failure.status,
        message: failure.message,
        retryable: failure.status === 429 || failure.status === 502 || failure.status === 503,
        code: mapped.code ?? null,
        minVersion: mapped.minVersion ?? null,
        docs: mapped.docs ?? null,
        retryAfter: mapped.retryAfter,
      };
    }
    translator.finalize();
    const usage = this.usageOf(translator.accumulator);
    return {
      ok: true,
      result: {
        bodyText: JSON.stringify(translator.finalJson()),
        contentType: 'application/json',
        ...usage,
      } satisfies CommandCodeResult,
    };
  }

  private async translateStream(
    upstream: Response,
    translator: CommandCodeTranslator,
    signal: AbortSignal,
  ): Promise<CommandCodeCallResult> {
    const relayed = await relayStream({
      upstream,
      translator,
      signal,
      idleMs: this.deps.config.getCommandCodeStreamIdleMs(),
      heartbeatMs: this.deps.config.getCommandCodeStreamHeartbeatMs(),
      usageOf: (accumulator) => this.usageOf(accumulator),
    });
    if (!relayed.ok) {
      return {
        ok: false,
        status: relayed.status,
        message: relayed.message,
        retryable: relayed.retryable,
        code: relayed.code,
        minVersion: relayed.minVersion ?? null,
        docs: relayed.docs ?? null,
        retryAfter: relayed.retryAfter,
      };
    }
    return {
      ok: true,
      result: {
        bodyStream: relayed.bodyStream,
        contentType: 'text/event-stream',
        ...relayed.initialUsage,
        usagePromise: relayed.usagePromise,
      } satisfies CommandCodeStreamResult,
    };
  }

  private translatorFor(input: CommandCodeCallInput, chatBody: unknown): CommandCodeTranslator | null {
    const model = stringField(chatBody, 'model');
    if (input.endpoint === 'chat') {
      return new CommandCodeChatTranslator(`chatcmpl-${UUIDUtil.getRandomUUID().slice(0, 12)}`, Math.floor(this.deps.now() / 1000), model);
    }
    return input.endpoint === 'anthropic'
      ? new CommandCodeAnthropicTranslator(model, `msg_${UUIDUtil.getRandomUUID().slice(0, 12)}`)
      : new CommandCodeResponsesTranslator(
          model,
          `resp_${UUIDUtil.getRandomUUID().slice(0, 12)}`,
          Math.floor(this.deps.now() / 1000),
          (input.body && typeof input.body === 'object' ? input.body : {}) as Record<string, unknown>,
        );
  }

  private toChatRequest(input: CommandCodeCallInput): {
    chatBody: Record<string, unknown>;
    serverTools: ReturnType<typeof convertAnthropicRequest>['serverTools'];
  } {
    if (input.endpoint === 'responses') {
      const record = input.body as { previous_response_id?: unknown } | null;
      if (record?.previous_response_id) {
        throw new BadRequestError('previous_response_id is not supported (this gateway is stateless); send the full input each turn');
      }
      return {
        chatBody: convertResponsesToChat(input.body, {
          maxToolImageBytes: this.deps.config.getCommandCodeMaxToolImageMb() * 1024 * 1024,
        }),
        serverTools: null,
      };
    }
    if (input.endpoint === 'anthropic') {
      const converted = convertAnthropicRequest(input.body, {
        webSearchEnabled: this.deps.config.isCommandCodeWebSearchEnabled(),
      });
      return { chatBody: converted.chat, serverTools: converted.serverTools };
    }
    return { chatBody: input.body as Record<string, unknown>, serverTools: null };
  }

  private executeWebSearch(
    input: CommandCodeCallInput,
    sessionId: string,
    controller: AbortController,
    query: unknown,
    allowedDomains: string[] | null,
    blockedDomains: string[] | null,
  ) {
    return executeCommandCodeWebSearch({
      query,
      secret: input.secret,
      baseUrl: input.baseUrl,
      protocolVersion: this.protocolVersion(),
      projectDir: this.deps.config.getCommandCodeDeviceProjectDir(),
      sessionId,
      zdr: this.deps.config.isCommandCodeZdrEnabled() || input.incomingHeaders['x-cmd-zdr'] === '1',
      timeoutMs: this.deps.config.getCommandCodeWebSearchTimeoutMs(),
      signal: controller.signal,
      allowedDomains,
      blockedDomains,
      fetchImpl: this.deps.fetchImpl,
    });
  }

  private generateHeaders(input: CommandCodeCallInput, sessionId: string): Record<string, string> {
    return buildCommandCodeHeaders({
      secret: input.secret,
      sessionId,
      projectDir: this.deps.config.getCommandCodeDeviceProjectDir(),
      protocolVersion: this.protocolVersion(),
      zdr: this.deps.config.isCommandCodeZdrEnabled() || input.incomingHeaders['x-cmd-zdr'] === '1',
    });
  }

  private wireOptions(sessionId: string | null) {
    return {
      protocolVersion: this.protocolVersion(),
      deviceProjectDir: this.deps.config.getCommandCodeDeviceProjectDir(),
      cliMode: this.deps.config.getCommandCodeCliMode(),
      emptySystemPlaceholder: this.deps.config.isCommandCodeEmptySystemPlaceholderEnabled(),
      zdr: this.deps.config.isCommandCodeZdrEnabled(),
      sessionId,
    };
  }

  private usageOf(accumulator: CommandCodeAccumulator): { promptTokens: number; completionTokens: number; estimated: boolean } {
    return {
      promptTokens: accumulator.usage.inputTokens ?? 0,
      completionTokens: accumulator.usage.outputTokens ?? 0,
      estimated: !accumulator.sawFinish,
    };
  }

  private async fingerprintFor(secret: string, keyId: string): Promise<Awaited<ReturnType<typeof generateFingerprint>>> {
    const secretHash = toHex(await sha256Bytes(secret)).slice(0, 24);
    const cached = fingerprintCache.get(keyId);
    if (cached && cached.key === secretHash) return cached.fingerprint;
    const salt = await this.deps.salt();
    const fingerprint = await generateFingerprint(secret, salt);
    fingerprintCache.set(keyId, { fingerprint, key: secretHash });
    return fingerprint;
  }
}

export { CommandCodeService };
export type { CommandCodeCallInput, CommandCodeServiceDeps, CommandCodeServiceEnv };
