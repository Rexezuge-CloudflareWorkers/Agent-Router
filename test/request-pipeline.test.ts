import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accessJwksFetch, createMemoryD1, forgeAccessRequest, resetRateLimitForTests } from '@rexezuge/testing';
import { CryptoUtil } from '@rexezuge/shared';
import { AgentRouterWorker } from '@/workers/AgentRouterWorker';

/**
What the kit's request pipeline does for this worker, asserted through the real entrypoint: who may authenticate how, the
guards on the management surface, the proxy ceiling, the gateway-key surface, `no-store`, and that a streamed upstream
answer is still streamed. Each behaviour is the kit's; what is pinned here is that this worker wired it to the right
paths with the right options.
*/
const ORIGIN = 'https://router.example.com';
const TEAM = 'https://team.cloudflareaccess.com';
const AUD = 'aud-123';
const OWNER = 'owner@example.com';

interface Harness {
  db: ReturnType<typeof createMemoryD1>;
  env: Env;
}

function harness(overrides: Record<string, unknown> = {}): Harness {
  const db = createMemoryD1();
  db.when('FROM users WHERE lower(email)', { first: { email: OWNER, username: 'owner' } });
  const env = {
    DB: db.asD1(),
    ENVIRONMENT: 'development',
    DEV_AUTH_EMAIL: OWNER,
    PROXY_GATEWAY: { idFromName: (name: string) => name, get: () => ({ fetch: () => Promise.resolve(new Response('upstream')) }) },
    ...overrides,
  } as unknown as Env;
  return { db, env };
}

// eslint-disable-next-line unicorn/prefer-options-parameter -- a test helper: the harness is the third argument at every call site for readability
async function call(path: string, init?: RequestInit, { env }: Harness = harness()): Promise<Response> {
  const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as unknown as ExecutionContext;
  return new AgentRouterWorker().fetch(new Request(`${ORIGIN}${path}`, init), env, ctx);
}

function json(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } };
}

