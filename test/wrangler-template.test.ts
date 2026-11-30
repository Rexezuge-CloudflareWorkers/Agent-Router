import { readFileSync } from 'node:fs';
import { parse } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';

// `rexezuge init-secrets` only generates `*-encryption-key` and
// `*-signing-secret` names. Anything else fails the entire CD run during
// planning, before Cloudflare is contacted, so catch it here instead.

const TEMPLATE_PATH = new URL('../apps/api/wrangler.template.jsonc', import.meta.url);
const GENERATABLE_SUFFIXES = ['-encryption-key', '-signing-secret'] as const;

interface SecretEntry {
  binding?: string;
  secret_name?: string;
}

describe('wrangler template secrets', () => {
  it('only declares secret names the kit can generate', () => {
    const config = parse(readFileSync(TEMPLATE_PATH, 'utf8')) as { secrets_store_secrets?: SecretEntry[] };
    const secrets = config.secrets_store_secrets ?? [];
    expect(secrets.length).toBeGreaterThan(0);

    for (const secret of secrets) {
      const name = secret.secret_name ?? '';
      expect(
        GENERATABLE_SUFFIXES.some((suffix) => name.endsWith(suffix)),
        `${secret.binding ?? 'unknown binding'} declares unsupported secret "${name}"`,
      ).toBe(true);
    }
  });
});
