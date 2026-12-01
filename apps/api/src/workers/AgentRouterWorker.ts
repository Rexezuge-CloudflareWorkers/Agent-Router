import { isD1DailyLimitError } from '@rexezuge/d1';
import { createApiApp } from '@rexezuge/http/hono';
import type { BodyLimitPolicy } from '@rexezuge/http/hono';
import { AbstractEntrypointWorker } from '@rexezuge/runtime';
import { AppConfiguration } from '@agent-router/backend-runtime/config';
import { createRedactedLogger, STRICT_REDACTION } from '@agent-router/backend-runtime/di';
import { SPA_HTML } from '@/generated/spa-shell';
import { gatewayAuthentication, scopeMiddleware, userAuthentication } from '@/middleware';
import type { ApiApp, ApiVariables } from '@/types';
import { GATEWAY_ERROR_SHAPES } from './gatewayErrorShapes';
import { registerContractRoutes } from './routes/ContractRoutes';
import { registerProviderRoutes } from './routes/ProviderRoutes';
import { registerProxyRoutes } from './routes/ProxyRoutes';
import { registerSearchProviderRoutes } from './routes/SearchProviderRoutes';
import { registerUsageRoutes } from './routes/UsageRoutes';
import { registerWebSearchSettingsRoutes } from './routes/WebSearchSettingsRoutes';

const PROXY_WINDOW_MS = 60_000;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;

/**
The proxy surfaces: OpenAI, Anthropic and Gemini facades, authenticated by a gateway key.
*/
const GATEWAY_PATHS = ['/v1/*', '/anthropic/*', '/gemini/*', '/commandcode/*'] as const;

/**
The SPA's client-side routes; anything else under `/` is a 404 envelope.
*/
const SPA_PATHS: ReadonlySet<string> = new Set(['/', '/settings', '/providers', '/search-providers', '/keys', '/usage']);

/**
The proxied request ceiling the guard enforces at the edge. The services enforce the exact per-provider limit
(`PROXY_MAX_BODY_BYTES`, or `COMMAND_CODE_MAX_BODY_BYTES` for Command Code) once the provider is known, so the guard
takes the larger of the two, and only on the three proxy prefixes: every other path keeps the 1 MiB default.

The kit calls this once per request with the request's bindings, so the app itself does not depend on `env`.
*/
function bodyLimits(env: Env): BodyLimitPolicy {
  const config = AppConfiguration.fromEnv(env);
  const ceiling = Math.max(config.getProxyMaxBodyBytes(), config.getCommandCodeMaxBodyBytes());
  return {
    default: DEFAULT_MAX_BODY_BYTES,
    paths: [
      { match: '/v1/', maxBytes: ceiling },
      { match: '/anthropic/', maxBytes: ceiling },
      { match: '/gemini/', maxBytes: ceiling },
    ],
  };
}

