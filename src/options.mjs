import {
  DEFAULT_BACKEND_URL,
  DEFAULT_DESKTOP_PATH,
  DEFAULT_ENTERPRISE_TENANT_ID,
  DEFAULT_ENTERPRISE_TENANT_KEYWORD,
  DEFAULT_LOCAL_KEY_NAME,
  DEFAULT_NETWORK_PROFILE,
  DEFAULT_REMOTE_BACKEND_URL,
  PROVIDER,
} from "./constants.mjs";
import { normalizeBackendURL } from "./http.mjs";

function positiveNumber(value, fallback, max = 24 * 60 * 60 * 1000) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.min(Math.round(number), max);
}

function backendMode(value, fallback = "auto") {
  const mode = String(value ?? "").trim().toLowerCase();
  return ["auto", "local", "remote"].includes(mode) ? mode : fallback;
}

function dynamicOption(input, key) {
  try {
    if (typeof input?.magpie?.option === "function") {
      const value = input.magpie.option(PROVIDER, key);
      return typeof value === "boolean" ? value : undefined;
    }
  } catch {}
  return undefined;
}

export function resolveOptions(input = {}, options = {}) {
  const supplied =
    options && typeof options === "object" && !Array.isArray(options) ? { ...options } : {};
  const defaults = {
    backendURL: DEFAULT_BACKEND_URL,
    backendMode: "auto",
    remoteBackendURL: DEFAULT_REMOTE_BACKEND_URL,
    enterpriseBaseURL: DEFAULT_REMOTE_BACKEND_URL,
    enterpriseTenantKeyword: DEFAULT_ENTERPRISE_TENANT_KEYWORD,
    enterpriseTenantId: DEFAULT_ENTERPRISE_TENANT_ID,
    desktopPath:
      process.env.FXZ_DESKTOP_PATH ||
      process.env.XIAXIAOZHI_HOME ||
      DEFAULT_DESKTOP_PATH,
    usageCacheMs: 20000,
    catalogCacheMs: 300000,
    networkProfile: DEFAULT_NETWORK_PROFILE,
    localApiKeyName: DEFAULT_LOCAL_KEY_NAME,
    requestTimeoutMs: 20000,
    allowRemoteBackend: false,
  };
  const merged = { ...defaults, ...supplied };
  const explicitAutoStart =
    typeof supplied.autoStartBackend === "boolean"
      ? supplied.autoStartBackend
      : undefined;
  const explicitDebug =
    typeof supplied.debug === "boolean" ? supplied.debug : undefined;
  const desktopPath =
    typeof merged.desktopPath === "string" && merged.desktopPath.trim()
      ? merged.desktopPath.trim()
      : defaults.desktopPath;
  const networkProfile =
    typeof merged.networkProfile === "string" && merged.networkProfile.trim()
      ? merged.networkProfile.trim()
      : DEFAULT_NETWORK_PROFILE;
  const localApiKeyName =
    typeof merged.localApiKeyName === "string" && merged.localApiKeyName.trim()
      ? merged.localApiKeyName.trim().slice(0, 64)
      : DEFAULT_LOCAL_KEY_NAME;
  const allowRemoteBackend = supplied.allowRemoteBackend === true;
  const remoteBackendURL = normalizeBackendURL(
    merged.remoteBackendURL,
    DEFAULT_REMOTE_BACKEND_URL,
    { allowRemote: true, requireHttpsForRemote: true },
  );
  const enterpriseBaseURL = normalizeBackendURL(
    merged.enterpriseBaseURL,
    remoteBackendURL,
    { allowRemote: true, requireHttpsForRemote: true },
  );
  const enterpriseTenantKeyword =
    typeof merged.enterpriseTenantKeyword === "string" &&
    merged.enterpriseTenantKeyword.trim()
      ? merged.enterpriseTenantKeyword.trim().slice(0, 64)
      : DEFAULT_ENTERPRISE_TENANT_KEYWORD;
  const enterpriseTenantId =
    typeof merged.enterpriseTenantId === "string" && merged.enterpriseTenantId.trim()
      ? merged.enterpriseTenantId.trim().slice(0, 32)
      : DEFAULT_ENTERPRISE_TENANT_ID;
  const resolved = {
    backendURL: normalizeBackendURL(merged.backendURL, DEFAULT_BACKEND_URL, {
      allowRemote: allowRemoteBackend,
    }),
    backendMode: backendMode(merged.backendMode, defaults.backendMode),
    remoteBackendURL,
    enterpriseBaseURL,
    enterpriseTenantKeyword,
    enterpriseTenantId,
    desktopPath,
    usageCacheMs: positiveNumber(merged.usageCacheMs, defaults.usageCacheMs, 10 * 60 * 1000),
    catalogCacheMs: positiveNumber(merged.catalogCacheMs, defaults.catalogCacheMs, 60 * 60 * 1000),
    networkProfile,
    localApiKeyName,
    requestTimeoutMs: positiveNumber(merged.requestTimeoutMs, defaults.requestTimeoutMs, 120000),
    allowRemoteBackend,
  };
  Object.defineProperty(resolved, "autoStartBackend", {
    enumerable: true,
    configurable: true,
    get() {
      if (explicitAutoStart !== undefined) return explicitAutoStart;
      const dynamic = dynamicOption(input, "auto_start");
      return typeof dynamic === "boolean" ? dynamic : true;
    },
  });
  Object.defineProperty(resolved, "debug", {
    enumerable: true,
    configurable: true,
    get() {
      if (explicitDebug !== undefined) return explicitDebug;
      const dynamic = dynamicOption(input, "debug");
      return typeof dynamic === "boolean" ? dynamic : false;
    },
  });
  return resolved;
}
