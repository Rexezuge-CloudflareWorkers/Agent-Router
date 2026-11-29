import { createApiClient } from '@rexezuge/web';
import type { CurrentUser } from '../types';
import { apiGet, apiPatch } from '../lib/api';

/**
The client the kit's `useCurrentUser` reads `/user/me` through. Its
rejections are `ServiceError`s, so the shell can tell a 401/403 from a 5xx.
*/
export const currentUserClient = createApiClient((input, init) => fetch(input, init));

export async function loadCurrentUser(): Promise<CurrentUser> {
  return apiGet<CurrentUser>('/user/me');
}

export async function renameCurrentUsername(username: string): Promise<CurrentUser> {
  return apiPatch<CurrentUser>('/user/me/username', { username });
}
