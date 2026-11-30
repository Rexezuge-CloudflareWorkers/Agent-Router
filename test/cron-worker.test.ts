import { describe, expect, it, vi, beforeEach } from 'vitest';
import { AbstractScheduledTask, TaskRegistry } from '@rexezuge/runtime';

/**
CronTasksWorker contract (owned by the kit's `CronTasksDurableObject`): other paths 404, other
methods 405, a run answers once every task settled (200 completed / 500 failed) and an
overlapping tick answers 202. `createTaskRegistry` is mocked so the test drives the worker
without touching D1.
*/

const order: string[] = [];

class RecordingTask extends AbstractScheduledTask<Env> {
  public constructor(
    private readonly label: string,
    private readonly work: () => Promise<void> = async () => {},
  ) {
    super();
  }

  protected async handleScheduledTask(): Promise<void> {
    order.push(`start:${this.label}`);
    await this.work();
    order.push(`end:${this.label}`);
  }
}

let registry: () => TaskRegistry = () => new TaskRegistry();
vi.mock('@agent-router/background/scheduled/TaskRegistry', () => ({
  createTaskRegistry: () => registry(),
}));

async function makeWorker() {
  const { CronTasksWorker } = await import('@agent-router/background/CronTasksWorker');
  const ctx = { waitUntil: () => {} } as unknown as DurableObjectState;
  const worker = new (
    CronTasksWorker as unknown as new (
      ctx: unknown,
      env: unknown,
    ) => {
      fetch(request: Request): Promise<Response>;
    }
  )(ctx, {} as Env);
  return worker;
}

function runRequest(): Request {
  return new Request('https://do/run', { method: 'POST', body: JSON.stringify({ cron: '*/10 * * * *', scheduledTime: 1 }) });
}

describe('CronTasksWorker', () => {
  beforeEach(() => {
    order.length = 0;
    registry = () => new TaskRegistry();
  });

  it('returns 404 for a non-/run path', async () => {
    const worker = await makeWorker();
    const res = await worker.fetch(new Request('https://do/other', { method: 'POST' }));
    expect(res.status).toBe(404);
  });

  it('returns 405 for a GET on /run', async () => {
    const worker = await makeWorker();
    const res = await worker.fetch(new Request('https://do/run'));
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
  });

  it('runs phase 1 to completion before phase 2 starts, then answers completed', async () => {
    registry = () =>
      new TaskRegistry()
        .register(2, new RecordingTask('health'))
        .register(1, new RecordingTask('reset', async () => new Promise((resolve) => setTimeout(resolve, 5))));
    const worker = await makeWorker();
    const res = await worker.fetch(runRequest());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ status: 'completed' });
    expect(order).toEqual(['start:reset', 'end:reset', 'start:health', 'end:health']);
  });

  it('keeps running later phases after a failed task and answers failed', async () => {
    registry = () =>
      new TaskRegistry()
        .register(1, new RecordingTask('refresh', () => Promise.reject(new Error('upstream down'))))
        .register(2, new RecordingTask('prune'));
    const worker = await makeWorker();
    const res = await worker.fetch(runRequest());
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ status: 'failed' });
    expect(order).toContain('end:prune');
  });

  it('reports 202 while a run is already in flight (single-flight)', async () => {
    let release!: () => void;
    registry = () =>
      new TaskRegistry().register(
        1,
        new RecordingTask(
          'slow',
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        ),
      );
    const worker = await makeWorker();
    const first = worker.fetch(runRequest());
    await vi.waitFor(() => expect(order).toContain('start:slow'));
    const second = await worker.fetch(runRequest());
    expect(second.status).toBe(202);
    await expect(second.json()).resolves.toEqual({ status: 'already_running' });
    release();
    expect((await first).status).toBe(200);
  });
});
