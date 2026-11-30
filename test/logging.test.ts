import { afterEach, describe, expect, it, vi } from 'vitest';
import { allowArgument, createRedactedLogger } from '@agent-router/backend-runtime/di';

/**
The logger is an allowlist over the kit's redactor: objects and errors never reach the sink serialised, and the strings
that do are redacted by key name and by value pattern (the kit's defaults plus this repo's credential shapes).
*/
describe('redacting logger', () => {
  afterEach(() => vi.restoreAllMocks());

  function printed(emit: (logger: ReturnType<typeof createRedactedLogger>) => void): unknown[] {
    const spy = vi.spyOn(console, 'error').mockImplementation(vi.fn());
    emit(createRedactedLogger('test'));
    expect(spy).toHaveBeenCalledOnce();
    return spy.mock.calls[0] ?? [];
  }

  it('maps arguments through the allowlist', () => {
    expect(allowArgument(new TypeError('Bearer sk-live-123 rejected'))).toBe('[TypeError]');
    expect(allowArgument({ prompt: 'private' })).toBe('[redacted object]');
    expect(allowArgument(['private'])).toBe('[redacted object]');
    expect(allowArgument('Pruned 3 rows')).toBe('Pruned 3 rows');
    expect(allowArgument(3)).toBe(3);
    expect(allowArgument(null)).toBeNull();
  });

  it('prints an Error as its class name and an object as a marker, never serialised', () => {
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
});
