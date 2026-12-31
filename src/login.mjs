import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import net from "node:net";
import {
  buildAccountId,
  isCompleteCredentials,
  normalizeCredentials,
  toAuthSuccess,
} from "./credentials.mjs";
import {
  ApiError,
  AuthExpiredError,
  BackendUnavailableError,
  InputError,
  isAbortError,
  sanitizeMessage,
} from "./errors.mjs";
import {
  DEFAULT_ENTERPRISE_TENANT_ID,
  DEFAULT_ENTERPRISE_TENANT_KEYWORD,
  ENTERPRISE_CALLBACK_PORTS,
} from "./constants.mjs";
import {
  renderEnterpriseDonePage,
  renderEnterpriseErrorPage,
  renderEnterprisePhonePage,
  renderLoginPage,
} from "./login-page.mjs";
import {
  createEnterprisePkce,
  enterpriseDisplayName,
  enterpriseStatus,
  extractEnterpriseCredentials,
  needsPhoneBinding,
  normalizeEnterpriseAttempt,
} from "./enterprise.mjs";
import { validatePhone } from "./rsa.mjs";

const MAX_BODY_BYTES = 16 * 1024;
const SMS_COOLDOWN_MS = 60_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left ?? ""), "utf8");
  const b = Buffer.from(String(right ?? ""), "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function randomHex(bytes) {
  return randomBytes(bytes).toString("hex");
}

function phoneHash(phone) {
  return createHash("sha256").update(String(phone)).digest("hex").slice(0, 16);
}

