import { randomUUID } from "node:crypto";
import {
  ApiError,
  AuthExpiredError,
  BackendUnavailableError,
  UpstreamChatError,
  isAbortError,
} from "./errors.mjs";
import {
  DEFAULT_REMOTE_BACKEND_URL,
  ENTERPRISE_API_PREFIX,
} from "./constants.mjs";
import {
  cancelBody,
  extractErrorMessage,
  joinURL,
  normalizeFetchError,
  parseJsonResponse,
  parseJsonSafe,
  readResponseText,
  setResponseTimeout,
  waitForPromise,
  withTimeout,
} from "./http.mjs";
import { macJson as macJsonBase, macRequest as macRequestBase } from "./mac.mjs";
import { encryptPhoneForCheck, encryptPhoneForSms, validatePhone } from "./rsa.mjs";

const PATHS = {
  health: "/api/desktop/health",
  lastLogin: "/api/desktop/auth/last-login",
  currentUser: "/api/proxy/assistant/auth/current",
  campusConfig: "/api/desktop/campus-edition-config",
  smsSend: "/api/proxy/assistant/auth/sms/send",
  smsCheck: "/api/proxy/assistant/auth/login/check",
  smsLogin: "/api/proxy/assistant/auth/login",
  models: "/api/desktop/models/options",
  hangyanToken: "/api/desktop/hangyan/token",
  hangyanRefresh: "/api/desktop/hangyan/token/refresh",
  hangyanBalance: "/api/desktop/hangyan/balance",
  activityConfig: "/api/proxy/fee-meter/assistant/activity/power/config",
  activityEligibility: "/api/proxy/fee-meter/assistant/activity/power/eligibility",
  activitySummary: "/api/proxy/fee-meter/assistant/activity/power/account/summary",
  activityReceive: "/api/proxy/fee-meter/assistant/activity/power/gifts/receive",
  tokenAccount: "/api/proxy/fee-meter/api/token-accounts/getAccountInfo",
};

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function looksLikeLogin(raw) {
  if (!isObject(raw)) return false;
  return Boolean(raw.accessToken || raw.access_token || raw.macKey || raw.mac_key);
}

