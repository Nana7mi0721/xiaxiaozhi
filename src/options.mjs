import {
  DEFAULT_BACKEND_URL,
  DEFAULT_DESKTOP_PATH,
  DEFAULT_LOCAL_KEY_NAME,
  DEFAULT_NETWORK_PROFILE,
  PROVIDER,
} from "./constants.mjs";
import { normalizeBackendURL } from "./http.mjs";

function positiveNumber(value, fallback, max = 24 * 60 * 60 * 1000) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.min(Math.round(number), max);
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
    desktopPath:
      process.env.FXZ_DESKTOP_PATH ||
      process.env.XIAXIAOZHI_HOME ||
      DEFAULT_DESKTOP_PATH,
    autoStartBackend: true,
    usageCacheMs: 20000,
    catalogCacheMs: 300000,
    networkProfile: DEFAULT_NETWORK_PROFILE,
    localApiKeyName: DEFAULT_LOCAL_KEY_NAME,
    requestTimeoutMs: 20000,
    debug: false,
  };
  const merged = { ...defaults, ...supplied };
  const explicitAutoStart =
    typeof supplied.autoStartBackend === "boolean"
      ? supplied.autoStartBackend
      : undefined;
  const explicitDebug =
    typeof supplied.debug === "boolean" ? supplied.debug : undefined;
  const dynamicAutoStart =
    explicitAutoStart === undefined ? dynamicOption(input, "auto_start") : undefined;
  const dynamicDebug =
    explicitDebug === undefined ? dynamicOption(input, "debug") : undefined;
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
  return {
    backendURL: normalizeBackendURL(merged.backendURL, DEFAULT_BACKEND_URL),
    desktopPath,
    autoStartBackend:
      explicitAutoStart !== undefined
        ? explicitAutoStart
        : typeof dynamicAutoStart === "boolean"
          ? dynamicAutoStart
          : true,
    usageCacheMs: positiveNumber(merged.usageCacheMs, defaults.usageCacheMs, 10 * 60 * 1000),
    catalogCacheMs: positiveNumber(merged.catalogCacheMs, defaults.catalogCacheMs, 60 * 60 * 1000),
    networkProfile,
    localApiKeyName,
    requestTimeoutMs: positiveNumber(merged.requestTimeoutMs, defaults.requestTimeoutMs, 120000),
    debug:
      explicitDebug !== undefined
        ? explicitDebug
        : typeof dynamicDebug === "boolean"
          ? dynamicDebug
          : false,
  };
}
