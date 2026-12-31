import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  applyMacHeaders,
  createNonce,
  macJson,
  macRequest,
  signMacRequest,
} from "../src/mac.mjs";
import {
  encryptPhoneForCheck,
  encryptPhoneForSms,
  validatePhone,
} from "../src/rsa.mjs";
import {
  credentialFingerprint,
  credentialsFromAuth,
  isCompleteCredentials,
  isCredentialExpired,
  normalizeCredentials,
  normalizeExpiryMs,
  requireCredentials,
  toAuthSuccess,
} from "../src/credentials.mjs";
import { resolveOptions } from "../src/options.mjs";
import {
  ApiError,
  AuthExpiredError,
  BackendUnavailableError,
  sanitizeMessage,
} from "../src/errors.mjs";
import {
  MAX_RESPONSE_BODY_BYTES,
  normalizeBackendURL,
  normalizeFetchError,
  parseJsonResponse,
  readResponseText,
  setResponseTimeout,
  withTimeout,
} from "../src/http.mjs";
import { createBackendClient } from "../src/backend.mjs";

test("createNonce 生成时间戳和 8 位大写十六进制后缀", () => {
  assert.match(createNonce(1700000000123), /^1700000000123:[0-9A-F]{8}$/);
});

test("signMacRequest 生成与 MAC 协议一致的 HMAC-SHA256 签名", () => {
  const now = 1700000000000;
  const signed = signMacRequest({
    method: "get",
    url: "http://127.0.0.1:18530/api/proxy/assistant/auth/current?x=1&y=2",
    macKey: "secret-mac-key",
    accessToken: "access-token",
    now,
  });
  const signingText = `${signed.nonce}\nGET\n/api/proxy/assistant/auth/current?x=1&y=2\n127.0.0.1:18530\n`;
  const expectedMac = createHmac("sha256", "secret-mac-key")
    .update(signingText)
    .digest("base64");
  assert.match(signed.nonce, /^1700000000000:[0-9A-F]{8}$/);
  assert.equal(signed.mac, expectedMac);
  assert.equal(
    signed.authorization,
    `MAC id="access-token",nonce="${signed.nonce}",mac="${signed.mac}"`,
  );
});

test("applyMacHeaders 添加必需的客户端头并保留自定义头", () => {
  const expires = 1893456000000;
  const headers = applyMacHeaders({
    auth: {
      accessToken: "access-token",
      macKey: "secret-mac-key",
      refreshToken: "refresh-token",
      tenantId: 10,
      loginTenantId: 11,
      expires,
      authMode: "SMS",
      phoneCipher: "phone-cipher",
    },
    method: "POST",
    url: "http://127.0.0.1:18530/api/proxy/test",
    networkProfile: "school",
    headers: { "content-type": "application/json", "x-custom": "1" },
    now: 1700000000000,
  });
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("x-custom"), "1");
  assert.equal(headers.get("request-url"), "http://127.0.0.1:18530/api/proxy/test");
  assert.equal(headers.get("x-client-type"), "DESKTOP");
  assert.equal(headers.get("x-source-system"), "FXZ-DESKTOP");
  assert.equal(headers.get("x-fxz-network-profile"), "school");
  assert.equal(headers.get("tenantid"), "10");
  assert.equal(headers.get("x-tenant-id"), "10");
  assert.equal(headers.get("x-fxz-auth-access-token"), "access-token");
  assert.equal(headers.get("x-fxz-auth-mac-key"), "secret-mac-key");
  assert.equal(headers.get("x-fxz-auth-refresh-token"), "refresh-token");
  assert.equal(headers.get("x-fxz-auth-expires-at"), new Date(expires).toISOString());
  assert.equal(headers.get("x-fxz-auth-mode"), "SMS");
  assert.equal(headers.get("x-fxz-auth-phone-cipher"), "phone-cipher");
  assert.equal(headers.get("login-no"), "phone-cipher");
  assert.match(
    headers.get("authorization"),
    /^MAC id="access-token",nonce="1700000000000:[0-9A-F]{8}",mac=".+"$/,
  );
});

