import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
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
import { attachLocalKey } from "./local-key.mjs";
import { renderLoginPage } from "./login-page.mjs";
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

function securityHeaders(extra = {}) {
  return {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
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

async function attachKeyBestEffort(backend, credentials, options, { signal } = {}) {
  try {
    const keyInfo = await attachLocalKey(backend, credentials, options, { signal });
    if (keyInfo.localApiKey) {
      credentials.localApiKey = keyInfo.localApiKey;
      credentials.localApiKeyId = keyInfo.localApiKeyId;
    }
  } catch (error) {
    if (error instanceof AuthExpiredError || isAbortError(error) || signal?.aborted) {
      throw error;
    }
  }
  return credentials;
}

async function finalizeLocalImport({ backend, options, signal }) {
  await backend.ensureRunning({ signal });
  const raw = await backend.getLastLogin({ signal });
  if (!raw) {
    throw new InputError(
      "未找到本机厦小智登录态。请先打开厦小智客户端完成登录，或使用短信验证码登录。",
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
  await attachKeyBestEffort(backend, credentials, options, { signal });
  return toAuthSuccess(credentials);
}

async function finalizeSmsLogin({ backend, options, raw, signal }) {
  let credentials = normalizeCredentials(raw);
  let lastCredentials = null;
  const hasCritical = () =>
    Boolean(credentials.accessToken && credentials.macKey && credentials.expires);
  if (!hasCritical() || !credentials.tenantId) {
    try {
      const last = await backend.getLastLogin({ signal });
      if (last) {
        const candidate = normalizeCredentials(last);
        const rawUserId = credentials.userId || credentials.ownerUserId;
        if (!rawUserId || !candidate.userId || rawUserId === candidate.userId) {
          lastCredentials = candidate;
          credentials = normalizeCredentials(raw, candidate);
        } else if (!hasCritical()) {
          throw new InputError(
            "登录响应缺少必要凭据，且本机登录态属于其他账号，请重新登录。",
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
    if (
      error instanceof AuthExpiredError &&
      lastCredentials &&
      (!credentials.userId || credentials.userId === lastCredentials.userId)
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
  await attachKeyBestEffort(backend, verified, options, { signal });
  return toAuthSuccess(verified);
}

async function startSmsLoginServer({ backend, options, signal }) {
  const nonce = randomHex(16);
  const stateToken = randomHex(32);
  const lastSendByPhone = new Map();
  let port = 0;
  let closed = false;
  let settled = false;
  let loginInFlight = false;
  let resolveResult;
  let rejectResult;
  let timeoutTimer = null;
  const sendingPhones = new Set();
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
    signal?.removeEventListener?.("abort", onAbort);
    try {
      server.close();
    } catch {}
    const forceClose = setTimeout(() => {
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
    if (req.method === "GET" && url.pathname === "/favicon.ico") {
      res.writeHead(204, securityHeaders());
      res.end();
      return;
    }
    if (
      req.method === "POST" &&
      (url.pathname === "/api/send-code" || url.pathname === "/api/login")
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
      if (settled) {
        sendJson(res, 409, { ok: false, error: "登录已完成，请关闭此页面。" });
        return;
      }
      if (loginInFlight) {
        sendJson(res, 409, { ok: false, error: "正在登录，请稍候。" });
        return;
      }
      loginInFlight = true;
      try {
        await backend.ensureRunning({ signal: signal ?? undefined });
        const raw = await backend.loginBySms(phone, code, {
          signal: signal ?? undefined,
        });
        const success = await finalizeSmsLogin({
          backend,
          options,
          raw,
          signal: signal ?? undefined,
        });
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
        loginInFlight = false;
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

  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      server.once("error", onError);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", onError);
        resolve();
      });
    });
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
      error: "登录页面已超时，请重新发起短信登录。",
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
            "将读取本机厦小智客户端的登录状态。若本机未登录，请先打开厦小智完成登录，或改用短信验证码登录。",
          method: "auto",
          callback: async (_code, callbackContext = {}) => {
            const signal = callbackContext?.signal ?? context?.signal;
            try {
              return await finalizeLocalImport({ backend, options, signal });
            } catch (error) {
              if (isAbortError(error) || signal?.aborted) throw error;
              return {
                type: "failed",
                error: sanitizeMessage(
                  error?.userMessage ?? error?.message,
                  "读取本机登录态失败，请改用短信验证码登录。",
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
      label: "短信验证码登录",
      labels: {
        zh: "短信验证码登录",
        en: "Sign in with SMS code",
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
            "在浏览器打开的本地页面中输入手机号和短信验证码。登录成功后返回 Magpie 即可。",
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
                  "短信登录失败，请重试。",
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
        fresh.accessToken !== (storedAuth.access || storedAuth.accessToken) ||
        Number(fresh.expires) > Number(storedAuth.expires || 0);
      if (!changed) return undefined;
      const success = toAuthSuccess(fresh);
      const { type: _type, ...fields } = success;
      fields.localApiKey = String(storedAuth.localApiKey ?? "");
      fields.localApiKeyId = String(storedAuth.localApiKeyId ?? "");
      return fields;
    } catch {
      return undefined;
    }
  };
}
