import type { RawRoutes } from '@rexezuge/http/hono';
import { gatewayKeysContract, userContract } from '@agent-router/contracts';
import { Tokens } from '@agent-router/backend-services/composition';
import { getScope } from '@/middleware';
import type { ApiVariables } from '@/types';

/**
The endpoints defined once in `@agent-router/contracts` and shared with the SPA: the account and the gateway keys.
Handlers return the response's data; the kit validates the request, answers errors in the family envelope and
documents each endpoint (with its security scheme) at `/docs`.
*/
function registerContractRoutes(routes: RawRoutes<Env, ApiVariables>): void {
  routes.registerContract(userContract, {
    getCurrentUser: async (_input, c) => getScope(c).get(Tokens.UserService).getProfileByEmail(c.get('AuthenticatedUserEmailAddress')),
    renameUsername: async ({ body }, c) =>
      getScope(c).get(Tokens.UserService).renameUsername(c.get('AuthenticatedUserEmailAddress'), body.username),
  });

  routes.registerContract(gatewayKeysContract, {
    listGatewayKeys: async (_input, c) => ({
      keys: await getScope(c).get(Tokens.GatewayKeyService).listKeys(c.get('AuthenticatedUserEmailAddress')),
    }),
    createGatewayKey: async ({ body }, c) =>
      getScope(c).get(Tokens.GatewayKeyService).createKey(c.get('AuthenticatedUserEmailAddress'), body.name, body.expiresInDays),
    revokeGatewayKey: async ({ params }, c) => {
      await getScope(c).get(Tokens.GatewayKeyService).revokeKey(params.id, c.get('AuthenticatedUserEmailAddress'));
      return { ok: true };
    },
    getGatewayKeyPeak: async ({ params }, c) =>
      getScope(c).get(Tokens.GatewayKeyService).getPeakStatus(params.id, c.get('AuthenticatedUserEmailAddress')),
    setGatewayKeyPeak: async ({ params, body }, c) =>
      getScope(c).get(Tokens.GatewayKeyService).updatePeakPreference(params.id, c.get('AuthenticatedUserEmailAddress'), body),
  });
}

export { registerContractRoutes };