test("applyMacHeaders 仅向回环后端发送 MAC 密钥与刷新令牌", () => {
  const auth = {
    accessToken: "access-token",
    macKey: "secret-mac-key",
    refreshToken: "refresh-token",
    tenantId: "10",
  };
  const chat = applyMacHeaders({
    auth,
    method: "POST",
    url: "https://fxz.cmfj-ai.com/v1/fxz/completions",
    includeMacKey: false,
  });
  assert.equal(chat.get("x-fxz-auth-access-token"), "access-token");
  assert.equal(chat.get("x-fxz-auth-mac-key"), null);
  assert.equal(chat.get("x-fxz-auth-refresh-token"), null);

  const cloudApi = applyMacHeaders({
    auth,
    method: "GET",
    url: "https://fxz.cmfj-ai.com/api/desktop/models/options",
  });
  assert.equal(cloudApi.get("x-fxz-auth-mac-key"), "secret-mac-key");
  assert.equal(cloudApi.get("x-fxz-auth-refresh-token"), null);

  const local = applyMacHeaders({
    auth,
    method: "GET",
    url: "http://127.0.0.1:18530/api/proxy/test",
  });
  assert.equal(local.get("x-fxz-auth-mac-key"), "secret-mac-key");
  assert.equal(local.get("x-fxz-auth-refresh-token"), "refresh-token");
});

test("applyMacHeaders 在缺少凭据时抛出 AuthExpiredError", () => {
  assert.throws(
    () =>
      applyMacHeaders({
        auth: { accessToken: "only-access" },
        method: "GET",
        url: "http://127.0.0.1:18530/api/test",
      }),
    (error) => error instanceof AuthExpiredError,
  );
});

test("macRequest 拼接 query 并发送 JSON 请求体", async () => {
  let captured = null;
  const response = await macRequest({
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    baseURL: "http://127.0.0.1:18530/",
    auth: { accessToken: "access-token", macKey: "secret-mac-key", tenantId: "10" },
    path: "/api/proxy/assistant/auth/current",
    method: "POST",
    query: { a: 1, b: undefined, c: "x y" },
    body: { hello: "world" },
    timeoutMs: 1000,
    networkProfile: "school",
  });
  assert.equal(response.status, 200);
  assert.equal(
    captured.url,
    "http://127.0.0.1:18530/api/proxy/assistant/auth/current?a=1&c=x+y",
  );
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.body, JSON.stringify({ hello: "world" }));
  assert.equal(captured.init.headers.get("content-type"), "application/json");
  assert.match(captured.init.headers.get("authorization"), /^MAC id="access-token"/);
});

