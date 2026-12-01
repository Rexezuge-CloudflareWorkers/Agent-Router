import type { ErrorShape, ShapedError } from '@rexezuge/http/hono';

/**
The error body each gateway family answers on a kit-owned rejection (401 without a key, 429 from the edge limiter,
413, 404, 5xx). Status and headers stay the kit's; only the body changes, so an SDK or CLI that speaks to
`/v1/*` parses the failure the way it parses the provider's own.

The inner `message` and `type` fields are the ones the gateway's own `errorResponse` has always used, so every shape
is a superset of the `{ error: { message, type } }` body the proxy answered before the kit adoption.
*/

/**
The OpenAI-style `error.type` for a status.
*/
function openAiType(status: number): string {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limit_exceeded';
  return status >= 500 ? 'internal_error' : 'invalid_request_error';
}

/**
Anthropic's documented `error.type` for a status.
*/
function anthropicType(status: number): string {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 413) return 'request_too_large';
  if (status === 429) return 'rate_limit_error';
  return status >= 500 ? 'api_error' : 'invalid_request_error';
}

/**
Google's canonical `error.status` for an HTTP status.
*/
function geminiStatus(status: number): string {
  if (status === 401) return 'UNAUTHENTICATED';
  if (status === 403) return 'PERMISSION_DENIED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RESOURCE_EXHAUSTED';
  return status >= 500 ? 'INTERNAL' : 'INVALID_ARGUMENT';
}

function openAiBody(error: ShapedError): unknown {
  return { error: { message: error.message, type: openAiType(error.status), code: error.code?.toLowerCase() ?? null } };
}

function anthropicBody(error: ShapedError): unknown {
  return { type: 'error', error: { type: anthropicType(error.status), message: error.message } };
}

function geminiBody(error: ShapedError): unknown {
  return { error: { code: error.status, message: error.message, status: geminiStatus(error.status), type: openAiType(error.status) } };
}

const GATEWAY_ERROR_SHAPES: readonly ErrorShape[] = [
  { match: '/anthropic/*', toBody: anthropicBody },
  { match: '/gemini/*', toBody: geminiBody },
  { match: '/v1/*', toBody: openAiBody },
  { match: '/commandcode/*', toBody: openAiBody },
];

export { GATEWAY_ERROR_SHAPES };
