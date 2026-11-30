import { accessAuth, apiKeyAuth } from '@rexezuge/http/hono';
import type { ApiPrincipal } from '@rexezuge/http/hono';
import { AppConfiguration } from '@agent-router/backend-runtime/config';
import { Tokens } from '@agent-router/backend-services/composition';
import { DEMO_USER_EMAIL } from '@agent-router/shared/constants';
import type { ApiContext, ApiVariables } from '../types';
import { getScope } from './scopeMiddleware';

/**
The signed-in surface: Cloudflare Access through the kit (`email_verified` is always enforced, the bypasses are an
allow-list on `ENVIRONMENT`). The verified address is the account key, and signing in provisions the profile row.
*/
function userAuthentication() {
  return accessAuth<Env, ApiVariables>({
    teamDomain: (env) => AppConfiguration.fromEnv(env).getTeamDomain() ?? undefined,
    policyAud: (env) => AppConfiguration.fromEnv(env).getPolicyAud() ?? undefined,
    devBypass: (env) => ({
      allowed: AppConfiguration.fromEnv(env).isBypassAllowed(),
      email: AppConfiguration.fromEnv(env).getDevAuthEmail() ?? undefined,
    }),
    demo: (env) => ({ enabled: AppConfiguration.fromEnv(env).isDemoMode(), email: DEMO_USER_EMAIL }),
    resolveUserId: async (email, c) => {
      await getScope(c).get(Tokens.UserService).upsertUser(email);
      return email;
    },
  });
}

/**
The credential a gateway caller presents: `Authorization: Bearer ar_…`, or `x-api-key` (Anthropic clients).
*/
function gatewayToken(c: ApiContext): string | null {
  const header = c.req.header('authorization')?.trim() ?? '';
  const space = header.indexOf(' ');
  if (space !== -1 && header.slice(0, space).toLowerCase() === 'bearer') {
    const token = header.slice(space + 1).trim();
    if (token) return token;
  }
  return c.req.header('x-api-key')?.trim() || null;
}

/**
The gateway surface (`/v1`, `/anthropic`, `/gemini`, `/commandcode`): a gateway key resolves to its owner and key id.
Verification is a port the kit wraps: an absent or unknown key is a 401 and the owner becomes the identity.
*/
function gatewayAuthentication() {
  return apiKeyAuth<Env, ApiVariables>({
    verify: async (c): Promise<ApiPrincipal | null> => {
      const token = gatewayToken(c);
      if (token === null) return null;
      const gateway = await getScope(c).get(Tokens.GatewayKeyService).authenticate(token);
      c.set('GatewayKeyId', gateway.keyId);
      return { userId: gateway.userEmail, email: gateway.userEmail };
    },
    message: 'A valid gateway key is required.',
  });
}

export { gatewayAuthentication, gatewayToken, userAuthentication };
