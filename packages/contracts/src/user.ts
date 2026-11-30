import { defineContract, defineEndpoint } from '@rexezuge/contracts';
import { z } from 'zod';

/**
The signed-in account, as `GET /user/me` answers it.
*/
const CurrentUserSchema = z.object({
  email: z.string(),
  username: z.string().nullable(),
});

/**
The account endpoints. `/user/me` is what the SPA's session gate reads, so a 401/403 here is "signed out" and
anything else is a retryable failure.
*/
const userContract = defineContract({
  getCurrentUser: defineEndpoint({
    method: 'GET',
    path: '/user/me',
    summary: 'Read the signed-in account',
    tags: ['user'],
    auth: 'access',
    response: CurrentUserSchema,
    errors: { 404: 'No such account' },
  }),
  renameUsername: defineEndpoint({
    method: 'PATCH',
    path: '/user/me/username',
    summary: 'Rename the signed-in account',
    tags: ['user'],
    auth: 'access',
    body: z.object({ username: z.string().min(1) }),
    response: z.object({ email: z.string(), username: z.string() }),
    errors: { 400: 'Invalid, reserved or already taken username', 404: 'No such account' },
  }),
});

type CurrentUser = z.infer<typeof CurrentUserSchema>;

export { CurrentUserSchema, userContract };
export type { CurrentUser };
