import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { createBackendClient } from "../src/backend.mjs";
import { createLoginMethods } from "../src/login.mjs";
import { resolveOptions } from "../src/options.mjs";
import {
  createEnterprisePkce,
  enterpriseDisplayName,
  enterpriseStatus,
  extractEnterpriseCredentials,
  needsPhoneBinding,
  normalizeEnterpriseAttempt,
} from "../src/enterprise.mjs";
import {
  renderEnterpriseDonePage,
  renderEnterprisePhonePage,
  renderLoginPage,
} from "../src/login-page.mjs";
import { adaptPlatformBlockResponse } from "../src/platform-chat.mjs";
import { cancelBody } from "../src/http.mjs";
import {
  ApiError,
  AuthExpiredError,
  BackendUnavailableError,
} from "../src/errors.mjs";

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeFetch(handlers = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = String(init.method ?? "GET").toUpperCase();
    let body;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call = { url: parsed, path: parsed.pathname, method, headers: init.headers, body };
    calls.push(call);
    const handler =
      handlers[`${method} ${parsed.host}${parsed.pathname}`] ??
      handlers[`${method} ${parsed.pathname}`] ??
      handlers[parsed.pathname];
    if (!handler) return jsonResponse({ error: "not found" }, 404);
    return typeof handler === "function" ? handler(call) : handler;
  };
  return { fetchImpl, calls };
}