function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (value) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(400);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function securityHeaders(extra = {}) {
  return {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    connection: "close",
    ...extra,
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...securityHeaders(),
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text) {
  const body = String(text ?? "");
  res.writeHead(status, {
    ...securityHeaders(),
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res, html, nonce) {
  const body = String(html ?? "");
  res.writeHead(200, {
    ...securityHeaders(),
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail(new InputError("请求内容过大。"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (error) => fail(error));
    req.on("aborted", () => fail(new DOMException("Aborted", "AbortError")));
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8");
      let parsed;
      try {
        parsed = JSON.parse(text || "{}");
      } catch {
        reject(new InputError("请求内容不是有效的 JSON。"));
        return;
      }
      if (!isObject(parsed)) {
        reject(new InputError("请求内容格式无效。"));
        return;
      }
      resolve(parsed);
    });
  });
}

function errorStatus(error, fallbackStatus = 400) {
  if (error instanceof InputError) return 400;
  if (error instanceof AuthExpiredError) return 401;
  if (error instanceof BackendUnavailableError) return 503;
  if (error instanceof ApiError) {
    if (error.status >= 400 && error.status <= 599) return error.status;
  }
  return fallbackStatus;
}

function userFacingError(error, fallback) {
  const raw = error?.userMessage ?? error?.message;
  const message = sanitizeMessage(raw, fallback, 300);
  if (/频繁|次数|too many|rate limit|限流/i.test(message)) {
    return { status: 429, message };
  }
  return { status: errorStatus(error, 502), message };
}

function mergeCurrentUser(credentials, current, fallbackTenant = "") {
  const loginTenantId = String(
    current?.loginTenantId ??
      credentials.loginTenantId ??
      credentials.tenantId ??
      "",
  ).trim();
  let tenantId = String(
    loginTenantId || credentials.tenantId || current?.tenantId || "",
  ).trim();
  if (!tenantId && Array.isArray(current?.tenantList)) {
    const match =
      current.tenantList.find((item) => item?.isDefault === true || item?.current === true) ||
      current.tenantList[0];
    if (match?.tenantId !== undefined && match?.tenantId !== null) {
      tenantId = String(match.tenantId);
    }
  }
  if (!tenantId) tenantId = String(fallbackTenant ?? "").trim() || "0";
  const userId = String(
    current?.userId || credentials.userId || credentials.ownerUserId || "",
  ).trim();
  const ownerUserId = String(
    current?.ownerUserId || userId || credentials.ownerUserId || "",
  ).trim();
  const externalUserId = String(
    current?.externalUserId || credentials.externalUserId || "",
  ).trim();
  const rawUserId = String(current?.rawUserId || credentials.rawUserId || "").trim();
  const displayName = String(
    current?.displayName ||
      credentials.displayName ||
      current?.mobileMasked ||
      credentials.mobileMasked ||
      "",
  ).trim();
  const mobileMasked = String(
    current?.mobileMasked || credentials.mobileMasked || "",
  ).trim();
  const uid = userId || ownerUserId || externalUserId;
  return {
    ...credentials,
    tenantId,
    loginTenantId: loginTenantId || tenantId,
    userId,
    ownerUserId,
    rawUserId,
    externalUserId,
    displayName: displayName || "厦小智用户",
    loginName: String(current?.loginName || credentials.loginName || "").trim(),
    mobileMasked,
    authMode: String(current?.authMode || credentials.authMode || "").trim(),
    phoneCipher: String(credentials.phoneCipher || current?.phoneCipher || "").trim(),
    sessionId: String(current?.sessionId || credentials.sessionId || "").trim(),
    accountId: buildAccountId(uid, displayName),
    uid,
  };
}

async function verifyAndEnrich(backend, credentials, { signal, fallbackTenant } = {}) {
  const current = await backend.getCurrentUser(credentials, { signal });
  if (!isObject(current)) {
    throw new AuthExpiredError("无法验证厦小智登录态，请重新登录。");
  }
  return mergeCurrentUser(credentials, current, fallbackTenant);
}

async function finalizeLocalImport({ backend, signal }) {
  await backend.ensureRunning({ signal });
  const raw = await backend.getLastLogin({ signal });
  if (!raw) {
    throw new InputError(
      "未找到本机厦小智登录态。请先打开厦小智客户端完成登录，或使用网页登录（厦大企业 / 短信验证码）。",
    );
  }
  const initial = normalizeCredentials(raw);
  if (!isCompleteCredentials(initial)) {
    throw new InputError(
      "本机厦小智登录态不完整或已失效，请先在厦小智客户端重新登录。",
    );
  }
  const credentials = await verifyAndEnrich(backend, initial, {
    signal,
    fallbackTenant: initial.tenantId,
  });
  return toAuthSuccess(credentials);
}

async function finalizeSmsLogin({ backend, raw, signal }) {
  let credentials = normalizeCredentials(raw);
  let lastCredentials = null;
  const rawUserId = String(
    credentials.userId || credentials.ownerUserId || "",
  ).trim();
  const hasCritical = () =>
    Boolean(credentials.accessToken && credentials.macKey && credentials.expires);
  if (!hasCritical() || !credentials.tenantId) {
    try {
      const last = await backend.getLastLogin({ signal });
      if (last) {
        const candidate = normalizeCredentials(last);
        const candidateUserId = String(
          candidate.userId || candidate.ownerUserId || "",
        ).trim();
        if (rawUserId && candidateUserId && rawUserId === candidateUserId) {
          lastCredentials = candidate;
          credentials = normalizeCredentials(raw, candidate);
        } else if (!hasCritical()) {
          throw new InputError(
            "登录响应缺少必要凭据，且无法确认与本机登录态属于同一账号，请重新登录。",
          );
        }
      }
    } catch (error) {
      if (
        error instanceof InputError ||
        error instanceof AuthExpiredError ||
        isAbortError(error) ||
        signal?.aborted
      ) {
        throw error;
      }
    }
  }
  if (!hasCritical()) {
    throw new InputError(
      "登录响应缺少必要凭据，请更新厦小智客户端后重试。",
    );
  }
  let verified;
  try {
    verified = await verifyAndEnrich(backend, credentials, {
      signal,
      fallbackTenant: lastCredentials?.tenantId || credentials.tenantId,
    });
  } catch (error) {
    const candidateUserId = String(
      lastCredentials?.userId || lastCredentials?.ownerUserId || "",
    ).trim();
    if (
      error instanceof AuthExpiredError &&
      lastCredentials &&
      rawUserId &&
      candidateUserId &&
      rawUserId === candidateUserId
    ) {
      const merged = normalizeCredentials(raw, lastCredentials);
      verified = await verifyAndEnrich(backend, merged, {
        signal,
        fallbackTenant: lastCredentials.tenantId,
      });
    } else {
      throw error;
    }
  }
  return toAuthSuccess(verified);
}

async function resolveEnterpriseTenant(backend, options, { signal } = {}) {
  const keyword =
    String(options.enterpriseTenantKeyword || DEFAULT_ENTERPRISE_TENANT_KEYWORD).trim() ||
    DEFAULT_ENTERPRISE_TENANT_KEYWORD;
  const configuredTenantId = String(options.enterpriseTenantId || "").trim();
  const strictTenant =
    keyword !== DEFAULT_ENTERPRISE_TENANT_KEYWORD && !configuredTenantId;
  const fallback = {
    tenantId: configuredTenantId || DEFAULT_ENTERPRISE_TENANT_ID,
    tenantName: keyword,
  };
  const notFound = () =>
    new InputError(`未找到名为“${keyword}”且已启用企业认证的企业租户。`);
  if (typeof backend.searchEnterpriseOrganizations !== "function") {
    if (strictTenant) throw notFound();
    return fallback;
  }
  let list;
  try {
    list = await backend.searchEnterpriseOrganizations({
      keyword,
      profile: options.networkProfile,
      signal,
    });
  } catch (error) {
    if (
      isAbortError(error) ||
      signal?.aborted ||
      error instanceof AuthExpiredError ||
      error instanceof BackendUnavailableError
    ) {
      throw error;
    }
    if (strictTenant) throw notFound();
    return fallback;
  }
  if (!Array.isArray(list) || !list.length) {
    if (strictTenant) throw notFound();
    return fallback;
  }
  const exact = list.find(
    (item) =>
      String(item?.tenantName ?? "").trim() === keyword &&
      item?.authConfigured !== false,
  );
  if (strictTenant) {
    const tenantId = String(exact?.tenantId ?? "").trim();
    if (!tenantId) throw notFound();
    return {
      tenantId,
      tenantName: String(exact?.tenantName ?? keyword).trim() || keyword,
    };
  }
  const configured = list.find((item) => item?.authConfigured === true);
  const chosen = exact || configured || list[0];
  const tenantId = String(chosen?.tenantId ?? "").trim();
  if (!tenantId) return fallback;
  return {
    tenantId,
    tenantName: String(chosen?.tenantName ?? keyword).trim() || keyword,
  };
}

async function finalizeEnterpriseLogin({ backend, attempt, data, signal }) {
  const raw = extractEnterpriseCredentials(data);
  if (!raw) {
    throw new InputError("企业认证未返回登录凭据，请稍后重试。");
  }
  if (attempt?.attemptId && attempt?.attemptToken) {
    try {
      await backend.ackEnterpriseAttempt?.(
        attempt.attemptId,
        attempt.attemptToken,
        { signal },
      );
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
    }
  }
  const credentials = normalizeCredentials(
    {
      ...raw,
      tenantId: String(raw.tenantId || attempt?.tenantId || "").trim(),
    },
    {
      tenantId: attempt?.tenantId || "",
      displayName: enterpriseDisplayName(data),
    },
  );
  const verified = await verifyAndEnrich(backend, credentials, {
    signal,
    fallbackTenant: attempt?.tenantId,
  });
  return toAuthSuccess(verified);
}

async function startSmsLoginServer({ backend, options, signal }) {
  const nonce = randomHex(16);
  const stateToken = randomHex(32);
  const lastSendByPhone = new Map();
  let port = 0;
  let closed = false;
  let settled = false;
  let enterpriseCompleted = false;
  let authInFlight = false;
  let enterprise = null;
  let resolveResult;
  let rejectResult;
  let timeoutTimer = null;
  let forceClose = null;
  const sendingPhones = new Set();
  const sendingEnterprisePhones = new Set();
  const callbackPortCandidates = (
    Array.isArray(options.enterpriseCallbackPorts)
      ? options.enterpriseCallbackPorts
      : ENTERPRISE_CALLBACK_PORTS
  )
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value >= 0 && value <= 65535);
  if (!callbackPortCandidates.length) callbackPortCandidates.push(0);
  const resultPromise = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  resultPromise.catch(() => {});

  function allowedHost(req) {
    const host = String(req.headers.host ?? "").toLowerCase();
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  }

  function allowedOrigin(req) {
    const origin = String(req.headers.origin ?? "").trim();
    if (!origin) return true;
    return (
      origin === `http://127.0.0.1:${port}` ||
      origin === `http://localhost:${port}`
    );
  }

  function close() {
    if (closed) return;
    closed = true;
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (enterprise && !enterpriseCompleted) {
      const activeAttempt = enterprise;
      enterprise = null;
      try {
        void backend
          .cancelEnterpriseAttempt?.(activeAttempt.attemptId, activeAttempt.attemptToken)
          .catch?.(() => {});
      } catch {}
    }
    signal?.removeEventListener?.("abort", onAbort);
    try {
      server.close();
    } catch {}
    try {
      server.closeIdleConnections?.();
    } catch {}
    forceClose = setTimeout(() => {
      try {
        server.closeAllConnections?.();
      } catch {}
    }, 300);
    forceClose.unref?.();
  }

  function onAbort() {
    if (settled) return;
    settled = true;
    rejectResult(
      signal?.reason ?? new DOMException("登录已取消", "AbortError"),
    );
    close();
  }

  async function handle(req, res) {
    if (closed) {
      sendText(res, 503, "Login session closed");
      return;
    }
    if (!allowedHost(req)) {
      sendText(res, 403, "Forbidden");
      return;
    }
    if (!allowedOrigin(req)) {
      sendText(res, 403, "Forbidden");
      return;
    }
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (req.method === "GET" && url.pathname === "/login") {
      const given = url.searchParams.get("state") ?? "";
      if (!safeEqual(given, stateToken)) {
        sendText(res, 403, "Invalid login state");
        return;
      }
      sendHtml(res, renderLoginPage({ nonce, state: stateToken }), nonce);
      return;
    }
    const isEnterpriseRelay =
      url.pathname === "/api/desktop/auth/enterprise/oauth/relay";
    if (
      req.method === "GET" &&
      (url.pathname === "/api/desktop/auth/enterprise/oauth/callback" ||
        isEnterpriseRelay)
    ) {
      if (settled || closed) {
        sendHtml(
          res,
          renderEnterpriseDonePage({ nonce, title: "登录已完成" }),
          nonce,
        );
        return;
      }
      const completion =
        url.searchParams.get("completion") ||
        url.searchParams.get("code") ||
        "";
      const givenState = url.searchParams.get("state") || "";
      const oauthError = url.searchParams.get("error") || "";
      if (oauthError) {
        sendHtml(
          res,
          renderEnterpriseErrorPage({
            nonce,
            state: stateToken,
            message: `企业认证未完成：${oauthError}`,
          }),
          nonce,
        );
        return;
      }
      if (!enterprise) {
        sendHtml(
          res,
          renderEnterpriseErrorPage({
            nonce,
            state: stateToken,
            message: "企业登录事务不存在或已过期，请返回登录页重新开始。",
          }),
          nonce,
        );
        return;
      }
      if (!safeEqual(givenState, enterprise.state)) {
        sendHtml(
          res,
          renderEnterpriseErrorPage({
            nonce,
            state: stateToken,
            message: "企业登录状态校验失败，请返回登录页重新开始。",
          }),
          nonce,
        );
        return;
      }
      if (!/^[A-Za-z0-9_-]{20,128}$/.test(completion)) {
        sendHtml(
          res,
          renderEnterpriseErrorPage({
            nonce,
            state: stateToken,
            message: "企业认证回调参数无效，请返回登录页重新开始。",
          }),
          nonce,
        );
        return;
      }
      if (settled || closed) {
        sendHtml(
          res,
          renderEnterpriseDonePage({ nonce, title: "登录已完成" }),
          nonce,
        );
        return;
      }
      if (authInFlight) {
        sendHtml(
          res,
          renderEnterpriseErrorPage({
            nonce,
            state: stateToken,
            message: "企业认证正在处理中，请勿重复刷新。",
          }),
          nonce,
        );
        return;
      }
      const activeAttempt = enterprise;
      authInFlight = true;
      try {
        let data = await backend.claimEnterpriseAttempt({
          attemptId: activeAttempt.attemptId,
          attemptToken: activeAttempt.attemptToken,
          completion,
          verifier: activeAttempt.verifier,
          signal: signal ?? undefined,
        });
        if (settled || closed) {
          sendHtml(
            res,
            renderEnterpriseDonePage({ nonce, title: "登录已完成" }),
            nonce,
          );
          return;
        }
        if (needsPhoneBinding(data)) {
          activeAttempt.phase = "need_phone";
          activeAttempt.displayName = enterpriseDisplayName(data);
          sendHtml(
            res,
            renderEnterprisePhonePage({
              nonce,
              state: stateToken,
              displayName: activeAttempt.displayName,
            }),
            nonce,
          );
          return;
        }
        let credentials = extractEnterpriseCredentials(data);
        if (!credentials) {
          try {
            data = await backend.getEnterpriseResult(
              activeAttempt.attemptId,
              activeAttempt.attemptToken,
              { signal: signal ?? undefined },
            );
            credentials = extractEnterpriseCredentials(data);
          } catch (error) {
            if (
              isAbortError(error) ||
              signal?.aborted ||
              error instanceof AuthExpiredError ||
              error instanceof BackendUnavailableError
            ) {
              throw error;
            }
          }
        }
        if (settled || closed) {
          sendHtml(
            res,
            renderEnterpriseDonePage({ nonce, title: "登录已完成" }),
            nonce,
          );
          return;
        }
        if (needsPhoneBinding(data)) {
          activeAttempt.phase = "need_phone";
          activeAttempt.displayName = enterpriseDisplayName(data);
          sendHtml(
            res,
            renderEnterprisePhonePage({
              nonce,
              state: stateToken,
              displayName: activeAttempt.displayName,
            }),
            nonce,
          );
          return;
        }
        if (!credentials) {
          sendHtml(
            res,
            renderEnterpriseErrorPage({
              nonce,
              state: stateToken,
              message: "企业认证仍在处理中，请稍候返回登录页重试。",
            }),
            nonce,
          );
          return;
        }
        const success = await finalizeEnterpriseLogin({
          backend,
          attempt: activeAttempt,
          data,
          signal: signal ?? undefined,
        });
        if (settled || closed) {
          sendHtml(
            res,
            renderEnterpriseDonePage({ nonce, title: "登录已完成" }),
            nonce,
          );
          return;
        }
        settled = true;
        sendHtml(
          res,
          renderEnterpriseDonePage({
            nonce,
            accountName: success.displayName || success.accountId,
          }),
          nonce,
        );
        enterpriseCompleted = true;
        resolveResult(success);
        const closer = setTimeout(() => close(), 250);
        closer.unref?.();
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) {
          sendHtml(
            res,
            renderEnterpriseErrorPage({
              nonce,
              state: stateToken,
              message: "企业登录已取消。",
            }),
            nonce,
          );
          return;
        }
        const mapped = userFacingError(error, "企业登录失败，请稍后重试。");
        sendHtml(
          res,
          renderEnterpriseErrorPage({
            nonce,
            state: stateToken,
            message: mapped.message,
          }),
          nonce,
        );
      } finally {
        authInFlight = false;
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/favicon.ico") {
      res.writeHead(204, securityHeaders());
      res.end();
      return;
    }
    if (
      req.method === "POST" &&
      (url.pathname === "/api/send-code" ||
        url.pathname === "/api/login" ||
        url.pathname === "/api/enterprise/start" ||
        url.pathname === "/api/enterprise/send-code" ||
        url.pathname === "/api/enterprise/bind-phone")
    ) {
      const headerState = String(req.headers["x-login-state"] ?? "");
      if (!safeEqual(headerState, stateToken)) {
        sendJson(res, 403, { ok: false, error: "登录页面状态已失效，请重新发起登录。" });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        const mapped = userFacingError(error, "请求内容无效。");
        sendJson(res, mapped.status, { ok: false, error: mapped.message });
        return;
      }
      if (body.state !== undefined && !safeEqual(body.state, stateToken)) {
        sendJson(res, 403, { ok: false, error: "登录页面状态已失效，请重新发起登录。" });
        return;
      }
      if (url.pathname === "/api/enterprise/start") {
        if (settled || closed) {
          sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
          return;
        }
        if (authInFlight) {
          sendJson(res, 409, { ok: false, error: "正在登录，请稍候。" });
          return;
        }
        if (!callbackPortCandidates.includes(0) && !callbackPortCandidates.includes(port)) {
          sendJson(res, 503, {
            ok: false,
            error:
              "未找到可用的企业登录回调端口（18500–18570），请关闭占用这些端口的程序后重试。",
          });
          return;
        }
        authInFlight = true;
        try {
          await backend.ensureRunning({ signal: signal ?? undefined });
          if (settled || closed) {
            sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
            return;
          }
          const tenant = await resolveEnterpriseTenant(backend, options, {
            signal: signal ?? undefined,
          });
          if (settled || closed) {
            sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
            return;
          }
          const pkce = createEnterprisePkce();
          const redirectUri = `http://127.0.0.1:${port}/api/desktop/auth/enterprise/oauth/callback`;
          const attempt = normalizeEnterpriseAttempt(
            await backend.createEnterpriseAttempt({
              tenantId: tenant.tenantId,
              state: pkce.state,
              challenge: pkce.challenge,
              redirectUri,
              signal: signal ?? undefined,
            }),
          );
          if (settled || closed) {
            try {
              void backend
                .cancelEnterpriseAttempt?.(attempt.attemptId, attempt.attemptToken)
                .catch?.(() => {});
            } catch {}
            sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
            return;
          }
          if (enterprise) {
            try {
              void backend
                .cancelEnterpriseAttempt?.(
                  enterprise.attemptId,
                  enterprise.attemptToken,
                )
                .catch?.(() => {});
            } catch {}
          }
          enterprise = {
            ...attempt,
            tenantId: tenant.tenantId,
            tenantName: tenant.tenantName,
            verifier: pkce.verifier,
            state: pkce.state,
            phase: "waiting",
          };
          sendJson(res, 200, {
            ok: true,
            authorizeUrl: attempt.authorizeUrl,
            tenantName: tenant.tenantName,
          });
        } catch (error) {
          const mapped = userFacingError(error, "企业登录启动失败，请稍后重试。");
          sendJson(res, mapped.status, { ok: false, error: mapped.message });
        } finally {
          authInFlight = false;
        }
        return;
      }
      if (url.pathname === "/api/enterprise/send-code") {
        if (!enterprise) {
          sendJson(res, 400, { ok: false, error: "企业登录事务不存在，请重新开始。" });
          return;
        }
        let phone;
        try {
          phone = validatePhone(body.phone);
        } catch (error) {
          const mapped = userFacingError(error, "请输入正确的 11 位手机号。");
          sendJson(res, 400, { ok: false, error: mapped.message });
          return;
        }
        const hash = phoneHash(phone);
        const last = lastSendByPhone.get(`enterprise:${hash}`) ?? 0;
        const elapsed = Date.now() - last;
        if (elapsed < SMS_COOLDOWN_MS) {
          const wait = Math.ceil((SMS_COOLDOWN_MS - elapsed) / 1000);
          sendJson(res, 429, { ok: false, error: `请等待 ${wait} 秒后再获取验证码。` });
          return;
        }
        if (sendingEnterprisePhones.has(hash)) {
          sendJson(res, 429, { ok: false, error: "验证码正在发送，请稍候。" });
          return;
        }
        sendingEnterprisePhones.add(hash);
        try {
          await backend.sendEnterpriseSmsCode(
            enterprise.attemptId,
            enterprise.attemptToken,
            phone,
            { signal: signal ?? undefined },
          );
          if (lastSendByPhone.size > 1000) lastSendByPhone.clear();
          lastSendByPhone.set(`enterprise:${hash}`, Date.now());
          sendJson(res, 200, { ok: true, message: "验证码已发送" });
        } catch (error) {
          const mapped = userFacingError(error, "验证码发送失败，请稍后重试。");
          sendJson(res, mapped.status, { ok: false, error: mapped.message });
        } finally {
          sendingEnterprisePhones.delete(hash);
        }
        return;
      }
      if (url.pathname === "/api/enterprise/bind-phone") {
        if (settled || closed) {
          sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
          return;
        }
        if (authInFlight) {
          sendJson(res, 409, { ok: false, error: "正在登录，请稍候。" });
          return;
        }
        if (!enterprise) {
          sendJson(res, 400, { ok: false, error: "企业登录事务不存在，请重新开始。" });
          return;
        }
        const phone = String(body.phone ?? "").trim();
        const code = String(body.code ?? "").trim();
        if (!/^1[3-9]\d{9}$/.test(phone)) {
          sendJson(res, 400, { ok: false, error: "请输入正确的 11 位手机号。" });
          return;
        }
        if (!/^\d{6}$/.test(code)) {
          sendJson(res, 400, { ok: false, error: "请输入 6 位短信验证码。" });
          return;
        }
        authInFlight = true;
        try {
          let data = await backend.bindEnterprisePhone(
            enterprise.attemptId,
            enterprise.attemptToken,
            phone,
            code,
            { signal: signal ?? undefined },
          );
          if (settled || closed) {
            sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
            return;
          }
          let credentials = extractEnterpriseCredentials(data);
          if (!credentials) {
            try {
              data = await backend.getEnterpriseResult(
                enterprise.attemptId,
                enterprise.attemptToken,
                { signal: signal ?? undefined },
              );
              credentials = extractEnterpriseCredentials(data);
            } catch (error) {
              if (
                isAbortError(error) ||
                signal?.aborted ||
                error instanceof AuthExpiredError ||
                error instanceof BackendUnavailableError
              ) {
                throw error;
              }
            }
          }
          if (settled || closed) {
            sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
            return;
          }
          if (!credentials) {
            const status = enterpriseStatus(data);
            if (status === "NEED_PHONE") {
              throw new InputError("手机号绑定未完成，请检查验证码后重试。");
            }
            throw new InputError("企业认证未返回登录凭据，请稍后重试。");
          }
          const success = await finalizeEnterpriseLogin({
            backend,
            attempt: enterprise,
            data,
            signal: signal ?? undefined,
          });
          if (settled || closed) {
            sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
            return;
          }
          settled = true;
          sendJson(res, 200, {
            ok: true,
            accountId: success.accountId,
            displayName: success.displayName,
          });
          enterpriseCompleted = true;
          resolveResult(success);
          const closer = setTimeout(() => close(), 250);
          closer.unref?.();
        } catch (error) {
          if (isAbortError(error) || signal?.aborted) {
            sendJson(res, 499, { ok: false, error: "登录已取消。" });
            return;
          }
          const mapped = userFacingError(error, "手机号绑定失败，请检查验证码后重试。");
          sendJson(res, mapped.status, { ok: false, error: mapped.message });
        } finally {
          authInFlight = false;
        }
        return;
      }
      if (url.pathname === "/api/send-code") {
        let phone;
        try {
          phone = validatePhone(body.phone);
        } catch (error) {
          const mapped = userFacingError(error, "请输入正确的 11 位手机号。");
          sendJson(res, 400, { ok: false, error: mapped.message });
          return;
        }
        const hash = phoneHash(phone);
        const last = lastSendByPhone.get(hash) ?? 0;
        const elapsed = Date.now() - last;
        if (elapsed < SMS_COOLDOWN_MS) {
          const wait = Math.ceil((SMS_COOLDOWN_MS - elapsed) / 1000);
          sendJson(res, 429, { ok: false, error: `请等待 ${wait} 秒后再获取验证码。` });
          return;
        }
        if (sendingPhones.has(hash)) {
          sendJson(res, 429, { ok: false, error: "验证码正在发送，请稍候。" });
          return;
        }
        sendingPhones.add(hash);
        try {
          await backend.ensureRunning({ signal: signal ?? undefined });
          await backend.sendSmsCode(phone, { signal: signal ?? undefined });
          if (lastSendByPhone.size > 1000) lastSendByPhone.clear();
          lastSendByPhone.set(hash, Date.now());
          sendJson(res, 200, { ok: true, message: "验证码已发送" });
        } catch (error) {
          const mapped = userFacingError(error, "验证码发送失败，请稍后重试。");
          sendJson(res, mapped.status, { ok: false, error: mapped.message });
        } finally {
          sendingPhones.delete(hash);
        }
        return;
      }
      if (settled || closed) {
        sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
        return;
      }
      if (authInFlight) {
        sendJson(res, 409, { ok: false, error: "正在登录，请稍候。" });
        return;
      }
      const phone = String(body.phone ?? "").trim();
      const code = String(body.code ?? "").trim();
      if (!/^1[3-9]\d{9}$/.test(phone)) {
        sendJson(res, 400, { ok: false, error: "请输入正确的 11 位手机号。" });
        return;
      }
      if (!/^\d{6}$/.test(code)) {
        sendJson(res, 400, { ok: false, error: "请输入 6 位短信验证码。" });
        return;
      }
      authInFlight = true;
      try {
        await backend.ensureRunning({ signal: signal ?? undefined });
        if (settled || closed) {
          sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
          return;
        }
        const raw = await backend.loginBySms(phone, code, {
          signal: signal ?? undefined,
        });
        if (settled || closed) {
          sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
          return;
        }
        const success = await finalizeSmsLogin({
          backend,
          raw,
          signal: signal ?? undefined,
        });
        if (settled || closed) {
          sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
          return;
        }
        settled = true;
        sendJson(res, 200, {
          ok: true,
          accountId: success.accountId,
          displayName: success.displayName,
        });
        resolveResult(success);
        const closer = setTimeout(() => close(), 250);
        closer.unref?.();
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) {
          sendJson(res, 499, { ok: false, error: "登录已取消。" });
          return;
        }
        const mapped = userFacingError(error, "登录失败，请检查验证码后重试。");
        sendJson(res, mapped.status, { ok: false, error: mapped.message });
      } finally {
        authInFlight = false;
      }
      return;
    }
    sendText(res, 404, "Not Found");
  }

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error) => {
      if (!res.headersSent) {
        const mapped = userFacingError(error, "登录服务异常，请稍后重试。");
        sendJson(res, mapped.status, { ok: false, error: mapped.message });
      } else {
        try {
          res.end();
        } catch {}
      }
    });
  });
  server.on("clientError", (_error, socket) => {
    try {
      socket.destroy();
    } catch {}
  });
  server.keepAliveTimeout = 0;
  server.once("close", () => {
    if (forceClose) {
      clearTimeout(forceClose);
      forceClose = null;
    }
  });

  try {
    let bound = false;
    for (const candidate of callbackPortCandidates) {
      if (candidate === 0) continue;
      if (await portInUse(candidate)) continue;
      try {
        await new Promise((resolve, reject) => {
          const onError = (error) => {
            server.off("listening", onListening);
            reject(error);
          };
          const onListening = () => {
            server.off("error", onError);
            resolve();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(candidate, "127.0.0.1");
        });
        bound = true;
        break;
      } catch {}
    }
    if (!bound) {
      await new Promise((resolve, reject) => {
        const onError = (error) => reject(error);
        server.once("error", onError);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", onError);
          resolve();
        });
      });
    }
  } catch {
    throw new BackendUnavailableError("无法启动本机登录页面，请重试。");
  }
  const address = server.address();
  port = typeof address === "object" && address ? address.port : 0;
  if (!port) {
    close();
    throw new BackendUnavailableError("无法分配本机登录端口，请重试。");
  }
  const url = `http://127.0.0.1:${port}/login?state=${stateToken}`;
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  timeoutTimer = setTimeout(() => {
    if (settled) return;
    settled = true;
    resolveResult({
      type: "failed",
      error: "登录页面已超时，请重新发起登录。",
    });
    close();
  }, LOGIN_TIMEOUT_MS);
  timeoutTimer.unref?.();

  async function waitForResult(callbackSignal) {
    if (callbackSignal?.aborted) {
      onAbort();
      throw callbackSignal.reason ?? new DOMException("登录已取消", "AbortError");
    }
    return new Promise((resolve, reject) => {
      const onCallbackAbort = () => {
        if (!settled) {
          settled = true;
          rejectResult(
            callbackSignal.reason ??
              new DOMException("登录已取消", "AbortError"),
          );
        }
        close();
      };
      if (callbackSignal) {
        callbackSignal.addEventListener("abort", onCallbackAbort, { once: true });
      }
      resultPromise.then(
        (value) => {
          callbackSignal?.removeEventListener?.("abort", onCallbackAbort);
          resolve(value);
        },
        (error) => {
          callbackSignal?.removeEventListener?.("abort", onCallbackAbort);
          reject(error);
        },
      );
    });
  }

  return { url, waitForResult, close };
}

