import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRedactedLogger, createRedactedTaskLogger } from '@agent-router/backend-runtime/di';
import { CronTasksWorker } from '@agent-router/background/CronTasksWorker';
import type { ApiContext } from '@/types';
import { buildApp } from '@/workers/AgentRouterWorker';

/**
Every logger runs in the kit's strict (allowlist) redaction mode with this repo's credential patterns: objects and errors
never reach the sink serialised, and the strings that do (the message included) are redacted by pattern.
*/
describe('strict redacting logger', () => {
  afterEach(() => vi.restoreAllMocks());

  function printed(emit: (logger: ReturnType<typeof createRedactedLogger>) => void): unknown[] {
    const spy = vi.spyOn(console, 'error').mockImplementation(vi.fn());
    emit(createRedactedLogger('test'));
    expect(spy).toHaveBeenCalledOnce();
    return spy.mock.calls[0] ?? [];
  }

  it('turns an object into a marker', () => {
    const call = printed((logger) => logger.error('Upstream failed', { prompt: 'private', nested: { token: 'x' } }, ['private'], 3, null));
    expect(call.slice(2)).toEqual(['[redacted object]', '[redacted object]', 3, null]);
  });

  it('turns an Error into its class name, never its message', () => {
    const call = printed((logger) => logger.error('Upstream failed', new TypeError('Bearer sk-live-123 rejected')));
    expect(call.slice(2)).toEqual(['[TypeError]']);
    expect(JSON.stringify(call)).not.toContain('sk-live-123');
  });

  it('never lets a prompt reach the log', () => {
    const call = printed((logger) =>
      logger.error('Upstream failed', new Error('key sk-live-123'), { messages: [{ content: 'a private prompt' }], rows: 3 }),
    );
    expect(call.slice(2)).toEqual(['[Error]', '[redacted object]']);
    expect(JSON.stringify(call)).not.toMatch(/sk-live-123|private prompt/);
  });

  it.each([
    ['a short sk- key', 'sk-short'],
    ['a gateway key', `ar_${'a1b2c3d4'.repeat(8)}`],
    ['a Google key', 'AIzaSyD-1234567890abcdefghijklmnop'],
    ['a bearer token', 'Bearer abc.def-123'],
  ])('redacts %s inside a string argument and the message', (_label, secret) => {
    const call = printed((logger) => logger.error(`Rejected ${secret}`, `detail ${secret}`));
    expect(JSON.stringify(call)).not.toContain(secret);
    expect(JSON.stringify(call)).toContain('[REDACTED]');
  });

  it('redacts a scheduled task failure message through the task logger port', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(vi.fn());
    createRedactedTaskLogger('CronTasks')('warn', `refresh failed for ar_${'a1b2c3d4'.repeat(8)}`);
    expect(spy).toHaveBeenCalledOnce();
    expect(JSON.stringify(spy.mock.calls[0])).not.toContain('a1b2c3d4');
    expect(JSON.stringify(spy.mock.calls[0])).toContain('[REDACTED]');
  });

  it('puts the API request logger in strict mode with the repo patterns', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(vi.fn());
    const app = buildApp();
    app.get('/__log-probe', (c: ApiContext) => {
      c.get('logger').error(
        'probe sk-short',
        new Error('sk-live-123'),
        { prompt: 'a private prompt' },
        'AIzaSyD-1234567890abcdefghijklmnop',
      );
      return c.text('ok');
    });
    const response = await app.fetch(
      new Request('https://router.example.com/__log-probe'),
      { ENVIRONMENT: 'development' } as unknown as Env,
      {
        waitUntil: vi.fn(),
        passThroughOnException: vi.fn(),
      } as unknown as ExecutionContext,
    );
    expect(response.status).toBe(200);
    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).toContain('[Error]');
    expect(logged).toContain('[redacted object]');
    expect(logged).not.toMatch(/sk-short|sk-live-123|private prompt|AIzaSyD/);
  });

  it('puts the cron Durable Object logger in strict mode', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(vi.fn());
    const worker = new (
      CronTasksWorker as unknown as new (ctx: unknown, env: unknown) => { logger(): { error(...args: unknown[]): void } }
    )({ waitUntil: vi.fn() }, {});
    worker.logger().error('failed', new Error('sk-live-123'), { prompt: 'private' });
    expect(spy.mock.calls[0]?.slice(1)).toEqual(['failed', '[Error]', '[redacted object]']);
  });
});
