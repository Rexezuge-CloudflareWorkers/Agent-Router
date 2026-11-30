import { CronTasksDurableObject } from '@rexezuge/runtime';
import type { TaskRegistry } from '@rexezuge/runtime';
import { createTaskRegistry } from './scheduled/TaskRegistry';

/**
The cron Durable Object: the kit owns the `/run` contract, the in-flight guard with its
expiry and the phase loop; this repo owns the tasks.
*/
class CronTasksWorker extends CronTasksDurableObject<Env> {
  protected createRegistry(): TaskRegistry {
    return createTaskRegistry();
  }
}

export { CronTasksWorker };
export type { Env };
