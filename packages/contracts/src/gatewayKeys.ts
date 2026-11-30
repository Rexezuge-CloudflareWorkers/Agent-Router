import { defineContract, defineEndpoint } from '@rexezuge/contracts';
import { z } from 'zod';

const GatewayKeySchema = z.object({
  keyId: z.string(),
  userEmail: z.string(),
  keyPrefix: z.string(),
  name: z.string(),
  status: z.enum(['active', 'revoked']),
  expiresAt: z.number(),
  lastUsedAt: z.number().nullable(),
  createdAt: z.number(),
});

/**
The one response that carries the raw key. It is shown once and never stored in the clear.
*/
const CreatedGatewayKeySchema = z.object({
  keyId: z.string(),
  key: z.string(),
  name: z.string(),
  expiresAt: z.number(),
  prefix: z.string(),
});

const PeakPreferenceSchema = z.object({
  mode: z.enum(['continue', 'fallback', 'reject']),
  fallbackModel: z.string().nullable(),
});

const PeakPreferenceStatusSchema = PeakPreferenceSchema.extend({
  isPeak: z.boolean(),
  activeModelFamilies: z.array(z.string()),
});

const KeyIdParams = z.object({ id: z.uuid() });

/**
Gateway keys: the `ar_…` credentials callers present to the OpenAI, Anthropic and Gemini facades.
*/
const gatewayKeysContract = defineContract({
  listGatewayKeys: defineEndpoint({
    method: 'GET',
    path: '/user/gateway-keys',
    summary: 'List gateway keys',
    tags: ['gateway-keys'],
    auth: 'access',
    response: z.object({ keys: z.array(GatewayKeySchema) }),
  }),
  createGatewayKey: defineEndpoint({
    method: 'POST',
    path: '/user/gateway-keys',
    summary: 'Create a gateway key',
    description: 'The raw key is returned once.',
    tags: ['gateway-keys'],
    auth: 'access',
    body: z.object({
      name: z.string().min(1),
      // A positive integer, or its decimal string (the service parses both and enforces the ceiling).
      expiresInDays: z.union([z.number(), z.string()]).nullish(),
    }),
    status: 201,
    response: CreatedGatewayKeySchema,
    errors: { 400: 'Invalid name or expiry, or the key limit is reached' },
  }),
  revokeGatewayKey: defineEndpoint({
    method: 'DELETE',
    path: '/user/gateway-keys/:id',
    summary: 'Revoke a gateway key',
    tags: ['gateway-keys'],
    auth: 'access',
    params: KeyIdParams,
    response: z.object({ ok: z.boolean() }),
    errors: { 404: 'No such gateway key' },
  }),
  getGatewayKeyPeak: defineEndpoint({
    method: 'GET',
    path: '/user/gateway-keys/:id/settings/peak',
    summary: 'Read a gateway key peak-hours policy',
    tags: ['gateway-keys'],
    auth: 'access',
    params: KeyIdParams,
    response: PeakPreferenceStatusSchema,
    errors: { 404: 'No such gateway key' },
  }),
  setGatewayKeyPeak: defineEndpoint({
    method: 'PATCH',
    path: '/user/gateway-keys/:id/settings/peak',
    summary: 'Set a gateway key peak-hours policy',
    tags: ['gateway-keys'],
    auth: 'access',
    params: KeyIdParams,
    body: z.object({ mode: z.enum(['continue', 'fallback', 'reject']), fallbackModel: z.string().nullish() }),
    response: PeakPreferenceSchema,
    errors: { 400: 'A fallback mode needs a fallback model', 404: 'No such gateway key' },
  }),
});

type GatewayKey = z.infer<typeof GatewayKeySchema>;
type CreatedGatewayKey = z.infer<typeof CreatedGatewayKeySchema>;
type PeakPreference = z.infer<typeof PeakPreferenceSchema>;
type PeakPreferenceMode = PeakPreference['mode'];
type PeakPreferenceStatus = z.infer<typeof PeakPreferenceStatusSchema>;

export { CreatedGatewayKeySchema, GatewayKeySchema, PeakPreferenceSchema, PeakPreferenceStatusSchema, gatewayKeysContract };
export type { CreatedGatewayKey, GatewayKey, PeakPreference, PeakPreferenceMode, PeakPreferenceStatus };
