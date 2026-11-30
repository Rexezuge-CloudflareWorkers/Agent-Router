import type { CurrentUser } from '../types';
import { apiClient, userApi } from '../lib/api';

/**
The client the kit's `useCurrentUser` reads `/user/me` through. Its rejections are `ServiceError`s, so the shell
can tell a 401/403 from a 5xx.
*/
export const currentUserClient = apiClient;

export async function loadCurrentUser(): Promise<CurrentUser> {
  return userApi.getCurrentUser({});
}

export async function renameCurrentUsername(username: string): Promise<CurrentUser> {
  return userApi.renameUsername({ body: { username } });
}
