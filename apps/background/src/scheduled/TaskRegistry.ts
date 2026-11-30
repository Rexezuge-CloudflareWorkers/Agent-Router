import { TimestampUtil } from '@rexezuge/shared';
import { Tokens, createRequestScope } from '@agent-router/backend-services/composition';
import { AbstractScheduledTask, TaskRegistry } from '@rexezuge/runtime';
import type { ScheduledControllerLike, TaskLogger } from '@rexezuge/runtime';
import { ConfigurationManager } from '@agent-router/backend-runtime/config';
import { createRedactedLogger, createRedactedTaskLogger } from '@agent-router/backend-runtime/di';
import type { Container } from '@agent-router/backend-runtime/di';

const logger = createRedactedLogger('CronTasks');

/**
Base of every task here: the kit's default task logger is pattern-redacted (since 1.22.1), but this repo is stricter (no object or
error message is logged), so the port is routed through the strict logger instead.
*/
abstract class StrictLoggingTask extends AbstractScheduledTask<Env> {
  protected override logger(): TaskLogger {
    return createRedactedTaskLogger('CronTasks');
  }
}

/**
Phase 1 (token refresh, quota reset, key prune) finishes before phase 2 (health disable, ledger prune) reads its results.
*/
const PHASE_RESET = 1;
const PHASE_HEALTH = 2;

/** Builds the dependency container for a task. Injectable so tasks can be
unit-tested against a fake scope instead of real D1. */
type ScopeFactory = (env: Env) => Container;
const defaultScopeFactory: ScopeFactory = (env) => createRequestScope(env);

class GatewayKeyPruningTask extends StrictLoggingTask {
  public constructor(private readonly scopeFactory: ScopeFactory = defaultScopeFactory) {
    super();
  }

  protected async handleScheduledTask(_event: ScheduledControllerLike, env: Env): Promise<void> {
    const now = TimestampUtil.getCurrentUnixTimestampInSeconds();
    const pruned = await this.scopeFactory(env)
      .get(Tokens.GatewayKeyService)
      .pruneExpired(now, 500)
      .catch(() => 0);
    if (pruned > 0) logger.info(`Pruned ${pruned} expired gateway keys`);
  }
}

class UsageResetTask extends StrictLoggingTask {
  public constructor(private readonly scopeFactory: ScopeFactory = defaultScopeFactory) {
    super();
  }

  protected async handleScheduledTask(_event: ScheduledControllerLike, env: Env): Promise<void> {
    const scope = this.scopeFactory(env);
    const dao = await scope.get(Tokens.ProviderKeyDAO)();
    const reset = await dao.resetDueKeys(TimestampUtil.getCurrentUnixTimestampInSeconds(), 500).catch(() => 0);
    if (reset > 0) logger.info(`Reset usage for ${reset} provider keys`);
  }
}

class SearchUsageResetTask extends StrictLoggingTask {
  public constructor(private readonly scopeFactory: ScopeFactory = defaultScopeFactory) {
    super();
  }

  protected async handleScheduledTask(_event: ScheduledControllerLike, env: Env): Promise<void> {
    const scope = this.scopeFactory(env);
    const dao = await scope.get(Tokens.SearchProviderKeyDAO)();
    const reset = await dao.resetDueKeys(TimestampUtil.getCurrentUnixTimestampInSeconds(), 500).catch(() => 0);
    if (reset > 0) logger.info(`Reset usage for ${reset} search keys`);
  }
}

class KeyHealthTask extends StrictLoggingTask {
  public constructor(private readonly scopeFactory: ScopeFactory = defaultScopeFactory) {
    super();
  }

  protected async handleScheduledTask(_event: ScheduledControllerLike, env: Env): Promise<void> {
    const scope = this.scopeFactory(env);
    const dao = await scope.get(Tokens.ProviderKeyDAO)();
    const threshold = ConfigurationManager.router.getKeyMaxConsecutiveFailures(env);
    const disabled = await dao.disableFailing(threshold, TimestampUtil.getCurrentUnixTimestampInSeconds(), 200).catch(() => 0);
    if (disabled > 0) logger.info(`Disabled ${disabled} failing provider keys`);
  }
}

