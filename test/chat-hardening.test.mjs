import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createBackendClient } from "../src/backend.mjs";
import { createChatRuntime } from "../src/chat.mjs";
import {
  credentialFingerprint,
  normalizeCredentials,
  toAuthSuccess,
} from "../src/credentials.mjs";
import { BackendUnavailableError } from "../src/errors.mjs";
import { MAX_RESPONSE_BODY_BYTES } from "../src/http.mjs";
import { fallbackCatalog } from "../src/models.mjs";
import { resolveOptions } from "../src/options.mjs";
import { XiaXiaozhiPlugin } from "../index.mjs";

const CHAT_URL = "http://127.0.0.1:18530/v1/chat/completions";
const MODELS_URL = "http://127.0.0.1:18530/v1/models";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeCredentials(overrides = {}) {
  return normalizeCredentials({
    accessToken: "access-token",
    macKey: "mac-key",
    refreshToken: "refresh-token",
    expires: Date.now() + 3600000,
    tenantId: "10",
    userId: "1001",
    displayName: "测试用户",
    ...overrides,
  });
}

function makeState(catalog = null) {
  return {
    catalog,
    usageCache: new Map(),
    usageInFlight: new Map(),
    hangyanTokens: new Map(),
    hangyanTokenInFlight: new Map(),
  };
}

function makeRuntime(backend, state = makeState()) {
  return {
    backend,
    state,
    runtime: createChatRuntime({ backend, state }),
  };
}

function tokenCacheKey(credentials, backend) {
  const owner = credentials.uid || credentials.ownerUserId || "anon";
  return `${owner}|${credentialFingerprint(credentials)}|${backend.baseURL}`;
}

function catalogCacheKey(credentials, backend) {
  const account = credentials.uid || credentials.accountId || "account";
  return `${account}|${credentialFingerprint(credentials)}|${backend.baseURL}`;
}

function seedHangyanToken(state, backend, credentials, accessToken = "hy-token") {
  state.hangyanTokens.set(tokenCacheKey(credentials, backend), {
    accessToken,
    expiresAtSec: Date.now() / 1000 + 3600,
    baseUrl: "https://ai.soho.komect.com",
    chatPath: "/ai/llm/gw/v1/chat/completions",
    modelsPath: "/ai/llm/gw/v1/models/getAvailableModels",
  });
}

function makeBackend(overrides = {}) {
  return {
    baseURL: "http://127.0.0.1:18530",
    ensureRunning: async () => true,
    markDown() {},
    getHangyanToken: async () => ({
      accessToken: "hy-token",
      accessTokenExpiresAt: Date.now() / 1000 + 3600,
      baseUrl: "https://ai.soho.komect.com",
      chatPath: "/ai/llm/gw/v1/chat/completions",
    }),
    refreshHangyanToken: async () => ({}),
    chatHangyan: async () =>
      jsonResponse({ choices: [{ message: { content: "杭研回复" } }] }),
    chatPlatformCloudBlock: async () =>
      jsonResponse({ choices: [{ message: { content: "平台回复" } }] }),
    chatPlatformCloudStream: async () =>
      new Response("data: [DONE]\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    ...overrides,
  };
}

function sendChat(runtime, credentials, options = {}) {
  const {
    model = "lingxi-hangyan-ydy-glm-5.4",
    stream = false,
    signal,
    body,
  } = options;
  return runtime.handleFetch(
    CHAT_URL,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body:
        body ??
        JSON.stringify({
          model,
          messages: [{ role: "user", content: "hi" }],
          stream,
        }),
      ...(signal ? { signal } : {}),
    },
    { credentials },
  );
}

async function flushAsync() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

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

test("插件目录生产端与聊天消费端使用一致的后端隔离键", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/desktop/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/api/desktop/models/options") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            models: [
              {
                id: "private-platform-model",
                displayName: "私有平台模型",
                invokeMode: "PLATFORM_PROXY",
              },
            ],
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await listenOnLoopback(server);
  try {
    const baseURL = `http://127.0.0.1:${port}`;
    const plugin = await XiaXiaozhiPlugin({}, { backendMode: "local", backendURL: baseURL });
    const auth = toAuthSuccess(makeCredentials());
    const providerModels = await plugin.provider.models(null, { auth });
    assert.ok(providerModels["private-platform-model"]);

    const loader = await plugin.auth.loader(async () => auth);
    const response = await loader.fetch(`${baseURL}/v1/models`, { method: "GET" });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.deepEqual(
      payload.data.map((model) => model.id),
      ["private-platform-model"],
    );
  } finally {
    await closeServer(server);
  }
});

