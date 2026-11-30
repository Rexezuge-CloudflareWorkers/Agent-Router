import { BadRequestError } from '@rexezuge/errors';
import type { RawApiApp } from '@/types';
import { Tokens } from '@agent-router/backend-services/composition';
import { getScope } from '@/middleware';
import type { WebSearchSettingsInput } from '@agent-router/backend-services/search';

function registerWebSearchSettingsRoutes(app: RawApiApp): void {
  app.get('/user/settings/web-search', async (c) => {
    const email = c.get('AuthenticatedUserEmailAddress');
    const settings = await getScope(c).get(Tokens.WebSearchSettingsService).getSettings(email);
    return Response.json(settings);
  });

  app.patch('/user/settings/web-search', async (c) => {
    const email = c.get('AuthenticatedUserEmailAddress');
    const body = (await c.req.json().catch(() => ({}))) as Partial<WebSearchSettingsInput>;
    if (!body.mode || typeof body.mode !== 'string') throw new BadRequestError('mode is required');
    if (body.selectedProviderId !== undefined && body.selectedProviderId !== null && typeof body.selectedProviderId !== 'string') {
      throw new BadRequestError('selectedProviderId must be a string');
    }
    const settings = await getScope(c)
      .get(Tokens.WebSearchSettingsService)
      .saveSettings(email, { mode: body.mode, selectedProviderId: body.selectedProviderId });
    return Response.json(settings);
  });
}

export { registerWebSearchSettingsRoutes };