test("macRequest 归一化 Headers 实例并保留自定义头与 content-type", async () => {
  let captured = null;
  await macRequest({
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    baseURL: "http://127.0.0.1:18530",
    auth: { accessToken: "access-token", macKey: "secret-mac-key", tenantId: "10" },
    path: "/api/proxy/test",
    method: "POST",
    headers: new Headers({ "X-Custom": "1" }),
    body: { ok: true },
    timeoutMs: 1000,
  });
  assert.equal(captured.init.headers.get("x-custom"), "1");
  assert.equal(captured.init.headers.get("content-type"), "application/json");

  let capturedExplicit = null;
  await macRequest({
    fetchImpl: async (url, init) => {
      capturedExplicit = { url, init };
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    baseURL: "http://127.0.0.1:18530",
    auth: { accessToken: "access-token", macKey: "secret-mac-key", tenantId: "10" },
    path: "/api/proxy/test",
    method: "POST",
    headers: new Headers({
      "Content-Type": "application/problem+json",
      "X-Other": "2",
    }),
    body: { ok: true },
    timeoutMs: 1000,
  });
  assert.equal(
    capturedExplicit.init.headers.get("content-type"),
    "application/problem+json",
  );
  assert.equal(capturedExplicit.init.headers.get("x-other"), "2");
});

test("validatePhone 校验中国大陆手机号", () => {
  assert.equal(validatePhone(" 13800138000 "), "13800138000");
  assert.throws(() => validatePhone("12345"), /11 位中国大陆手机号/);
  assert.throws(() => validatePhone("23800138000"), /11 位中国大陆手机号/);
});

test("手机号 RSA 公钥加密输出 128 字节密文且每次不同", () => {
  const first = encryptPhoneForSms("13800138000");
  const second = encryptPhoneForSms("13800138000");
  const check = encryptPhoneForCheck("13800138000");
  assert.match(first, /^[A-Za-z0-9+/]+=*$/);
  assert.equal(Buffer.from(first, "base64").length, 128);
  assert.notEqual(first, second);
  assert.notEqual(first, check);
  assert.notEqual(first, "13800138000");
});

test("normalizeExpiryMs 支持秒、毫秒和 ISO 时间", () => {
  assert.equal(normalizeExpiryMs(1700000000), 1700000000000);
  assert.equal(normalizeExpiryMs(1700000000000), 1700000000000);
  assert.equal(normalizeExpiryMs("1700000000"), 1700000000000);
  assert.equal(normalizeExpiryMs("1700000000000"), 1700000000000);
  assert.equal(
    normalizeExpiryMs("2026-12-20T00:00:00.000Z"),
    Date.parse("2026-12-20T00:00:00.000Z"),
  );
  assert.equal(normalizeExpiryMs(""), null);
  assert.equal(normalizeExpiryMs(0), null);
  assert.equal(normalizeExpiryMs("not-a-date"), null);
});

test("normalizeCredentials 归一化 camelCase 登录响应", () => {
  const expiresAt = "2026-12-20T00:00:00.000Z";
  const credentials = normalizeCredentials({
    accessToken: "access-1",
    macKey: "mac-1",
    refreshToken: "refresh-1",
    expiresAt,
    tenantId: 10,
    loginTenantId: 10,
    userId: 99002233,
    displayName: "测试用户",
    mobileMasked: "138****8000",
  });
  assert.equal(credentials.accessToken, "access-1");
  assert.equal(credentials.macKey, "mac-1");
  assert.equal(credentials.refreshToken, "refresh-1");
  assert.equal(credentials.expires, Date.parse(expiresAt));
  assert.equal(credentials.expiresMs, Date.parse(expiresAt));
  assert.equal(credentials.expiresAt, expiresAt);
  assert.equal(credentials.tenantId, "10");
  assert.equal(credentials.loginTenantId, "10");
  assert.equal(credentials.userId, "99002233");
  assert.equal(credentials.uid, "99002233");
  assert.equal(credentials.accountId, "厦小智-99002233");
  assert.equal(credentials.displayName, "测试用户");
  assert.equal(isCompleteCredentials(credentials), true);
  assert.equal(isCredentialExpired(credentials, credentials.expires - 1), false);
  assert.equal(isCredentialExpired(credentials, credentials.expires + 1), true);
});

test("normalizeCredentials 支持 snake_case 与嵌套结构", () => {
  const nested = normalizeCredentials({
    user: { user_id: "u-42", display_name: "嵌套用户" },
    session: { tenant_id: "7" },
    tokenInfo: {
      access_token: "access-nested",
      mac_key: "mac-nested",
      refresh_token: "refresh-nested",
      expires: 1790000000,
    },
  });
  assert.equal(nested.accessToken, "access-nested");
  assert.equal(nested.macKey, "mac-nested");
  assert.equal(nested.refreshToken, "refresh-nested");
  assert.equal(nested.expires, 1790000000000);
  assert.equal(nested.tenantId, "7");
  assert.equal(nested.userId, "u-42");
  assert.equal(nested.displayName, "嵌套用户");
  assert.equal(nested.accountId, "厦小智-u-42");
});

test("normalizeCredentials 从 tenantList 选择登录租户并合并回退值", () => {
  const tenantList = normalizeCredentials({
    accessToken: "access",
    macKey: "mac",
    expires: 1790000000000,
    loginTenantId: "20",
    tenantList: [
      { tenantId: 10 },
      { tenantId: 20, isDefault: true },
    ],
  });
  assert.equal(tenantList.tenantId, "20");
  const base = normalizeCredentials({
    accessToken: "base-access",
    macKey: "base-mac",
    refreshToken: "base-refresh",
    expires: 1790000000000,
    tenantId: "10",
    userId: "100",
  });
  const merged = normalizeCredentials(
    { userId: "100", displayName: "刷新用户", expires: 1800000000 },
    base,
  );
  assert.equal(merged.accessToken, "base-access");
  assert.equal(merged.macKey, "base-mac");
  assert.equal(merged.refreshToken, "base-refresh");
  assert.equal(merged.tenantId, "10");
  assert.equal(merged.displayName, "刷新用户");
  assert.equal(merged.expires, 1800000000000);
});

test("toAuthSuccess 输出 Magpie OAuth 字段并保留 refresh 键", () => {
  const credentials = normalizeCredentials({
    accessToken: "access-1",
    macKey: "mac-1",
    refreshToken: "refresh-1",
    expiresAt: "2026-12-20T00:00:00.000Z",
    tenantId: 10,
    userId: 99002233,
    displayName: "测试用户",
  });
  const auth = toAuthSuccess(credentials, { custom: "x" });
  assert.equal(auth.type, "success");
  assert.equal(auth.access, "access-1");
  assert.equal(auth.refresh, "refresh-1");
  assert.equal(auth.refreshToken, "refresh-1");
  assert.equal(auth.expires, credentials.expires);
  assert.equal(auth.expiresAt, "2026-12-20T00:00:00.000Z");
  assert.equal(auth.macKey, "mac-1");
  assert.equal(auth.uid, "99002233");
  assert.equal(auth.accountId, "厦小智-99002233");
  assert.equal(auth.tenantId, "10");
  assert.equal(auth.custom, "x");

  const publicOnly = toAuthSuccess(
    normalizeCredentials({
      accessToken: "access-2",
      macKey: "mac-2",
      expires: 1790000000000,
      userId: "1",
    }),
  );
  assert.equal(publicOnly.refresh, "");
  assert.equal("refresh" in publicOnly, true);
  assert.throws(() => toAuthSuccess({}), /缺少必要凭据/);
});

test("credentialsFromAuth 与 requireCredentials 校验完整性", () => {
  const auth = toAuthSuccess(
    normalizeCredentials({
      accessToken: "access",
      macKey: "mac",
      refreshToken: "refresh",
      expires: 1790000000000,
      userId: "100",
      displayName: "测试用户",
    }),
  );
  const credentials = credentialsFromAuth(auth);
  assert.equal(credentials.accessToken, "access");
  assert.equal(credentials.refreshToken, "refresh");
  assert.equal(credentials.uid, "100");
  assert.equal(requireCredentials(auth).macKey, "mac");
  assert.throws(() => requireCredentials({}), (error) => error instanceof AuthExpiredError);
  assert.match(credentialFingerprint(credentials), /^[a-f0-9]{16}$/);
  assert.equal(credentialFingerprint(credentials), credentialFingerprint({ ...credentials }));
  assert.equal(credentialFingerprint({}), "anonymous");
});

test("credentialsFromAuth 将秒级 expires 归一化为毫秒", () => {
  const credentials = credentialsFromAuth({
    access: "access-token",
    macKey: "mac-key",
    expires: 1800000000,
  });
  assert.equal(credentials.expires, 1800000000000);
  assert.equal(credentials.expiresAt, new Date(1800000000000).toISOString());
  assert.equal(isCompleteCredentials(credentials), true);
});

test("sanitizeMessage 脱敏手机号与 Bearer 凭据", () => {
  const masked = sanitizeMessage("登录失败 手机号 13800138000 Bearer secret-token");
  assert.equal(masked.includes("13800138000"), false);
  assert.match(masked, /138\*\*\*\*8000/);
  assert.match(masked, /Bearer \*\*\*/);
});

test("resolveOptions 应用默认值、选项覆盖和 Magpie 动态开关", () => {
  const defaults = resolveOptions({}, {});
  assert.equal(defaults.backendURL, "http://127.0.0.1:18530");
  assert.equal(defaults.debug, false);
  assert.equal(defaults.networkProfile, "school");
  assert.equal("autoStartBackend" in defaults, false);
  assert.equal("localApiKeyName" in defaults, false);
  assert.equal("desktopPath" in defaults, false);

  const input = {
    magpie: {
      option(_provider, key) {
        if (key === "debug") return true;
        return undefined;
      },
    },
  };
  const dynamic = resolveOptions(input, {});
  assert.equal(dynamic.debug, true);

  const overridden = resolveOptions(input, {
    backendURL: "http://localhost:9999/",
    debug: false,
    usageCacheMs: 5000,
    catalogCacheMs: 60000,
    requestTimeoutMs: 10000,
  });
  assert.equal(overridden.backendURL, "http://localhost:9999");
  assert.equal(overridden.debug, false);
  assert.equal(overridden.usageCacheMs, 5000);
  assert.equal(overridden.catalogCacheMs, 60000);
  assert.equal(overridden.requestTimeoutMs, 10000);

  const invalid = resolveOptions({}, {
    backendURL: "ftp://bad",
    usageCacheMs: -1,
    requestTimeoutMs: 999999999,
  });
  assert.equal(invalid.backendURL, "http://127.0.0.1:18530");
  assert.equal(invalid.usageCacheMs, 20000);
  assert.equal(invalid.requestTimeoutMs, 120000);

  assert.equal(
    resolveOptions({}, { backendURL: "http://localhost:9999" }).backendURL,
    "http://localhost:9999",
  );
  assert.equal(
    resolveOptions({}, { backendURL: "http://[::1]:18530" }).backendURL,
    "http://[::1]:18530",
  );
  assert.equal(
    resolveOptions({}, { backendURL: "http://evil.example:18530" }).backendURL,
    "http://127.0.0.1:18530",
  );
  assert.equal(
    resolveOptions({}, {
      backendURL: "https://evil.example:18530",
      allowRemoteBackend: true,
    }).backendURL,
    "https://evil.example:18530",
  );
  assert.equal(
    resolveOptions({}, {
      backendURL: "http://evil.example:18530",
      allowRemoteBackend: true,
    }).backendURL,
    "http://127.0.0.1:18530",
  );
});

test("normalizeBackendURL 远程地址可要求 HTTPS 且保留回环 HTTP", () => {
  assert.equal(
    normalizeBackendURL("http://evil.example.com", "https://safe.example.com", {
      allowRemote: true,
      requireHttpsForRemote: true,
    }),
    "https://safe.example.com",
  );
  assert.equal(
    normalizeBackendURL("https://cdn.example.com/", "https://safe.example.com", {
      allowRemote: true,
      requireHttpsForRemote: true,
    }),
    "https://cdn.example.com",
  );
  assert.equal(
    normalizeBackendURL("http://127.0.0.1:18530/", "https://safe.example.com", {
      allowRemote: true,
      requireHttpsForRemote: true,
    }),
    "http://127.0.0.1:18530",
  );
  assert.equal(
    normalizeBackendURL("http://evil.example.com", "https://safe.example.com", {
      allowRemote: true,
    }),
    "http://evil.example.com",
  );
});

test("resolveOptions 动态开关随 Magpie 选项实时变化", () => {
  let debug = false;
  const input = {
    magpie: {
      option(_provider, key) {
        if (key === "debug") return debug;
        return undefined;
      },
    },
  };
  const options = resolveOptions(input, {});
  assert.equal(options.debug, false);
  debug = true;
  assert.equal(options.debug, true);

  const fixed = resolveOptions(input, { debug: false });
  debug = true;
  assert.equal(fixed.debug, false);
});

function makeHangingResponse({ status = 200, headers = {} } = {}) {
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(body, { status, headers });
  return { response, wasCancelled: () => cancelled };
}

test("readResponseText 在 signal 中止时取消响应体并立即拒绝", async () => {
  const hanging = makeHangingResponse();
  const controller = new AbortController();
  const pending = readResponseText(hanging.response, { signal: controller.signal });
  controller.abort();
  await assert.rejects(() => pending, (error) => error?.name === "AbortError");
  assert.equal(hanging.wasCancelled(), true);
});

test("readResponseText 保留调用方 TimeoutError reason", async () => {
  const hanging = makeHangingResponse();
  const controller = new AbortController();
  const reason = new DOMException("caller timeout", "TimeoutError");
  const pending = readResponseText(hanging.response, { signal: controller.signal });
  controller.abort(reason);
  await assert.rejects(() => pending, (error) => error === reason);
  assert.equal(hanging.wasCancelled(), true);
});

test("readResponseText 合并响应超时与调用方 signal", async () => {
  const hanging = makeHangingResponse();
  const timed = withTimeout(undefined, 60_000);
  setResponseTimeout(hanging.response, timed);
  try {
    const controller = new AbortController();
    const reason = new DOMException("caller stopped", "AbortError");
    const pending = readResponseText(hanging.response, { signal: controller.signal });
    controller.abort(reason);
    await assert.rejects(() => pending, (error) => error === reason);
    assert.equal(hanging.wasCancelled(), true);
  } finally {
    timed.cleanup();
  }
});

test("readResponseText 的 reader 路径中止只取消一次", async () => {
  let cancelCalls = 0;
  const reader = {
    read: () => new Promise(() => {}),
    cancel: () => {
      cancelCalls += 1;
      return Promise.resolve();
    },
    releaseLock() {},
  };
  const response = { body: { getReader: () => reader } };
  const controller = new AbortController();
  const pending = readResponseText(response, { signal: controller.signal });
  controller.abort();
  await assert.rejects(() => pending, (error) => error?.name === "AbortError");
  assert.equal(cancelCalls, 1);
});

test("readResponseText 的 text fallback 中止会取消简化响应体", async () => {
  let cancelled = false;
  const response = {
    body: {
      cancel() {
        cancelled = true;
        return Promise.resolve();
      },
    },
    text: () => new Promise(() => {}),
  };
  const controller = new AbortController();
  const pending = readResponseText(response, { signal: controller.signal });
  controller.abort();
  await assert.rejects(() => pending, (error) => error?.name === "AbortError");
  assert.equal(cancelled, true);
});

test("readResponseText 的 text fallback 内部超时会取消简化响应体", async () => {
  let cancelled = false;
  const response = {
    body: {
      cancel() {
        cancelled = true;
        return Promise.resolve();
      },
    },
    text: () => new Promise(() => {}),
  };
  setResponseTimeout(response, withTimeout(undefined, 20));
  await assert.rejects(
    () => readResponseText(response),
    (error) => error instanceof BackendUnavailableError && /请求超时/.test(error.userMessage),
  );
  assert.equal(cancelled, true);
});

test("readResponseText 不等待上游 cancel 完成", async () => {
  let cancelStarted = false;
  const body = new ReadableStream({
    cancel() {
      cancelStarted = true;
      return new Promise(() => {});
    },
  });
  const controller = new AbortController();
  const pending = readResponseText(new Response(body), { signal: controller.signal });
  controller.abort();
  await assert.rejects(() => pending, (error) => error?.name === "AbortError");
  assert.equal(cancelStarted, true);
});

test("macJson 在响应头返回后仍受超时控制并取消 body", async () => {
  const hanging = makeHangingResponse({ headers: { "content-type": "application/json" } });
  await assert.rejects(
    () =>
      macJson({
        fetchImpl: async () => hanging.response,
        baseURL: "http://127.0.0.1:18530",
        auth: { accessToken: "access", macKey: "mac" },
        path: "/api/test",
        timeoutMs: 20,
      }),
    (error) =>
      error instanceof BackendUnavailableError &&
      error.code === "BACKEND_UNAVAILABLE" &&
      /请求超时/.test(error.userMessage),
  );
  assert.equal(hanging.wasCancelled(), true);
});

test("macJson 支持冻结 Response 并保留响应体超时", async () => {
  const hanging = makeHangingResponse({ headers: { "content-type": "application/json" } });
  const frozen = Object.freeze(hanging.response);
  await assert.rejects(
    () =>
      macJson({
        fetchImpl: async () => frozen,
        baseURL: "http://127.0.0.1:18530",
        auth: { accessToken: "access", macKey: "mac" },
        path: "/api/test",
        timeoutMs: 20,
      }),
    (error) => error instanceof BackendUnavailableError && /请求超时/.test(error.userMessage),
  );
  assert.equal(hanging.wasCancelled(), true);
});

test("macJson 外部中止会取消仍在读取的响应体", async () => {
  const hanging = makeHangingResponse({ headers: { "content-type": "application/json" } });
  const controller = new AbortController();
  const pending = macJson({
    fetchImpl: async () => hanging.response,
    baseURL: "http://127.0.0.1:18530",
    auth: { accessToken: "access", macKey: "mac" },
    path: "/api/test",
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(() => pending, (error) => error?.name === "AbortError");
  assert.equal(hanging.wasCancelled(), true);
});

test("plainJson 与健康检查在响应体挂起时受超时控制", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const backend = createBackendClient({
      options: resolveOptions({}, { backendMode: "local" }),
      fetchImpl: async () => makeHangingResponse().response,
    });
    const loginPending = backend.getLastLogin();
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(10_000);
    await assert.rejects(
      () => loginPending,
      (error) => error instanceof BackendUnavailableError && /请求超时/.test(error.userMessage),
    );

    const healthPending = backend.checkHealth();
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1_500);
    assert.equal(await healthPending, false);
  } finally {
    t.mock.timers.reset();
  }
});

