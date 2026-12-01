import { CronTasksDurableObject } from '@rexezuge/runtime';
import type { Logger, TaskRegistry } from '@rexezuge/runtime';
import { createRedactedLogger } from '@agent-router/backend-runtime/di';
import { createTaskRegistry } from './scheduled/TaskRegistry';

/**
The cron Durable Object: the kit owns the `/run` contract, the in-flight guard with its
expiry and the phase loop; this repo owns the tasks.
*/
class CronTasksWorker extends CronTasksDurableObject<Env> {
  protected createRegistry(): TaskRegistry {
    return createTaskRegistry();
  }

  /**
  The kit's default is the redacting logger; this repo's is the strict one (no object or error message is logged).
  */
  protected override logger(): Logger {
    return createRedactedLogger('CronTasks');
  }
}

export { CronTasksWorker };
export type { Env };
