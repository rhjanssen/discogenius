import type { AppConfig } from "./config.js";

const DEFAULT_TIDAL_AUTH_CLIENT_ID = "cgiF7TQuB97BUIu3";
const DEFAULT_TIDAL_AUTH_CLIENT_SECRET = "1nqpgx8uvBdZigrx4hUPDV2hOwgYAAAG5DYXOr6uNf8=";
const DEFAULT_TIDAL_AUTH_USER_AGENT = "TIDAL_ANDROID/1039 okhttp/3.14.9";
const DEFAULT_ACOUSTID_CLIENT_ID = "QANd68ji1L";

type EnvSource = NodeJS.ProcessEnv;

function normalizeOptionalValue(value: string | undefined | null): string | undefined {
  const normalized = String(value ?? "").trim();
  return normalized ? normalized : undefined;
}

export interface TidalAuthClientConfig {
  clientId: string;
  clientSecret: string;
  authUserAgent: string;
}

export function resolveTidalAuthClientConfig(env: EnvSource = process.env): TidalAuthClientConfig {
  return {
    clientId: normalizeOptionalValue(env.TIDAL_AUTH_CLIENT_ID) || DEFAULT_TIDAL_AUTH_CLIENT_ID,
    clientSecret: normalizeOptionalValue(env.TIDAL_AUTH_CLIENT_SECRET) || DEFAULT_TIDAL_AUTH_CLIENT_SECRET,
    authUserAgent: normalizeOptionalValue(env.TIDAL_AUTH_USER_AGENT) || DEFAULT_TIDAL_AUTH_USER_AGENT,
  };
}

export function resolveAcoustIdClientId(options?: {
  env?: EnvSource;
  appConfig?: Partial<AppConfig> | null;
}): string {
  const env = options?.env ?? process.env;
  const configValue = normalizeOptionalValue(options?.appConfig?.acoustid_api_key);

  return normalizeOptionalValue(env.ACOUSTID_CLIENT_ID)
    || configValue
    || DEFAULT_ACOUSTID_CLIENT_ID;
}
