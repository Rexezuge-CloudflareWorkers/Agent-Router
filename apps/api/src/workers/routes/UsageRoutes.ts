import type { RawApiApp } from '@/types';
import { Tokens } from '@agent-router/backend-services/composition';
import { getScope } from '@/middleware';

/**
Reads a positive integer query parameter, falling back when absent/invalid.
*/
function intParam(raw: string | null, fallback: number): number {
  const value = Number(raw ?? '');
  return Number.isFinite(value) ? value : fallback;
}

function registerUsageRoutes(app: RawApiApp): void {
  app.get('/user/usage/summary', async (c) => {
    const email = c.get('AuthenticatedUserEmailAddress');
    const days = intParam(new URL(c.req.url).searchParams.get('days'), 30);
    return Response.json(await getScope(c).get(Tokens.UsageService).getSummary(email, days));
  });

  app.get('/user/usage/ledger', async (c) => {
    const email = c.get('AuthenticatedUserEmailAddress');
    const params = new URL(c.req.url).searchParams;
    const limit = intParam(params.get('limit'), 50);
    const cursor = params.get('cursor') ?? undefined;
    const { entries, nextCursor } = await getScope(c).get(Tokens.UsageService).listLedger(email, limit, cursor);
    return Response.json({ entries, nextCursor });
  });
}

export { registerUsageRoutes };
