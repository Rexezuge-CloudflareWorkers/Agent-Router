import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRedactedLogger, redactArgument } from '@agent-router/backend-runtime/di';

/**
`createLogger` forwards every argument to its sink, so the guarantee that an upstream credential never reaches a log
line lives in this repo's sink.
*/
describe('redacting logger', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reduces an Error to its class name and objects to a marker', () => {
    expect(redactArgument(new TypeError('Bearer sk-live-123 rejected'))).toBe('[TypeError]');
    expect(redactArgument({ authorization: 'Bearer sk-live-123' })).toBe('[redacted object]');
    expect(redactArgument('Pruned 3 rows')).toBe('Pruned 3 rows');
    expect(redactArgument(3)).toBe(3);
    expect(redactArgument(null)).toBeNull();
  });

  it('never prints a secret carried by an error or an object', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(vi.fn());
    createRedactedLogger('test').error('Upstream failed', new Error('key sk-live-123'), {
      headers: { authorization: 'Bearer sk-live-123' },
    });
    expect(spy.mock.calls.flat().join(' ')).not.toContain('sk-live-123');
    expect(spy).toHaveBeenCalledOnce();
  });
});