test("createEnterprisePkce 生成 S256 challenge 与独立 state", () => {
  const pkce = createEnterprisePkce();
  assert.match(pkce.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pkce.state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pkce.challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(pkce.verifier, pkce.state);
  assert.equal(
    pkce.challenge,
    createHash("sha256").update(pkce.verifier).digest("base64url"),
  );
});

test("normalizeEnterpriseAttempt 校验登录地址与事务字段", () => {
  const attempt = normalizeEnterpriseAttempt({
    attemptId: "attempt-1",
    attemptToken: "token-1",
    authorizeUrl: "https://fxz.cmfj-ai.com/auth?state=x",
    status: "WAITING_AUTH",
    version: 2,
    expiresAt: 123,
    callbackMode: "CLOUD_HTTPS",
  });
  assert.equal(attempt.attemptId, "attempt-1");
  assert.equal(attempt.attemptToken, "token-1");
  assert.equal(attempt.status, "WAITING_AUTH");
  assert.equal(attempt.expiresAt, 123);

  assert.throws(
    () =>
      normalizeEnterpriseAttempt({
        attemptId: "a",
        authorizeUrl: "https://fxz.cmfj-ai.com/auth",
      }),
    /登录地址/,
  );
  assert.throws(
    () =>
      normalizeEnterpriseAttempt({
        attemptId: "a",
        attemptToken: "t",
        authorizeUrl: "http://fxz.cmfj-ai.com/auth",
      }),
    /不安全/,
  );
  assert.throws(
    () =>
      normalizeEnterpriseAttempt({
        attemptId: "a",
        attemptToken: "t",
        authorizeUrl: "https://user:pass@fxz.cmfj-ai.com/auth",
      }),
    /不安全/,
  );
});

test("extractEnterpriseCredentials 兼容嵌套凭据与手机号绑定状态", () => {
  const credentials = extractEnterpriseCredentials({
    status: "RESULT_READY",
    result: {
      credentials: {
        access_token: "access",
        mac_key: "mac",
        expires_at: 1893456000,
        user_id: "1001",
      },
      tenantId: "10",
    },
  });
  assert.equal(credentials.access_token, "access");
  assert.equal(credentials.mac_key, "mac");
  assert.equal(credentials.tenantId, "10");
  assert.equal(credentials.loginTenantId, "10");
  assert.equal(extractEnterpriseCredentials({ status: "NEED_PHONE" }), null);

  assert.equal(needsPhoneBinding({ status: "need_phone" }), true);
  assert.equal(needsPhoneBinding({ status: "RESULT_READY" }), false);
  assert.equal(enterpriseStatus({ result: { status: "LOGIN_SUCCEEDED" } }), "LOGIN_SUCCEEDED");
  assert.equal(
    enterpriseDisplayName({ data: { displayName: "厦大老师" } }),
    "厦大老师",
  );
  assert.equal(enterpriseDisplayName({ displayName: "厦大老师" }), "厦大老师");
});

test("backend remote 模式直接使用云端", async () => {
  const { fetchImpl, calls } = makeFetch({
    "GET /api/desktop/health": () => jsonResponse({ status: "ok" }),
  });
  const backend = createBackendClient({
    options: resolveOptions(
      {},
      {
        backendMode: "remote",
        remoteBackendURL: "https://fxz.example.com",
      },
    ),
    fetchImpl,
  });
  assert.equal(backend.publicBaseURL, "https://fxz.example.com");
  assert.equal(await backend.ensureRunning(), true);
  assert.equal(backend.mode, "remote");
  const health = calls.find((call) => call.path === "/api/desktop/health");
  assert.equal(health.url.host, "fxz.example.com");
  assert.equal(health.headers.get("x-client-type"), "DESKTOP");
  assert.equal(health.headers.get("x-source-system"), "FXZ-DESKTOP");
  assert.equal(health.headers.get("x-fxz-network-profile"), "school");
  assert.ok(health.headers.get("x-install-id"));
  assert.equal(health.headers.get("request-url"), health.url.href);
  assert.equal(await backend.getLastLogin(), null);
});

test("backend auto 模式无客户端时回退云端", async () => {
  const { fetchImpl, calls } = makeFetch({
    "GET 127.0.0.1:18530/api/desktop/health": () => {
      throw new TypeError("fetch failed");
    },
    "GET fxz.example.com/api/desktop/health": () => jsonResponse({ status: "ok" }),
  });
  const backend = createBackendClient({
    options: resolveOptions(
      {},
      {
        backendMode: "auto",
        remoteBackendURL: "https://fxz.example.com",
      },
    ),
    fetchImpl,
  });
  assert.equal(await backend.ensureRunning(), true);
  assert.equal(backend.mode, "remote");
  assert.equal(backend.publicBaseURL, "https://fxz.example.com");
  assert.ok(calls.some((call) => call.url.host === "fxz.example.com"));
});

test("backend 企业接口使用云端地址、事务头与加密手机号", async () => {
  const attemptResponse = {
    code: 200,
    data: {
      attemptId: "attempt-1",
      attemptToken: "attempt-token",
      authorizeUrl: "https://fxz.example.com/authorize?state=x",
      status: "WAITING_AUTH",
      expiresAt: 123,
    },
  };
  const { fetchImpl, calls } = makeFetch({
    "GET /api/desktop/health": () => jsonResponse({ status: "ok" }),
    "GET /uni-interface-service/assistant/auth/enterprise/organizations": () =>
      jsonResponse({ code: 200, data: [{ tenantId: "10", tenantName: "厦门大学", authConfigured: true }] }),
    "POST /uni-interface-service/assistant/auth/enterprise/desktop/attempts": () =>
      jsonResponse(attemptResponse),
    "POST /uni-interface-service/assistant/auth/enterprise/desktop/attempts/attempt-1/claim": () =>
      jsonResponse({ code: 200, data: { status: "RESULT_READY", credentials: { accessToken: "a", macKey: "m" } } }),
    "POST /uni-interface-service/assistant/auth/enterprise/desktop/attempts/attempt-1/ack": () =>
      jsonResponse({ code: 200, data: { acknowledged: true } }),
    "POST /uni-interface-service/assistant/auth/enterprise/desktop/attempts/attempt-1/phone/sms": () =>
      jsonResponse({ code: 0 }),
    "POST /uni-interface-service/assistant/auth/enterprise/desktop/attempts/attempt-1/phone/bind-sms": () =>
      jsonResponse({ code: 200, data: { status: "RESULT_READY" } }),
    "POST /uni-interface-service/assistant/auth/enterprise/desktop/attempts/attempt-1/result": () =>
      jsonResponse({ code: 200, data: { status: "LOGIN_SUCCEEDED" } }),
    "POST /uni-interface-service/assistant/auth/enterprise/desktop/attempts/attempt-1/resume": () =>
      jsonResponse({ code: 200, data: { status: "RESTART_REQUIRED" } }),
    "POST /uni-interface-service/assistant/auth/enterprise/desktop/attempts/attempt-1/cancel": () =>
      jsonResponse({ code: 200, data: { cancelled: true } }),
  });
  const backend = createBackendClient({
    options: resolveOptions(
      {},
      {
        backendMode: "remote",
        remoteBackendURL: "https://fxz.example.com",
      },
    ),
    fetchImpl,
  });
  await backend.ensureRunning();

  const organizations = await backend.searchEnterpriseOrganizations({
    keyword: "厦门大学",
    profile: "school",
  });
  assert.equal(organizations[0].tenantId, "10");
  const orgCall = calls.find((call) => call.path.endsWith("/organizations"));
  assert.equal(orgCall.url.searchParams.get("keyword"), "厦门大学");
  assert.equal(orgCall.url.searchParams.get("profile"), "school");
  assert.equal(orgCall.url.searchParams.get("page"), "1");

  const attempt = await backend.createEnterpriseAttempt({
    tenantId: "10",
    state: "state-1",
    challenge: "challenge-1",
    redirectUri: "http://127.0.0.1:18520/api/desktop/auth/enterprise/oauth/callback",
  });
  assert.equal(attempt.attemptId, "attempt-1");
  const attemptCall = calls.find((call) => call.path.endsWith("/desktop/attempts"));
  assert.deepEqual(attemptCall.body, {
    tenantId: "10",
    state: "state-1",
    challenge: "challenge-1",
    redirectUri: "http://127.0.0.1:18520/api/desktop/auth/enterprise/oauth/callback",
  });
  assert.equal(attemptCall.headers.get("x-client-type"), "DESKTOP");

  const claim = await backend.claimEnterpriseAttempt({
    attemptId: "attempt-1",
    attemptToken: "attempt-token",
    completion: "completion-1",
    verifier: "verifier-1",
  });
  assert.equal(claim.status, "RESULT_READY");
  const claimCall = calls.find((call) => call.path.endsWith("/claim"));
  assert.equal(claimCall.headers.get("x-fxz-enterprise-attempt"), "attempt-token");
  assert.deepEqual(claimCall.body, { completion: "completion-1", verifier: "verifier-1" });

  const ack = await backend.ackEnterpriseAttempt("attempt-1", "attempt-token");
  assert.equal(ack.acknowledged, true);
  const ackCall = calls.find((call) => call.path.endsWith("/ack"));
  assert.equal(ackCall.headers.get("x-fxz-enterprise-attempt"), "attempt-token");
  assert.deepEqual(ackCall.body, {});

  const smsResult = await backend.sendEnterpriseSmsCode(
    "attempt-1",
    "attempt-token",
    "13800138000",
  );
  assert.deepEqual(smsResult, {});
  const smsCall = calls.find((call) => call.path.endsWith("/phone/sms"));
  assert.equal(Buffer.from(smsCall.body.phone, "base64").length, 128);
  assert.equal(smsCall.body.clientType, "DESKTOP");
  assert.equal(smsCall.headers.get("x-fxz-enterprise-attempt"), "attempt-token");

  await backend.bindEnterprisePhone("attempt-1", "attempt-token", "13800138000", "123456");
  const bindCall = calls.find((call) => call.path.endsWith("/phone/bind-sms"));
  assert.equal(bindCall.body.smsCode, "123456");
  assert.equal(bindCall.body.loginType, "SMS");
  assert.equal(Buffer.from(bindCall.body.phone, "base64").length, 128);

  const result = await backend.getEnterpriseResult("attempt-1", "attempt-token");
  assert.equal(result.status, "LOGIN_SUCCEEDED");
  const resume = await backend.resumeEnterpriseAttempt("attempt-1", "attempt-token");
  assert.equal(resume.status, "RESTART_REQUIRED");
  const cancel = await backend.cancelEnterpriseAttempt("attempt-1", "attempt-token");
  assert.equal(cancel.cancelled, true);
});

test("backend 云端平台模型网关使用 MAC 签名直连 /v1/fxz/completions", async () => {
  const { fetchImpl, calls } = makeFetch({
    "GET /api/desktop/health": () => jsonResponse({ status: "ok" }),
    "POST fxz.example.com/v1/fxz/completions": () =>
      jsonResponse({ choices: [{ message: { content: "ok" } }] }),
  });
  const backend = createBackendClient({
    options: resolveOptions(
      {},
      {
        backendMode: "remote",
        remoteBackendURL: "https://fxz.example.com",
      },
    ),
    fetchImpl,
  });
  await backend.ensureRunning();
  const credentials = {
    accessToken: "cloud-access",
    macKey: "cloud-mac",
    refreshToken: "cloud-refresh",
    tenantId: "10",
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    authMode: "LOCAL_SMS",
  };
  const body = {
    model: "aq-gateway-deepseek-v4-flash_xiamendx",
    conversationId: "magpie-probe-1",
    messages: [{ role: "user", content: "hi" }],
  };
  const block = await backend.chatPlatformCloudBlock(credentials, body);
  assert.equal(block.status, 200);
  const stream = await backend.chatPlatformCloudStream(credentials, body);
  assert.equal(stream.status, 200);

  const blockCall = calls.find((call) => call.path === "/v1/fxz/completions" && call.body.stream === false);
  assert.equal(blockCall.url.host, "fxz.example.com");
  assert.equal(blockCall.method, "POST");
  assert.equal(blockCall.headers.get("x-fxz-auth-access-token"), "cloud-access");
  assert.equal(blockCall.headers.get("x-fxz-auth-mac-key"), null);
  assert.equal(blockCall.headers.get("x-fxz-auth-refresh-token"), null);
  assert.ok(blockCall.headers.get("x-install-id"));
  assert.match(blockCall.headers.get("authorization"), /^MAC id="cloud-access",nonce=".+",mac=".+"$/);
  assert.equal(blockCall.headers.has("authorization-bearer"), false);
  assert.equal(blockCall.body.model, body.model);
  assert.equal(blockCall.body.conversationId, body.conversationId);
  assert.deepEqual(blockCall.body.messages, body.messages);

  const streamCall = calls.find((call) => call.path === "/v1/fxz/completions" && call.body.stream === true);
  assert.equal(streamCall.headers.get("accept"), "text/event-stream");
  assert.equal(streamCall.headers.get("x-fxz-auth-mac-key"), null);
  assert.equal(streamCall.headers.get("x-fxz-auth-refresh-token"), null);
  assert.ok(streamCall.headers.get("x-install-id"));
  await cancelBody(block);
  await stream.text();
});

test("backend 云端平台模型非流式请求带 60 秒兜底超时", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let capturedSignal = null;
    const fetchImpl = async (_url, init) => {
      capturedSignal = init.signal;
      return await new Promise((_resolve, reject) => {
        if (init.signal.aborted) return reject(init.signal.reason);
        init.signal.addEventListener(
          "abort",
          () => reject(init.signal.reason),
          { once: true },
        );
      });
    };
    const backend = createBackendClient({
      options: resolveOptions(
        {},
        {
          backendMode: "remote",
          remoteBackendURL: "https://fxz.example.com",
          requestTimeoutMs: 1000,
        },
      ),
      fetchImpl,
    });
    const pending = backend.chatPlatformCloudBlock(
      { accessToken: "cloud-access", macKey: "cloud-mac", tenantId: "10" },
      {
        model: "aq-gateway-deepseek-v4-flash_xiamendx",
        messages: [{ role: "user", content: "hi" }],
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(capturedSignal);
    assert.equal(capturedSignal.aborted, false);
    t.mock.timers.tick(59_000);
    assert.equal(capturedSignal.aborted, false);
    t.mock.timers.tick(1_000);
    assert.equal(capturedSignal.aborted, true);
    await assert.rejects(
      () => pending,
      (error) =>
        error?.code === "BACKEND_UNAVAILABLE" &&
        /请求超时/.test(error.userMessage),
    );
  } finally {
    t.mock.timers.reset();
  }
});

test("登录页包含厦大企业入口，绑定手机页转义账号名", () => {
  const html = renderLoginPage({ nonce: "nonce-1", state: "state-1" });
  assert.match(html, /厦大企业登录/);
  assert.match(html, /\/api\/enterprise\/start/);
  assert.match(html, /厦门大学统一身份认证/);
  assert.match(html, /短信验证码/);

  const phonePage = renderEnterprisePhonePage({
    nonce: "nonce-1",
    state: "state-1",
    displayName: "<厦大老师>",
  });
  assert.match(phonePage, /&lt;厦大老师&gt;/);
  assert.match(phonePage, /\/api\/enterprise\/send-code/);
  assert.match(phonePage, /\/api\/enterprise\/bind-phone/);

  const placeholderPage = renderEnterprisePhonePage({
    nonce: "nonce-1",
    state: "state-1",
    displayName: "__STATE__ __NONCE__",
  });
  assert.match(
    placeholderPage,
    /已识别账号：<strong>__STATE__ __NONCE__<\/strong>/,
  );
});

test("企业完成页单次替换占位符并保留替换元字符", () => {
  const html = renderEnterpriseDonePage({
    nonce: "nonce-1",
    title: "__ACCOUNT_NAME__ __DONE_MESSAGE__ $& $` $' $$",
    accountName: "__DONE_MESSAGE__ __NONCE__ $& $` $' $$",
    message: "__ACCOUNT_NAME__ __NONCE__ $& $` $' $$",
  });
  assert.ok(
    html.includes(
      "<h2>__ACCOUNT_NAME__ __DONE_MESSAGE__ $&amp; $` $&#39; $$</h2>",
    ),
  );
  assert.ok(
    html.includes(
      "<strong>__DONE_MESSAGE__ __NONCE__ $&amp; $` $&#39; $$</strong>",
    ),
  );
  assert.ok(
    html.includes(
      "<p>__ACCOUNT_NAME__ __NONCE__ $&amp; $` $&#39; $$</p>",
    ),
  );
  assert.match(html, /<style nonce="nonce-1">/);
});

test("企业短信接口映射业务错误码", async () => {
  const { fetchImpl } = makeFetch({
    "POST /uni-interface-service/assistant/auth/enterprise/desktop/attempts/attempt-1/phone/sms": () =>
      jsonResponse({ code: 400001, message: "手机号格式错误" }),
  });
  const backend = createBackendClient({
    options: resolveOptions(
      {},
      {
        backendMode: "remote",
        remoteBackendURL: "https://fxz.example.com",
      },
    ),
    fetchImpl,
  });
  await assert.rejects(
    () =>
      backend.sendEnterpriseSmsCode(
        "attempt-1",
        "attempt-token",
        "13800138000",
      ),
    (error) => error.status === 400 && /手机号格式错误/.test(error.message),
  );
});

test("远程后端、本地后端与企业基址拒绝非回环明文 HTTP", () => {
  const opts = resolveOptions(
    {},
    {
      remoteBackendURL: "http://evil.example.com",
      enterpriseBaseURL: "http://evil.example.com",
    },
  );
  assert.equal(opts.remoteBackendURL, "https://fxz.cmfj-ai.com");
  assert.equal(opts.enterpriseBaseURL, "https://fxz.cmfj-ai.com");
  const loopback = resolveOptions(
    {},
    {
      remoteBackendURL: "http://127.0.0.1:19999",
      enterpriseBaseURL: "http://localhost:19999",
    },
  );
  assert.equal(loopback.remoteBackendURL, "http://127.0.0.1:19999");
  assert.equal(loopback.enterpriseBaseURL, "http://localhost:19999");

  const remoteBackend = resolveOptions(
    {},
    { backendURL: "http://evil.example.com", allowRemoteBackend: true },
  );
  assert.equal(remoteBackend.backendURL, "http://127.0.0.1:18530");
  const secureBackend = resolveOptions(
    {},
    { backendURL: "https://backend.example.com", allowRemoteBackend: true },
  );
  assert.equal(secureBackend.backendURL, "https://backend.example.com");
  const loopbackBackend = resolveOptions(
    {},
    { backendURL: "http://127.0.0.1:19999", allowRemoteBackend: true },
  );
  assert.equal(loopbackBackend.backendURL, "http://127.0.0.1:19999");
});

function makeEnterpriseBackend(overrides = {}) {
  const calls = {
    organizations: [],
    attempts: [],
    claims: [],
    acked: [],
    sms: [],
    binds: [],
    currentUser: 0,
    cancelled: [],
  };
  const backend = {
    baseURL: "https://fxz.example.com",
    ensureRunning: async () => true,
    searchEnterpriseOrganizations: async (query) => {
      calls.organizations.push(query);
      return [{ tenantId: "10", tenantName: "厦门大学", authConfigured: true }];
    },
    createEnterpriseAttempt: async (args) => {
      calls.attempts.push(args);
      return {
        attemptId: "attempt-1",
        attemptToken: "attempt-token",
        authorizeUrl: "https://fxz.example.com/authorize?state=cloud",
        status: "WAITING_AUTH",
        expiresAt: Date.now() + 600000,
        version: "1",
        callbackMode: "CLOUD_HTTPS",
      };
    },
    claimEnterpriseAttempt: async (args) => {
      calls.claims.push(args);
      return {
        status: "RESULT_READY",
        credentials: {
          accessToken: "enterprise-access",
          macKey: "enterprise-mac",
          refreshToken: "enterprise-refresh",
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
          userId: "2002",
          tenantId: "10",
          displayName: "厦大老师",
        },
      };
    },
    ackEnterpriseAttempt: async (attemptId, attemptToken) => {
      calls.acked.push({ attemptId, attemptToken });
      return { acknowledged: true };
    },
    sendEnterpriseSmsCode: async (attemptId, attemptToken, phone) => {
      calls.sms.push({ attemptId, attemptToken, phone });
      return {};
    },
    bindEnterprisePhone: async (attemptId, attemptToken, phone, code) => {
      calls.binds.push({ attemptId, attemptToken, phone, code });
      return {
        status: "RESULT_READY",
        credentials: {
          accessToken: "enterprise-access",
          macKey: "enterprise-mac",
          refreshToken: "enterprise-refresh",
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
          userId: "2002",
          tenantId: "10",
          displayName: "厦大老师",
        },
      };
    },
    getEnterpriseResult: async () => ({ status: "LOGIN_SUCCEEDED" }),
    cancelEnterpriseAttempt: async (attemptId, attemptToken) => {
      calls.cancelled.push({ attemptId, attemptToken });
      return { cancelled: true };
    },
    getCurrentUser: async () => {
      calls.currentUser += 1;
      return { userId: "2002", displayName: "厦大老师", tenantId: "10" };
    },
    ...overrides,
  };
  return { backend, calls };
}

async function startEnterpriseLogin(methods) {
  const method = methods.find((item) => item.label.includes("企业"));
  const controller = new AbortController();
  const session = await method.authorize({}, { signal: controller.signal });
  const url = new URL(session.url);
  assert.ok(Number(url.port) > 0 && Number(url.port) <= 65535, `无效登录端口：${url.href}`);
  const state = url.searchParams.get("state");
  const callbackPromise = session.callback("", {});
  return { session, url, state, controller, callbackPromise };
}

test("企业登录自定义租户关键字精确匹配启用认证的租户", async () => {
  const { backend, calls } = makeEnterpriseBackend({
    searchEnterpriseOrganizations: async (query) => {
      calls.organizations.push(query);
      return [
        { tenantId: "77", tenantName: "其他学院", authConfigured: true },
        { tenantId: "42", tenantName: "测试学院", authConfigured: true },
      ];
    },
  });
  assert.equal(resolveOptions({}, {}).enterpriseTenantId, "10");
  const options = resolveOptions({}, { enterpriseTenantKeyword: "测试学院" });
  assert.equal(options.enterpriseTenantId, "");
  const methods = createLoginMethods({
    backend,
    options: { ...options, enterpriseCallbackPorts: [0] },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    const payload = await start.json();
    assert.equal(payload.tenantName, "测试学院");
    assert.equal(calls.organizations[0].keyword, "测试学院");
    assert.equal(calls.attempts.length, 1);
    assert.equal(calls.attempts[0].tenantId, "42");
  } finally {
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("企业登录自定义租户关键字不精确或搜索失败时拒绝回退", async (t) => {
  const cases = [
    [
      "无精确匹配",
      async () => [
        { tenantId: "77", tenantName: "其他学院", authConfigured: true },
      ],
    ],
    [
      "精确匹配未启用认证",
      async () => [
        { tenantId: "42", tenantName: "测试学院", authConfigured: false },
        { tenantId: "77", tenantName: "其他学院", authConfigured: true },
      ],
    ],
    [
      "搜索失败",
      async () => {
        throw new Error("search failed");
      },
    ],
  ];
  for (const [name, search] of cases) {
    await t.test(name, async () => {
      const { backend, calls } = makeEnterpriseBackend({
        searchEnterpriseOrganizations: search,
      });
      const options = resolveOptions({}, { enterpriseTenantKeyword: "测试学院" });
      const methods = createLoginMethods({
        backend,
        options: { ...options, enterpriseCallbackPorts: [0] },
      });
      const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
      try {
        const headers = { "content-type": "application/json", "x-login-state": state };
        const start = await fetch(`${url.origin}/api/enterprise/start`, {
          method: "POST",
          headers,
          body: JSON.stringify({ state }),
        });
        assert.equal(start.status, 400);
        const payload = await start.json();
        assert.equal(payload.ok, false);
        assert.match(payload.error, /租户/);
        assert.equal(calls.attempts.length, 0);
      } finally {
        controller.abort();
        await callbackPromise.catch(() => {});
      }
    });
  }
});

test("企业登录自定义租户搜索认证失效时优先透传", async () => {
  const { backend, calls } = makeEnterpriseBackend({
    searchEnterpriseOrganizations: async () => {
      throw new AuthExpiredError();
    },
  });
  const options = resolveOptions({}, { enterpriseTenantKeyword: "测试学院" });
  const methods = createLoginMethods({
    backend,
    options: { ...options, enterpriseCallbackPorts: [0] },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-login-state": state },
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 401);
    const payload = await start.json();
    assert.equal(payload.ok, false);
    assert.match(payload.error, /登录已失效/);
    assert.equal(calls.attempts.length, 0);
  } finally {
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("企业登录默认租户与显式租户 ID 保留搜索失败回退", async (t) => {
  const cases = [
    ["默认关键字", {}, "10"],
    ["显式租户 ID", { enterpriseTenantKeyword: "测试学院", enterpriseTenantId: "88" }, "88"],
  ];
  for (const [name, supplied, expectedTenantId] of cases) {
    await t.test(name, async () => {
      const { backend, calls } = makeEnterpriseBackend({
        searchEnterpriseOrganizations: async () => {
          throw new Error("search failed");
        },
      });
      const options = resolveOptions({}, supplied);
      const methods = createLoginMethods({
        backend,
        options: { ...options, enterpriseCallbackPorts: [0] },
      });
      const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
      try {
        const headers = { "content-type": "application/json", "x-login-state": state };
        const start = await fetch(`${url.origin}/api/enterprise/start`, {
          method: "POST",
          headers,
          body: JSON.stringify({ state }),
        });
        assert.equal(start.status, 200);
        await start.json();
        assert.equal(calls.attempts.length, 1);
        assert.equal(calls.attempts[0].tenantId, expectedTenantId);
      } finally {
        controller.abort();
        await callbackPromise.catch(() => {});
      }
    });
  }
});

test("企业登录：跳转厦大认证并回调换票", async () => {
  const { backend, calls } = makeEnterpriseBackend();
  const methods = createLoginMethods({
    backend,
    options: { enterpriseTenantKeyword: "厦门大学", networkProfile: "school", enterpriseCallbackPorts: [0] },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    const startPayload = await start.json();
    assert.equal(startPayload.ok, true);
    assert.equal(startPayload.authorizeUrl, "https://fxz.example.com/authorize?state=cloud");
    assert.equal(startPayload.tenantName, "厦门大学");
    assert.equal(calls.attempts.length, 1);
    const redirectUri = new URL(calls.attempts[0].redirectUri);
    assert.equal(redirectUri.hostname, "127.0.0.1");
    assert.equal(redirectUri.port, url.port);
    assert.equal(calls.attempts[0].tenantId, "10");

    const completion = "c".repeat(43);
    const callback = await fetch(
      `${url.origin}/api/desktop/auth/enterprise/oauth/callback?completion=${completion}&state=${calls.attempts[0].state}`,
    );
    assert.equal(callback.status, 200);
    const html = await callback.text();
    assert.match(html, /登录成功/);
    const result = await callbackPromise;
    assert.equal(result.type, "success");
    assert.equal(result.access, "enterprise-access");
    assert.equal(result.macKey, "enterprise-mac");
    assert.equal(result.uid, "2002");
    assert.equal(result.displayName, "厦大老师");
    assert.equal(calls.claims.length, 1);
    assert.equal(calls.claims[0].completion, completion);
    assert.equal(calls.claims[0].attemptToken, "attempt-token");
    assert.equal(calls.currentUser, 1);
    assert.deepEqual(calls.acked, [
      { attemptId: "attempt-1", attemptToken: "attempt-token" },
    ]);
    assert.deepEqual(calls.cancelled, []);
  } finally {
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("企业登录回调等待取消会取消云端事务", async () => {
  const { backend, calls } = makeEnterpriseBackend();
  const methods = createLoginMethods({
    backend,
    options: { enterpriseTenantKeyword: "厦门大学", enterpriseCallbackPorts: [0] },
  });
  const method = methods.find((item) => item.label.includes("企业"));
  const controller = new AbortController();
  const authorization = await method.authorize({}, { signal: controller.signal });
  const callbackController = new AbortController();
  const callbackPromise = authorization.callback("", { signal: callbackController.signal });
  const url = new URL(authorization.url);
  const state = url.searchParams.get("state");
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    await start.json();
    const rejected = assert.rejects(
      () => callbackPromise,
      (error) => error?.name === "AbortError",
    );
    callbackController.abort();
    await rejected;
    assert.deepEqual(calls.cancelled, [
      { attemptId: "attempt-1", attemptToken: "attempt-token" },
    ]);
  } finally {
    callbackController.abort();
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("企业登录取消会取消云端事务", async () => {
  const { backend, calls } = makeEnterpriseBackend();
  const methods = createLoginMethods({
    backend,
    options: { enterpriseTenantKeyword: "厦门大学", enterpriseCallbackPorts: [0] },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    await start.json();
    const rejected = assert.rejects(
      () => callbackPromise,
      (error) => error?.name === "AbortError",
    );
    controller.abort();
    await rejected;
    assert.deepEqual(calls.cancelled, [
      { attemptId: "attempt-1", attemptToken: "attempt-token" },
    ]);
  } finally {
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("企业登录超时会取消云端事务", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { backend, calls } = makeEnterpriseBackend();
  const methods = createLoginMethods({
    backend,
    options: { enterpriseTenantKeyword: "厦门大学", enterpriseCallbackPorts: [0] },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    await start.json();
    t.mock.timers.tick(10 * 60 * 1000);
    const result = await callbackPromise;
    assert.equal(result.type, "failed");
    assert.match(result.error, /超时/);
    assert.deepEqual(calls.cancelled, [
      { attemptId: "attempt-1", attemptToken: "attempt-token" },
    ]);
  } finally {
    controller.abort();
    await callbackPromise.catch(() => {});
    t.mock.timers.reset();
  }
});

test("企业登录未完成时改用短信登录会取消企业事务", async () => {
  const { backend, calls } = makeEnterpriseBackend({
    loginBySms: async () => ({
      accessToken: "sms-access",
      macKey: "sms-mac",
      refreshToken: "sms-refresh",
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      userId: "3003",
      tenantId: "10",
    }),
    getCurrentUser: async () => ({
      userId: "3003",
      displayName: "短信用户",
      tenantId: "10",
    }),
  });
  const methods = createLoginMethods({
    backend,
    options: { enterpriseTenantKeyword: "厦门大学", enterpriseCallbackPorts: [0] },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    await start.json();

    const sms = await fetch(`${url.origin}/api/login`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        phone: "13800138000",
        code: "123456",
        state,
      }),
    });
    assert.equal(sms.status, 200);
    assert.equal((await sms.json()).ok, true);
    const result = await callbackPromise;
    assert.equal(result.type, "success");
    assert.equal(result.uid, "3003");
    assert.deepEqual(calls.cancelled, [
      { attemptId: "attempt-1", attemptToken: "attempt-token" },
    ]);
  } finally {
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("企业登录：ack 失败不影响登录成功", async () => {
  const { backend, calls } = makeEnterpriseBackend({
    ackEnterpriseAttempt: async () => {
      throw new Error("ack unavailable");
    },
  });
  const methods = createLoginMethods({
    backend,
    options: {
      enterpriseTenantKeyword: "厦门大学",
      networkProfile: "school",
      enterpriseCallbackPorts: [0],
    },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    await start.json();
    const completion = "f".repeat(43);
    const callback = await fetch(
      `${url.origin}/api/desktop/auth/enterprise/oauth/callback?completion=${completion}&state=${calls.attempts[0].state}`,
    );
    assert.equal(callback.status, 200);
    assert.match(await callback.text(), /登录成功/);
    const result = await callbackPromise;
    assert.equal(result.type, "success");
    assert.equal(result.access, "enterprise-access");
    assert.equal(calls.claims.length, 1);
  } finally {
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("企业登录：/relay 回调严格校验 state 并完成换票", async () => {
  const { backend, calls } = makeEnterpriseBackend();
  const methods = createLoginMethods({
    backend,
    options: {
      enterpriseTenantKeyword: "厦门大学",
      networkProfile: "school",
      enterpriseCallbackPorts: [0],
    },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    await start.json();
    const completion = "e".repeat(43);
    const validState = calls.attempts[0].state;
    const forgedState = "r".repeat(43);
    assert.notEqual(forgedState, validState);

    const empty = await fetch(
      `${url.origin}/api/desktop/auth/enterprise/oauth/relay?completion=${completion}&state=`,
    );
    assert.equal(empty.status, 200);
    assert.match(await empty.text(), /状态校验失败/);

    const forged = await fetch(
      `${url.origin}/api/desktop/auth/enterprise/oauth/relay?completion=${completion}&state=${forgedState}`,
    );
    assert.equal(forged.status, 200);
    assert.match(await forged.text(), /状态校验失败/);

    const callback = await fetch(
      `${url.origin}/api/desktop/auth/enterprise/oauth/relay?completion=${completion}&state=${validState}`,
    );
    assert.equal(callback.status, 200);
    assert.match(await callback.text(), /登录成功/);
    const result = await callbackPromise;
    assert.equal(result.type, "success");
    assert.equal(result.access, "enterprise-access");
    assert.equal(calls.claims.length, 1);
    assert.equal(calls.claims[0].completion, completion);
    assert.equal(calls.claims[0].attemptToken, "attempt-token");
  } finally {
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("企业登录 NEED_PHONE 时通过短信绑定手机号完成登录", async () => {
  const { backend, calls } = makeEnterpriseBackend({
    claimEnterpriseAttempt: async () => ({
      status: "NEED_PHONE",
      displayName: "厦大老师",
    }),
  });
  const methods = createLoginMethods({
    backend,
    options: { enterpriseTenantKeyword: "厦门大学", networkProfile: "school", enterpriseCallbackPorts: [0] },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    await start.json();

    const completion = "d".repeat(43);
    const callback = await fetch(
      `${url.origin}/api/desktop/auth/enterprise/oauth/callback?completion=${completion}&state=${calls.attempts[0].state}`,
    );
    assert.equal(callback.status, 200);
    const phonePage = await callback.text();
    assert.match(phonePage, /绑定手机号/);

    const smsResponse = await fetch(`${url.origin}/api/enterprise/send-code`, {
      method: "POST",
      headers,
      body: JSON.stringify({ phone: "13800138000", state }),
    });
    assert.equal(smsResponse.status, 200);
    assert.deepEqual(await smsResponse.json(), { ok: true, message: "验证码已发送" });
    assert.equal(calls.sms.length, 1);
    assert.equal(calls.sms[0].attemptId, "attempt-1");
    assert.equal(calls.sms[0].attemptToken, "attempt-token");

    const bindResponse = await fetch(`${url.origin}/api/enterprise/bind-phone`, {
      method: "POST",
      headers,
      body: JSON.stringify({ phone: "13800138000", code: "123456", state }),
    });
    assert.equal(bindResponse.status, 200);
    const bindPayload = await bindResponse.json();
    assert.equal(bindPayload.ok, true);
    assert.equal(bindPayload.displayName, "厦大老师");
    assert.equal(calls.binds.length, 1);
    assert.equal(calls.binds[0].code, "123456");

    const result = await callbackPromise;
    assert.equal(result.type, "success");
    assert.equal(result.access, "enterprise-access");
    assert.equal(calls.currentUser, 1);
  } finally {
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("企业 OAuth 回调并发时只执行一次 claim", async () => {
  let releaseClaim;
  const claimGate = new Promise((resolve) => {
    releaseClaim = resolve;
  });
  let claimCalls = 0;
  let claimSignal = null;
  const { backend, calls } = makeEnterpriseBackend({
    claimEnterpriseAttempt: async (args) => {
      claimCalls += 1;
      claimSignal = args.signal;
      await claimGate;
      return {
        status: "RESULT_READY",
        credentials: {
          accessToken: "enterprise-access",
          macKey: "enterprise-mac",
          refreshToken: "enterprise-refresh",
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
          userId: "2002",
          tenantId: "10",
          displayName: "厦大老师",
        },
      };
    },
  });
  const methods = createLoginMethods({
    backend,
    options: {
      enterpriseTenantKeyword: "厦门大学",
      networkProfile: "school",
      enterpriseCallbackPorts: [0],
    },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    await start.json();
    const completion = "f".repeat(43);
    const callbackUrl = `${url.origin}/api/desktop/auth/enterprise/oauth/callback?completion=${completion}&state=${calls.attempts[0].state}`;

    const first = fetch(callbackUrl);
    for (let i = 0; i < 100 && claimCalls === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(claimCalls, 1);
    assert.ok(claimSignal);

    const second = await fetch(callbackUrl);
    assert.equal(second.status, 200);
    assert.match(await second.text(), /正在处理中/);
    assert.equal(claimCalls, 1);

    releaseClaim();
    const firstResponse = await first;
    assert.equal(firstResponse.status, 200);
    assert.match(await firstResponse.text(), /登录成功/);
    const result = await callbackPromise;
    assert.equal(result.type, "success");
    assert.equal(result.access, "enterprise-access");
    assert.equal(claimCalls, 1);
  } finally {
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("企业登录验证凭据返回 401 时不吞掉 AuthExpiredError", async () => {
  const { backend, calls } = makeEnterpriseBackend({
    getCurrentUser: async () => {
      throw new AuthExpiredError();
    },
  });
  const methods = createLoginMethods({
    backend,
    options: {
      enterpriseTenantKeyword: "厦门大学",
      networkProfile: "school",
      enterpriseCallbackPorts: [0],
    },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    await start.json();
    const callback = await fetch(
      `${url.origin}/api/desktop/auth/enterprise/oauth/callback?completion=${"g".repeat(43)}&state=${calls.attempts[0].state}`,
    );
    assert.equal(callback.status, 200);
    const html = await callback.text();
    assert.match(html, /登录已失效/);
    assert.match(html, /企业登录未完成/);
  } finally {
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("企业回调结果查询透传取消、认证、服务错误并容忍其他查询错误", async (t) => {
  const cases = [
    ["AbortError", new DOMException("Aborted", "AbortError"), /企业登录已取消/],
    ["AuthExpiredError", new AuthExpiredError(), /登录已失效/],
    [
      "BackendUnavailableError",
      new BackendUnavailableError("云端暂不可用"),
      /云端暂不可用/,
    ],
    [
      "其他错误",
      new ApiError({ status: 502, message: "结果查询失败" }),
      /仍在处理中/,
    ],
    [
      "明确 pending 状态",
      new ApiError({
        status: 502,
        message: "pending",
        raw: { status: "PENDING" },
      }),
      /仍在处理中/,
    ],
  ];
  for (const [name, error, expected] of cases) {
    await t.test(name, async () => {
      const { backend, calls } = makeEnterpriseBackend({
        claimEnterpriseAttempt: async () => ({ status: "PENDING" }),
        getEnterpriseResult: async () => {
          throw error;
        },
      });
      const methods = createLoginMethods({
        backend,
        options: { enterpriseTenantKeyword: "厦门大学", enterpriseCallbackPorts: [0] },
      });
      const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
      try {
        const headers = { "content-type": "application/json", "x-login-state": state };
        const start = await fetch(`${url.origin}/api/enterprise/start`, {
          method: "POST",
          headers,
          body: JSON.stringify({ state }),
        });
        assert.equal(start.status, 200);
        await start.json();
        const callback = await fetch(
          `${url.origin}/api/desktop/auth/enterprise/oauth/callback?completion=${"k".repeat(43)}&state=${calls.attempts[0].state}`,
        );
        assert.equal(callback.status, 200);
        assert.match(await callback.text(), expected);
      } finally {
        controller.abort();
        await callbackPromise.catch(() => {});
      }
    });
  }
});

test("企业绑定手机结果查询透传取消、认证、服务错误并容忍其他查询错误", async (t) => {
  const cases = [
    ["AbortError", new DOMException("Aborted", "AbortError"), 499, /登录已取消/],
    ["AuthExpiredError", new AuthExpiredError(), 401, /登录已失效/],
    [
      "BackendUnavailableError",
      new BackendUnavailableError("云端暂不可用"),
      503,
      /云端暂不可用/,
    ],
    ["其他错误", new ApiError({ status: 502, message: "结果查询失败" }), 400, /未返回登录凭据/],
    [
      "明确 pending 状态",
      new ApiError({
        status: 502,
        message: "pending",
        raw: { status: "PENDING" },
      }),
      400,
      /未返回登录凭据/,
    ],
  ];
  for (const [name, error, expectedStatus, expected] of cases) {
    await t.test(name, async () => {
      const { backend, calls } = makeEnterpriseBackend({
        claimEnterpriseAttempt: async () => ({
          status: "NEED_PHONE",
          displayName: "厦大老师",
        }),
        bindEnterprisePhone: async () => ({ status: "PENDING" }),
        getEnterpriseResult: async () => {
          throw error;
        },
      });
      const methods = createLoginMethods({
        backend,
        options: { enterpriseTenantKeyword: "厦门大学", enterpriseCallbackPorts: [0] },
      });
      const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
      try {
        const headers = { "content-type": "application/json", "x-login-state": state };
        const start = await fetch(`${url.origin}/api/enterprise/start`, {
          method: "POST",
          headers,
          body: JSON.stringify({ state }),
        });
        assert.equal(start.status, 200);
        await start.json();
        const callback = await fetch(
          `${url.origin}/api/desktop/auth/enterprise/oauth/callback?completion=${"m".repeat(43)}&state=${calls.attempts[0].state}`,
        );
        assert.match(await callback.text(), /绑定手机号/);
        const bind = await fetch(`${url.origin}/api/enterprise/bind-phone`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            phone: "13800138000",
            code: "123456",
            state,
          }),
        });
        assert.equal(bind.status, expectedStatus);
        const payload = await bind.json();
        assert.equal(payload.ok, false);
        assert.match(payload.error, expected);
      } finally {
        controller.abort();
        await callbackPromise.catch(() => {});
      }
    });
  }
});

test("企业回调与短信登录并发时共享登录互斥", async () => {
  let releaseClaim;
  let claimStartedResolve;
  const claimGate = new Promise((resolve) => {
    releaseClaim = resolve;
  });
  const claimStarted = new Promise((resolve) => {
    claimStartedResolve = resolve;
  });
  const { backend, calls } = makeEnterpriseBackend();
  const claim = backend.claimEnterpriseAttempt;
  backend.claimEnterpriseAttempt = async (args) => {
    claimStartedResolve();
    await claimGate;
    return claim(args);
  };
  const methods = createLoginMethods({
    backend,
    options: {
      enterpriseTenantKeyword: "厦门大学",
      networkProfile: "school",
      enterpriseCallbackPorts: [0],
    },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    await start.json();

    const callbackPending = fetch(
      `${url.origin}/api/desktop/auth/enterprise/oauth/callback?completion=${"h".repeat(43)}&state=${calls.attempts[0].state}`,
    );
    await claimStarted;
    const sms = await fetch(`${url.origin}/api/login`, {
      method: "POST",
      headers,
      body: JSON.stringify({ phone: "13800138000", code: "123456", state }),
    });
    assert.equal(sms.status, 409);
    assert.equal((await sms.json()).ok, false);

    releaseClaim();
    const callback = await callbackPending;
    assert.equal(callback.status, 200);
    assert.match(await callback.text(), /登录成功/);
    const result = await callbackPromise;
    assert.equal(result.type, "success");
    assert.equal(result.uid, "2002");
    assert.equal(calls.claims.length, 1);
  } finally {
    releaseClaim?.();
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("企业绑定手机与短信登录并发时共享登录互斥", async () => {
  let releaseBind;
  let bindStartedResolve;
  const bindGate = new Promise((resolve) => {
    releaseBind = resolve;
  });
  const bindStarted = new Promise((resolve) => {
    bindStartedResolve = resolve;
  });
  const { backend, calls } = makeEnterpriseBackend({
    claimEnterpriseAttempt: async () => ({
      status: "NEED_PHONE",
      displayName: "厦大老师",
    }),
  });
  const bind = backend.bindEnterprisePhone;
  backend.bindEnterprisePhone = async (...args) => {
    bindStartedResolve();
    await bindGate;
    return bind(...args);
  };
  const methods = createLoginMethods({
    backend,
    options: {
      enterpriseTenantKeyword: "厦门大学",
      networkProfile: "school",
      enterpriseCallbackPorts: [0],
    },
  });
  const { url, state, controller, callbackPromise } = await startEnterpriseLogin(methods);
  try {
    const headers = { "content-type": "application/json", "x-login-state": state };
    const start = await fetch(`${url.origin}/api/enterprise/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ state }),
    });
    assert.equal(start.status, 200);
    await start.json();
    const callback = await fetch(
      `${url.origin}/api/desktop/auth/enterprise/oauth/callback?completion=${"j".repeat(43)}&state=${calls.attempts[0].state}`,
    );
    assert.equal(callback.status, 200);
    assert.match(await callback.text(), /绑定手机/);

    const bindPending = fetch(`${url.origin}/api/enterprise/bind-phone`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        phone: "13800138000",
        code: "123456",
        state,
      }),
    });
    await bindStarted;
    const sms = await fetch(`${url.origin}/api/login`, {
      method: "POST",
      headers,
      body: JSON.stringify({ phone: "13800138000", code: "123456", state }),
    });
    assert.equal(sms.status, 409);
    assert.equal((await sms.json()).ok, false);

    releaseBind();
    const bound = await bindPending;
    assert.equal(bound.status, 200);
    assert.equal((await bound.json()).ok, true);
    const result = await callbackPromise;
    assert.equal(result.type, "success");
    assert.equal(result.uid, "2002");
    assert.equal(calls.binds.length, 1);
  } finally {
    releaseBind?.();
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("平台非流式响应体挂起受 60 秒兜底超时控制", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const backend = createBackendClient({
      options: resolveOptions(
        {},
        {
          backendMode: "remote",
          remoteBackendURL: "https://fxz.example.com",
          requestTimeoutMs: 1000,
        },
      ),
      fetchImpl: async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const response = await backend.chatPlatformCloudBlock(
      { accessToken: "cloud-access", macKey: "cloud-mac", tenantId: "10" },
      { model: "m", messages: [{ role: "user", content: "hi" }] },
    );
    let settled = false;
    const pending = adaptPlatformBlockResponse(response, { requestedModel: "m" });
    pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(59_000);
    assert.equal(settled, false);
    t.mock.timers.tick(1_000);
    await assert.rejects(
      () => pending,
      (error) =>
        error instanceof BackendUnavailableError &&
        error.code === "BACKEND_UNAVAILABLE" &&
        /请求超时/.test(error.userMessage),
    );
    assert.equal(cancelled, true);
  } finally {
    t.mock.timers.reset();
  }
});

function listenOnLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

test("凭据请求阻断跨源 302 且不向目标主机转发请求", async () => {
  let targetHits = 0;
  const target = http.createServer((_req, res) => {
    targetHits += 1;
    res.end("trap");
  });
  const targetPort = await listenOnLoopback(target);
  const source = http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/trap` });
    res.end();
  });
  const sourcePort = await listenOnLoopback(source);
  try {
    const sourceURL = `http://127.0.0.1:${sourcePort}`;
    const backend = createBackendClient({
      options: resolveOptions(
        {},
        {
          backendMode: "local",
          backendURL: sourceURL,
          remoteBackendURL: sourceURL,
          requestTimeoutMs: 1000,
        },
      ),
    });
    const credentials = {
      accessToken: "redirect-access",
      macKey: "redirect-mac",
      refreshToken: "redirect-refresh",
      tenantId: "10",
      expires: Date.now() + 3600000,
    };
    await assert.rejects(
      () => backend.getLastLogin(),
      (error) => error?.code === "REDIRECT_BLOCKED",
    );
    await assert.rejects(
      () => backend.getCurrentUser(credentials),
      (error) => error?.code === "REDIRECT_BLOCKED",
    );
    await assert.rejects(
      () =>
        backend.chatPlatformCloudBlock(credentials, {
          model: "m",
          messages: [{ role: "user", content: "hi" }],
        }),
      (error) => error?.code === "REDIRECT_BLOCKED",
    );
    await assert.rejects(
      () =>
        backend.chatHangyan({
          url: `${sourceURL}/hangyan`,
          token: "hangyan-token",
          body: { messages: [] },
          stream: false,
        }),
      (error) => error?.code === "REDIRECT_BLOCKED",
    );
    assert.equal(targetHits, 0);
  } finally {
    await closeServer(source);
    await closeServer(target);
  }
});
