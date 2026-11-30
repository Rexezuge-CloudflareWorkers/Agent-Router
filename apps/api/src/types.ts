import type { ApiApp as KitApiApp, FamilyContext, FamilyEnv } from '@rexezuge/http/hono';
import type { Hono } from 'hono';

/**
What this worker adds to the kit's typed context: the gateway key a `/v1`, `/anthropic` or `/gemini` caller
authenticated with. The request scope lives under `@agent-router/backend-runtime/di`'s own keys.
*/
interface ApiVariables {
  GatewayKeyId: string;
}

type ApiApp = KitApiApp<Env, ApiVariables>;
type ApiEnv = FamilyEnv<Env, ApiVariables>;
type ApiContext = FamilyContext<Env, ApiVariables>;
/**
The raw Hono instance the kit hands to `routes(app, { hono })`.
*/
type RawApiApp = Hono<ApiEnv>;

export type { ApiApp, ApiContext, ApiEnv, ApiVariables, RawApiApp };