test("parseJsonResponse 拒绝超过 4 MiB 的响应体并取消流", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_RESPONSE_BODY_BYTES + 1));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    () => parseJsonResponse(new Response(body, { status: 200 })),
    (error) => error instanceof ApiError && error.code === "RESPONSE_TOO_LARGE",
  );
  assert.equal(cancelled, true);
});

test("normalizeFetchError 仅将明确的重定向错误标记为 REDIRECT_BLOCKED", () => {
  const coded = normalizeFetchError(
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("request failed"), {
        code: "ERR_UNEXPECTED_REDIRECT",
      }),
    }),
  );
  assert.equal(coded.code, "REDIRECT_BLOCKED");
  for (const message of [
    "unexpected redirect",
    "redirect count exceeded",
    "redirect mode is set to error",
  ]) {
    assert.equal(normalizeFetchError(new Error(message)).code, "REDIRECT_BLOCKED");
    assert.equal(
      normalizeFetchError(new TypeError("fetch failed", { cause: new Error(message) })).code,
      "REDIRECT_BLOCKED",
    );
  }
  const network = normalizeFetchError(
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("redirect service unavailable"), {
        code: "ECONNREFUSED",
      }),
    }),
  );
  assert.ok(network instanceof BackendUnavailableError);
  const ordinary = new Error("redirect service unavailable");
  assert.equal(normalizeFetchError(ordinary), ordinary);
});

