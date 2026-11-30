import type { Next } from 'hono';
import { createServiceContext, getRequestScope, setRequestScope } from '@agent-router/backend-runtime/di';
import { createRequestScope } from '@agent-router/backend-services/composition';
import type { ApiContext } from '../types';

/**
Single-scope-per-request middleware. Creates one `Container` + one `ServiceContext` per request and stores them
on the Hono context, so handlers resolve through `getScope(c)` instead of building a scope per handler (which
minted N scopes per request and defeated singleton memoization).
*/
async function scopeMiddleware(c: ApiContext, next: Next): Promise<void> {
  setRequestScope(c as never, createRequestScope(c.env), createServiceContext(c.env));
  await next();
}

/**
The request's scope; outside `scopeMiddleware` (a unit test that mounts a bare handler) a fresh one is built.
Takes any context that carries bindings: a contract handler's context is typed with the kit's generic bindings.
*/
function getScope(c: { readonly env: object }): ReturnType<typeof createRequestScope> {
  try {
    return getRequestScope(c as never);
  } catch {
    return createRequestScope(c.env as Env);
  }
}

export { getScope, scopeMiddleware };
