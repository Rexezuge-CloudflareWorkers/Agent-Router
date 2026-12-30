import { EnvParser } from '@rexezuge/runtime';
import {
  DEFAULT_COMMAND_CODE_CLI_MODE,
  DEFAULT_COMMAND_CODE_CLI_SESSION_MODE,
  DEFAULT_COMMAND_CODE_DEVICE_PROJECT_DIR,
  DEFAULT_COMMAND_CODE_EMPTY_SYSTEM_PLACEHOLDER,
  DEFAULT_COMMAND_CODE_MAX_BODY_BYTES,
  DEFAULT_COMMAND_CODE_MAX_TOOL_IMAGE_MB,
  DEFAULT_COMMAND_CODE_MODELS_PLAN_FILTER,
  DEFAULT_COMMAND_CODE_MODELS_TTL_MS,
  DEFAULT_COMMAND_CODE_NONSTREAM_IDLE_MS,
  DEFAULT_COMMAND_CODE_PROTOCOL_VERSION,
  DEFAULT_COMMAND_CODE_REGION_RETRY_MAX,
  DEFAULT_COMMAND_CODE_STREAM_HEARTBEAT_MS,
  DEFAULT_COMMAND_CODE_STREAM_IDLE_MS,
  DEFAULT_COMMAND_CODE_TIMEOUT_MS,
  DEFAULT_COMMAND_CODE_UPSTREAM_RETRY_BASE_MS,
  DEFAULT_COMMAND_CODE_UPSTREAM_RETRY_MAX,
  DEFAULT_COMMAND_CODE_USE_PROVIDER_MODELS,
  DEFAULT_COMMAND_CODE_VERSION_REFRESH_MS,
  DEFAULT_COMMAND_CODE_VERSION_URL,
  DEFAULT_COMMAND_CODE_WEB_SEARCH,
  DEFAULT_COMMAND_CODE_WEB_SEARCH_TIMEOUT_MS,
  DEFAULT_COMMAND_CODE_ZDR,
} from '../ConfigurationDefaults';

// Command Code upstream protocol settings. The fingerprint salt itself is a
// Secrets Store binding, not a plain var (see CommandCodeService), because a
// leaked salt lets anyone recompute a deployment's device identities.
//
// Protocol version semantics mirror the upstream proxy: an unset
// COMMAND_CODE_PROTOCOL_VERSION means "follow the latest CLI release" (the
// service lazily refreshes it from the npm registry, falling back to
// DEFAULT_COMMAND_CODE_PROTOCOL_VERSION); setting the var pins the version.
class CommandCodeLimits {
  constructor(private readonly env: unknown) {}

  public getProtocolVersion(): string {
    return this.getPinnedProtocolVersion() ?? DEFAULT_COMMAND_CODE_PROTOCOL_VERSION;
  }

  public getPinnedProtocolVersion(): string | null {
    const pinned = EnvParser.string(this.env, 'COMMAND_CODE_PROTOCOL_VERSION', '').trim();
    return pinned ? pinned : null;
  }

  public getVersionRefreshMs(): number {
    return EnvParser.nonNegativeInt(this.env, 'COMMAND_CODE_VERSION_REFRESH_MS', DEFAULT_COMMAND_CODE_VERSION_REFRESH_MS);
  }

  public getVersionUrl(): string {
    return EnvParser.string(this.env, 'COMMAND_CODE_VERSION_URL', DEFAULT_COMMAND_CODE_VERSION_URL).trim();
  }

  public getDeviceProjectDir(): string {
    return EnvParser.string(this.env, 'COMMAND_CODE_DEVICE_PROJECT_DIR', DEFAULT_COMMAND_CODE_DEVICE_PROJECT_DIR);
  }

  public getCliMode(): string {
    return EnvParser.string(this.env, 'COMMAND_CODE_CLI_MODE', DEFAULT_COMMAND_CODE_CLI_MODE);
  }

  public getCliSessionMode(): string {
    return EnvParser.string(this.env, 'COMMAND_CODE_CLI_SESSION_MODE', DEFAULT_COMMAND_CODE_CLI_SESSION_MODE);
  }

