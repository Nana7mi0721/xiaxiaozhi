import { createHmac, randomBytes } from "node:crypto";
import { DEFAULT_NETWORK_PROFILE } from "./constants.mjs";
import { normalizeExpiryMs } from "./credentials.mjs";
import {
  AuthExpiredError,
  BackendUnavailableError,
  isAbortError,
} from "./errors.mjs";
import {
  cancelBody,
  isLoopbackHost,
  joinURL,
  normalizeFetchError,
  parseJsonResponse,
  setResponseTimeout,
  withTimeout,
} from "./http.mjs";

export function createNonce(now = Date.now()) {
  const suffix = randomBytes(4).toString("hex").toUpperCase();
  return `${now}:${suffix}`;
}

export function signMacRequest({ method, url, macKey, accessToken, now = Date.now() }) {
  const target = url instanceof URL ? url : new URL(url);
  const verb = String(method ?? "GET").toUpperCase();
  const nonce = createNonce(now);
  const signingText = `${nonce}\n${verb}\n${target.pathname}${target.search}\n${target.host}\n`;
  const mac = createHmac("sha256", String(macKey ?? ""))
    .update(signingText)
    .digest("base64");
  return {
    nonce,
    mac,
    authorization: `MAC id="${accessToken}",nonce="${nonce}",mac="${mac}"`,
  };
}

export function applyMacHeaders({
  auth,
  method,
  url,
  accept = "application/json",
  networkProfile = DEFAULT_NETWORK_PROFILE,
  headers = {},
  now = Date.now(),
  includeMacKey = true,
  includeRefreshToken,
}) {
  if (!auth?.accessToken || !auth?.macKey) {
    throw new AuthExpiredError();
  }
  const target = url instanceof URL ? url : new URL(url);
  const out = new Headers();
  out.set("accept", accept);
  const extra = headers instanceof Headers ? headers : new Headers(headers ?? {});
  extra.forEach((value, key) => out.set(key, value));
  const signed = signMacRequest({
    method,
    url: target,
    macKey: auth.macKey,
    accessToken: auth.accessToken,
    now,
  });
  const tenantId = String(auth.tenantId ?? auth.loginTenantId ?? "0").trim() || "0";
  out.set("request-url", target.href);
  out.set("x-client-type", "DESKTOP");
  out.set("x-source-system", "FXZ-DESKTOP");
  out.set("x-fxz-network-profile", networkProfile || DEFAULT_NETWORK_PROFILE);
  out.set("tenantid", tenantId);
  out.set("x-tenant-id", tenantId);
  out.set("x-fxz-auth-access-token", auth.accessToken);
  if (includeMacKey) out.set("x-fxz-auth-mac-key", auth.macKey);
  const sendRefreshToken =
    typeof includeRefreshToken === "boolean"
      ? includeRefreshToken
      : isLoopbackHost(target.hostname);
  if (sendRefreshToken && auth.refreshToken) {
    out.set("x-fxz-auth-refresh-token", auth.refreshToken);
  }
  const expiresMs =
    normalizeExpiryMs(auth.expiresAt) ??
    normalizeExpiryMs(auth.expiresMs ?? auth.expires);
  const expiresIso = expiresMs
    ? new Date(expiresMs).toISOString()
    : typeof auth.expiresAt === "string"
      ? auth.expiresAt.trim()
      : "";
  if (expiresIso) out.set("x-fxz-auth-expires-at", expiresIso);
  if (auth.authMode) out.set("x-fxz-auth-mode", String(auth.authMode));
  if (auth.phoneCipher) {
    out.set("x-fxz-auth-phone-cipher", String(auth.phoneCipher));
    out.set("login-no", String(auth.phoneCipher));
  }
  out.set("authorization", signed.authorization);
  return out;
}

export async function macRequest({
  fetchImpl = globalThis.fetch,
  baseURL,
  auth,
  path,
  method = "GET",
  body,
  query,
  headers = {},
  accept = "application/json",
  signal,
  timeoutMs,
  networkProfile = DEFAULT_NETWORK_PROFILE,
  includeMacKey = true,
  includeRefreshToken,
  deferTimeoutCleanup = false,
}) {
  if (!auth?.accessToken || !auth?.macKey) throw new AuthExpiredError();
  let url;
  try {
    url = new URL(joinURL(baseURL, path));
    if (query && typeof query === "object") {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }
  } catch {
    throw new BackendUnavailableError("厦小智服务地址无效，请检查插件选项 backendURL。");
  }
  const baseHeaders = new Headers(headers ?? {});
  let requestBody;
  if (body !== undefined && body !== null) {
    if (typeof body === "string" || body instanceof Uint8Array || body instanceof ArrayBuffer) {
      requestBody = body;
    } else {
      requestBody = JSON.stringify(body);
      if (!baseHeaders.has("content-type")) baseHeaders.set("content-type", "application/json");
    }
  }
  const requestHeaders = applyMacHeaders({
    auth,
    method,
    url,
    accept,
    networkProfile,
    headers: baseHeaders,
    includeMacKey,
    includeRefreshToken,
  });
  const timed = withTimeout(signal, timeoutMs);
  let response;
  try {
    response = await fetchImpl(url.href, {
      method,
      headers: requestHeaders,
      body: requestBody,
      signal: timed.signal,
      redirect: "error",
    });
  } catch (error) {
    timed.cleanup();
    if (isAbortError(error) || signal?.aborted) throw error;
    throw normalizeFetchError(error);
  }
  if (!deferTimeoutCleanup || !setResponseTimeout(response, timed)) {
    timed.cleanup();
  }
  return response;
}

export async function macJson({
  fetchImpl = globalThis.fetch,
  baseURL,
  auth,
  path,
  method = "GET",
  body,
  query,
  headers,
  accept = "application/json",
  signal,
  timeoutMs = 20000,
  networkProfile = DEFAULT_NETWORK_PROFILE,
  includeMacKey = true,
  includeRefreshToken,
}) {
  const response = await macRequest({
    fetchImpl,
    baseURL,
    auth,
    path,
    method,
    body,
    query,
    headers,
    accept,
    signal,
    timeoutMs,
    networkProfile,
    includeMacKey,
    includeRefreshToken,
    deferTimeoutCleanup: true,
  });
  if (response.status === 401 || response.headers.get("x-fxz-auth-failure")) {
    await cancelBody(response);
    throw new AuthExpiredError();
  }
  return parseJsonResponse(response, { authMode: true, signal });
}
