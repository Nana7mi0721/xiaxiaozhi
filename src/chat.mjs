import {
  DEFAULT_HANGYAN_BASE_URL,
  DEFAULT_HANGYAN_CHAT_PATH,
  DEFAULT_HANGYAN_MODELS_PATH,
  SESSION_ID_HEADER,
} from "./constants.mjs";
import {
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
  openAiErrorResponse,
  parseJsonSafe,
  sanitizeOutgoingHeaders,
  waitForPromise,
} from "./http.mjs";
import {
  adaptLocalBlockResponse,
  adaptLocalStreamResponse,
  buildHangyanPayload,
  buildLocalChatPayload,
  deriveConversationId,
  readLocalErrorResponse,
} from "./local-chat.mjs";
import {
  createKeyState,
  ensureLocalKey,
} from "./local-key.mjs";
import {
  fallbackCatalog,
  resolveModelRoute,
} from "./models.mjs";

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

async function readIncomingText(body) {
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  if (typeof body?.getReader === "function") {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return text;
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
  }
  return String(body);
}

async function parseIncomingBody(body) {
  const text = await readIncomingText(body);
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

export function createChatRuntime({ backend, options, state, log = () => {} }) {
  if (!(state.hangyanTokens instanceof Map)) state.hangyanTokens = new Map();
  if (!(state.localKeys instanceof Map)) state.localKeys = new Map();

  function cachePrefix(credentials) {
    return `${credentials.uid || credentials.accountId || "account"}|${backend.baseURL}`;
  }

  function invalidateUsage(credentials) {
    if (!(state.usageCache instanceof Map)) return;
    const owner = `${credentials.accountId || credentials.uid || "account"}|`;
    for (const key of [...state.usageCache.keys()]) {
      if (String(key).startsWith(owner)) state.usageCache.delete(key);
    }
  }

  async function getHangyanAccess(
    credentials,
    { forceRefresh = false, failedToken = "", signal } = {},
  ) {
    const key = cachePrefix(credentials);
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
      state.hangyanTokens.set(key, entry);
      return entry;
    })().finally(() => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    });
    inFlight.set(key, task);
    task.catch(() => {});
    return waitForPromise(task, signal);
  }

  async function hangyanErrorFromResponse(response) {
    let text = "";
    try {
      text = await response.text();
    } catch {}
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
    }
    if (!response.ok) throw await hangyanErrorFromResponse(response);
    const headers = sanitizeOutgoingHeaders(response.headers);
    headers.set("x-magpie-sign-in", "kept");
    if (!headers.has("content-type")) {
      headers.set("content-type", stream ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8");
    }
    if (stream) headers.set("cache-control", "no-cache, no-transform");
    return new Response(response.body, { status: response.status, headers });
  }

  async function handlePlatformChat({
    credentials,
    auth,
    body,
    route,
    stream,
    requestHeaders,
    signal,
    keyState,
  }) {
    const sessionHash = String(requestHeaders.get(SESSION_ID_HEADER) ?? "").trim();
    const conversationId = deriveConversationId({
      sessionHash,
      requestHeaders,
      messages: body.messages,
      accountId: credentials.uid || credentials.accountId || "",
    });
    const payload = buildLocalChatPayload({
      model: route.id,
      messages: body.messages,
      conversationId,
      stream,
    });
    if (backend.mode === "remote") {
      const response = stream
        ? await backend.chatPlatformCloudStream(credentials, payload, { signal })
        : await backend.chatPlatformCloudBlock(credentials, payload, { signal });
      if (response.status === 401) {
        await cancelBody(response);
        throw new AuthExpiredError();
      }
      if (!response.ok) throw await readLocalErrorResponse(response);
      if (stream) {
        return adaptLocalStreamResponse(response, {
          requestedModel: route.id,
          signal,
        });
      }
      return adaptLocalBlockResponse(response, { requestedModel: route.id });
    }
    const activeKeyState =
      keyState || createKeyState(auth, credentials, state, backend);
    const requestWithKey = async (localKey) =>
      stream
        ? backend.chatLocalStream(localKey, payload, { signal })
        : backend.chatLocalBlock(localKey, payload, { signal });
    let localKey = await ensureLocalKey(
      backend,
      credentials,
      auth,
      activeKeyState,
      options,
      state,
      { signal },
    );
    let response = await requestWithKey(localKey);
    if (response.status === 401) {
      await cancelBody(response);
      localKey = await ensureLocalKey(
        backend,
        credentials,
        auth,
        activeKeyState,
        options,
        state,
        { forceNew: true, failedKey: localKey, signal },
      );
      response = await requestWithKey(localKey);
      if (response.status === 401) throw await readLocalErrorResponse(response);
    }
    if (!response.ok) throw await readLocalErrorResponse(response);
    if (stream) {
      return adaptLocalStreamResponse(response, {
        requestedModel: route.id,
        signal,
      });
    }
    return adaptLocalBlockResponse(response, { requestedModel: route.id });
  }

  function modelsResponse() {
    const catalog =
      Array.isArray(state.catalog?.models) && state.catalog.models.length
        ? state.catalog.models
        : fallbackCatalog();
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
      return modelsResponse();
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
      body = await parseIncomingBody(request.body);
    } catch (error) {
      return openAiErrorResponse(error);
    }
    const rawModel = typeof body.model === "string" ? body.model.trim() : "";
    if (!rawModel) {
      return openAiErrorResponse(new InputError("请求缺少 model 字段。"));
    }
    const catalog =
      Array.isArray(state.catalog?.models) && state.catalog.models.length
        ? state.catalog.models
        : fallbackCatalog();
    const route = resolveModelRoute(rawModel, catalog);
    const stream = body.stream === true;
    invalidateUsage(credentials);
    try {
      await backend.ensureRunning({ signal: request.signal });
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
        auth: context.auth,
        body,
        route,
        stream,
        requestHeaders: request.headers,
        signal: request.signal,
        keyState: context.keyState,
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

export function createLoaderOptions({ backend, options, state, log, auth, getAuth }) {
  const initialCredentials = credentialsFromAuth(auth);
  const keyState = initialCredentials
    ? createKeyState(auth, initialCredentials, state, backend)
    : { key: "", id: "", fingerprint: "" };
  const runtime = createChatRuntime({ backend, options, state, log });
  return {
    baseURL: `${backend.publicBaseURL || backend.baseURL}/v1`,
    apiKey: keyState.key || "xiaxiaozhi-local",
    headers: {},
    fetch: async (input, init) => {
      let currentAuth = auth;
      if (typeof getAuth === "function") {
        try {
          currentAuth = await getAuth();
        } catch {
          currentAuth = null;
        }
      }
      const credentials = credentialsFromAuth(currentAuth);
      const currentKeyState = credentials
        ? createKeyState(currentAuth, credentials, state, backend)
        : { key: "", id: "", fingerprint: "" };
      return runtime.handleFetch(input, init, {
        auth: currentAuth,
        credentials,
        keyState: currentKeyState,
      });
    },
  };
}