export function createLoginMethods({ backend, options }) {
  return [
    {
      type: "oauth",
      label: "读取本机厦小智登录态",
      labels: {
        zh: "读取本机厦小智登录态",
        en: "Use local XiaXiaoZhi sign-in",
      },
      authorize(_inputs, context = {}) {
        return {
          url: "",
          instructions:
            "将读取本机厦小智客户端的登录状态。若本机未登录，请先打开厦小智完成登录，或改用网页登录。",
          method: "auto",
          callback: async (_code, callbackContext = {}) => {
            const signal = callbackContext?.signal ?? context?.signal;
            try {
              return await finalizeLocalImport({ backend, signal });
            } catch (error) {
              if (isAbortError(error) || signal?.aborted) throw error;
              return {
                type: "failed",
                error: sanitizeMessage(
                  error?.userMessage ?? error?.message,
                  "读取本机登录态失败，请改用网页登录。",
                  400,
                ),
              };
            }
          },
        };
      },
    },
    {
      type: "oauth",
      label: "网页登录（厦大企业 / 短信验证码）",
      labels: {
        zh: "网页登录（厦大企业 / 短信验证码）",
        en: "Web sign-in (XMU enterprise / SMS code)",
      },
      async authorize(_inputs, context = {}) {
        const session = await startSmsLoginServer({
          backend,
          options,
          signal: context?.signal,
        });
        return {
          url: session.url,
          instructions:
            "在浏览器打开的页面中选择「厦大企业登录」完成厦门大学统一身份认证，或使用手机号和短信验证码登录。登录成功后返回 Magpie 即可。",
          method: "auto",
          callback: async (_code, callbackContext = {}) => {
            try {
              return await session.waitForResult(callbackContext?.signal);
            } catch (error) {
              if (isAbortError(error) || callbackContext?.signal?.aborted) throw error;
              return {
                type: "failed",
                error: sanitizeMessage(
                  error?.userMessage ?? error?.message,
                  "网页登录失败，请重试。",
                  400,
                ),
              };
            } finally {
              session.close();
            }
          },
        };
      },
    },
  ];
}

