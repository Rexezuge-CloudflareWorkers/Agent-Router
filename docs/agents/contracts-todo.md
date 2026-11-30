# Contracts: what moved and what is left

`@agent-router/contracts` holds the endpoints the SPA and the worker share. Handlers are registered with
`registerContract` (`apps/api/src/workers/routes/ContractRoutes.ts`) and called from the SPA through
`createContractClient` (`apps/web/src/lib/api.ts`).

Done: `/user/me`, `/user/me/username`, and the gateway keys (list, create, revoke, peak get/set).

Behaviour of the converted group: create answers `200` (it answered `201`), and a malformed request is a `400` from
the schema before the service runs.

## Remaining (raw Hono routes registered on `hono`, not in `/docs`)

Move each group with its web service in the same change, keeping the wire shapes.

- Providers and provider keys: `ProviderRoutes.ts`, 16 endpoints (CRUD, nested keys, rotate, reset-usage, Codex
  key create / device start / device status / token import / disconnect). Web: `services/providerService.ts`.
- Search providers and keys: `SearchProviderRoutes.ts`, 11 endpoints. Web: `services/searchProviderService.ts`.
- Usage: `UsageRoutes.ts`, 2 endpoints (`summary`, `ledger` with `days` / `limit` / `cursor` query). Web: `services/usageService.ts`.
- Web search settings: `WebSearchSettingsRoutes.ts`, 2 endpoints. Web: `services/webSearchService.ts`.
- Gateway proxy routes stay raw: they stream and are not JSON endpoints.

When a group moves, delete its hand-copied types from `apps/web/src/types.ts` and re-export the contract types.