test("getHangyanAccess 清理已过期和无效的令牌条目", async () => {
  let tokenCalls = 0;
  const backend = makeBackend({
    getHangyanToken: async () => {
      tokenCalls += 1;
      return { accessToken: "new-token" };
    },
  });
  const { runtime, state } = makeRuntime(backend);
  const credentials = makeCredentials();
  const key = tokenCacheKey(credentials, backend);
  const nowSec = Date.now() / 1000;
  state.hangyanTokens.set("expired", { accessToken: "expired", expiresAtSec: nowSec - 1 });
  state.hangyanTokens.set("boundary", { accessToken: "boundary", expiresAtSec: nowSec + 60 });
  state.hangyanTokens.set("invalid", { accessToken: "invalid" });
  state.hangyanTokens.set(key, { accessToken: "cached", expiresAtSec: nowSec + 3600 });

  const token = await runtime.getHangyanAccess(credentials);

  assert.equal(token.accessToken, "cached");
  assert.equal(tokenCalls, 0);
  assert.deepEqual([...state.hangyanTokens.keys()], ["boundary", key]);
});

test("getHangyanAccess 写入令牌时把缓存限制为 64 条", async () => {
  const backend = makeBackend({
    getHangyanToken: async () => ({ accessToken: "new-token" }),
  });
  const { runtime, state } = makeRuntime(backend);
  const credentials = makeCredentials();
  const expiresAtSec = Date.now() / 1000 + 3600;
  for (let index = 0; index < 64; index += 1) {
    state.hangyanTokens.set(`token-${index}`, {
      accessToken: `token-${index}`,
      expiresAtSec,
    });
  }

  const token = await runtime.getHangyanAccess(credentials);

  assert.equal(token.accessToken, "new-token");
  assert.equal(state.hangyanTokens.size, 64);
  assert.equal(state.hangyanTokens.has(tokenCacheKey(credentials, backend)), true);
  assert.equal(state.hangyanTokens.has("token-0"), false);
});

test("GET models 仅在账号与后端地址同时匹配时使用缓存目录", async () => {
  const backend = makeBackend();
  const { runtime, state } = makeRuntime(backend);
  const credentials = makeCredentials();
  const models = [
    {
      id: "custom-hangyan",
      name: "自定义模型",
      kind: "hangyan",
      tag: "个人套餐",
      context: 1000,
      image: false,
    },
  ];
  state.catalog = {
    key: catalogCacheKey(credentials, backend),
    models,
  };

  const matched = await runtime.handleFetch(MODELS_URL, { method: "GET" }, { credentials });
  assert.deepEqual((await matched.json()).data.map((model) => model.id), ["custom-hangyan"]);

  const anonymous = await runtime.handleFetch(MODELS_URL, { method: "GET" });
  assert.deepEqual(
    (await anonymous.json()).data.map((model) => model.id),
    fallbackCatalog().map((model) => model.id),
  );

  state.catalog.key = catalogCacheKey(credentials, { baseURL: "https://other.example" });
  const mismatched = await runtime.handleFetch(MODELS_URL, { method: "GET" }, { credentials });
  assert.deepEqual(
    (await mismatched.json()).data.map((model) => model.id),
    fallbackCatalog().map((model) => model.id),
  );
});

test("聊天路由也按当前账号和后端地址选择缓存目录", async () => {
  let hangyanCalls = 0;
  let platformCalls = 0;
  const backend = makeBackend({
    chatHangyan: async () => {
      hangyanCalls += 1;
      return jsonResponse({ choices: [{ message: { content: "杭研回复" } }] });
    },
    chatPlatformCloudBlock: async () => {
      platformCalls += 1;
      return jsonResponse({ choices: [{ message: { content: "平台回复" } }] });
    },
  });
  const { runtime, state } = makeRuntime(backend);
  const credentials = makeCredentials();
  state.catalog = {
    key: catalogCacheKey(credentials, backend),
    models: [
      {
        id: "custom-model",
        name: "自定义模型",
        kind: "hangyan",
        tag: "个人套餐",
        context: 1000,
        image: false,
      },
    ],
  };

  const matched = await sendChat(runtime, credentials, { model: "custom-model" });
  assert.equal(matched.status, 200);
  assert.equal(hangyanCalls, 1);
  assert.equal(platformCalls, 0);

  state.catalog.key = catalogCacheKey(credentials, { baseURL: "https://other.example" });
  const mismatched = await sendChat(runtime, credentials, { model: "custom-model" });
  assert.equal(mismatched.status, 200);
  assert.equal(hangyanCalls, 1);
  assert.equal(platformCalls, 1);
});