export function createRefreshHook({ backend }) {
  return async function refresh(storedAuth) {
    if (!isObject(storedAuth)) return undefined;
    try {
      const raw = await backend.getLastLogin();
      if (!raw) return undefined;
      const fresh = normalizeCredentials(raw);
      if (!isCompleteCredentials(fresh)) return undefined;
      const currentUid = String(
        storedAuth.uid || storedAuth.userId || storedAuth.ownerUserId || "",
      ).trim();
      if (!fresh.userId || String(fresh.userId) !== currentUid) return undefined;
      const now = Date.now();
      if (Number(fresh.expires) <= now + 30_000) return undefined;
      const changed =
        String(fresh.accessToken) !== String(storedAuth.access || storedAuth.accessToken || "") ||
        String(fresh.macKey) !== String(storedAuth.macKey || "") ||
        String(fresh.refreshToken) !==
          String(storedAuth.refreshToken || storedAuth.refresh || "") ||
        String(fresh.tenantId) !== String(storedAuth.tenantId ?? "") ||
        String(fresh.loginTenantId) !==
          String(storedAuth.loginTenantId ?? storedAuth.tenantId ?? "") ||
        String(fresh.sessionId) !== String(storedAuth.sessionId || "") ||
        Number(fresh.expires) > Number(storedAuth.expires || 0);
      if (!changed) return undefined;
      const success = toAuthSuccess(fresh);
      const { type: _type, ...fields } = success;
      return fields;
    } catch {
      return undefined;
    }
  };
}
