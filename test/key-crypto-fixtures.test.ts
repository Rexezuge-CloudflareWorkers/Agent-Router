import { describe, expect, it } from 'vitest';
import { KeyCrypto } from '@agent-router/backend-services/provider/KeyCrypto';

/**
Ciphertext already stored in D1 was written by `KeyCrypto` (an AES-GCM key derived from the master secret by SHA-256
over `agent-router-enc:<purpose>:<secret>`, a random 12-byte IV, base64 of IV then ciphertext). These envelopes were
produced by that code before the family-kit adoption: rows written yesterday must still open today. The kit's
`EncryptedDAO` envelope is a different format (a base64 32-byte key, a separate IV column), so this repo keeps its own.
*/
const MASTER_SECRET = 'fixture-master-secret';
const PLAINTEXT = 'sk-test-fixture-plaintext';

const STORED: Record<'provider-keys' | 'codex-oauth' | 'web-search-keys', string> = {
  'provider-keys': 'FaL5rcYirsy1OEfGyJDsbnKK4+aHx7KM/0ZMUWxwO7VLdsN11mE95RKUwLEshCgCl68w4o8=',
  // eslint-disable-next-line sonarjs/no-hardcoded-secrets -- the KeyCrypto purpose name, not a credential; the value is a test fixture
  'codex-oauth': 'oI0xkn6tA5DtnZebIalvT5RwDTNQ/IO2FpSV4xITQy6EAdCL/5/XiUXsq9fcRbZXhiX6BSU=',
  'web-search-keys': 'AA5NaK23DWZKgjtE/gEipB3P7qJ6yQHcFJLSKsdVdOHzugGQKLRdJhTAGYivUv+Ny52MJCo=',
};

describe('KeyCrypto stored envelopes', () => {
  it.each(Object.entries(STORED))('opens the %s ciphertext written before the adoption', async (purpose, stored) => {
    await expect(KeyCrypto.decrypt(stored, MASTER_SECRET, purpose as keyof typeof STORED)).resolves.toBe(PLAINTEXT);
  });

  it('keeps purposes apart: a provider-key envelope does not open as a Codex token', async () => {
    await expect(KeyCrypto.decrypt(STORED['provider-keys'], MASTER_SECRET, 'codex-oauth')).rejects.toThrow();
  });

  it('fails closed under a different master secret', async () => {
    await expect(KeyCrypto.decrypt(STORED['provider-keys'], 'another-secret', 'provider-keys')).rejects.toThrow();
  });

  it('round-trips a fresh envelope', async () => {
    const sealed = await KeyCrypto.encrypt(PLAINTEXT, MASTER_SECRET, 'web-search-keys');
    expect(sealed).not.toContain(PLAINTEXT);
    await expect(KeyCrypto.decrypt(sealed, MASTER_SECRET, 'web-search-keys')).resolves.toBe(PLAINTEXT);
  });
});