beforeEach(() => {
  resetRateLimitForTests();
  vi.spyOn(console, 'warn').mockImplementation(vi.fn());
  vi.spyOn(console, 'error').mockImplementation(vi.fn());
  vi.spyOn(console, 'info').mockImplementation(vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('authentication on /user/*', () => {
  it('answers 401 in the family envelope with no credential in production', async () => {
    const response = await call('/user/me', {}, harness({ ENVIRONMENT: 'production' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ Exception: { Type: 'Unauthorized' } });
  });

  it.each(['production', 'staging', 'Preview', 'prodcution'])(
    'does not honour DEV_AUTH_EMAIL when ENVIRONMENT is %s',
    async (environment) => {
      const response = await call('/user/me', {}, harness({ ENVIRONMENT: environment }));
      expect(response.status).toBe(401);
    },
  );

  it('honours DEV_AUTH_EMAIL only for a local or test environment', async () => {
    const response = await call('/user/me');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ email: OWNER, username: 'owner' });
  });

  it('authenticates a really signed Access token and provisions the profile', async () => {
    vi.stubGlobal('fetch', accessJwksFetch(TEAM));
    const { db, env } = harness({ ENVIRONMENT: 'production', DEV_AUTH_EMAIL: undefined, TEAM_DOMAIN: TEAM, POLICY_AUD: AUD });
    const request = await forgeAccessRequest(`${ORIGIN}/user/me`, { email: OWNER, aud: AUD, teamDomain: TEAM });
    const response = await new AgentRouterWorker().fetch(request, env, { waitUntil: vi.fn() } as unknown as ExecutionContext);
    expect(response.status).toBe(200);
    expect(db.callsMatching('INSERT INTO users')).toHaveLength(1);
  });

  it('refuses a token whose email is not verified', async () => {
    vi.stubGlobal('fetch', accessJwksFetch(TEAM));
    const { env } = harness({ ENVIRONMENT: 'production', DEV_AUTH_EMAIL: undefined, TEAM_DOMAIN: TEAM, POLICY_AUD: AUD });
    const request = await forgeAccessRequest(`${ORIGIN}/user/me`, { email: OWNER, aud: AUD, teamDomain: TEAM, emailVerified: false });
    const response = await new AgentRouterWorker().fetch(request, env, { waitUntil: vi.fn() } as unknown as ExecutionContext);
    expect(response.status).toBe(401);
  });

  it.each(['/docs', '/openapi.json'])('keeps %s behind authentication', async (path) => {
    const response = await call(path, {}, harness({ ENVIRONMENT: 'production' }));
    expect(response.status).toBe(401);
  });

  it('marks every /user/* answer, including the 401, no-store', async () => {
    const denied = await call('/user/me', {}, harness({ ENVIRONMENT: 'production' }));
    const served = await call('/user/me');
    expect(denied.headers.get('cache-control')).toBe('no-store');
    expect(served.headers.get('cache-control')).toBe('no-store');
    expect(served.headers.get('x-content-type-options')).toBe('nosniff');
    expect(served.headers.get('x-request-id')).toBeTruthy();
  });
});

describe('/user/* mutations', () => {
  const body = { name: 'ci' };

  it('refuses a mutation that carries neither Origin nor Referer (403)', async () => {
    expect((await call('/user/gateway-keys', json(body))).status).toBe(403);
  });

  it('refuses a cross-origin mutation (403)', async () => {
    expect((await call('/user/gateway-keys', json(body, { origin: 'https://evil.example.com' }))).status).toBe(403);
  });

  it('refuses a mutation the browser marked cross-site (403)', async () => {
    expect((await call('/user/gateway-keys', json(body, { origin: ORIGIN, 'sec-fetch-site': 'cross-site' }))).status).toBe(403);
  });

  it('trusts exactly the configured SITE_URL origin and no other', async () => {
    const env = harness({ SITE_URL: 'https://pages.example.com' });
    const trusted = await call('/user/gateway-keys', json(body, { origin: 'https://pages.example.com' }), env);
    const other = await call('/user/gateway-keys', json(body, { origin: 'https://pages.example.org' }), env);
    expect(trusted.status).not.toBe(403);
    expect(other.status).toBe(403);
  });

  it('refuses a body that is not JSON (415)', async () => {
    const response = await call('/user/gateway-keys', {
      method: 'POST',
      body: 'name=ci',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN },
    });
    expect(response.status).toBe(415);
  });

  it('refuses a management body over the 1 MiB ceiling (413)', async () => {
    const response = await call('/user/gateway-keys', json({ name: 'x'.repeat(1_100_000) }, { origin: ORIGIN }));
    expect(response.status).toBe(413);
  });

  it('refuses a method outside the allow-list (405)', async () => {
    expect((await call('/user/me', { method: 'PROPFIND' })).status).toBe(405);
  });

  it('validates a contract body before the service sees it (400)', async () => {
    const response = await call('/user/gateway-keys', json({ name: '' }, { origin: ORIGIN }));
    expect(response.status).toBe(400);
  });

  it('creates a gateway key through the contract and answers the key once', async () => {
    const { db, env } = harness();
    const response = await call('/user/gateway-keys', json({ name: 'ci', expiresInDays: 7 }, { origin: ORIGIN }), { db, env });
    expect(response.status).toBe(201);
    const created = (await response.json()) as { key: string; name: string; prefix: string };
    expect(created.key.startsWith('ar_')).toBe(true);
    expect(created.name).toBe('ci');
    expect(db.callsMatching('INSERT INTO gateway_keys')).toHaveLength(1);
  });
});

describe('gateway surface', () => {
  async function keyRow(token: string): Promise<Record<string, unknown>> {
    return { key_id: 'k1', user_email: OWNER, key_hash: await CryptoUtil.sha256Hex(`agent-router-gw:${token}`) };
  }

  it('answers 401 without a gateway key', async () => {
    const response = await call('/v1/chat/completions', json({ model: 'm', messages: [] }));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { type: 'authentication_error' } });
  });

  it('answers a missing key in the OpenAI error body on /v1/* and keeps the kit status', async () => {
    const response = await call('/v1/models');
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { message: 'A valid gateway key is required.', type: 'authentication_error', code: 'unauthorized' },
    });
  });

  it('answers a missing key in the Anthropic error body on /anthropic/*', async () => {
    const response = await call('/anthropic/v1/messages', json({ model: 'm' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      type: 'error',
      error: { type: 'authentication_error', message: 'A valid gateway key is required.' },
    });
  });

  it('answers a missing key in the Gemini error body on /gemini/*', async () => {
    const response = await call('/gemini/v1beta/models/gemini:generateContent', json({ contents: [] }));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: 401, status: 'UNAUTHENTICATED', message: 'A valid gateway key is required.' },
    });
  });

  it('keeps the family envelope on the management surface', async () => {
    const response = await call('/user/me', {}, harness({ ENVIRONMENT: 'production' }));
    expect(await response.json()).toMatchObject({ Exception: { Type: 'Unauthorized' } });
  });

  it('answers 401 for an unknown gateway key', async () => {
    const response = await call('/v1/models', { headers: { authorization: 'Bearer ar_unknown' } });
    expect(response.status).toBe(401);
  });

  it('answers 5xx, never 401, when the key lookup itself fails', async () => {
    const { db, env } = harness();
    db.when('FROM gateway_keys WHERE key_hash', { throws: new Error('D1_ERROR: no such table') });
    const response = await call('/v1/models', { headers: { authorization: 'Bearer ar_any' } }, { db, env });
    expect(response.status).toBeGreaterThanOrEqual(500);
  });

  it('does not buffer or reject a proxy body over 1 MiB (the services enforce the provider limit)', async () => {
    const big = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x'.repeat(2_000_000) }] });
    const response = await call('/v1/chat/completions', { method: 'POST', body: big, headers: { 'content-type': 'application/json' } });
    expect(response.status).toBe(401);
  });

  it('refuses a proxy body over the configured ceiling (413)', async () => {
    const { db, env } = harness({ PROXY_MAX_BODY_BYTES: '1024', COMMAND_CODE_MAX_BODY_BYTES: '2048' });
    const response = await call(
      '/v1/chat/completions',
      { method: 'POST', body: 'x'.repeat(4096), headers: { 'content-type': 'application/json' } },
      { db, env },
    );
    expect(response.status).toBe(413);
  });

  it('throttles an address before authentication', async () => {
    const { env } = harness();
    const worker = new AgentRouterWorker();
    const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as unknown as ExecutionContext;
    const statuses: number[] = [];
    for (let i = 0; i < 301; i += 1) {
      const request = new Request(`${ORIGIN}/v1/models`, { headers: { 'cf-connecting-ip': '203.0.113.9' } });
      statuses.push((await worker.fetch(request, env, ctx)).status);
    }
    expect(statuses.slice(0, 300).every((status) => status === 401)).toBe(true);
    expect(statuses[300]).toBe(429);
  });

  it('still streams: the first chunk reaches the caller before the upstream finishes, with the security headers on', async () => {
    const token = 'ar_streaming';
    const { db, env } = harness();
    db.when('FROM gateway_keys WHERE key_hash', { first: await keyRow(token) });

    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        upstream = controller;
      },
    });
    const forwarded: Request[] = [];
    (env as unknown as { PROXY_GATEWAY: unknown }).PROXY_GATEWAY = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) => {
          forwarded.push(request);
          return Promise.resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
        },
      }),
    };

    const response = await call(
      '/v1/chat/completions',
      { method: 'POST', body: '{"stream":true}', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } },
      { db, env },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(forwarded[0]?.headers.get('x-agent-router-gateway-key')).toBe('k1');

    const reader = response.body!.getReader();
    const encoder = new TextEncoder();
    // Nothing has closed the upstream yet: a buffering layer would never deliver this chunk.
    upstream.enqueue(encoder.encode('data: one\n\n'));
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('data: one\n\n');
    expect(first.done).toBe(false);
    upstream.enqueue(encoder.encode('data: two\n\n'));
    upstream.close();
    const second = await reader.read();
    expect(new TextDecoder().decode(second.value)).toBe('data: two\n\n');
    expect((await reader.read()).done).toBe(true);
  });

  it('never reports the gateway key it was given in a log line', async () => {
    const token = 'ar_SECRET_TOKEN_VALUE';
    const { db, env } = harness();
    db.when('FROM gateway_keys WHERE key_hash', { throws: new Error(`D1_ERROR failed for ${token}`) });
    await call('/v1/models', { headers: { authorization: `Bearer ${token}` } }, { db, env });
    const logged = [console.warn, console.error, console.info].flatMap((fn) => vi.mocked(fn).mock.calls.flat().map(String));
    expect(logged.join('\n')).not.toContain(token);
  });
});

describe('the SPA shell', () => {
  it('serves the health check without authentication', async () => {
    const response = await call('/health', {}, harness({ ENVIRONMENT: 'production' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, service: 'agent-router' });
  });

  it('serves the shell for a client-side route with the HTML policy', async () => {
    const response = await call('/providers');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    const policy = response.headers.get('content-security-policy') ?? '';
    expect(policy).toContain("frame-ancestors 'none'");
    // The strict kit default: the shell carries no inline script, so script-src is 'self' and never 'unsafe-inline'.
    expect(policy).toMatch(/script-src 'self'(;|$)/);
    expect(policy).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });

  it('answers an unknown path with the not-found envelope', async () => {
    const response = await call('/nope');
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ Exception: { Type: 'NotFound' } });
  });
});
