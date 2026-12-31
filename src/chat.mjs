import {
  DEFAULT_HANGYAN_BASE_URL,
  DEFAULT_HANGYAN_CHAT_PATH,
  DEFAULT_HANGYAN_MODELS_PATH,
  SESSION_ID_HEADER,
} from "./constants.mjs";
import {
  credentialFingerprint,
  credentialsFromAuth,
  isCompleteCredentials,
} from "./credentials.mjs";
import {
  AppError,
  AuthExpiredError,
  BackendUnavailableError,
  InputError,
  UpstreamChatError,
  isAbortError,
  sanitizeMessage,
} from "./errors.mjs";
import {
  cancelBody,
  extractErrorMessage,
  joinURL,
  jsonResponse,
  MAX_RESPONSE_BODY_BYTES,
  openAiErrorResponse,
  parseJsonSafe,
  readResponseText,
  sanitizeOutgoingHeaders,
  waitForPromise,
} from "./http.mjs";
import {
  adaptPlatformBlockResponse,
  adaptPlatformStreamResponse,
  buildHangyanPayload,
  buildPlatformChatPayload,
  deriveConversationId,
  readPlatformErrorResponse,
} from "./platform-chat.mjs";
import {
  fallbackCatalog,
  resolveModelRoute,
} from "./models.mjs";
import { invalidateUsageCache } from "./usage.mjs";

const MAX_INCOMING_BODY_BYTES = MAX_RESPONSE_BODY_BYTES;
const MAX_HANGYAN_TOKENS = 64;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const DEFAULT_HANGYAN_ORIGIN = new URL(DEFAULT_HANGYAN_BASE_URL).origin;

function normalizeRemoteUrl(value, fallback = DEFAULT_HANGYAN_BASE_URL) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return fallback;
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.origin !== DEFAULT_HANGYAN_ORIGIN
    ) {
      return fallback;
    }
    return url.href.replace(/\/+$/, "");
  } catch {
    return fallback;
  }
}

function normalizePath(value, fallback) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return fallback;
  if (
    !text.startsWith("/") ||
    text.startsWith("//") ||
    text.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(text)
  ) {
    return fallback;
  }
  try {
    const parsed = new URL(text, DEFAULT_HANGYAN_BASE_URL);
    if (parsed.origin !== DEFAULT_HANGYAN_ORIGIN) return fallback;
  } catch {
    return fallback;
  }
  return text;
}

function expiresAtSeconds(value, nowSec) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return nowSec + 300;
  return number > 1e12 ? number / 1000 : number;
}

async function readIncomingText(body, signal) {
  const abortReason = () => signal?.reason ?? new DOMException("Aborted", "AbortError");
  const checkAbort = () => {
    if (signal?.aborted) throw abortReason();
  };
  const checkSize = (size) => {
    if (size > MAX_INCOMING_BODY_BYTES) {
      throw new InputError("请求体过大，已中断。");
    }
  };
  checkAbort();
  if (body === undefined || body === null) return "";
  if (typeof body === "string") {
    checkSize(Buffer.byteLength(body, "utf8"));
    return body;
  }
  if (body instanceof Uint8Array) {
    checkSize(body.byteLength);
    return new TextDecoder().decode(body);
  }
  if (body instanceof ArrayBuffer) {
    checkSize(body.byteLength);
    return new TextDecoder().decode(new Uint8Array(body));
  }
  if (typeof body?.getReader === "function") {
    checkAbort();
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let totalBytes = 0;
    let completed = false;
    let readerCancelled = false;
    const cancelReader = (reason) => {
      if (readerCancelled) return;
      readerCancelled = true;
      try {
        void Promise.resolve(reader.cancel(reason)).catch(() => {});
      } catch {}
    };
    const onAbort = () => cancelReader(abortReason());
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (true) {
        checkAbort();
        const { done, value } = await waitForPromise(reader.read(), signal);
        if (done) {
          completed = true;
          break;
        }
        totalBytes += value.byteLength;
        if (totalBytes > MAX_INCOMING_BODY_BYTES) {
          cancelReader();
          throw new InputError("请求体过大，已中断。");
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return text;
    } catch (error) {
      if (signal?.aborted) throw abortReason();
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (!completed) cancelReader();
      try {
        reader.releaseLock();
      } catch {}
    }
  }
  checkAbort();
  const text = String(body);
  checkSize(Buffer.byteLength(text, "utf8"));
  return text;
}

async function parseIncomingBody(body, signal) {
  const text = await readIncomingText(body, signal);
  if (!text.trim()) throw new InputError("请求体不能为空。");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InputError("请求体不是有效的 JSON。");
  }
  if (!isObject(parsed)) throw new InputError("请求体必须是 JSON 对象。");
  return parsed;
}

