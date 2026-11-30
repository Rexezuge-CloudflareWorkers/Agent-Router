import { EnvParser } from '@rexezuge/runtime';
import { DEFAULT_ENVIRONMENT } from '../ConfigurationDefaults';

/**
The only environments that may use the dev/demo bypasses.
*/
const BYPASS_ENVIRONMENTS: ReadonlySet<string> = new Set(['development', 'dev', 'local', 'test']);

// Auth / environment identity. Centralizes TEAM_DOMAIN/POLICY_AUD/DEV+DEMO vars.
class AuthConfig {
  constructor(private readonly env: unknown) {}

  public getEnvironment(): string {
    const raw = EnvParser.string(this.env, 'ENVIRONMENT', DEFAULT_ENVIRONMENT);
    const normalized = raw.trim().toLowerCase();
    return normalized === '' ? DEFAULT_ENVIRONMENT : normalized;
  }

  public isBypassAllowed(): boolean {
    // Local/dev bypasses (DEMO_MODE/DEV_AUTH_EMAIL) are an allow-list: only an
    // ENVIRONMENT that names a local or test environment honors them. A
    // deny-list (`!== 'production'`) would open auth for `staging`, `Preview`
    // and a misspelled `prodcution`. The default is production, so a deploy
    // that forgets ENVIRONMENT denies the bypass. Local `wrangler dev` and the
    // integration tests set ENVIRONMENT=development explicitly.
    return BYPASS_ENVIRONMENTS.has(this.getEnvironment());
  }

  public isDemoMode(): boolean {
    return EnvParser.boolean(this.env, 'DEMO_MODE', 'false');
  }

  public getDevAuthEmail(): string | null {
    const value = EnvParser.string(this.env, 'DEV_AUTH_EMAIL', '');
    return value === '' ? null : value;
  }

  public getDemoUserEmail(): string | null {
    const value = EnvParser.string(this.env, 'DEMO_USER_EMAIL', '');
    return value === '' ? null : value;
  }

  public getTeamDomain(): string | null {
    const value = EnvParser.string(this.env, 'TEAM_DOMAIN', '');
    return value === '' ? null : value;
  }

  public getPolicyAud(): string | null {
    const value = EnvParser.string(this.env, 'POLICY_AUD', '');
    return value === '' ? null : value;
  }
}

export { AuthConfig };
