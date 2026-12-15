import test from "node:test";
import assert from "node:assert/strict";
import { createBackendClient } from "../src/backend.mjs";
import { createLoginMethods, createRefreshHook } from "../src/login.mjs";
import { resolveOptions } from "../src/options.mjs";
import { normalizeCredentials, toAuthSuccess } from "../src/credentials.mjs";
import { BackendUnavailableError } from "../src/errors.mjs";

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
    const handler = handlers[`${method} ${parsed.pathname}`] ?? handlers[parsed.pathname];
    if (!handler) return jsonResponse({ error: "not found" }, 404);
    return typeof handler === "function" ? handler(call) : handler;
  };
  return { fetchImpl, calls };
}

test("backend.ensureRunning 复用健康检查结果", async () => {
  let healthCalls = 0;
  const { fetchImpl } = makeFetch({
    "/api/desktop/health": () => {
      healthCalls += 1;
      return jsonResponse({ status: "ok" });
    },
  });
  const backend = createBackendClient({
    options: resolveOptions({}, { autoStartBackend: false }),
    fetchImpl,
  });
  await backend.ensureRunning();
  await backend.ensureRunning();
  assert.equal(healthCalls, 1);
  backend.markDown();
  assert.equal(await backend.checkHealth(), true);
  assert.equal(healthCalls, 2);
});

test("backend.ensureRunning 在未运行且关闭自动启动时抛出可读错误", async () => {
  const backend = createBackendClient({
    options: resolveOptions({}, { autoStartBackend: false }),
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(
    () => backend.ensureRunning(),
    (error) =>
      error instanceof BackendUnavailableError &&
      error.code === "BACKEND_UNAVAILABLE" &&
      /请先启动厦小智客户端/.test(error.userMessage),
  );
});

test("backend.ensureRunning 自动以 --hidden 启动最新版客户端", async () => {
  let healthCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/api/desktop/health")) {
      healthCalls += 1;
      return jsonResponse({ status: healthCalls === 1 ? "down" : "ok" });
    }
    return jsonResponse({}, 404);
  };
  const desktopDir = "D:\\Fake\\fxz";
  const exePath = `${desktopDir}\\fxz-desktop-xiaxiaozhi.exe`;
  const spawns = [];
  const fsImpl = {
    existsSync: (candidate) => candidate === exePath,
    statSync: () => ({ isFile: () => true }),
    readdirSync: () => [],
  };
  const spawnImpl = (executable, args, spawnOptions) => {
    spawns.push({ executable, args, spawnOptions });
    return { on() {}, unref() {} };
  };
  const options = resolveOptions(
    {},
    { autoStartBackend: true, desktopPath: desktopDir },
  );
  const backend = createBackendClient({ options, fetchImpl, spawnImpl, fsImpl });
  await backend.ensureRunning();
  assert.ok(healthCalls >= 2);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].executable, exePath);
  assert.deepEqual(spawns[0].args, ["--hidden"]);
  assert.equal(spawns[0].spawnOptions.windowsHide, true);
  assert.equal(spawns[0].spawnOptions.detached, true);
  assert.equal(spawns[0].spawnOptions.stdio, "ignore");
});

test("backend.getLastLogin 识别登录态并容忍缺失", async () => {
  let calls = 0;
  const { fetchImpl } = makeFetch({
    "/api/desktop/auth/last-login": () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ accessToken: "access", macKey: "mac" });
      }
      if (calls === 2) return jsonResponse({ ok: true });
      return jsonResponse({ error: "not found" }, 404);
    },
  });
  const backend = createBackendClient({
    options: resolveOptions({}, { autoStartBackend: false }),
    fetchImpl,
  });
  const login = await backend.getLastLogin();
  assert.equal(login.accessToken, "access");
  assert.equal(await backend.getLastLogin(), null);
  assert.equal(await backend.getLastLogin(), null);
});