  public isEmptySystemPlaceholderEnabled(): boolean {
    return EnvParser.boolean(this.env, 'COMMAND_CODE_EMPTY_SYSTEM_PLACEHOLDER', DEFAULT_COMMAND_CODE_EMPTY_SYSTEM_PLACEHOLDER);
  }

  public isZdrEnabled(): boolean {
    return EnvParser.boolean(this.env, 'COMMAND_CODE_ZDR', DEFAULT_COMMAND_CODE_ZDR);
  }

  public getMaxBodyBytes(): number {
    return EnvParser.positiveInt(this.env, 'COMMAND_CODE_MAX_BODY_BYTES', DEFAULT_COMMAND_CODE_MAX_BODY_BYTES);
  }

  public getTimeoutMs(): number {
    return EnvParser.positiveInt(this.env, 'COMMAND_CODE_TIMEOUT_MS', DEFAULT_COMMAND_CODE_TIMEOUT_MS);
  }

  public getStreamIdleMs(): number {
    return EnvParser.positiveInt(this.env, 'COMMAND_CODE_STREAM_IDLE_MS', DEFAULT_COMMAND_CODE_STREAM_IDLE_MS);
  }

  public getNonStreamIdleMs(): number {
    return EnvParser.positiveInt(this.env, 'COMMAND_CODE_NONSTREAM_IDLE_MS', DEFAULT_COMMAND_CODE_NONSTREAM_IDLE_MS);
  }

  public getStreamHeartbeatMs(): number {
    return EnvParser.positiveInt(this.env, 'COMMAND_CODE_STREAM_HEARTBEAT_MS', DEFAULT_COMMAND_CODE_STREAM_HEARTBEAT_MS);
  }

  public getMaxToolImageMb(): number {
    // Zero disables tool-image trimming upstream, so this knob is
    // non-negative rather than positive.
    return EnvParser.nonNegativeInt(this.env, 'COMMAND_CODE_MAX_TOOL_IMAGE_MB', DEFAULT_COMMAND_CODE_MAX_TOOL_IMAGE_MB);
  }

  public getModelsTtlMs(): number {
    return EnvParser.positiveInt(this.env, 'COMMAND_CODE_MODELS_TTL_MS', DEFAULT_COMMAND_CODE_MODELS_TTL_MS);
  }

  public isUseProviderModelsEnabled(): boolean {
    return EnvParser.boolean(this.env, 'COMMAND_CODE_USE_PROVIDER_MODELS', DEFAULT_COMMAND_CODE_USE_PROVIDER_MODELS);
  }

  public isModelsPlanFilterEnabled(): boolean {
    return EnvParser.boolean(this.env, 'COMMAND_CODE_MODELS_PLAN_FILTER', DEFAULT_COMMAND_CODE_MODELS_PLAN_FILTER);
  }

  public isWebSearchEnabled(): boolean {
    return EnvParser.boolean(this.env, 'COMMAND_CODE_WEB_SEARCH', DEFAULT_COMMAND_CODE_WEB_SEARCH);
  }

  public getWebSearchTimeoutMs(): number {
    return EnvParser.positiveInt(this.env, 'COMMAND_CODE_WEB_SEARCH_TIMEOUT_MS', DEFAULT_COMMAND_CODE_WEB_SEARCH_TIMEOUT_MS);
  }

  public getUpstreamRetryMax(): number {
    return EnvParser.nonNegativeInt(this.env, 'COMMAND_CODE_UPSTREAM_RETRY_MAX', DEFAULT_COMMAND_CODE_UPSTREAM_RETRY_MAX);
  }

  public getRegionRetryMax(): number {
    return EnvParser.nonNegativeInt(this.env, 'COMMAND_CODE_REGION_RETRY_MAX', DEFAULT_COMMAND_CODE_REGION_RETRY_MAX);
  }

  public getUpstreamRetryBaseMs(): number {
    return EnvParser.nonNegativeInt(this.env, 'COMMAND_CODE_UPSTREAM_RETRY_BASE_MS', DEFAULT_COMMAND_CODE_UPSTREAM_RETRY_BASE_MS);
  }
}

export { CommandCodeLimits };