test("chatHangyan 非流式响应体至少保留 60 秒超时", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let requestSignal;
    const hanging = makeHangingResponse();
    const backend = createBackendClient({
      options: resolveOptions({}, { requestTimeoutMs: 1 }),
      fetchImpl: async (_url, init) => {
        requestSignal = init.signal;
        return hanging.response;
      },
    });
    const response = await backend.chatHangyan({
      url: "https://ai.soho.komect.com/v1/chat/completions",
      token: "token",
      body: {},
      stream: false,
    });
    const pending = readResponseText(response);
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(59_999);
    assert.equal(requestSignal.aborted, false);
    t.mock.timers.tick(1);
    await assert.rejects(
      () => pending,
      (error) => error instanceof BackendUnavailableError && /请求超时/.test(error.userMessage),
    );
    assert.equal(hanging.wasCancelled(), true);
  } finally {
    t.mock.timers.reset();
  }
});

test("chatHangyan 非流式等待响应头时也受 60 秒超时限制", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let requestSignal;
    const backend = createBackendClient({
      options: resolveOptions({}, { requestTimeoutMs: 1 }),
      fetchImpl: async (_url, init) => {
        requestSignal = init.signal;
        return new Promise((_resolve, reject) => {
          requestSignal.addEventListener("abort", () => reject(requestSignal.reason), {
            once: true,
          });
        });
      },
    });
    const pending = backend.chatHangyan({
      url: "https://ai.soho.komect.com/v1/chat/completions",
      token: "token",
      body: {},
      stream: false,
    });
    const rejection = assert.rejects(
      () => pending,
      (error) => error instanceof BackendUnavailableError && /请求超时/.test(error.userMessage),
    );
    t.mock.timers.tick(59_999);
    assert.equal(requestSignal.aborted, false);
    t.mock.timers.tick(1);
    await rejection;
  } finally {
    t.mock.timers.reset();
  }
});

