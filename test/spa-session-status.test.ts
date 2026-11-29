import { describe, expect, it, vi } from 'vitest';
import { createApiClient } from '@rexezuge/web/api';
import { CURRENT_USER_PATH } from '@rexezuge/web/useCurrentUser';
import { resolveSessionStatus } from '../apps/web/src/lib/session';

/**
The SPA shell's reading of `/user/me`.

The error is produced by the kit's real client against a stubbed `fetch`, so
the status the shell branches on is the one `useCurrentUser` would hand it.
The regression this pins: every failure used to mean "signed out", so a 5xx
or a dropped connection rendered the sign-in prompt to a signed-in caller.
*/
async function errorFor(fetchFn: () => Promise<Response>): Promise<{ status: number }> {
  const client = createApiClient(vi.fn().mockImplementation(fetchFn));
  try {
    await client.get(CURRENT_USER_PATH);
  } catch (error: unknown) {
    return error as { status: number };
  }
  throw new Error('expected the request to fail');
}

const respondWith = (status: number) => (): Promise<Response> => Promise.resolve(Response.json({ error: 'Failure' }, { status }));

describe('resolveSessionStatus', () => {
  it.each([401, 403])('treats %i as signed out', async (status) => {
    const error = await errorFor(respondWith(status));
    expect(resolveSessionStatus({ hasUser: false, loading: false, error })).toBe('signedOut');
  });

  it.each([500, 502, 503, 504])('does not treat %i as signed out', async (status) => {
    const error = await errorFor(respondWith(status));
    expect(resolveSessionStatus({ hasUser: false, loading: false, error })).toBe('error');
  });

  it('does not treat a network failure as signed out', async () => {
    const error = await errorFor(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(resolveSessionStatus({ hasUser: false, loading: false, error })).toBe('error');
  });

  it('is loading while the request is in flight, including a retry after a failure', async () => {
    expect(resolveSessionStatus({ hasUser: false, loading: true, error: null })).toBe('loading');
    const error = await errorFor(respondWith(503));
    expect(resolveSessionStatus({ hasUser: false, loading: true, error })).toBe('loading');
  });

  it('is signed in once an account is loaded', () => {
    expect(resolveSessionStatus({ hasUser: true, loading: false, error: null })).toBe('signedIn');
  });
});