export function createBackendClient({
  options,
  fetchImpl = (...args) => globalThis.fetch(...args),
  log = () => {},
}) {
  const localBaseURL = options.backendURL;
  const remoteBaseURL = options.remoteBackendURL || DEFAULT_REMOTE_BACKEND_URL;
  const backendMode = ["auto", "local", "remote"].includes(options.backendMode)
    ? options.backendMode
    : "auto";
  const installId = randomUUID();
  let baseURL = backendMode === "remote" ? remoteBaseURL : localBaseURL;
  let activeMode = backendMode === "remote" ? "remote" : "local";
  const requestTimeoutMs = options.requestTimeoutMs;
  let ready = false;
  let ensurePromise = null;
  let ensureController = null;
  let ensureWaiters = 0;

  function debugLog(message, detail = {}) {
    if (!options.debug) return;
    const safe = {};
    for (const key of ["method", "path", "status", "attempt"]) {
      if (detail[key] !== undefined) safe[key] = detail[key];
    }
    log("debug", `${message}${Object.keys(safe).length ? ` ${JSON.stringify(safe)}` : ""}`);
  }

  function withInstallHeaders(headers) {
    const out = new Headers(headers ?? {});
    out.set("x-install-id", installId);
    return out;
  }

  function macJson(args) {
    return macJsonBase({ ...args, headers: withInstallHeaders(args?.headers) });
  }

  function macRequest(args) {
    return macRequestBase({ ...args, headers: withInstallHeaders(args?.headers) });
  }

  function urlFor(apiPath) {
    try {
      return new URL(joinURL(baseURL, apiPath));
    } catch {
      throw new BackendUnavailableError("厦小智服务地址无效，请检查插件选项 backendURL。");
    }
  }

  async function plainRequest(
    apiPath,
    {
      method = "GET",
      body,
      headers = {},
      signal,
      timeoutMs = requestTimeoutMs,
      accept = "application/json",
      targetBaseURL = "",
      deferTimeoutCleanup = false,
    } = {},
  ) {
    let url;
    try {
      url = targetBaseURL
        ? new URL(joinURL(targetBaseURL, apiPath))
        : urlFor(apiPath);
    } catch {
      throw new BackendUnavailableError(
        "厦小智服务地址无效，请检查插件选项 backendURL / remoteBackendURL。",
      );
    }
    let requestBody;
    const requestHeaders = new Headers(headers);
    requestHeaders.set("accept", accept);
    requestHeaders.set("request-url", url.href);
    requestHeaders.set("x-client-type", "DESKTOP");
    requestHeaders.set("x-source-system", "FXZ-DESKTOP");
    requestHeaders.set(
      "x-fxz-network-profile",
      options.networkProfile || "school",
    );
    requestHeaders.set("x-install-id", installId);
    if (body !== undefined && body !== null) {
      requestBody = typeof body === "string" ? body : JSON.stringify(body);
      if (!requestHeaders.has("content-type")) requestHeaders.set("content-type", "application/json");
    }
    const timed = withTimeout(signal, timeoutMs);
    debugLog("backend request", { method, path: apiPath });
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

  async function plainJson(apiPath, {
    method = "GET",
    body,
    headers,
    signal,
    timeoutMs = requestTimeoutMs,
    allowMissingData = false,
    targetBaseURL = "",
  } = {}) {
    const response = await plainRequest(apiPath, {
      method,
      body,
      headers,
      signal,
      timeoutMs,
      targetBaseURL,
      deferTimeoutCleanup: true,
    });
    if (allowMissingData && response.ok) {
      const text = await readResponseText(response, { signal });
      const payload = parseJsonSafe(text);
      if (payload && typeof payload === "object" && "code" in payload) {
        const code = String(payload.code ?? "").trim().toUpperCase();
        if (["0", "200", "1", "0000", "SUCCESS", "OK"].includes(code)) {
          return "data" in payload ? payload.data : {};
        }
        if (["401", "TOKEN_INVALID", "TOKEN_EXPIRED", "AUTH_EXPIRED", "SESSION_EXPIRED"].includes(code)) {
          throw new AuthExpiredError();
        }
        throw new ApiError({
          status: Number(code) >= 400 && Number(code) < 600 ? Number(code) : 400,
          code: code || "API_ERROR",
          message: extractErrorMessage(payload, "短信发送失败，请稍后重试。"),
          type: "api_error",
        });
      }
      return payload ?? {};
    }
    return parseJsonResponse(response, { authMode: false, signal });
  }

  async function checkHealthAt(targetBaseURL, signal, timeoutMs = 1500) {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    try {
      const response = await plainRequest(PATHS.health, {
        targetBaseURL,
        signal,
        timeoutMs,
        accept: "application/json",
        deferTimeoutCleanup: true,
      });
      if (!response.ok) {
        await cancelBody(response);
        return false;
      }
      const text = await readResponseText(response, { signal });
      const payload = parseJsonSafe(text);
      if (!payload || typeof payload !== "object") return false;
      const status = String(payload.status ?? "").toLowerCase();
      return !["error", "down", "unhealthy", "failed"].includes(status);
    } catch (error) {
      if (signal?.aborted) throw error;
      return false;
    }
  }

  async function checkHealth(signal) {
    return checkHealthAt(baseURL, signal);
  }

  async function useRemoteBackend(signal) {
    if (await checkHealthAt(remoteBaseURL, signal, 3000)) {
      baseURL = remoteBaseURL;
      activeMode = "remote";
      ready = true;
      return true;
    }
    return false;
  }

  async function ensureRunning({ signal } = {}) {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    if (ready) return true;
    if (!ensurePromise) {
      const controller = new AbortController();
      ensureController = controller;
      ensureWaiters = 0;
      const operation = (async () => {
        if (controller.signal.aborted) {
          throw controller.signal.reason ?? new DOMException("Aborted", "AbortError");
        }
        if (backendMode === "remote") {
          if (!(await useRemoteBackend(controller.signal))) {
            throw new BackendUnavailableError(
              "无法连接厦小智云端服务，请检查网络后重试。",
            );
          }
          return true;
        }
        baseURL = localBaseURL;
        activeMode = "local";
        if (await checkHealthAt(localBaseURL, controller.signal)) {
          if (controller.signal.aborted) {
            throw controller.signal.reason ?? new DOMException("Aborted", "AbortError");
          }
          ready = true;
          return true;
        }
        if (backendMode === "auto" && (await useRemoteBackend(controller.signal))) {
          return true;
        }
        throw new BackendUnavailableError(
          backendMode === "auto"
            ? "无法连接厦小智服务，请检查网络后重试。"
            : "无法连接厦小智本地服务。请先启动厦小智客户端，或改用云端模式。",
        );
      })();
      const shared = operation.finally(() => {
        if (ensurePromise === shared) {
          ensurePromise = null;
          ensureController = null;
          ensureWaiters = 0;
        }
      });
      shared.catch(() => {});
      ensurePromise = shared;
    }
    const current = ensurePromise;
    ensureWaiters += 1;
    try {
      return await waitForPromise(current, signal);
    } finally {
      ensureWaiters = Math.max(0, ensureWaiters - 1);
      if (
        ensureWaiters === 0 &&
        ensurePromise === current &&
        !ready &&
        ensureController
      ) {
        const controller = ensureController;
        ensurePromise = null;
        ensureController = null;
        controller.abort(new DOMException("Aborted", "AbortError"));
      }
    }
  }

  function markDown() {
    ready = false;
  }

  async function getLastLogin({ signal } = {}) {
    if (activeMode === "remote") return null;
    try {
      const data = await plainJson(PATHS.lastLogin, { signal, timeoutMs: 10000 });
      return looksLikeLogin(data) ? data : null;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  async function getCurrentUser(credentials, { signal } = {}) {
    return macJson({
      fetchImpl,
      baseURL,
      auth: credentials,
      path: PATHS.currentUser,
      signal,
      timeoutMs: requestTimeoutMs,
      networkProfile: options.networkProfile,
    });
  }

  async function getCampusEditionConfig({ signal } = {}) {
    const fallback = {
      campusEditionEnabled: false,
      loginAutoRegisterEnabled: false,
      requiredNetworkProfile: "school",
      collegePackageRulesJson: null,
    };
    try {
      const data = await plainJson(PATHS.campusConfig, {
        signal,
        timeoutMs: Math.min(requestTimeoutMs, 8000),
      });
      return isObject(data) ? { ...fallback, ...data } : fallback;
    } catch (error) {
      if (error instanceof AuthExpiredError || signal?.aborted) throw error;
      return fallback;
    }
  }

  async function sendSmsCode(phone, { signal } = {}) {
    const encrypted = encryptPhoneForSms(validatePhone(phone));
    return plainJson(PATHS.smsSend, {
      method: "POST",
      body: { phone: encrypted, clientType: "DESKTOP" },
      signal,
      allowMissingData: true,
    });
  }

  async function checkSmsSession(phone, { signal } = {}) {
    const encrypted = encryptPhoneForCheck(validatePhone(phone));
    const data = await plainJson(PATHS.smsCheck, {
      method: "POST",
      body: {
        phone: encrypted,
        loginType: "SMS",
        clientType: "DESKTOP",
        networkProfile: options.networkProfile,
      },
      signal,
    });
    return isObject(data) ? data : { hasActiveSession: false };
  }

  async function loginBySms(phone, smsCode, { signal, networkProfile } = {}) {
    const profile = String(networkProfile || options.networkProfile || "school").trim();
    let campusEditionAutoRegister = false;
    let collegePackageRulesJson = null;
    if (profile.toLowerCase() === "school") {
      const campus = await getCampusEditionConfig({ signal });
      campusEditionAutoRegister =
        campus.campusEditionEnabled === true && campus.loginAutoRegisterEnabled === true;
      collegePackageRulesJson =
        campusEditionAutoRegister && campus.collegePackageRulesJson
          ? campus.collegePackageRulesJson
          : null;
    }
    const encrypted = encryptPhoneForSms(validatePhone(phone));
    const data = await plainJson(PATHS.smsLogin, {
      method: "POST",
      body: {
        phone: encrypted,
        smsCode: String(smsCode ?? "").trim(),
        loginType: "SMS",
        clientType: "DESKTOP",
        networkProfile: profile,
        campusEditionAutoRegister,
        collegePackageRulesJson,
      },
      signal,
    });
    if (!isObject(data)) {
      throw new ApiError({
        status: 502,
        code: "EMPTY_LOGIN_RESPONSE",
        message: "厦小智登录响应为空，请稍后重试。",
      });
    }
    return data;
  }

  function enterpriseBase() {
    return options.enterpriseBaseURL || remoteBaseURL;
  }

  function enterpriseHeaders(attemptToken, extra = {}) {
    const headers = new Headers(extra);
    if (attemptToken) headers.set("x-fxz-enterprise-attempt", attemptToken);
    return headers;
  }

  async function enterpriseJson(
    suffix,
    {
      method = "POST",
      body,
      headers,
      signal,
      timeoutMs = requestTimeoutMs,
      allowMissingData = false,
    } = {},
  ) {
    return plainJson(`${ENTERPRISE_API_PREFIX}${suffix}`, {
      method,
      body,
      headers,
      signal,
      timeoutMs,
      allowMissingData,
      targetBaseURL: enterpriseBase(),
    });
  }

  async function searchEnterpriseOrganizations({
    keyword = options.enterpriseTenantKeyword,
    profile = options.networkProfile,
    page = 1,
    signal,
  } = {}) {
    const query = new URLSearchParams();
    if (keyword) query.set("keyword", String(keyword));
    if (profile) query.set("profile", String(profile));
    query.set("page", String(page));
    const data = await enterpriseJson(`/organizations?${query.toString()}`, {
      method: "GET",
      signal,
      timeoutMs: Math.min(requestTimeoutMs, 10000),
    });
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.data)) return data.data;
    return [];
  }

  async function createEnterpriseAttempt({
    tenantId,
    state,
    challenge,
    redirectUri,
    signal,
  }) {
    const data = await enterpriseJson("/desktop/attempts", {
      method: "POST",
      body: { tenantId: String(tenantId), state, challenge, redirectUri },
      signal,
      timeoutMs: Math.min(requestTimeoutMs, 15000),
    });
    if (!isObject(data) || typeof data.attemptId !== "string") {
      throw new ApiError({
        status: 502,
        code: "ENTERPRISE_ATTEMPT_INVALID",
        message: "厦小智企业认证未返回有效的事务信息。",
      });
    }
    return data;
  }

  async function claimEnterpriseAttempt({
    attemptId,
    attemptToken,
    completion,
    verifier,
    signal,
  }) {
    return enterpriseJson(
      `/desktop/attempts/${encodeURIComponent(attemptId)}/claim`,
      {
        method: "POST",
        headers: enterpriseHeaders(attemptToken),
        body: { completion, verifier },
        signal,
        timeoutMs: Math.min(requestTimeoutMs, 20000),
      },
    );
  }

  async function ackEnterpriseAttempt(attemptId, attemptToken, { signal } = {}) {
    return enterpriseJson(
      `/desktop/attempts/${encodeURIComponent(attemptId)}/ack`,
      {
        method: "POST",
        headers: enterpriseHeaders(attemptToken),
        body: {},
        signal,
        timeoutMs: Math.min(requestTimeoutMs, 10000),
      },
    );
  }

  async function sendEnterpriseSmsCode(
    attemptId,
    attemptToken,
    phone,
    { signal } = {},
  ) {
    const encrypted = encryptPhoneForSms(validatePhone(phone));
    return enterpriseJson(
      `/desktop/attempts/${encodeURIComponent(attemptId)}/phone/sms`,
      {
        method: "POST",
        headers: enterpriseHeaders(attemptToken),
        body: { phone: encrypted, clientType: "DESKTOP" },
        signal,
        allowMissingData: true,
      },
    );
  }

  async function bindEnterprisePhone(
    attemptId,
    attemptToken,
    phone,
    smsCode,
    { signal } = {},
  ) {
    const encrypted = encryptPhoneForSms(validatePhone(phone));
    return enterpriseJson(
      `/desktop/attempts/${encodeURIComponent(attemptId)}/phone/bind-sms`,
      {
        method: "POST",
        headers: enterpriseHeaders(attemptToken),
        body: {
          phone: encrypted,
          smsCode: String(smsCode ?? "").trim(),
          loginType: "SMS",
          clientType: "DESKTOP",
        },
        signal,
        timeoutMs: Math.min(requestTimeoutMs, 20000),
      },
    );
  }

  async function getEnterpriseResult(attemptId, attemptToken, { signal } = {}) {
    return enterpriseJson(
      `/desktop/attempts/${encodeURIComponent(attemptId)}/result`,
      {
        method: "POST",
        headers: enterpriseHeaders(attemptToken),
        body: {},
        signal,
        timeoutMs: Math.min(requestTimeoutMs, 15000),
      },
    );
  }

  async function resumeEnterpriseAttempt(attemptId, attemptToken, { signal } = {}) {
    return enterpriseJson(
      `/desktop/attempts/${encodeURIComponent(attemptId)}/resume`,
      {
        method: "POST",
        headers: enterpriseHeaders(attemptToken),
        body: {},
        signal,
        timeoutMs: Math.min(requestTimeoutMs, 10000),
      },
    );
  }

  async function cancelEnterpriseAttempt(attemptId, attemptToken, { signal } = {}) {
    return enterpriseJson(
      `/desktop/attempts/${encodeURIComponent(attemptId)}/cancel`,
      {
        method: "POST",
        headers: enterpriseHeaders(attemptToken),
        body: {},
        signal,
        timeoutMs: Math.min(requestTimeoutMs, 10000),
      },
    );
  }

  async function getModelOptions(credentials, { signal } = {}) {
    const data = await macJson({
      fetchImpl,
      baseURL,
      auth: credentials,
      path: PATHS.models,
      signal,
      timeoutMs: requestTimeoutMs,
      networkProfile: options.networkProfile,
    });
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.models)) return data.models;
    if (Array.isArray(data?.options)) return data.options;
    if (Array.isArray(data?.list)) return data.list;
    return [];
  }

  async function getHangyanToken(credentials, { signal } = {}) {
    const data = await macJson({
      fetchImpl,
      baseURL,
      auth: credentials,
      path: PATHS.hangyanToken,
      signal,
      timeoutMs: requestTimeoutMs,
      networkProfile: options.networkProfile,
    });
    return isObject(data) ? data : null;
  }

  async function refreshHangyanToken(credentials, { signal } = {}) {
    return macJson({
      fetchImpl,
      baseURL,
      auth: credentials,
      path: PATHS.hangyanRefresh,
      method: "POST",
      body: {},
      signal,
      timeoutMs: requestTimeoutMs,
      networkProfile: options.networkProfile,
    });
  }

  async function getHangyanBalance(credentials, { signal } = {}) {
    const data = await macJson({
      fetchImpl,
      baseURL,
      auth: credentials,
      path: PATHS.hangyanBalance,
      signal,
      timeoutMs: requestTimeoutMs,
      networkProfile: options.networkProfile,
    });
    return isObject(data) ? data : null;
  }

  async function getActivityConfig(credentials, { signal } = {}) {
    const data = await macJson({
      fetchImpl,
      baseURL,
      auth: credentials,
      path: PATHS.activityConfig,
      signal,
      timeoutMs: requestTimeoutMs,
      networkProfile: options.networkProfile,
    });
    return isObject(data) ? data : null;
  }

  async function getActivityEligibility(credentials, { signal } = {}) {
    const data = await macJson({
      fetchImpl,
      baseURL,
      auth: credentials,
      path: PATHS.activityEligibility,
      signal,
      timeoutMs: requestTimeoutMs,
      networkProfile: options.networkProfile,
    });
    return isObject(data) ? data : null;
  }

  async function getActivitySummary(credentials, { signal } = {}) {
    const data = await macJson({
      fetchImpl,
      baseURL,
      auth: credentials,
      path: PATHS.activitySummary,
      signal,
      timeoutMs: requestTimeoutMs,
      networkProfile: options.networkProfile,
    });
    return isObject(data) ? data : null;
  }

  async function receiveActivityGift(
    credentials,
    { giftType, idempotencyKey },
    { signal } = {},
  ) {
    return macJson({
      fetchImpl,
      baseURL,
      auth: credentials,
      path: PATHS.activityReceive,
      method: "POST",
      body: { giftType, idempotencyKey },
      signal,
      timeoutMs: requestTimeoutMs,
      networkProfile: options.networkProfile,
    });
  }

  async function getTokenAccount(credentials, { signal } = {}) {
    const data = await macJson({
      fetchImpl,
      baseURL,
      auth: credentials,
      path: PATHS.tokenAccount,
      signal,
      timeoutMs: requestTimeoutMs,
      networkProfile: options.networkProfile,
    });
    return isObject(data) ? data : null;
  }

  function chatPlatformCloud(
    credentials,
    body,
    { stream = false, timeoutMs, signal, deferTimeoutCleanup = false } = {},
  ) {
    return macRequest({
      fetchImpl,
      baseURL: remoteBaseURL,
      auth: credentials,
      path: "/v1/fxz/completions",
      method: "POST",
      body: { ...body, stream: stream === true },
      accept: stream ? "text/event-stream" : "application/json",
      timeoutMs,
      signal,
      networkProfile: options.networkProfile,
      includeMacKey: false,
      deferTimeoutCleanup,
    });
  }

  function chatPlatformCloudStream(credentials, body, { signal } = {}) {
    return chatPlatformCloud(credentials, body, {
      stream: true,
      timeoutMs: Math.max(Number(requestTimeoutMs) || 0, 60_000),
      signal,
    });
  }

  function chatPlatformCloudBlock(credentials, body, { signal } = {}) {
    return chatPlatformCloud(credentials, body, {
      stream: false,
      timeoutMs: Math.max(Number(requestTimeoutMs) || 0, 60_000),
      signal,
      deferTimeoutCleanup: true,
    });
  }

  async function chatHangyan({ url, token, body, stream, signal }) {
    debugLog("hangyan chat request", { path: url });
    const timed = withTimeout(
      signal,
      Math.max(Number(requestTimeoutMs) || 0, 60_000),
    );
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          accept: stream ? "text/event-stream" : "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        signal: timed?.signal ?? signal,
        redirect: "error",
      });
      if (stream || !setResponseTimeout(response, timed)) timed.cleanup();
      return response;
    } catch (error) {
      timed?.cleanup();
      if (
        !signal?.aborted &&
        timed.signal.aborted &&
        timed.signal.reason?.name === "TimeoutError"
      ) {
        throw new BackendUnavailableError("请求超时，请稍后重试。");
      }
      if (isAbortError(error) || signal?.aborted) throw error;
      const normalized = normalizeFetchError(error);
      if (normalized?.code === "REDIRECT_BLOCKED") {
        throw new UpstreamChatError(
          "厦小智服务返回了非预期的重定向，已拒绝转发凭据。",
          { status: 502, code: "REDIRECT_BLOCKED" },
        );
      }
      throw new UpstreamChatError("个人套餐上游网络连接失败，请检查网络或代理后重试。", {
        status: 502,
        code: "HANGYAN_NETWORK_ERROR",
      });
    }
  }

  return {
    get baseURL() {
      return baseURL;
    },
    get publicBaseURL() {
      return baseURL;
    },
    get mode() {
      return activeMode;
    },
    ensureRunning,
    markDown,
    checkHealth: () => checkHealth(),
    getLastLogin,
    getCurrentUser,
    getCampusEditionConfig,
    sendSmsCode,
    checkSmsSession,
    loginBySms,
    searchEnterpriseOrganizations,
    createEnterpriseAttempt,
    claimEnterpriseAttempt,
    ackEnterpriseAttempt,
    sendEnterpriseSmsCode,
    bindEnterprisePhone,
    getEnterpriseResult,
    resumeEnterpriseAttempt,
    cancelEnterpriseAttempt,
    getModelOptions,
    getHangyanToken,
    refreshHangyanToken,
    getHangyanBalance,
    getActivityConfig,
    getActivityEligibility,
    getActivitySummary,
    receiveActivityGift,
    getTokenAccount,
    chatPlatformCloudStream,
    chatPlatformCloudBlock,
    chatHangyan,
  };
}