function parseIncomingRequest(input, init = {}) {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : typeof input?.url === "string"
          ? input.url
          : "";
  const url = new URL(rawUrl || "http://127.0.0.1/v1/chat/completions");
  const method = String(init?.method ?? input?.method ?? "POST").toUpperCase();
  const headers = new Headers(init?.headers ?? input?.headers ?? {});
  const body = init?.body !== undefined ? init.body : input?.body;
  const signal = init?.signal ?? input?.signal;
  return { url, method, headers, body, signal };
}

function formatHangyanError(rawMessage, status) {
  const raw = String(rawMessage ?? "").trim();
  const friendly = sanitizeMessage(raw, "个人套餐请求失败，请稍后重试。", 300);
  const hasChinese = /[\u4e00-\u9fff]/.test(raw);
  if (
    status === 401 ||
    /unauthorized|invalid[\s_-]*token|token[\s_-]*invalid|token[\s_-]*expired/i.test(raw)
  ) {
    return new UpstreamChatError(
      "厦小智个人套餐登录凭证已失效，请在厦小智客户端重新登录个人套餐后重试。",
      {
        status: 401,
        code: "HANGYAN_UNAUTHORIZED",
        type: "authentication_error",
        signIn: "kept",
      },
    );
  }
  if (/算力豆.*用完|余额不足|quota[_\s-]?exceeded|quota[_\s-]?exhausted|请前往购买/i.test(raw)) {
    return new UpstreamChatError("厦小智个人套餐算力豆已用完，请前往购买或切换其他模型。", {
      status: 403,
      code: "quota_exceeded",
      type: "quota_exceeded",
      signIn: "kept",
    });
  }
  if (status === 403) {
    return new UpstreamChatError(
      hasChinese ? friendly : "个人套餐当前无权使用该模型。",
      {
        status: 403,
        code: "permission_error",
        type: "permission_error",
        signIn: "kept",
      },
    );
  }
  if (status === 429) {
    return new UpstreamChatError(
      hasChinese ? friendly : "个人套餐请求过于频繁，请稍后重试。",
      {
        status: 429,
        code: "rate_limit_exceeded",
        type: "rate_limit_error",
        signIn: "kept",
      },
    );
  }
  if (status === 400 || status === 422) {
    return new UpstreamChatError(friendly, {
      status: 400,
      code: "invalid_request",
      type: "invalid_request_error",
      signIn: "kept",
    });
  }
  return new UpstreamChatError("个人套餐上游服务暂时不可用，请稍后重试。", {
    status: 502,
    code: "HANGYAN_UPSTREAM_ERROR",
    type: "upstream_error",
    signIn: "kept",
  });
}