test("ensureRunning 切换后端后按新后端重新选择目录路由", async () => {
  let hangyanCalls = 0;
  let platformCalls = 0;
  const backend = makeBackend({
    ensureRunning: async () => {
      backend.baseURL = "https://cloud.example";
      return true;
    },
    chatHangyan: async () => {
      hangyanCalls += 1;
      return jsonResponse({ choices: [{ message: { content: "杭研回复" } }] });
    },
    chatPlatformCloudBlock: async () => {
      platformCalls += 1;
      return jsonResponse({ choices: [{ message: { content: "平台回复" } }] });
    },
  });
  const { runtime, state } = makeRuntime(backend);
  const credentials = makeCredentials();
  state.catalog = {
    key: catalogCacheKey(credentials, { baseURL: "http://127.0.0.1:18530" }),
    models: [
      {
        id: "local-custom-hangyan",
        name: "本机个人套餐模型",
        kind: "hangyan",
        tag: "个人套餐",
        context: 1000,
        image: false,
      },
    ],
  };

  const response = await sendChat(runtime, credentials, { model: "local-custom-hangyan" });

  assert.equal(response.status, 200);
  assert.equal(backend.baseURL, "https://cloud.example");
  assert.equal(hangyanCalls, 0);
  assert.equal(platformCalls, 1);
});

test("handleFetch 中止请求体读取时原样透传 reason 并取消流", async () => {
  let ensureCalls = 0;
  let cancelled = false;
  const backend = makeBackend({
    ensureRunning: async () => {
      ensureCalls += 1;
      return true;
    },
  });
  const { runtime } = makeRuntime(backend);
  const controller = new AbortController();
  const reason = new DOMException("request body stopped", "AbortError");
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });

  const pending = sendChat(runtime, makeCredentials(), { body, signal: controller.signal });
  await flushAsync();
  controller.abort(reason);

  await assert.rejects(() => pending, (error) => error === reason);
  assert.equal(cancelled, true);
  assert.equal(ensureCalls, 0);
});

test("handleFetch 在请求体读取前已中止时原样透传 reason", async () => {
  let ensureCalls = 0;
  const backend = makeBackend({
    ensureRunning: async () => {
      ensureCalls += 1;
      return true;
    },
  });
  const { runtime } = makeRuntime(backend);
  const controller = new AbortController();
  const reason = new DOMException("already stopped", "AbortError");
  controller.abort(reason);

  await assert.rejects(
    () => sendChat(runtime, makeCredentials(), { body: "", signal: controller.signal }),
    (error) => error === reason,
  );
  assert.equal(ensureCalls, 0);
});

test("handleFetch 拒绝超过 4 MiB 的请求体并取消流", async () => {
  let ensureCalls = 0;
  let cancelled = false;
  const backend = makeBackend({
    ensureRunning: async () => {
      ensureCalls += 1;
      return true;
    },
  });
  const { runtime } = makeRuntime(backend);
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_RESPONSE_BODY_BYTES + 1));
    },
    cancel() {
      cancelled = true;
    },
  });

  const response = await sendChat(runtime, makeCredentials(), { body });

  assert.equal(response.status, 400);
  const payload = await response.json();
  assert.equal(payload.error.code, "INVALID_REQUEST");
  assert.match(payload.error.message, /请求体过大/);
  assert.equal(cancelled, true);
  assert.equal(ensureCalls, 0);
});

