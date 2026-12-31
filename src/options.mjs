import {
  DEFAULT_BACKEND_URL,
  DEFAULT_ENTERPRISE_TENANT_ID,
  DEFAULT_ENTERPRISE_TENANT_KEYWORD,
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
    usageCacheMs: 20000,
    catalogCacheMs: 300000,
    networkProfile: DEFAULT_NETWORK_PROFILE,
    requestTimeoutMs: 20000,
    allowRemoteBackend: false,
  };
  const merged = { ...defaults, ...supplied };
  const explicitDebug =
    typeof supplied.debug === "boolean" ? supplied.debug : undefined;
  const networkProfile =
    typeof merged.networkProfile === "string" && merged.networkProfile.trim()
      ? merged.networkProfile.trim()
      : defaults.networkProfile;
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
    typeof supplied.enterpriseTenantId === "string" && supplied.enterpriseTenantId.trim()
      ? supplied.enterpriseTenantId.trim().slice(0, 32)
      : enterpriseTenantKeyword === DEFAULT_ENTERPRISE_TENANT_KEYWORD
        ? DEFAULT_ENTERPRISE_TENANT_ID
        : "";
  const resolved = {
    backendURL: normalizeBackendURL(merged.backendURL, DEFAULT_BACKEND_URL, {
      allowRemote: allowRemoteBackend,
      requireHttpsForRemote: allowRemoteBackend,
    }),
    backendMode: backendMode(merged.backendMode, defaults.backendMode),
    remoteBackendURL,
    enterpriseBaseURL,
    enterpriseTenantKeyword,
    enterpriseTenantId,
    usageCacheMs: positiveNumber(merged.usageCacheMs, defaults.usageCacheMs, 10 * 60 * 1000),
    catalogCacheMs: positiveNumber(merged.catalogCacheMs, defaults.catalogCacheMs, 60 * 60 * 1000),
    networkProfile,
    requestTimeoutMs: positiveNumber(merged.requestTimeoutMs, defaults.requestTimeoutMs, 120000),
    allowRemoteBackend,
  };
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