export function createChatRuntime({ backend, state, log = () => {} }) {
  if (!(state.hangyanTokens instanceof Map)) state.hangyanTokens = new Map();

  function cachePrefix(credentials) {
    const owner = credentials.uid || credentials.ownerUserId || "anon";
    return `${owner}|${credentialFingerprint(credentials)}|${backend.baseURL}`;
  }

  function invalidateUsage(credentials) {
    invalidateUsageCache(state, credentials);
  }

  function catalogKey(credentials) {
    const account = credentials.uid || credentials.accountId || "account";
    return `${account}|${credentialFingerprint(credentials)}|${backend.baseURL}`;
  }

  function currentCatalog(credentials) {
    if (!credentials || !isCompleteCredentials(credentials)) return fallbackCatalog();
    if (state.catalog?.key !== catalogKey(credentials)) return fallbackCatalog();
    if (!Array.isArray(state.catalog.models) || !state.catalog.models.length) {
      return fallbackCatalog();
    }
    return state.catalog.models;
  }

  function pruneHangyanTokens(state, { keepKey = "" } = {}) {
    const tokens = state.hangyanTokens;
    const minExpiresAtSec = Date.now() / 1000;
    for (const [key, entry] of [...tokens.entries()]) {
      if (key !== keepKey && !(Number(entry?.expiresAtSec) > minExpiresAtSec)) {
        tokens.delete(key);
      }
    }
    while (tokens.size > MAX_HANGYAN_TOKENS) {
      let candidate = null;
      for (const key of tokens.keys()) {
        if (key !== keepKey) {
          candidate = key;
          break;
        }
      }
      if (candidate === null) break;
      tokens.delete(candidate);
    }
  }

  async function getHangyanAccess(
    credentials,
    { forceRefresh = false, failedToken = "", signal } = {},
  ) {
    const key = cachePrefix(credentials);
    pruneHangyanTokens(state, { keepKey: key });
    const cached = state.hangyanTokens.get(key);
    const nowSec = Date.now() / 1000;
    if (!forceRefresh && cached?.accessToken && cached.expiresAtSec > nowSec + 60) {
      return cached;
    }
    if (
      forceRefresh &&
      failedToken &&
      cached?.accessToken &&
      cached.accessToken !== failedToken &&
      cached.expiresAtSec > nowSec + 60
    ) {
      return cached;
    }
    if (!(state.hangyanTokenInFlight instanceof Map)) {
      state.hangyanTokenInFlight = new Map();
    }
    const inFlight = state.hangyanTokenInFlight;
    const existing = inFlight.get(key);
    if (existing) return waitForPromise(existing, signal);
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }

    let task;
    task = (async () => {
      pruneHangyanTokens(state);
      const current = state.hangyanTokens.get(key);
      const currentNow = Date.now() / 1000;
      if (!forceRefresh && current?.accessToken && current.expiresAtSec > currentNow + 60) {
        return current;
      }
      if (
        forceRefresh &&
        failedToken &&
        current?.accessToken &&
        current.accessToken !== failedToken &&
        current.expiresAtSec > currentNow + 60
      ) {
        return current;
      }
      if (forceRefresh) {
        try {
          await backend.refreshHangyanToken(credentials);
        } catch (error) {
          if (error instanceof AuthExpiredError) throw error;
        }
      }
      const data = await backend.getHangyanToken(credentials);
      if (!isObject(data) || typeof data.accessToken !== "string" || !data.accessToken) {
        const status = String(data?.status ?? "").trim().toLowerCase();
        if (/tokeninvalid|refreshexpired|notloggedin|unauthorized|invalid/.test(status)) {
          throw new UpstreamChatError(
            "厦小智个人套餐登录凭证已失效，请在厦小智客户端重新登录个人套餐后重试。",
            {
              status: 401,
              code: "HANGYAN_AUTH_ERROR",
              type: "authentication_error",
              signIn: "kept",
            },
          );
        }
        if (/noteligible|hidden|notconfigured|disabled/.test(status)) {
          throw new UpstreamChatError("当前账号未开通或未启用厦小智个人套餐。", {
            status: 403,
            code: "HANGYAN_NOT_ELIGIBLE",
            type: "permission_error",
            signIn: "kept",
          });
        }
        throw new UpstreamChatError("无法获取个人套餐访问令牌，请稍后重试。", {
          status: 502,
          code: "HANGYAN_TOKEN_ERROR",
          type: "upstream_error",
          signIn: "kept",
        });
      }
      const entry = {
        accessToken: data.accessToken,
        expiresAtSec: expiresAtSeconds(data.accessTokenExpiresAt, currentNow),
        baseUrl: normalizeRemoteUrl(data.baseUrl, DEFAULT_HANGYAN_BASE_URL),
        chatPath: normalizePath(data.chatPath, DEFAULT_HANGYAN_CHAT_PATH),
        modelsPath: normalizePath(data.modelsPath, DEFAULT_HANGYAN_MODELS_PATH),
      };
      state.hangyanTokens.delete(key);
      state.hangyanTokens.set(key, entry);
      pruneHangyanTokens(state, { keepKey: key });
      return entry;
    })().finally(() => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    });
    inFlight.set(key, task);
    task.catch(() => {});
    return waitForPromise(task, signal);
  }

  async function hangyanErrorFromResponse(response, { signal } = {}) {
    const text = await readResponseText(response, { signal });
    const payload = parseJsonSafe(text);
    const raw =
      payload !== null
        ? extractErrorMessage(payload, text || `HTTP ${response.status}`)
        : text || `HTTP ${response.status}`;
    return formatHangyanError(raw, response.status);
  }

  async function handleHangyanChat({ credentials, body, route, stream, signal }) {
    const upstreamBody = buildHangyanPayload(body, route);
    let access = await getHangyanAccess(credentials, { signal });
    let url = joinURL(access.baseUrl, access.chatPath);
    let response = await backend.chatHangyan({
      url,
      token: access.accessToken,
      body: upstreamBody,
      stream,
      signal,
    });
    if (response.ok) invalidateUsage(credentials);
    if (response.status === 401) {
      await cancelBody(response);
      access = await getHangyanAccess(credentials, {
        forceRefresh: true,
        failedToken: access.accessToken,
        signal,
      });
      url = joinURL(access.baseUrl, access.chatPath);
      response = await backend.chatHangyan({
        url,
        token: access.accessToken,
        body: upstreamBody,
        stream,
        signal,
      });
      if (response.ok) invalidateUsage(credentials);
    }
    if (!response.ok) throw await hangyanErrorFromResponse(response, { signal });
    const headers = sanitizeOutgoingHeaders(response.headers);
    headers.set("x-magpie-sign-in", "kept");
    if (!headers.has("content-type")) {
      headers.set("content-type", stream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8");
    }
    if (stream) {
      headers.set("cache-control", "no-cache, no-transform");
      return new Response(response.body, { status: response.status, headers });
    }
    const text = await readResponseText(response, { signal });
    const responseBody = [204, 205].includes(response.status) ? null : text;
    return new Response(responseBody, { status: response.status, headers });
  }

  async function handlePlatformChat({
    credentials,
    body,
    route,
    stream,
    requestHeaders,
    signal,
  }) {
    const sessionHash = String(requestHeaders.get(SESSION_ID_HEADER) ?? "").trim();
    const conversationId = deriveConversationId({
      sessionHash,
      requestHeaders,
      messages: body.messages,
      accountId: credentials.uid || credentials.accountId || "",
    });
    const payload = buildPlatformChatPayload({
      model: route.id,
      messages: body.messages,
      conversationId,
      stream,
    });
    const response = stream
      ? await backend.chatPlatformCloudStream(credentials, payload, { signal })
      : await backend.chatPlatformCloudBlock(credentials, payload, { signal });
    if (response.ok) invalidateUsage(credentials);
    if (response.status === 401) {
      await cancelBody(response);
      throw new AuthExpiredError();
    }
    if (!response.ok) throw await readPlatformErrorResponse(response, { signal });
    if (stream) {
      return adaptPlatformStreamResponse(response, {
        requestedModel: route.id,
        signal,
      });
    }
    return adaptPlatformBlockResponse(response, {
      requestedModel: route.id,
      signal,
    });
  }

  function modelsResponse(credentials) {
    const catalog = currentCatalog(credentials);
    return jsonResponse(
      200,
      {
        object: "list",
        data: catalog.map((model) => ({
          id: model.id,
          object: "model",
          created: 0,
          owned_by: "xiaxiaozhi",
        })),
      },
      { "x-magpie-sign-in": "kept" },
    );
  }

  async function handleFetch(input, init, context = {}) {
    const request = parseIncomingRequest(input, init);
    const credentials =
      context.credentials || credentialsFromAuth(context.auth);
    if (request.method === "GET" && request.url.pathname.endsWith("/models")) {
      return modelsResponse(credentials);
    }
    if (
      request.method !== "POST" ||
      !request.url.pathname.endsWith("/chat/completions")
    ) {
      return openAiErrorResponse(new InputError("不支持的接口路径。"));
    }
    if (!credentials || !isCompleteCredentials(credentials)) {
      return openAiErrorResponse(new AuthExpiredError());
    }
    let body;
    try {
      body = await parseIncomingBody(request.body, request.signal);
    } catch (error) {
      if (request.signal?.aborted || isAbortError(error)) throw error;
      return openAiErrorResponse(error);
    }
    const rawModel = typeof body.model === "string" ? body.model.trim() : "";
    if (!rawModel) {
      return openAiErrorResponse(new InputError("请求缺少 model 字段。"));
    }
    const stream = body.stream === true;
    try {
      await backend.ensureRunning({ signal: request.signal });
      const catalog = currentCatalog(credentials);
      const route = resolveModelRoute(rawModel, catalog);
      if (route.kind === "hangyan") {
        return await handleHangyanChat({
          credentials,
          body,
          route,
          stream,
          signal: request.signal,
        });
      }
      return await handlePlatformChat({
        credentials,
        body,
        route,
        stream,
        requestHeaders: request.headers,
        signal: request.signal,
      });
    } catch (error) {
      if (request.signal?.aborted || isAbortError(error)) throw error;
      if (error instanceof BackendUnavailableError) {
        backend.markDown();
        return openAiErrorResponse(error);
      }
      if (error instanceof AppError) {
        return openAiErrorResponse(error);
      }
      log(
        "warn",
        `chat request failed: ${sanitizeMessage(error?.message, "unknown error", 200)}`,
      );
      return openAiErrorResponse(
        new UpstreamChatError("厦小智模型请求失败，请稍后重试。", {
          status: 502,
          code: "CHAT_REQUEST_FAILED",
          type: "server_error",
          signIn: "kept",
        }),
      );
    }
  }

  return {
    handleFetch,
    invalidateUsage,
    getHangyanAccess,
    formatHangyanError,
  };
}

export function createLoaderOptions({ backend, state, log, getAuth }) {
  const runtime = createChatRuntime({ backend, state, log });
  return {
    baseURL: `${backend.publicBaseURL || backend.baseURL}/v1`,
    apiKey: "xiaxiaozhi",
    headers: {},
    fetch: async (input, init) => {
      let currentAuth = null;
      if (typeof getAuth === "function") {
        try {
          currentAuth = await getAuth();
        } catch {
          currentAuth = null;
        }
      }
      const credentials = credentialsFromAuth(currentAuth);
      return runtime.handleFetch(input, init, {
        auth: currentAuth,
        credentials,
      });
    },
  };
}