test("backend 短信接口加密手机号并携带校园版自动注册配置", async () => {
  const { fetchImpl, calls } = makeFetch({
    "/api/desktop/campus-edition-config": () =>
      jsonResponse({
        campusEditionEnabled: true,
        loginAutoRegisterEnabled: true,
        requiredNetworkProfile: "school",
        collegePackageRulesJson: '{"rules":1}',
      }),
    "/api/proxy/assistant/auth/sms/send": () => jsonResponse({ code: 0, data: {} }),
    "/api/proxy/assistant/auth/login/check": () =>
      jsonResponse({ hasActiveSession: false }),
    "/api/proxy/assistant/auth/login": () =>
      jsonResponse({
        accessToken: "login-access",
        macKey: "login-mac",
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        userId: "1001",
        tenantId: "10",
      }),
  });
  const backend = createBackendClient({
    options: resolveOptions({}, { autoStartBackend: false }),
    fetchImpl,
  });
  const sendResult = await backend.sendSmsCode("13800138000");
  assert.deepEqual(sendResult, {});
  const sendCall = calls.find((call) => call.path.endsWith("/sms/send"));
  assert.equal(sendCall.method, "POST");
  assert.equal(sendCall.body.clientType, "DESKTOP");
  assert.notEqual(sendCall.body.phone, "13800138000");
  assert.equal(Buffer.from(sendCall.body.phone, "base64").length, 128);

  const checkResult = await backend.checkSmsSession("13800138000");
  assert.equal(checkResult.hasActiveSession, false);
  const checkCall = calls.find((call) => call.path.endsWith("/login/check"));
  assert.equal(checkCall.body.loginType, "SMS");
  assert.equal(checkCall.body.clientType, "DESKTOP");
  assert.equal(checkCall.body.networkProfile, "school");
  assert.equal(Buffer.from(checkCall.body.phone, "base64").length, 128);

  const loginResult = await backend.loginBySms("13800138000", "123456");
  assert.equal(loginResult.accessToken, "login-access");
  const loginCall = calls.find((call) => call.path.endsWith("/auth/login"));
  assert.equal(loginCall.body.smsCode, "123456");
  assert.equal(loginCall.body.loginType, "SMS");
  assert.equal(loginCall.body.clientType, "DESKTOP");
  assert.equal(loginCall.body.networkProfile, "school");
  assert.equal(loginCall.body.campusEditionAutoRegister, true);
  assert.equal(loginCall.body.collegePackageRulesJson, '{"rules":1}');
});

function makeLoginBackend(overrides = {}) {
  const calls = { sendSms: [], login: [], currentUser: 0, createKey: [] };
  const backend = {
    baseURL: "http://127.0.0.1:18530",
    ensureRunning: async () => true,
    sendSmsCode: async (phone) => {
      calls.sendSms.push(phone);
      return {};
    },
    loginBySms: async (phone, code) => {
      calls.login.push({ phone, code });
      return {
        accessToken: "sms-access",
        macKey: "sms-mac",
        refreshToken: "sms-refresh",
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        userId: "1001",
        tenantId: "10",
      };
    },
    getCurrentUser: async () => {
      calls.currentUser += 1;
      return {
        userId: "1001",
        ownerUserId: "1001",
        displayName: "测试用户",
        tenantId: "10",
      };
    },
    createApiKey: async (_credentials, name) => {
      calls.createKey.push(name);
      return { key: "local-key-1", id: "9" };
    },
    getLastLogin: async () => ({
      access_token: "local-access",
      mac_key: "local-mac",
      refresh_token: "local-refresh",
      expires: Math.floor(Date.now() / 1000) + 3600,
      tenant_id: "10",
      user_id: "1001",
      display_name: "本地用户",
    }),
    ...overrides,
  };
  return { backend, calls };
}

test("读取本机登录态方法校验并补全账号、创建本地令牌", async () => {
  const { backend, calls } = makeLoginBackend();
  const methods = createLoginMethods({
    backend,
    options: { localApiKeyName: "Magpie 插件" },
  });
  const local = methods.find((method) => method.label.includes("本机"));
  const authorization = local.authorize({}, {});
  assert.equal(authorization.url, "");
  assert.equal(authorization.method, "auto");
  const result = await authorization.callback("", {});
  assert.equal(result.type, "success");
  assert.equal(result.access, "local-access");
  assert.equal(result.macKey, "local-mac");
  assert.equal(result.refresh, "local-refresh");
  assert.equal(result.uid, "1001");
  assert.equal(result.accountId, "厦小智-1001");
  assert.equal(result.displayName, "测试用户");
  assert.equal(result.localApiKey, "local-key-1");
  assert.equal(result.localApiKeyId, "9");
  assert.equal(calls.currentUser, 1);
  assert.deepEqual(calls.createKey, ["Magpie 插件"]);
});

test("本机登录态缺失时返回 failed，本地令牌创建失败时仍可登录", async () => {
  const missing = makeLoginBackend({ getLastLogin: async () => null });
  const missingMethods = createLoginMethods({
    backend: missing.backend,
    options: { localApiKeyName: "Magpie 插件" },
  });
  const missingLocal = missingMethods.find((method) => method.label.includes("本机"));
  const failed = await missingLocal.authorize({}, {}).callback("", {});
  assert.equal(failed.type, "failed");
  assert.match(failed.error, /未找到本机厦小智登录态/);

  const keyFailure = makeLoginBackend({
    createApiKey: async () => {
      throw new Error("forbidden");
    },
  });
  const keyMethods = createLoginMethods({
    backend: keyFailure.backend,
    options: { localApiKeyName: "Magpie 插件" },
  });
  const keyLocal = keyMethods.find((method) => method.label.includes("本机"));
  const succeeded = await keyLocal.authorize({}, {}).callback("", {});
  assert.equal(succeeded.type, "success");
  assert.equal(succeeded.localApiKey, "");
  assert.equal(succeeded.localApiKeyId, "");
});

