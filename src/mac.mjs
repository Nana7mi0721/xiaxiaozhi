import { createHmac, randomBytes } from "node:crypto";
import { DEFAULT_NETWORK_PROFILE } from "./constants.mjs";
import {
  ApiError,
  AuthExpiredError,
  BackendUnavailableError,
  isAbortError,
} from "./errors.mjs";
import {
  joinURL,
  normalizeFetchError,
  parseJsonResponse,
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
  out.set("x-fxz-auth-mac-key", auth.macKey);
  if (auth.refreshToken) out.set("x-fxz-auth-refresh-token", auth.refreshToken);
  const expiresAt =
    auth.expiresAt ||
    (Number.isFinite(Number(auth.expires)) && Number(auth.expires) > 0
      ? new Date(Number(auth.expires)).toISOString()
      : "");
  if (expiresAt) out.set("x-fxz-auth-expires-at", String(expiresAt));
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
    throw new BackendUnavailableError("厦小智本地服务地址无效，请检查插件选项 backendURL。");
  }
  let requestBody;
  if (body !== undefined && body !== null) {
    if (typeof body === "string" || body instanceof Uint8Array || body instanceof ArrayBuffer) {
      requestBody = body;
    } else {
      requestBody = JSON.stringify(body);
      if (!headers || !(headers instanceof Headers ? headers.has("content-type") : "content-type" in headers)) {
        headers = { ...(headers ?? {}), "content-type": "application/json" };
      }
    }
  }
  const requestHeaders = applyMacHeaders({
    auth,
    method,
    url,
    accept,
    networkProfile,
    headers,
  });
  const timed = withTimeout(signal, timeoutMs);
  try {
    return await fetchImpl(url.href, {
      method,
      headers: requestHeaders,
      body: requestBody,
      signal: timed.signal,
    });
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) throw error;
    throw normalizeFetchError(error);
  } finally {
    timed.cleanup();
  }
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
  });
  if (response.status === 401 || response.headers.get("x-fxz-auth-failure")) {
    try {
      await response.body?.cancel?.();
    } catch {}
    throw new AuthExpiredError();
  }
  try {
    return await parseJsonResponse(response, { authMode: true });
  } catch (error) {
    if (error instanceof AuthExpiredError) throw error;
    if (error instanceof ApiError) throw error;
    throw error;
  }
}