/**
Builds the API app. Nothing in it needs the deployment's environment at construction time: the body ceiling, the
allowed origins and the auth settings are all resolvers the kit evaluates per request.
*/
function buildApp(): ApiApp {
  // Only `error` is logged through this one, and `error` is always enabled, so it needs no environment for its level.
  const logger = createRedactedLogger('api');
  return createApiApp<Env, ApiVariables>({
    // The kit's request logger in strict (allowlist) mode plus this repo's credential patterns: an upstream failure
    // can carry a provider key, a bearer token or a prompt, and none of it may reach the log.
    logger: { redaction: STRICT_REDACTION },
    errors: {
      // Each gateway family answers a kit-owned rejection (401, 429, ...) in its provider's own error body.
      shapes: GATEWAY_ERROR_SHAPES,
      dailyLimit: isD1DailyLimitError,
      reportUnhandled: (error, context) => logger.error(`Responding with a ${context.status} (${context.method} ${context.route})`, error),
    },
    // `/user/*` is account data and `/v1`, `/anthropic`, `/gemini` answers are per-caller: every one is `no-store`.
    sensitivePaths: ['/user/', '/v1/', '/anthropic/', '/gemini/', '/commandcode/', '/docs', '/openapi.json'],
    docs: {
      info: { title: 'Agent Router', version: '1' },
      // The management API is called from the SPA with the Access cookie, or with an Access service token's JWT header.
      security: {
        access: {
          CloudflareAccess: { type: 'apiKey', in: 'header', name: 'Cf-Access-Jwt-Assertion' },
          CloudflareAccessCookie: { type: 'apiKey', in: 'cookie', name: 'CF_Authorization' },
        },
      },
    },
    hardening: {
      // Guards stay on everywhere. The one loosening is a larger ceiling on the proxy prefixes: prompts, images and
      // tool results are far bigger than a management call, and their exact limit is enforced per provider downstream.
      maxBodyBytes: bodyLimits,
      // A deployment may serve the SPA from its Pages origin; trust exactly the configured site, never a wildcard.
      origin: {
        allowedOrigins: (runtimeEnv: Env) => [AppConfiguration.fromEnv(runtimeEnv).getSiteUrl()].filter((origin) => origin !== ''),
      },
    },
    hooks: { beforeAuth: [scopeMiddleware] },
    auth: {
      '/user/*': userAuthentication(),
      // The generated OpenAPI docs describe the management surface; they are no more public than it is.
      '/docs': userAuthentication(),
      '/openapi.json': userAuthentication(),
      ...Object.fromEntries(GATEWAY_PATHS.map((path) => [path, gatewayAuthentication()])),
    },
    rateLimits: [
      // Proxy abuse guard, before authentication and per address: it protects the key lookup itself. Upstream 429s
      // drive per-key cooldowns; this guard protects our own edge.
      { path: '/v1/*', keyPrefix: 'proxy', windowMs: PROXY_WINDOW_MS, max: 300, key: 'ip' },
      { path: '/anthropic/*', keyPrefix: 'proxy-anthropic', windowMs: PROXY_WINDOW_MS, max: 300, key: 'ip' },
      { path: '/gemini/*', keyPrefix: 'proxy-gemini', windowMs: PROXY_WINDOW_MS, max: 300, key: 'ip' },
      // Management mutations, per account.
      { path: '/user/gateway-keys/*', keyPrefix: 'gateway-keys', windowMs: PROXY_WINDOW_MS, max: 30 },
      { path: '/user/providers/*', keyPrefix: 'providers', windowMs: PROXY_WINDOW_MS, max: 60 },
      { path: '/user/search-providers/*', keyPrefix: 'search-providers', windowMs: PROXY_WINDOW_MS, max: 60 },
      { path: '/user/settings/web-search', keyPrefix: 'web-search-settings', windowMs: PROXY_WINDOW_MS, max: 30 },
    ],
    routes: (_app, raw) => {
      const { hono } = raw;
      hono.get('/health', (c) => c.json({ ok: true, service: 'agent-router' }));

      registerContractRoutes(raw);

      // TODO(contracts): the routes below move to @agent-router/contracts group by group; see docs/agents/contracts-todo.md.
      registerProviderRoutes(hono);
      registerSearchProviderRoutes(hono);
      registerUsageRoutes(hono);
      registerWebSearchSettingsRoutes(hono);
      registerProxyRoutes(hono);

      // The management SPA. Client-side routes get the shell; every other GET stays a 404 envelope.
      hono.get('/user', (c) => c.redirect('/user/' + new URL(c.req.url).search));
      hono.get('*', (c, next) => {
        const path = new URL(c.req.url).pathname;
        return SPA_PATHS.has(path) || path.startsWith('/user/') ? c.html(SPA_HTML) : next();
      });
    },
  });
}

class AgentRouterWorker extends AbstractEntrypointWorker {
  private readonly app: ApiApp = buildApp();

  protected onRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return Promise.resolve(this.app.fetch(request, env, ctx));
  }

  /**
  The kit's default `onScheduled` forwards each tick to `CRON_TASKS`'s `global` instance.
  */
  protected override cronTasksNamespace(env: Env): DurableObjectNamespace {
    return env.CRON_TASKS;
  }
}

export { AgentRouterWorker, buildApp };