test("短信登录本地页面完成状态校验、验证码发送与登录", async () => {
  const { backend, calls } = makeLoginBackend();
  const methods = createLoginMethods({
    backend,
    options: { localApiKeyName: "Magpie 插件" },
  });
  const sms = methods.find((method) => method.label.includes("短信"));
  const controller = new AbortController();
  const session = await sms.authorize({}, { signal: controller.signal });
  const loginUrl = new URL(session.url);
  assert.equal(loginUrl.hostname, "127.0.0.1");
  const state = loginUrl.searchParams.get("state");
  assert.match(state, /^[a-f0-9]{64}$/);
  const callbackPromise = session.callback("", {});
  try {
    const page = await fetch(loginUrl);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /厦小智 × Magpie/);
    assert.match(page.headers.get("content-security-policy"), /script-src 'nonce-/);
    assert.equal(page.headers.get("cache-control"), "no-store");

    const base = loginUrl.origin;
    const badState = await fetch(`${base}/login?state=wrong`);
    assert.equal(badState.status, 403);
    await badState.text();

    const noState = await fetch(`${base}/api/send-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phone: "13800138000" }),
    });
    assert.equal(noState.status, 403);
    await noState.json();

    const badOrigin = await fetch(`${base}/api/send-code`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-login-state": state,
        origin: "http://evil.example",
      },
      body: JSON.stringify({ phone: "13800138000" }),
    });
    assert.equal(badOrigin.status, 403);
    await badOrigin.text();

    const badPhone = await fetch(`${base}/api/send-code`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-login-state": state },
      body: JSON.stringify({ phone: "12345" }),
    });
    assert.equal(badPhone.status, 400);
    assert.equal((await badPhone.json()).ok, false);

    const send = await fetch(`${base}/api/send-code`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-login-state": state },
      body: JSON.stringify({ phone: "13800138000", state }),
    });
    assert.equal(send.status, 200);
    assert.equal((await send.json()).ok, true);
    assert.deepEqual(calls.sendSms, ["13800138000"]);

    const badCode = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-login-state": state },
      body: JSON.stringify({ phone: "13800138000", code: "12" }),
    });
    assert.equal(badCode.status, 400);
    await badCode.json();

    const login = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-login-state": state },
      body: JSON.stringify({ phone: "13800138000", code: "123456" }),
    });
    assert.equal(login.status, 200);
    const loginPayload = await login.json();
    assert.equal(loginPayload.ok, true);
    assert.equal(loginPayload.accountId, "厦小智-1001");
    assert.equal(loginPayload.displayName, "测试用户");
    assert.deepEqual(calls.login, [{ phone: "13800138000", code: "123456" }]);

    const result = await callbackPromise;
    assert.equal(result.type, "success");
    assert.equal(result.access, "sms-access");
    assert.equal(result.localApiKey, "local-key-1");
    assert.equal(result.localApiKeyId, "9");
    assert.equal(result.uid, "1001");
  } finally {
    controller.abort();
    await callbackPromise.catch(() => {});
  }
});

test("auth.refresh 在同账号凭据更新时刷新并保留本地令牌", async () => {
  const freshExpiresSec = Math.floor(Date.now() / 1000) + 3600;
  let latest = {
    access_token: "fresh-access",
    mac_key: "fresh-mac",
    refresh_token: "fresh-refresh",
    expires: freshExpiresSec,
    tenant_id: "10",
    user_id: "1001",
    display_name: "测试用户",
  };
  const refresh = createRefreshHook({
    backend: { getLastLogin: async () => latest },
  });
  const current = toAuthSuccess(
    normalizeCredentials({
      accessToken: "old-access",
      macKey: "old-mac",
      refreshToken: "old-refresh",
      expires: Date.now() + 3600000,
      tenantId: "10",
      userId: "1001",
      displayName: "测试用户",
      localApiKey: "stored-local-key",
      localApiKeyId: "stored-local-id",
    }),
  );
  const updated = await refresh(current);
  assert.equal(updated.access, "fresh-access");
  assert.equal(updated.refresh, "fresh-refresh");
  assert.equal("type" in updated, false);
  assert.equal(updated.localApiKey, "stored-local-key");
  assert.equal(updated.localApiKeyId, "stored-local-id");

  latest = { ...latest, user_id: "2002" };
  assert.equal(await refresh(current), undefined);

  latest = { ...latest, user_id: "1001" };
  const unchanged = await refresh({
    ...current,
    access: "fresh-access",
    accessToken: "fresh-access",
    expires: freshExpiresSec * 1000,
  });
  assert.equal(unchanged, undefined);

  const expiring = createRefreshHook({
    backend: {
      getLastLogin: async () => ({ ...latest, expires: Math.floor(Date.now() / 1000) }),
    },
  });
  assert.equal(await expiring(current), undefined);

  const offline = createRefreshHook({
    backend: {
      getLastLogin: async () => {
        throw new Error("offline");
      },
    },
  });
  assert.equal(await offline(current), undefined);
});