class SearchKeyHealthTask extends StrictLoggingTask {
  public constructor(private readonly scopeFactory: ScopeFactory = defaultScopeFactory) {
    super();
  }

  protected async handleScheduledTask(_event: ScheduledControllerLike, env: Env): Promise<void> {
    const scope = this.scopeFactory(env);
    const dao = await scope.get(Tokens.SearchProviderKeyDAO)();
    const threshold = ConfigurationManager.router.getKeyMaxConsecutiveFailures(env);
    const disabled = await dao.disableFailing(threshold, TimestampUtil.getCurrentUnixTimestampInSeconds(), 200).catch(() => 0);
    if (disabled > 0) logger.info(`Disabled ${disabled} failing search keys`);
  }
}

class UsagePruneTask extends StrictLoggingTask {
  public constructor(private readonly scopeFactory: ScopeFactory = defaultScopeFactory) {
    super();
  }

  protected async handleScheduledTask(_event: ScheduledControllerLike, env: Env): Promise<void> {
    const retentionDays = ConfigurationManager.router.getUsageRetentionDays(env);
    const cutoff = TimestampUtil.getCurrentUnixTimestampInSeconds() - retentionDays * 86_400;
    const pruned = await this.scopeFactory(env)
      .get(Tokens.UsageService)
      .pruneOlderThan(cutoff, 500)
      .catch(() => 0);
    if (pruned > 0) logger.info(`Pruned ${pruned} usage ledger rows`);
  }
}

class CodexTokenRefreshTask extends StrictLoggingTask {
  public constructor(private readonly scopeFactory: ScopeFactory = defaultScopeFactory) {
    super();
  }

  protected async handleScheduledTask(_event: ScheduledControllerLike, env: Env): Promise<void> {
    const scope = this.scopeFactory(env);
    const batchSize = ConfigurationManager.router.getCodexRefreshBatchSize(env);
    const { refreshed, revoked } = await scope
      .get(Tokens.CodexTokenService)
      .refreshExpiring(batchSize)
      .catch(() => ({ refreshed: 0, revoked: 0 }));
    if (refreshed > 0) logger.info(`Refreshed ${refreshed} Codex OAuth tokens`);
    if (revoked > 0) logger.info(`${revoked} Codex OAuth keys need reconnection`);
    const sessionDAO = await scope.get(Tokens.CodexDeviceSessionDAO)();
    const pruned = await sessionDAO.deleteExpiredOrConsumed(TimestampUtil.getCurrentUnixTimestampInSeconds(), 500).catch(() => 0);
    if (pruned > 0) logger.info(`Pruned ${pruned} Codex device sessions`);
  }
}

/**
The cron registry: phases run in ascending order, tasks inside a phase run in parallel.
Phase 1 (token refresh, quota reset, key prune) must finish before phase 2 (health disable,
ledger prune) reads their results.
*/
function createTaskRegistry(scopeFactory: ScopeFactory = defaultScopeFactory): TaskRegistry {
  return new TaskRegistry()
    .register(PHASE_RESET, new GatewayKeyPruningTask(scopeFactory))
    .register(PHASE_RESET, new UsageResetTask(scopeFactory))
    .register(PHASE_RESET, new SearchUsageResetTask(scopeFactory))
    .register(PHASE_RESET, new CodexTokenRefreshTask(scopeFactory))
    .register(PHASE_HEALTH, new KeyHealthTask(scopeFactory))
    .register(PHASE_HEALTH, new SearchKeyHealthTask(scopeFactory))
    .register(PHASE_HEALTH, new UsagePruneTask(scopeFactory));
}

export {
  createTaskRegistry,
  GatewayKeyPruningTask,
  UsageResetTask,
  SearchUsageResetTask,
  CodexTokenRefreshTask,
  KeyHealthTask,
  SearchKeyHealthTask,
  UsagePruneTask,
};
export type { ScopeFactory };
