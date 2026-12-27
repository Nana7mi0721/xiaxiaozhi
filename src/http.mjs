import {
  AUTH_FAILURE_CODES,
  DEFAULT_BACKEND_URL,
  SUCCESS_CODES,
} from "./constants.mjs";
import {
  ApiError,
  AppError,
  AuthExpiredError,
  BackendUnavailableError,
  isAbortError,
  isAuthFailureCode,
} from "./errors.mjs";

export function isLoopbackHost(hostname) {
  const host = String(hostname ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || host === "::1") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(host);
}

export function normalizeBackendURL(
  value,
  fallback = DEFAULT_BACKEND_URL,
  { allowRemote = false, requireHttpsForRemote = false } = {},
) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return fallback;
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      return fallback;
    }
    const remote = !isLoopbackHost(url.hostname);
    if (!allowRemote && remote) return fallback;
    if (allowRemote && remote && requireHttpsForRemote && url.protocol !== "https:") {
      return fallback;
    }
    return url.href.replace(/\/+$/, "");
  } catch {
    return fallback;
  }
}

export function joinURL(base, path) {
  const root = String(base ?? "").replace(/\/+$/, "");
  const tail = String(path ?? "");
  return `${root}${tail.startsWith("/") ? "" : "/"}${tail}`;
}

export function waitForPromise(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException("Aborted", "AbortError"),
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = () =>
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function withTimeout(signal, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { signal, cleanup() {} };
  }
  const controller = new AbortController();
  let timer = null;
  const onAbort = () => {
    controller.abort(signal?.reason ?? new DOMException("Aborted", "AbortError"));
  };
  if (signal?.aborted) {
    onAbort();
  } else if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  if (!controller.signal.aborted) {
    timer = setTimeout(() => {
      controller.abort(new DOMException("Request timed out", "TimeoutError"));
    }, timeoutMs);
  }
  return {
    signal: controller.signal,
    cleanup() {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    },
  };
}

export function parseJsonSafe(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function extractErrorMessage(payload, fallback = "请求失败，请稍后重试") {
  if (typeof payload === "string" && payload.trim()) return payload.trim();
  if (!payload || typeof payload !== "object") return fallback;
  const error = payload.error;
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error && typeof error === "object") {
    for (const key of ["message", "msg", "detail", "code", "type"]) {
      if (typeof error[key] === "string" && error[key].trim()) return error[key].trim();
    }
  }
  for (const key of ["message", "msg", "errorMessage", "detail", "error_description"]) {
    if (typeof payload[key] === "string" && payload[key].trim()) return payload[key].trim();
  }
  if (payload.data && typeof payload.data === "object") {
    return extractErrorMessage(payload.data, fallback);
  }
  return fallback;
}

export function responseIsAuthFailure(response, payload) {
  if (response?.status === 401) return true;
  if (response?.headers?.get?.("x-fxz-auth-failure")) return true;
  if (isAuthFailureCode(payload?.code)) return true;
  if (isAuthFailureCode(payload?.error?.code)) return true;
  return false;
}

export function unwrapEnvelope(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  if (!("code" in payload)) return payload;
  const code = String(payload.code ?? "").trim();
  const upper = code.toUpperCase();
  if ("data" in payload) {
    if (SUCCESS_CODES.has(upper)) return payload.data;
    if (AUTH_FAILURE_CODES.has(upper)) throw new AuthExpiredError();
    throw new ApiError({
      status: 502,
      code: upper || "API_ERROR",
      message: extractErrorMessage(payload, "厦小智本地服务返回错误"),
      type: "api_error",
      raw: payload,
    });
  }
  if (!SUCCESS_CODES.has(upper)) {
    if (AUTH_FAILURE_CODES.has(upper)) throw new AuthExpiredError();
    throw new ApiError({
      status: 502,
      code: upper || "API_ERROR",
      message: extractErrorMessage(payload, "厦小智本地服务返回错误"),
      type: "api_error",
      raw: payload,
    });
  }
  return payload;
}

export async function cancelBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {}
}

export async function parseJsonResponse(response, { authMode = false } = {}) {
  if (authMode && responseIsAuthFailure(response, null)) {
    await cancelBody(response);
    throw new AuthExpiredError();
  }
  if (response.status === 204) return null;
  const text = await response.text();
  const payload = parseJsonSafe(text);
  if (authMode && responseIsAuthFailure(response, payload)) {
    throw new AuthExpiredError();
  }
  if (!response.ok) {
    const code =
      payload?.code ??
      payload?.error?.code ??
      payload?.error?.type ??
      `HTTP_${response.status}`;
    const message = extractErrorMessage(
      payload ?? text,
      `厦小智本地服务请求失败（HTTP ${response.status}）`,
    );
    if (AUTH_FAILURE_CODES.has(String(code).trim().toUpperCase())) {
      throw new AuthExpiredError();
    }
    throw new ApiError({
      status: response.status,
      code: String(code),
      message,
      type:
        response.status === 403
          ? "permission_error"
          : response.status === 429
            ? "rate_limit_error"
            : "api_error",
      raw: payload,
    });
  }
  if (!text.trim()) return null;
  if (payload === null) {
    throw new ApiError({
      status: 502,
      code: "INVALID_RESPONSE",
      message: "厦小智本地服务返回了无法解析的数据，请稍后重试。",
    });
  }
  return unwrapEnvelope(payload);
}

export function jsonResponse(status, payload, headers = {}) {
  const out = new Headers(headers);
  if (!out.has("content-type")) out.set("content-type", "application/json; charset=utf-8");
  out.set("cache-control", "no-store");
  return new Response(JSON.stringify(payload), { status, headers: out });
}

export function openAiErrorResponse(error, { defaultSignIn = "kept" } = {}) {
  const status =
    error instanceof AppError
      ? error.status
      : error?.status && Number.isInteger(error.status)
        ? error.status
        : 502;
  const type =
    error?.type ??
    (status === 401
      ? "authentication_error"
      : status === 429
        ? "rate_limit_error"
        : status === 400
          ? "invalid_request_error"
          : "server_error");
  const code = error?.code ?? `HTTP_${status}`;
  const message =
    error?.userMessage ??
    (typeof error?.message === "string" && error.message.trim()
      ? error.message.trim()
      : "请求失败，请稍后重试。");
  const signIn = error?.signIn ?? defaultSignIn;
  const headers = {};
  if (signIn) headers["x-magpie-sign-in"] = signIn;
  return jsonResponse(
    status,
    {
      error: {
        message,
        type,
        param: null,
        code: String(code),
      },
    },
    headers,
  );
}

export function normalizeFetchError(error) {
  if (error instanceof AppError || isAbortError(error)) return error;
  if (error?.name === "TimeoutError") {
    return new BackendUnavailableError("请求超时，请稍后重试。");
  }
  const message = String(error?.message ?? "");
  if (
    error?.code === "ECONNREFUSED" ||
    error?.code === "ENOTFOUND" ||
    error?.code === "EAI_AGAIN" ||
    /fetch failed|failed to fetch|connection refused|connect ECONNREFUSED|network error/i.test(
      message,
    )
  ) {
    return new BackendUnavailableError();
  }
  return error;
}

export function sanitizeOutgoingHeaders(headers) {
  const out = new Headers();
  const blocked = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-encoding",
    "content-length",
  ]);
  const source = headers instanceof Headers ? headers : new Headers(headers ?? {});
  source.forEach((value, key) => {
    if (!blocked.has(key.toLowerCase())) out.set(key, value);
  });
  return out;
}