test("usage 缓存不会因后端检查或上游失败请求而失效", async () => {
  const credentials = makeCredentials();
  const usageKey = `${credentials.accountId}|${credentialFingerprint(credentials)}`;
  const cases = [
    {
      name: "backend unavailable",
      backend: makeBackend({
        ensureRunning: async () => {
          throw new BackendUnavailableError();
        },
      }),
      status: 503,
    },
    {
      name: "network failure",
      backend: makeBackend({
        chatPlatformCloudBlock: async () => {
          throw new Error("network failed");
        },
      }),
      status: 502,
    },
    {
      name: "upstream error response",
      backend: makeBackend({
        chatPlatformCloudBlock: async () =>
          jsonResponse({ error: { message: "upstream failed" } }, 500),
      }),
      status: 502,
    },
  ];

  for (const item of cases) {
    const { runtime, state } = makeRuntime(item.backend);
    state.usageCache.set(usageKey, { at: Date.now(), ttl: 60000, value: {} });
    const response = await sendChat(runtime, credentials, {
      model: "aq-gateway-deepseek-v4-flash_xiamendx",
    });
    assert.equal(response.status, item.status, item.name);
    assert.equal(state.usageCache.has(usageKey), true, item.name);
    assert.equal(state.usageEpoch ?? 0, 0, item.name);
  }
});

test("usage 缓存在上游成功返回后失效", async () => {
  const credentials = makeCredentials();
  const usageKey = `${credentials.accountId}|${credentialFingerprint(credentials)}`;
  const { runtime, state } = makeRuntime(makeBackend());
  state.usageCache.set(usageKey, { at: Date.now(), ttl: 60000, value: {} });

  const response = await sendChat(runtime, credentials, {
    model: "aq-gateway-deepseek-v4-flash_xiamendx",
  });

  assert.equal(response.status, 200);
  assert.equal(state.usageCache.has(usageKey), false);
  assert.equal(state.usageEpoch, 1);
});

test("杭研错误体读取中止时原样透传 AbortError", async () => {
  let cancelled = false;
  const backend = makeBackend({
    chatHangyan: async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 500 },
      ),
  });
  const { runtime, state } = makeRuntime(backend);
  const credentials = makeCredentials();
  seedHangyanToken(state, backend, credentials);
  const controller = new AbortController();
  const reason = new DOMException("error body stopped", "AbortError");

  const pending = sendChat(runtime, credentials, { signal: controller.signal });
  await flushAsync();
  controller.abort(reason);

  await assert.rejects(() => pending, (error) => error === reason);
  assert.equal(cancelled, true);
});

test("杭研非流式错误体受 60 秒超时限制并取消读取", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let cancelled = false;
    let requestSignal;
    const backend = createBackendClient({
      options: resolveOptions({}, { requestTimeoutMs: 1 }),
      fetchImpl: async (_url, init) => {
        requestSignal = init.signal;
        return new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          { status: 500 },
        );
      },
    });
    backend.ensureRunning = async () => true;
    const { runtime, state } = makeRuntime(backend);
    const credentials = makeCredentials();
    seedHangyanToken(state, backend, credentials);

    const pending = sendChat(runtime, credentials);
    await flushAsync();
    assert.equal(requestSignal.aborted, false);
    t.mock.timers.tick(59_999);
    assert.equal(requestSignal.aborted, false);
    t.mock.timers.tick(1);
    const response = await pending;

    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "BACKEND_UNAVAILABLE");
    assert.equal(cancelled, true);
  } finally {
    t.mock.timers.reset();
  }
});

test("杭研成功非流式响应读完后清理超时句柄", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let requestSignal;
    const backend = createBackendClient({
      options: resolveOptions({}, { requestTimeoutMs: 1 }),
      fetchImpl: async (_url, init) => {
        requestSignal = init.signal;
        return jsonResponse({ choices: [{ message: { content: "杭研回复" } }] });
      },
    });
    backend.ensureRunning = async () => true;
    const { runtime, state } = makeRuntime(backend);
    const credentials = makeCredentials();
    seedHangyanToken(state, backend, credentials);

    const response = await sendChat(runtime, credentials);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).choices[0].message.content, "杭研回复");
    t.mock.timers.tick(60_000);
    assert.equal(requestSignal.aborted, false);
  } finally {
    t.mock.timers.reset();
  }
});

test("杭研成功非流式响应超过 4 MiB 时中断并取消流", async () => {
  let cancelled = false;
  const backend = createBackendClient({
    options: resolveOptions({}, { requestTimeoutMs: 60000 }),
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(MAX_RESPONSE_BODY_BYTES + 1));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  backend.ensureRunning = async () => true;
  const { runtime, state } = makeRuntime(backend);
  const credentials = makeCredentials();
  seedHangyanToken(state, backend, credentials);

  const response = await sendChat(runtime, credentials);

  assert.equal(response.status, 502);
  assert.equal((await response.json()).error.code, "RESPONSE_TOO_LARGE");
  assert.equal(cancelled, true);
});
