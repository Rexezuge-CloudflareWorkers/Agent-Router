import { createLogger } from '@rexezuge/runtime';
import type { Logger, TaskLogger } from '@rexezuge/runtime';

const REPO = 'Rexezuge-CloudflareWorkers/Agent-Router';

/**
Credential shapes this product handles that the kit's default value patterns miss. The kit redacts `sk-` keys of 16+
characters, bearer tokens, JWTs and `name=value` pairs with a sensitive name; these are added through the kit's
`patterns` option (a consumer can add patterns but never remove a default).

- every `sk-` / `sk-ant-` provider key regardless of length (the kit's pattern needs 16+ characters);
- `ar_…` gateway keys minted by `GatewayKeyService`;
- Google `AIza…` API keys used for Gemini.
*/
const EXTRA_REDACTION_PATTERNS: readonly RegExp[] = [/\bsk-[\w-]+/g, /\bar_[0-9a-f]{16,}/gi, /\bAIza[\w-]{20,}/g];

/**
The kit's strict (allowlist) redaction: every non-primitive log argument becomes `[redacted object]`, an `Error` becomes
`[Name]`, and strings (the message included) are pattern-redacted with the kit's defaults plus the extra patterns. The
gateway relays user prompts and provider payloads, and an upstream failure can carry a key or a request body, so an object
or an error message is never serialised, whatever keys it happens to use.
*/
const STRICT_REDACTION = { mode: 'strict', patterns: EXTRA_REDACTION_PATTERNS } as const;

/**
The family logger in strict mode. Every Agent-Router logger that is not the API request logger goes through here; the
request logger gets the same options from `createApiApp`'s `logger: { redaction }` (see `AgentRouterWorker`).
*/
function createRedactedLogger(namespace: string, env?: unknown): Logger {
  return createLogger(namespace, REPO, env, { redaction: STRICT_REDACTION });
}

/**
The strict logger as the kit's `AbstractScheduledTask#logger` port (`(level, message)`). The kit's default is redacted
too (pattern-based, since 1.22.1), but this repo's is stricter, so every scheduled task overrides the port with this.
*/
function createRedactedTaskLogger(namespace: string): TaskLogger {
  const logger = createRedactedLogger(namespace);
  return (level, message) => {
    logger[level](message);
  };
}

export { createRedactedLogger, createRedactedTaskLogger, EXTRA_REDACTION_PATTERNS, STRICT_REDACTION };