test("chatHangyan 非流式成功读取后清理超时句柄", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let requestSignal;
    const backend = createBackendClient({
      options: resolveOptions({}, { requestTimeoutMs: 1 }),
      fetchImpl: async (_url, init) => {
        requestSignal = init.signal;
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const response = await backend.chatHangyan({
      url: "https://ai.soho.komect.com/v1/chat/completions",
      token: "token",
      body: {},
      stream: false,
    });
    assert.equal(await readResponseText(response), "{}");
    t.mock.timers.tick(60_000);
    assert.equal(requestSignal.aborted, false);
  } finally {
    t.mock.timers.reset();
  }
});

test("chatHangyan 流式请求沿用调用方 signal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const controller = new AbortController();
    let requestSignal;
    const backend = createBackendClient({
      options: resolveOptions({}, { requestTimeoutMs: 1 }),
      fetchImpl: async (_url, init) => {
        requestSignal = init.signal;
        return new Response("data: [DONE]\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const response = await backend.chatHangyan({
      url: "https://ai.soho.komect.com/v1/chat/completions",
      token: "token",
      body: {},
      stream: true,
      signal: controller.signal,
    });
    t.mock.timers.tick(120_000);
    assert.equal(requestSignal.aborted, false);
    const reason = new DOMException("caller stopped", "AbortError");
    controller.abort(reason);
    assert.equal(requestSignal.reason, reason);
    await response.body.cancel();
  } finally {
    t.mock.timers.reset();
  }
});

test("chatHangyan 流式等待响应头受 60 秒超时限制", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let requestSignal;
    const backend = createBackendClient({
      options: resolveOptions({}, { requestTimeoutMs: 1 }),
      fetchImpl: async (_url, init) => {
        requestSignal = init.signal;
        return new Promise((_resolve, reject) => {
          requestSignal.addEventListener("abort", () => reject(requestSignal.reason), {
            once: true,
          });
        });
      },
    });
    const pending = backend.chatHangyan({
      url: "https://ai.soho.komect.com/v1/chat/completions",
      token: "token",
      body: {},
      stream: true,
    });
    const rejection = assert.rejects(
      () => pending,
      (error) => error instanceof BackendUnavailableError && /请求超时/.test(error.userMessage),
    );
    t.mock.timers.tick(59_999);
    assert.equal(requestSignal.aborted, false);
    t.mock.timers.tick(1);
    await rejection;
  } finally {
    t.mock.timers.reset();
  }
});

test("chatPlatformCloudStream 等待响应头受 60 秒超时限制", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let requestSignal;
    const backend = createBackendClient({
      options: resolveOptions({}, { requestTimeoutMs: 1 }),
      fetchImpl: async (_url, init) => {
        requestSignal = init.signal;
        return new Promise((_resolve, reject) => {
          requestSignal.addEventListener("abort", () => reject(requestSignal.reason), {
            once: true,
          });
        });
      },
    });
    const pending = backend.chatPlatformCloudStream(
      { accessToken: "access", macKey: "mac", tenantId: "10" },
      { model: "m", messages: [{ role: "user", content: "hi" }] },
    );
    const rejection = assert.rejects(
      () => pending,
      (error) => error instanceof BackendUnavailableError && /请求超时/.test(error.userMessage),
    );
    t.mock.timers.tick(59_999);
    assert.equal(requestSignal.aborted, false);
    t.mock.timers.tick(1);
    await rejection;
  } finally {
    t.mock.timers.reset();
  }
});
