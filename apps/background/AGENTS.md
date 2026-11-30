# Agent-Router — Background Worker

Scope: `apps/background/**`. Parent index: `../../AGENTS.md`.

- `src/index.ts` — re-exports `CronTasksWorker` (also re-exported by `apps/api/src/index.ts` for the DO binding).
- `CronTasksWorker` (`src/CronTasksWorker.ts`) — extends the kit's `CronTasksDurableObject`: `POST /run` (404 other paths, 405 other methods), `202 already_running` while a run is live (expires after 15 min), `200 completed` / `500 failed` once every task settled. Phases run in ascending order, tasks within a phase in parallel (`allSettled`); a failed task does not stop later phases. Triggered by cron `*/10 * * * *` through the entry worker's default `onScheduled`.
- `src/scheduled/TaskRegistry.ts` — `createTaskRegistry()` registers tasks (kit `AbstractScheduledTask`) in two phases: phase 1 completes before phase 2 starts. Phase 1: `GatewayKeyPruningTask` (expired gateway keys, 500/batch), `UsageResetTask` (monthly `reset_at` rollover), `SearchUsageResetTask` (search key rollover), `CodexTokenRefreshTask` (proactive OAuth refresh via `CodexTokenService.refreshExpiring` + `codex_device_sessions` prune). Phase 2: `KeyHealthTask` (auto-disable keys past `KEY_MAX_CONSECUTIVE_FAILURES`), `SearchKeyHealthTask` (same for search keys), `UsagePruneTask` (`USAGE_RETENTION_DAYS`).
- Composition: resolve per-request state via `createRequestScope(env).get(Tokens.X)`; never `new XDAO(env.DB)` inline.
