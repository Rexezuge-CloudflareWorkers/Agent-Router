import { consoleSink, createLogger } from '@rexezuge/runtime';
import type { LogLevel, LogSink, Logger } from '@rexezuge/runtime';

const REPO = 'Rexezuge-CloudflareWorkers/Agent-Router';

/**
What a log argument may become. Strings and numbers pass through (call sites log static text and counts); an
`Error` is reduced to its class name, because an upstream failure can carry a provider key, a bearer token or a
request body; every other object is replaced by a marker instead of being serialised.

`createLogger` has no redaction of its own (it forwards every argument to its sink), so this sink is where the
guarantee that an upstream credential never reaches the log lives.
*/
function redactArgument(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) return `[${value.name}]`;
  return '[redacted object]';
}

const redactingSink: LogSink = (level: LogLevel, message: string, args: readonly unknown[]): void => {
  consoleSink(
    level,
    message,
    args.map((argument) => redactArgument(argument)),
  );
};

/**
The family logger with the redacting sink. Every Agent-Router log line goes through here.
*/
function createRedactedLogger(namespace: string, env?: unknown): Logger {
  return createLogger(namespace, REPO, env, redactingSink);
}

export { createRedactedLogger, redactArgument, redactingSink };
