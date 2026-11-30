import { createApiClient, createContractClient } from '@rexezuge/web';
import { gatewayKeysContract, userContract } from '@agent-router/contracts';

/**
The one transport. Every rejection is a `ServiceError` decoded from the family `{ Exception: { Type, Message } }`
envelope, so a view can tell a 401 from a 503 and show the server's own message.
*/
export const apiClient = createApiClient((input, init) => fetch(input, init));

/**
Typed calls for the endpoints defined in `@agent-router/contracts`, over the same transport.
*/
export const userApi = createContractClient(userContract, { apiClient, validateResponses: import.meta.env.DEV });
export const gatewayKeysApi = createContractClient(gatewayKeysContract, { apiClient, validateResponses: import.meta.env.DEV });

type Params = Record<string, string | string[] | undefined>;

// TODO(contracts): these string-path helpers go away as each endpoint group moves to a contract (docs/agents/contracts-todo.md).
export function apiGet<T>(path: string, params?: Params): Promise<T> {
  const query = Object.fromEntries(Object.entries(params ?? {}).filter(([, value]) => value !== undefined && value !== ''));
  return apiClient.get<T>(path, query);
}

export function apiPost<T>(path: string, body?: unknown): Promise<T> {
  return apiClient.post<T>(path, body);
}

export function apiDelete<T>(path: string): Promise<T> {
  return apiClient.delete<T>(path);
}

export function apiPatch<T>(path: string, body?: unknown): Promise<T> {
  return apiClient.patch<T>(path, body);
}
