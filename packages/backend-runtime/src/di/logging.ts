import { consoleSink, createLogger, redactingSink } from '@rexezuge/runtime';
import type { Logger, LogSink } from '@rexezuge/runtime';

const REPO = 'Rexezuge-CloudflareWorkers/Agent-Router';

/**
Credential shapes this product handles that the kit's default value patterns miss. The kit redacts `sk-` keys of 16+
characters, bearer tokens, JWTs and `name=value` pairs with a sensitive name; these are added through the kit's
extension hook (a consumer can add patterns but never remove a default).

- every `sk-` / `sk-ant-` provider key regardless of length (the kit's pattern needs 16+ characters);
- `ar_…` gateway keys minted by `GatewayKeyService`;
- Google `AIza…` API keys used for Gemini.
*/
const EXTRA_REDACTION_PATTERNS: readonly RegExp[] = [/\bsk-[\w-]+/g, /\bar_[0-9a-f]{16,}/gi, /\bAIza[\w-]{20,}/g];

/**
What a log argument may become before the kit's redactor sees it. This is an allowlist: strings, numbers and booleans
pass, an `Error` is reduced to its class name and every other object is replaced by a marker. The gateway relays user
prompts and provider payloads, and an upstream failure can carry a key or a request body, so an object or an error
message is never serialised, whatever keys it happens to use.
*/
function allowArgument(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) return `[${value.name}]`;
  return '[redacted object]';
}

/**
The allowlist pre-mapping composed over the kit's redacting sink: the strings that survive (the message and string
arguments) still go through the kit's key and value-pattern redaction plus this repo's extra patterns.

TODO(sdk): a strict (allowlist) mode in createLogRedactor/redactingSink would replace this pre-mapping.
*/
function strictSink(): LogSink {
  const kit = redactingSink(consoleSink, { patterns: EXTRA_REDACTION_PATTERNS });
  return (level, message, args) => {
    kit(
      level,
      message,
      args.map((argument) => allowArgument(argument)),
    );
  };
}

/**
The family logger on the strict sink. Every Agent-Router log line goes through here.
*/
function createRedactedLogger(namespace: string, env?: unknown): Logger {
  return createLogger(namespace, REPO, env, strictSink());
}

export { allowArgument, createRedactedLogger, EXTRA_REDACTION_PATTERNS };
