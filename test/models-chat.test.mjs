import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  buildConfigModels,
  buildProviderModels,
  fallbackCatalog,
  hangyanUpstreamModel,
  normalizeCatalog,
  normalizeCatalogEntry,
  normalizeModelKind,
  normalizeRequestedModelId,
  resolveModelRoute,
  toConfigModel,
  toProviderModel,
} from "../src/models.mjs";
import {
  adaptPlatformBlockResponse,
  adaptPlatformStreamResponse,
  aggregatePlatformBlockPayload,
  buildHangyanPayload,
  buildPlatformChatPayload,
  buildPlatformMessages,
  deriveConversationId,
  extractPlatformChunk,
  mapPlatformChatError,
  normalizeContentForPlatform,
  parseSseStream,
  readPlatformErrorResponse,
} from "../src/platform-chat.mjs";
import { createChatRuntime, createLoaderOptions } from "../src/chat.mjs";
import { normalizeCredentials, toAuthSuccess } from "../src/credentials.mjs";
import {
  DEFAULT_HANGYAN_BASE_URL,
  DEFAULT_HANGYAN_CHAT_PATH,
  SESSION_ID_HEADER,
} from "../src/constants.mjs";
import { XiaXiaozhiPlugin, _internal } from "../index.mjs";

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function sseResponse(text, status = 200) {
  return new Response(text, {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function streamChunks(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function parseSseData(text) {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6));
}

async function readSseFailure(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let error = null;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch (caught) {
    error = caught;
  } finally {
    reader.releaseLock();
  }
  return { text, error };
}

test("fallbackCatalog 返回 23 个内置模型副本", () => {
  const first = fallbackCatalog();
  assert.equal(first.length, 23);
  assert.ok(first.every((model) => model.id && model.name && model.kind && model.tag));
  first[0].name = "changed";
  assert.notEqual(fallbackCatalog()[0].name, "changed");
});

test("normalizeCatalog 归一化目录并过滤禁用与重复模型", () => {
  const catalog = normalizeCatalog({
    models: [
      {
        modelCode: "aq-gateway-demo",
        displayName: "Demo",
        invokeMode: "PLATFORM_PROXY",
        contextSize: "64000",
        supportImageInput: true,
        modelDescription: "第一行\n第二行",
      },
      { id: "aq-gateway-demo", displayName: "重复" },
      {
        id: "lingxi-hangyan-demo",
        invokeMode: "CLIENT_DIRECT",
        context_size: 128000,
        capabilities: { input: { image: true } },
      },
      { id: "disabled-model", enabled: false },
      {
        id: "custom-direct",
        modelSourceType: "USER_CUSTOM_DIRECT",
        modalities: { input: ["text", "image"] },
      },
    ],
  });
  assert.equal(catalog.length, 3);
  assert.deepEqual(catalog[0], {
    id: "aq-gateway-demo",
    name: "Demo",
    context: 64000,
    image: true,
    kind: "platform",
    tag: "限时福利",
    description: "第一行 第二行",
  });
  assert.equal(catalog[1].kind, "hangyan");
  assert.equal(catalog[1].tag, "个人套餐");
  assert.equal(catalog[1].image, true);
  assert.equal(catalog[2].kind, "hangyan");
  assert.equal(catalog[2].image, true);
  assert.equal(normalizeModelKind({}, "aq-gateway-x"), "platform");
  assert.equal(normalizeModelKind({ invokeMode: "PLATFORM_PROXY" }, "unknown"), "platform");
  assert.equal(normalizeCatalog(null).length, 0);
  assert.equal(normalizeCatalog({ options: [{ id: "x" }] }).length, 1);
  assert.equal(normalizeCatalog({ list: [{ id: "y" }] }).length, 1);
});

test("toConfigModel 与 toProviderModel 标记平台/个人套餐能力差异", () => {
  const platform = normalizeCatalogEntry({
    id: "aq-gateway-demo",
    displayName: "平台",
    supportImageInput: true,
    contextSize: 100000,
  });
  const hangyan = normalizeCatalogEntry({
    id: "lingxi-hangyan-demo",
    displayName: "套餐",
    contextSize: 10000,
  });
  const cfgPlatform = toConfigModel(platform);
  assert.equal(cfgPlatform.tool_call, false);
  assert.equal(cfgPlatform.attachment, true);
  assert.equal(cfgPlatform.limit.output, 32768);
  assert.deepEqual(cfgPlatform.modalities.input, ["text", "image"]);
  const cfgHangyan = toConfigModel(hangyan);
  assert.equal(cfgHangyan.tool_call, true);
  assert.equal(cfgHangyan.attachment, false);
  assert.equal(cfgHangyan.limit.output, 10000);

  const providerHangyan = toProviderModel(hangyan, "http://127.0.0.1:18530/");
  assert.equal(providerHangyan.api.url, "http://127.0.0.1:18530/v1");
  assert.equal(providerHangyan.api.npm, "@ai-sdk/openai-compatible");
  assert.equal(providerHangyan.capabilities.toolcall, true);
  assert.equal(providerHangyan.capabilities.attachment, false);
  assert.equal(providerHangyan.status, "active");

  const builtCfg = buildConfigModels([platform, hangyan]);
  assert.deepEqual(Object.keys(builtCfg), ["aq-gateway-demo", "lingxi-hangyan-demo"]);
  const builtProvider = buildProviderModels([platform, hangyan], "http://127.0.0.1:18530");
  assert.equal(builtProvider["aq-gateway-demo"].capabilities.toolcall, false);
  assert.equal(builtProvider["lingxi-hangyan-demo"].capabilities.toolcall, true);
});

test("normalizeRequestedModelId、hangyanUpstreamModel 与 resolveModelRoute 路由模型", () => {
  assert.equal(
    normalizeRequestedModelId("xiaxiaozhi/lingxi-hangyan-ydy-glm-5.4"),
    "lingxi-hangyan-ydy-glm-5.4",
  );
  assert.equal(normalizeRequestedModelId("  "), "");
  assert.equal(hangyanUpstreamModel("lingxi-hangyan-ydy-glm-5.4"), "ydy-glm-5.4");
  assert.equal(hangyanUpstreamModel("aq-gateway-demo"), "aq-gateway-demo");

  const catalog = fallbackCatalog();
  const platform = resolveModelRoute(
    "xiaxiaozhi/aq-gateway-deepseek-v4-flash_xiamendx",
    catalog,
  );
  assert.equal(platform.kind, "platform");
  assert.equal(platform.id, "aq-gateway-deepseek-v4-flash_xiamendx");
  assert.equal(platform.upstreamModel, "aq-gateway-deepseek-v4-flash_xiamendx");
  const hangyan = resolveModelRoute("lingxi-hangyan-ydy-glm-5.4", catalog);
  assert.equal(hangyan.kind, "hangyan");
  assert.equal(hangyan.upstreamModel, "ydy-glm-5.4");
  assert.equal(hangyan.meta.tag, "个人套餐");

  const rawMatch = resolveModelRoute("xiaxiaozhi/vendor/model", [
    {
      id: "xiaxiaozhi/vendor/model",
      name: "完整 ID 匹配",
      kind: "platform",
      context: 1234,
      image: true,
      tag: "完整",
    },
  ]);
  assert.equal(rawMatch.id, "xiaxiaozhi/vendor/model");
  assert.equal(rawMatch.meta.name, "完整 ID 匹配");
  assert.equal(rawMatch.upstreamModel, "xiaxiaozhi/vendor/model");

  const strippedMatch = resolveModelRoute("xiaxiaozhi/vendor/model", [
    {
      id: "vendor/model",
      name: "去前缀匹配",
      kind: "platform",
      context: 4321,
      image: false,
      tag: "去前缀",
    },
  ]);
  assert.equal(strippedMatch.id, "vendor/model");
  assert.equal(strippedMatch.meta.name, "去前缀匹配");
  assert.equal(strippedMatch.meta.context, 4321);
  assert.equal(strippedMatch.upstreamModel, "vendor/model");
  assert.equal(
    normalizeRequestedModelId("xiaxiaozhi/vendor/model", [{ id: "vendor/model" }]),
    "vendor/model",
  );

  const custom = resolveModelRoute(
    "custom-vendor/aq-gateway-deepseek-v4-flash_xiamendx",
    [],
  );
  assert.equal(custom.id, "aq-gateway-deepseek-v4-flash_xiamendx");
  assert.equal(custom.meta.id, custom.id);
  assert.equal(custom.upstreamModel, custom.id);
  assert.equal(normalizeRequestedModelId("vendor/model"), "vendor/model");
  assert.equal(
    normalizeRequestedModelId("xiaxiaozhi/vendor/model", [{ id: "model" }]),
    "model",
  );

  const unknownHangyan = resolveModelRoute("lingxi-hangyan-unknown", []);
  assert.equal(unknownHangyan.kind, "hangyan");
  assert.equal(unknownHangyan.upstreamModel, "unknown");
  assert.equal(unknownHangyan.meta.image, false);
  const unknownPlatform = resolveModelRoute("aq-gateway-unknown", []);
  assert.equal(unknownPlatform.kind, "platform");
});

test("buildPlatformMessages 只保留系统提示与当前轮用户消息", () => {
  const out = buildPlatformMessages([
    { role: "system", content: "S1" },
    { role: "developer", content: "S2" },
    { role: "user", content: "old" },
    { role: "assistant", content: "old answer" },
    {
      role: "user",
      content: [
        { type: "text", text: "latest" },
        { type: "image_url", image_url: { url: "https://img.example/a.png" } },
      ],
    },
    { role: "tool", tool_call_id: "call_1", name: "lookup", content: "tool result" },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { role: "system", content: "S1\n\nS2" });
  assert.deepEqual(out[1], {
    role: "user",
    content: [
      { type: "text", text: "latest" },
      { type: "image_url", image_url: { url: "https://img.example/a.png" } },
      { type: "text", text: "[工具结果 lookup]\ntool result" },
    ],
  });
  assert.deepEqual(
    buildPlatformMessages([
      { role: "user", content: "原始指令" },
      { role: "function", name: "legacy", content: "函数结果" },
    ]),
    [{ role: "user", content: "原始指令\n\n[工具结果 legacy]\n函数结果" }],
  );
  assert.deepEqual(
    buildPlatformMessages([
      { role: "user", content: "old" },
      { role: "assistant", content: "answer" },
      { role: "user", content: "new" },
    ]),
    [{ role: "user", content: "new" }],
  );
  assert.throws(() => buildPlatformMessages([]), /messages 不能为空/);
  assert.throws(
    () => buildPlatformMessages([{ role: "assistant", content: "only" }]),
    /缺少 user 消息/,
  );
  assert.throws(
    () => buildPlatformMessages([{ role: "user", content: "   " }]),
    /最后一条 user 消息内容为空/,
  );
});

test("normalizeContentForPlatform 保留图片并兼容常见多模态格式", () => {
  assert.equal(normalizeContentForPlatform("hello"), "hello");
  assert.equal(
    normalizeContentForPlatform([
      { type: "text", text: "a" },
      { type: "input_text", text: "b" },
    ]),
    "a\nb",
  );
  assert.deepEqual(
    normalizeContentForPlatform([
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "AAA" },
      },
      { type: "text", text: "看图" },
    ]),
    [
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
      { type: "text", text: "看图" },
    ],
  );
  assert.deepEqual(
    normalizeContentForPlatform([
      { type: "input_image", image_url: "https://img.example/x.jpg", detail: "high" },
    ]),
    [
      {
        type: "image_url",
        image_url: { url: "https://img.example/x.jpg", detail: "high" },
      },
    ],
  );
});

test("deriveConversationId 对同一会话与首条消息保持稳定", () => {
  const sessionHash = "0123456789abcdef".repeat(4);
  assert.equal(
    deriveConversationId({ sessionHash }),
    `magpie-s-${sessionHash.slice(0, 32)}`,
  );
  assert.equal(
    deriveConversationId({ requestHeaders: { "x-session-id": "abc" }, accountId: "u1" }),
    deriveConversationId({ requestHeaders: { "x-session-id": "abc" }, accountId: "u1" }),
  );
  const fromMessagesA = deriveConversationId({
    messages: [{ role: "user", content: "第一问" }],
    accountId: "u1",
  });
  const fromMessagesB = deriveConversationId({
    messages: [
      { role: "user", content: "第一问" },
      { role: "assistant", content: "答" },
      { role: "user", content: "第二问" },
    ],
    accountId: "u1",
  });
  assert.equal(fromMessagesA, fromMessagesB);
  assert.match(fromMessagesA, /^magpie-c-[a-f0-9]{32}$/);
  const withSystem = deriveConversationId({
    messages: [
      { role: "system", content: "系统规则" },
      { role: "user", content: "第一问" },
    ],
    accountId: "u1",
  });
  const withOtherSystem = deriveConversationId({
    messages: [
      { role: "system", content: "其他规则" },
      { role: "user", content: "第一问" },
    ],
    accountId: "u1",
  });
  assert.notEqual(withSystem, withOtherSystem);
  assert.equal(
    withSystem,
    deriveConversationId({
      messages: [
        { role: "system", content: "系统规则" },
        { role: "user", content: "第一问" },
        { role: "assistant", content: "回答" },
        { role: "user", content: "第二问" },
      ],
      accountId: "u1",
    }),
  );
  const random = deriveConversationId({
    messages: [{ role: "assistant", content: "no user" }],
    accountId: "u1",
  });
  assert.match(random, /^magpie-r-[a-f0-9]{24}$/);
});

test("buildPlatformChatPayload 与 buildHangyanPayload 构造上游请求", () => {
  const payload = buildPlatformChatPayload({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    conversationId: "magpie-s-1",
    stream: true,
  });
  assert.deepEqual(payload, {
    model: "m",
    conversationId: "magpie-s-1",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
  });
  const nonStream = buildPlatformChatPayload({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    conversationId: "magpie-s-1",
    stream: false,
  });
  assert.equal("stream" in nonStream, false);

  const route = resolveModelRoute("lingxi-hangyan-ydy-glm-5.4");
  const hangyan = buildHangyanPayload(
    {
      model: "lingxi-hangyan-ydy-glm-5.4",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      temperature: 0.3,
      top_p: 0.9,
      max_tokens: 1024,
      tools: [{ type: "function", function: { name: "lookup" } }],
      tool_choice: "auto",
      unknown_field: "drop",
    },
    route,
  );
  assert.equal(hangyan.model, "ydy-glm-5.4");
  assert.equal(hangyan.stream, true);
  assert.equal(hangyan.temperature, 0.3);
  assert.equal(hangyan.top_p, 0.9);
  assert.equal(hangyan.max_tokens, 1024);
  assert.equal(hangyan.tools.length, 1);
  assert.equal(hangyan.tool_choice, "auto");
  assert.equal("unknown_field" in hangyan, false);
  assert.throws(() => buildHangyanPayload({ messages: [] }, route), /messages 不能为空/);
});

test("parseSseStream 处理分块、CRLF、注释和多行 data", async () => {
  const body = streamChunks([
    "event: message\ndata: {\"a\":",
    "1}\n\n: comment\n\n",
    "data: line1\ndata: line2\r\n\r\n",
    "data: tail",
  ]);
  const events = [];
  for await (const event of parseSseStream(body)) events.push(event);
  assert.deepEqual(events, [
    { event: "message", data: '{"a":1}' },
    { event: "", data: "line1\nline2" },
    { event: "", data: "tail" },
  ]);
});

test("aggregatePlatformBlockPayload 聚合数据并拒绝空响应", () => {
  assert.equal(aggregatePlatformBlockPayload(["你", "好"]), "你好");
  assert.equal(
    aggregatePlatformBlockPayload({ choices: [{ message: { content: "来自 choices" } }] }),
    "来自 choices",
  );
  assert.equal(aggregatePlatformBlockPayload({ content: "直接内容" }), "直接内容");
  assert.throws(
    () => aggregatePlatformBlockPayload([]),
    (error) => error.code === "EMPTY_RESPONSE" && error.status === 502,
  );
  assert.throws(
    () => aggregatePlatformBlockPayload({ code: "QUOTA_EXCEEDED", message: "活动算力余额不足" }),
    (error) =>
      error.code === "quota_exceeded" &&
      error.status === 403 &&
      error.signIn === "kept",
  );
});

test("结构化认证错误在块级和流式适配中映射为登录失效", async () => {
  const payload = { code: "TOKEN_EXPIRED", message: "登录已失效" };
  const chunk = extractPlatformChunk(payload);
  assert.equal(chunk.errorCode, "TOKEN_EXPIRED");
  assert.equal(chunk.error, "登录已失效");
  assert.equal(extractPlatformChunk({ error: { code: 401, message: "expired" } }).errorCode, "401");
  const isExpired = (error) =>
    error?.code === "PLATFORM_AUTH_INVALID" &&
    error.status === 401 &&
    error.signIn === "expired";
  assert.throws(() => aggregatePlatformBlockPayload(payload), isExpired);
  await assert.rejects(
    () => adaptPlatformBlockResponse(jsonResponse(payload), { requestedModel: "m" }),
    isExpired,
  );
  await assert.rejects(
    () => adaptPlatformStreamResponse(jsonResponse(payload), { requestedModel: "m" }),
    isExpired,
  );
  await assert.rejects(
    () => adaptPlatformStreamResponse(sseResponse(`data: ${JSON.stringify(payload)}\n\n`), {
      requestedModel: "m",
    }),
    isExpired,
  );
  const responseError = await readPlatformErrorResponse(jsonResponse(payload));
  assert.ok(isExpired(responseError));
});

test("adaptPlatformBlockResponse 转换为标准 chat.completion", async () => {
  const response = await adaptPlatformBlockResponse(
    jsonResponse({ choices: [{ message: { content: "你好" } }] }),
    { requestedModel: "aq-gateway-test" },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-magpie-sign-in"), "kept");
  const payload = await response.json();
  assert.equal(payload.object, "chat.completion");
  assert.equal(payload.model, "aq-gateway-test");
  assert.equal(payload.choices[0].message.role, "assistant");
  assert.equal(payload.choices[0].message.content, "你好");
  assert.equal(payload.choices[0].finish_reason, "stop");
  await assert.rejects(
    () =>
      adaptPlatformBlockResponse(new Response("{bad json", { status: 200 }), {
        requestedModel: "m",
      }),
    (error) => error.code === "INVALID_RESPONSE",
  );
  await assert.rejects(
    () => adaptPlatformBlockResponse(jsonResponse({ content: "" }), { requestedModel: "m" }),
    (error) => error.code === "EMPTY_RESPONSE",
  );
});

test("adaptPlatformStreamResponse 转换平台 SSE 为 OpenAI 流式响应", async () => {
  const upstream = sseResponse(
    'data: {"choices":[{"delta":{"content":"你"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n' +
      "data: [DONE]\n\n",
  );
  const response = await adaptPlatformStreamResponse(upstream, {
    requestedModel: "aq-gateway-test",
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  assert.equal(response.headers.get("x-magpie-sign-in"), "kept");
  const data = parseSseData(await response.text());
  assert.equal(data.at(-1), "[DONE]");
  const chunks = data.slice(0, -1).map((line) => JSON.parse(line));
  assert.equal(
    chunks.map((chunk) => chunk.choices[0].delta.content ?? "").join(""),
    "你好",
  );
  assert.equal(chunks.at(-1).choices[0].finish_reason, "stop");
  assert.ok(
    chunks.every(
      (chunk) =>
        chunk.object === "chat.completion.chunk" && chunk.model === "aq-gateway-test",
    ),
  );
});

test("adaptPlatformStreamResponse 将 JSON 上游响应包装为 SSE", async () => {
  const response = await adaptPlatformStreamResponse(
    jsonResponse({ content: "快速响应" }),
    { requestedModel: "m" },
  );
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /快速响应/);
  assert.match(text, /"finish_reason":"stop"/);
  assert.match(text, /data: \[DONE\]/);
});

test("adaptPlatformStreamResponse 输出后遇到认证错误时中止流", async () => {
  const response = await adaptPlatformStreamResponse(
    sseResponse(
      'data: {"choices":[{"delta":{"content":"片段"}}]}\n\n' +
        'data: {"error":{"code":"AUTH_EXPIRED","message":"登录已失效"}}\n\n',
    ),
    { requestedModel: "m" },
  );
  const { text, error } = await readSseFailure(response);
  assert.match(text, /片段/);
  assert.equal(error?.code, "PLATFORM_AUTH_INVALID");
  assert.equal(error.status, 401);
  assert.equal(error.signIn, "expired");
  assert.doesNotMatch(text, /\[流式输出中断\]|\[DONE\]|"finish_reason":"stop"/);
});

test("adaptPlatformStreamResponse 输出后遇到上游错误时中止流", async () => {
  const response = await adaptPlatformStreamResponse(
    sseResponse(
      'data: {"choices":[{"delta":{"content":"片段"}}]}\n\n' +
        'data: {"code":"UPSTREAM_ERROR","message":"上游失败"}\n\n',
    ),
    { requestedModel: "m" },
  );
  const { text, error } = await readSseFailure(response);
  assert.match(text, /片段/);
  assert.equal(error?.code, "PLATFORM_UPSTREAM_ERROR");
  assert.equal(error?.status, 502);
  assert.doesNotMatch(text, /\[流式输出中断\]|\[DONE\]|"finish_reason":"stop"/);
});

test("adaptPlatformStreamResponse 在连接中断或缺少结束标记时中止流", async () => {
  const interrupted = await adaptPlatformStreamResponse(
    sseResponse('data: {"choices":[{"delta":{"content":"片段"}}]}\n\n'),
    { requestedModel: "m" },
  );
  const incomplete = await readSseFailure(interrupted);
  assert.equal(incomplete.error?.code, "STREAM_INCOMPLETE");
  assert.doesNotMatch(incomplete.text, /\[流式输出中断\]|\[DONE\]|"finish_reason":"stop"/);

  const encoder = new TextEncoder();
  let pulls = 0;
  const upstream = new Response(
    new ReadableStream({
      highWaterMark: 0,
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"片段"}}]}\n\n'),
          );
          return;
        }
        controller.error(new Error("upstream disconnected"));
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
  const response = await adaptPlatformStreamResponse(upstream, { requestedModel: "m" });
  const { text, error } = await readSseFailure(response);
  assert.match(text, /片段/);
  assert.equal(error?.message, "upstream disconnected");
  assert.doesNotMatch(text, /\[流式输出中断\]|\[DONE\]|"finish_reason":"stop"/);
});

test("adaptPlatformStreamResponse 对空流和上游错误返回可读错误", async () => {
  await assert.rejects(
    () => adaptPlatformStreamResponse(sseResponse("data: [DONE]\n\n"), { requestedModel: "m" }),
    (error) => error.code === "EMPTY_RESPONSE" && error.status === 502,
  );
  await assert.rejects(
    () =>
      adaptPlatformStreamResponse(
        sseResponse(
          'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\ndata: [DONE]\n\n',
        ),
        { requestedModel: "m" },
      ),
    (error) => error.code === "EMPTY_RESPONSE",
  );
  await assert.rejects(
    () =>
      adaptPlatformStreamResponse(
        sseResponse(
          'data: {"code":"QUOTA_EXCEEDED","message":"活动算力余额不足"}\n\n',
        ),
        { requestedModel: "m" },
      ),
    (error) =>
      error.code === "quota_exceeded" &&
      error.status === 403 &&
      error.signIn === "kept",
  );
});

test("mapPlatformChatError 与 readPlatformErrorResponse 映射平台聊天错误", async () => {
  const authError = mapPlatformChatError("invalid api key", { status: 401 });
  assert.equal(authError.code, "PLATFORM_AUTH_INVALID");
  assert.match(authError.message, /登录凭据无效或已过期/);
  const quota = mapPlatformChatError("活动算力余额不足", { status: 400 });
  assert.equal(quota.code, "quota_exceeded");
  assert.equal(quota.status, 403);
  assert.equal(quota.signIn, "kept");
  assert.equal(mapPlatformChatError("rate limit", { status: 429 }).code, "rate_limit_exceeded");
  assert.equal(mapPlatformChatError("bad request", { status: 400 }).code, "invalid_request");
  assert.equal(mapPlatformChatError("forbidden", { status: 403 }).code, "permission_error");
  const upstream = mapPlatformChatError("boom", { status: 500 });
  assert.equal(upstream.code, "PLATFORM_UPSTREAM_ERROR");
  assert.equal(upstream.status, 502);
  const fromResponse = await readPlatformErrorResponse(
    jsonResponse({ message: "invalid api key" }, 401),
  );
  assert.equal(fromResponse.code, "PLATFORM_AUTH_INVALID");
  assert.equal(fromResponse.status, 401);
  assert.equal(fromResponse.signIn, "expired");
});

test("插件 config、provider.models 与 chat.headers 满足 Magpie 契约", async () => {
  const plugin = await XiaXiaozhiPlugin({}, { backendMode: "local" });
  const cfg = {};
  await plugin.config(cfg);
  assert.equal(cfg.provider.xiaxiaozhi.name, "厦小智");
  assert.equal(cfg.provider.xiaxiaozhi.npm, "@ai-sdk/openai-compatible");
  assert.equal(cfg.provider.xiaxiaozhi.api, "http://127.0.0.1:18530/v1");
  assert.equal(Object.keys(cfg.provider.xiaxiaozhi.models).length, 23);
  assert.equal(
    cfg.provider.xiaxiaozhi.models["aq-gateway-deepseek-v4-flash_xiamendx"].tool_call,
    false,
  );
  assert.equal(
    cfg.provider.xiaxiaozhi.models["lingxi-hangyan-ydy-glm-5.4"].tool_call,
    true,
  );

  const models = await plugin.provider.models(null);
  assert.equal(Object.keys(models).length, 23);
  assert.equal(
    models["aq-gateway-deepseek-v4-flash_xiamendx"].capabilities.toolcall,
    false,
  );
  assert.equal(
    models["lingxi-hangyan-ydy-glm-5.4"].capabilities.toolcall,
    true,
  );
  assert.equal(
    models["lingxi-hangyan-ydy-glm-5.4"].api.url,
    "http://127.0.0.1:18530/v1",
  );

  const out = { headers: {} };
  await plugin["chat.headers"](
    { model: { providerID: "xiaxiaozhi" }, sessionID: "session-abc" },
    out,
  );
  assert.equal(
    out.headers[SESSION_ID_HEADER],
    createHash("sha256").update("session-abc").digest("hex"),
  );
  const other = { headers: {} };
  await plugin["chat.headers"](
    { model: { providerID: "other" }, sessionID: "session-abc" },
    other,
  );
  assert.deepEqual(other.headers, {});
  assert.deepEqual(
    plugin.auth.options.map((item) => item.key),
    ["debug"],
  );
  assert.equal(plugin.auth.methods.length, 2);
  assert.equal(_internal.PROVIDER, "xiaxiaozhi");
});

function makeChatHarness() {
  let hangyanTokenQueue = [];
  let hangyanChatImpl = null;
  const calls = {
    cloudBlock: [],
    cloudStream: [],
    hangyan: [],
    getHangyanToken: 0,
    refreshHangyan: 0,
  };
  const backend = {
    baseURL: "http://127.0.0.1:18530",
    ensureRunning: async () => true,
    chatPlatformCloudBlock: async (credentials, payload) => {
      calls.cloudBlock.push({ credentials, payload });
      return jsonResponse({
        id: "chatcmpl-cloud",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "平台回复", reasoning_content: "云端推理" },
            finish_reason: "stop",
          },
        ],
      });
    },
    chatPlatformCloudStream: async (credentials, payload) => {
      calls.cloudStream.push({ credentials, payload });
      return sseResponse(
        'data: {"choices":[{"delta":{"role":"assistant","content":null,"reasoning_content":""}}]}\n\n' +
          'data: {"choices":[{"delta":{"reasoning_content":"云端推理"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"云端流式"}}]}\n\n' +
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
          "data: [DONE]\n\n",
      );
    },
    getHangyanToken: async () => {
      calls.getHangyanToken += 1;
      return (
        hangyanTokenQueue.shift() || {
          accessToken: "hy-token-1",
          accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
          baseUrl: "https://ai.soho.komect.com/",
          chatPath: "/v1/chat/completions",
          modelsPath: "/v1/models",
        }
      );
    },
    refreshHangyanToken: async () => {
      calls.refreshHangyan += 1;
      return {};
    },
    chatHangyan: async (request) => {
      calls.hangyan.push(request);
      if (hangyanChatImpl) return hangyanChatImpl(request);
      return jsonResponse({ id: "hy", choices: [{ message: { content: "杭研回复" } }] });
    },
  };
  const credentials = normalizeCredentials({
    accessToken: "access-1",
    macKey: "mac-1",
    refreshToken: "refresh-1",
    expires: Date.now() + 3600000,
    tenantId: "10",
    userId: "1001",
    displayName: "测试用户",
  });
  const auth = toAuthSuccess(credentials);
  const state = {
    catalog: { models: normalizeCatalog(fallbackCatalog()) },
    usageCache: new Map(),
    usageInFlight: new Map(),
    hangyanTokens: new Map(),
    hangyanTokenInFlight: new Map(),
  };
  const runtime = createChatRuntime({
    backend,
    state,
  });
  async function request(body, headers = {}) {
    const req = new Request("http://127.0.0.1:18530/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return runtime.handleFetch(req, undefined, { auth, credentials });
  }
  return {
    backend,
    credentials,
    auth,
    state,
    runtime,
    calls,
    request,
    setHangyanTokens(tokens) {
      hangyanTokenQueue = tokens;
    },
    setHangyanChat(handler) {
      hangyanChatImpl = handler;
    },
  };
}

test("createChatRuntime 将平台模型路由到云端网关并保持会话 ID 稳定", async () => {
  const harness = makeChatHarness();
  const sessionHash = "a".repeat(64);
  const messages = [
    { role: "system", content: "系统规则" },
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "user", content: "第二问" },
  ];
  const response = await harness.request(
    {
      model: "aq-gateway-deepseek-v4-flash_xiamendx",
      messages,
      stream: false,
      tools: [{ type: "function", function: { name: "lookup" } }],
      temperature: 0.2,
    },
    { [SESSION_ID_HEADER]: sessionHash },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-magpie-sign-in"), "kept");
  const payload = await response.json();
  assert.equal(payload.object, "chat.completion");
  assert.equal(payload.model, "aq-gateway-deepseek-v4-flash_xiamendx");
  assert.equal(payload.choices[0].message.content, "平台回复");
  assert.equal(payload.choices[0].message.reasoning_content, "云端推理");
  assert.equal(payload.choices[0].finish_reason, "stop");

  const sent = harness.calls.cloudBlock[0];
  assert.equal(sent.credentials.accessToken, "access-1");
  assert.equal(sent.payload.model, "aq-gateway-deepseek-v4-flash_xiamendx");
  assert.equal(sent.payload.conversationId, `magpie-s-${"a".repeat(32)}`);
  assert.deepEqual(sent.payload.messages, [
    { role: "system", content: "系统规则" },
    { role: "user", content: "第二问" },
  ]);
  assert.equal("stream" in sent.payload, false);
  assert.equal("tools" in sent.payload, false);
  assert.equal("temperature" in sent.payload, false);

  const second = await harness.request(
    {
      model: "aq-gateway-deepseek-v4-flash_xiamendx",
      messages: [
        { role: "system", content: "系统规则" },
        { role: "user", content: "第一问" },
        { role: "assistant", content: "第一答" },
        { role: "user", content: "第三问" },
      ],
    },
    { [SESSION_ID_HEADER]: sessionHash },
  );
  assert.equal(second.status, 200);
  assert.equal(
    harness.calls.cloudBlock[1].payload.conversationId,
    sent.payload.conversationId,
  );
  assert.deepEqual(harness.calls.cloudBlock[1].payload.messages[1], {
    role: "user",
    content: "第三问",
  });

  const third = await harness.request(
    {
      model: "aq-gateway-deepseek-v4-flash_xiamendx",
      messages: [{ role: "user", content: "hi" }],
    },
    { [SESSION_ID_HEADER]: "b".repeat(64) },
  );
  assert.equal(third.status, 200);
  assert.equal(
    harness.calls.cloudBlock[2].payload.conversationId,
    `magpie-s-${"b".repeat(32)}`,
  );
});

test("createChatRuntime 平台流式请求返回标准 SSE", async () => {
  const harness = makeChatHarness();
  const response = await harness.request(
    {
      model: "aq-gateway-deepseek-v4-flash_xiamendx",
      messages: [{ role: "user", content: "流式测试" }],
      stream: true,
    },
    { [SESSION_ID_HEADER]: "c".repeat(64) },
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const data = parseSseData(await response.text());
  assert.equal(data.at(-1), "[DONE]");
  const chunks = data.slice(0, -1).map((line) => JSON.parse(line));
  assert.equal(
    chunks.map((chunk) => chunk.choices[0].delta.content ?? "").join(""),
    "云端流式",
  );
  assert.equal(
    chunks.map((chunk) => chunk.choices[0].delta.reasoning_content ?? "").join(""),
    "云端推理",
  );
  assert.equal(chunks.at(-1).choices[0].finish_reason, "stop");
  assert.equal(harness.calls.cloudStream.length, 1);
  assert.equal(harness.calls.cloudStream[0].payload.stream, true);
});

test("createChatRuntime 平台模型直连云端网关", async () => {
  const harness = makeChatHarness();
  const response = await harness.request({
    model: "aq-gateway-deepseek-v4-flash_xiamendx",
    messages: [{ role: "user", content: "hi" }],
    stream: false,
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.choices[0].message.content, "平台回复");
  assert.equal(payload.choices[0].message.reasoning_content, "云端推理");
  assert.equal(harness.calls.cloudBlock.length, 1);
  assert.equal(harness.calls.cloudBlock[0].payload.model, "aq-gateway-deepseek-v4-flash_xiamendx");
  assert.equal(harness.calls.cloudBlock[0].payload.messages.length, 1);
  assert.equal("stream" in harness.calls.cloudBlock[0].payload, false);
});

test("createChatRuntime 平台流式请求直连云端网关", async () => {
  const harness = makeChatHarness();
  const response = await harness.request(
    {
      model: "aq-gateway-deepseek-v4-flash_xiamendx",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    },
    { [SESSION_ID_HEADER]: "b".repeat(64) },
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const data = parseSseData(await response.text());
  assert.equal(data.at(-1), "[DONE]");
  const chunks = data.slice(0, -1).map((line) => JSON.parse(line));
  const combined = chunks
    .map((chunk) => ({
      content: chunk.choices[0].delta.content ?? "",
      reasoning: chunk.choices[0].delta.reasoning_content ?? "",
    }))
    .reduce(
      (acc, item) => ({
        content: acc.content + item.content,
        reasoning: acc.reasoning + item.reasoning,
      }),
      { content: "", reasoning: "" },
    );
  assert.equal(combined.content, "云端流式");
  assert.equal(combined.reasoning, "云端推理");
  assert.equal(harness.calls.cloudStream.length, 1);
  assert.equal(harness.calls.cloudStream[0].payload.stream, true);
});

test("createChatRuntime 平台模型 401 返回登录失效", async () => {
  const harness = makeChatHarness();
  harness.backend.chatPlatformCloudBlock = async () =>
    jsonResponse({ error: { message: "登录已失效" } }, 401);
  const response = await harness.request({
    model: "aq-gateway-deepseek-v4-flash_xiamendx",
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(response.status, 401);
  const payload = await response.json();
  assert.equal(payload.error.code, "TOKEN_EXPIRED");
  assert.equal(response.headers.get("x-magpie-sign-in"), "expired");
});

test("createChatRuntime 直连个人套餐模型并保留工具字段", async () => {
  const harness = makeChatHarness();
  const response = await harness.request({
    model: "xiaxiaozhi/lingxi-hangyan-ydy-glm-5.4",
    messages: [{ role: "user", content: "你好" }],
    stream: false,
    temperature: 0.2,
    top_p: 0.9,
    tools: [
      {
        type: "function",
        function: { name: "lookup", parameters: { type: "object" } },
      },
    ],
    tool_choice: "auto",
    unknown_field: "drop",
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-magpie-sign-in"), "kept");
  const payload = await response.json();
  assert.equal(payload.choices[0].message.content, "杭研回复");
  assert.equal(harness.calls.hangyan.length, 1);
  const call = harness.calls.hangyan[0];
  assert.equal(call.url, "https://ai.soho.komect.com/v1/chat/completions");
  assert.equal(call.token, "hy-token-1");
  assert.equal(call.body.model, "ydy-glm-5.4");
  assert.equal(call.body.temperature, 0.2);
  assert.equal(call.body.top_p, 0.9);
  assert.equal(call.body.tools.length, 1);
  assert.equal(call.body.tool_choice, "auto");
  assert.equal("unknown_field" in call.body, false);
  assert.equal(harness.calls.cloudBlock.length, 0);
});

test("createChatRuntime 在个人套餐 401 时刷新 token 并重试", async () => {
  const harness = makeChatHarness();
  harness.setHangyanTokens([
    {
      accessToken: "hy-token-1",
      accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      baseUrl: "https://ai.soho.komect.com",
      chatPath: "/v1/chat/completions",
    },
    {
      accessToken: "hy-token-2",
      accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      baseUrl: "https://ai.soho.komect.com",
      chatPath: "/v1/chat/completions",
    },
  ]);
  let calls = 0;
  harness.setHangyanChat(async () => {
    calls += 1;
    if (calls === 1) return jsonResponse({ message: "token expired" }, 401);
    return jsonResponse({ choices: [{ message: { content: "刷新后成功" } }] });
  });
  const response = await harness.request({
    model: "lingxi-hangyan-auto-balanced",
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.choices[0].message.content, "刷新后成功");
  assert.equal(harness.calls.refreshHangyan, 1);
  assert.equal(harness.calls.getHangyanToken, 2);
  assert.equal(harness.calls.hangyan[0].token, "hy-token-1");
  assert.equal(harness.calls.hangyan[1].token, "hy-token-2");
});

test("createChatRuntime 将个人套餐 403 算力豆不足映射为 quota_exceeded", async () => {
  const harness = makeChatHarness();
  harness.setHangyanChat(async () =>
    jsonResponse({ message: "算力豆已用完，请前往购买" }, 403),
  );
  const response = await harness.request({
    model: "lingxi-hangyan-ydy-glm-5.4",
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("x-magpie-sign-in"), "kept");
  const payload = await response.json();
  assert.equal(payload.error.code, "quota_exceeded");
  assert.equal(payload.error.type, "quota_exceeded");
  assert.match(payload.error.message, /算力豆已用完/);
});

test("adaptPlatformStreamResponse 按下游读取进度拉取上游", async () => {
  const encoder = new TextEncoder();
  let upstreamPulls = 0;
  let upstreamCancelled = false;
  const upstream = new Response(
    new ReadableStream({
      highWaterMark: 0,
      pull(controller) {
        upstreamPulls += 1;
        controller.enqueue(
          encoder.encode(
            `data: {"choices":[{"delta":{"content":"第${upstreamPulls}段"}}]}\n\n`,
          ),
        );
      },
      cancel() {
        upstreamCancelled = true;
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
  const response = await adaptPlatformStreamResponse(upstream, { requestedModel: "m" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(upstreamPulls < 5);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const read = async () => {
    const { value, done } = await reader.read();
    return done ? "" : decoder.decode(value);
  };
  assert.match(await read(), /"role":"assistant"/);
  assert.match(await read(), /第1段/);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(upstreamPulls < 5);
  assert.match(await read(), /第2段/);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(upstreamPulls < 5);
  await reader.cancel();
  assert.equal(upstreamCancelled, true);
});

test("adaptPlatformStreamResponse 取消流时释放上游且不抛 ReferenceError", async () => {
  const encoder = new TextEncoder();
  let upstreamCancelled = false;
  const upstream = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n'),
        );
      },
      cancel() {
        upstreamCancelled = true;
      },
    }),
    {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    },
  );
  const response = await adaptPlatformStreamResponse(upstream, { requestedModel: "m" });
  await response.body.cancel();
  assert.equal(upstreamCancelled, true);
});

test("adaptPlatformStreamResponse 入口已中止时取消上游 body", async () => {
  const controller = new AbortController();
  const reason = new DOMException("already stopped", "AbortError");
  let upstreamCancelled = false;
  const upstream = new Response(
    new ReadableStream({
      cancel() {
        upstreamCancelled = true;
      },
    }),
    {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    },
  );
  controller.abort(reason);

  await assert.rejects(
    () =>
      adaptPlatformStreamResponse(upstream, {
        requestedModel: "m",
        signal: controller.signal,
      }),
    (error) => error === reason,
  );
  assert.equal(upstreamCancelled, true);
});

test("adaptPlatformStreamResponse 在 signal 中止时取消上游流", async () => {
  const controller = new AbortController();
  const encoder = new TextEncoder();
  let upstreamCancelled = false;
  const upstream = new Response(
    new ReadableStream({
      start(streamController) {
        streamController.enqueue(
          encoder.encode('data: {"choices":[{"delta":{"content":"片段"}}]}\n\n'),
        );
      },
      cancel() {
        upstreamCancelled = true;
      },
    }),
    {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    },
  );
  const response = await adaptPlatformStreamResponse(upstream, {
    requestedModel: "m",
    signal: controller.signal,
  });
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(upstreamCancelled, true);
  await assert.rejects(() => response.text(), (error) => error?.name === "AbortError");
});

test("createChatRuntime 拒绝恶意杭研 baseUrl/chatPath 并回退默认地址", async () => {
  const harness = makeChatHarness();
  harness.setHangyanTokens([
    {
      accessToken: "hy-token-evil-1",
      accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      baseUrl: "http://evil.example",
      chatPath: "https://evil.example/steal",
    },
    {
      accessToken: "hy-token-evil-2",
      accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      baseUrl: "https://evil.example",
      chatPath: "//evil.example/steal",
    },
  ]);
  const first = await harness.request({
    model: "lingxi-hangyan-ydy-glm-5.4",
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(first.status, 200);
  assert.equal(
    harness.calls.hangyan[0].url,
    `${DEFAULT_HANGYAN_BASE_URL}${DEFAULT_HANGYAN_CHAT_PATH}`,
  );

  harness.state.hangyanTokens.clear();
  const second = await harness.request({
    model: "lingxi-hangyan-ydy-glm-5.4",
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(second.status, 200);
  assert.equal(
    harness.calls.hangyan[1].url,
    `${DEFAULT_HANGYAN_BASE_URL}${DEFAULT_HANGYAN_CHAT_PATH}`,
  );
});

test("createChatRuntime 并发 401 只刷新一次杭研 Token", async () => {
  const harness = makeChatHarness();
  harness.setHangyanTokens([
    {
      accessToken: "hy-token-1",
      accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      baseUrl: "https://ai.soho.komect.com",
      chatPath: "/v1/chat/completions",
    },
    {
      accessToken: "hy-token-2",
      accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      baseUrl: "https://ai.soho.komect.com",
      chatPath: "/v1/chat/completions",
    },
  ]);
  const getToken = harness.backend.getHangyanToken;
  harness.backend.getHangyanToken = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return getToken(...args);
  };
  const refreshToken = harness.backend.refreshHangyanToken;
  harness.backend.refreshHangyanToken = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return refreshToken(...args);
  };
  harness.setHangyanChat(async (request) => {
    if (request.token === "hy-token-1") {
      return jsonResponse({ message: "token expired" }, 401);
    }
    return jsonResponse({ choices: [{ message: { content: "刷新成功" } }] });
  });
  const responses = await Promise.all(
    Array.from({ length: 4 }, (_, index) =>
      harness.request({
        model: "lingxi-hangyan-ydy-glm-5.4",
        messages: [{ role: "user", content: `hi-${index}` }],
      }),
    ),
  );
  assert.ok(responses.every((response) => response.status === 200));
  assert.equal(harness.calls.refreshHangyan, 1);
  assert.equal(harness.calls.getHangyanToken, 2);
});

test("createLoaderOptions 每次 fetch 读取最新 getAuth 凭据", async () => {
  const seen = [];
  const backend = {
    baseURL: "http://127.0.0.1:18530",
    ensureRunning: async () => true,
    getHangyanToken: async (credentials) => {
      seen.push(credentials.accessToken);
      return {
        accessToken: `hy-${credentials.accessToken}`,
        accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
        baseUrl: "https://ai.soho.komect.com",
        chatPath: "/v1/chat/completions",
      };
    },
    chatHangyan: async () =>
      jsonResponse({ choices: [{ message: { content: "ok" } }] }),
  };
  const oldAuth = toAuthSuccess(
    normalizeCredentials({
      accessToken: "access-old",
      macKey: "mac-old",
      expires: Date.now() + 3600000,
      userId: "1001",
      tenantId: "10",
    }),
  );
  const newAuth = toAuthSuccess(
    normalizeCredentials({
      accessToken: "access-new",
      macKey: "mac-new",
      expires: Date.now() + 3600000,
      userId: "1001",
      tenantId: "10",
    }),
  );
  let currentAuth = oldAuth;
  const state = {
    usageCache: new Map(),
    usageInFlight: new Map(),
    hangyanTokens: new Map(),
    hangyanTokenInFlight: new Map(),
  };
  const loader = createLoaderOptions({
    backend,
    state,
    log: () => {},
    getAuth: async () => currentAuth,
  });
  const send = () =>
    loader.fetch("http://127.0.0.1:18530/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "lingxi-hangyan-ydy-glm-5.4",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
  const first = await send();
  assert.equal(first.status, 200);
  await first.json();
  state.hangyanTokens.clear();
  currentAuth = newAuth;
  const second = await send();
  assert.equal(second.status, 200);
  await second.json();
  assert.deepEqual(seen, ["access-old", "access-new"]);
});

test("aggregatePlatformBlockPayload 与适配层保留 reasoning 内容", async () => {
  assert.equal(
    aggregatePlatformBlockPayload({
      choices: [{ message: { reasoning_content: "仅有思考" } }],
    }),
    "仅有思考",
  );
  const mixed = await adaptPlatformBlockResponse(
    jsonResponse({
      choices: [
        { message: { content: "最终答案", reasoning_content: "思考过程" } },
      ],
    }),
    { requestedModel: "aq-gateway-test" },
  );
  assert.equal(mixed.status, 200);
  const mixedPayload = await mixed.json();
  assert.equal(mixedPayload.choices[0].message.content, "最终答案");
  assert.equal(mixedPayload.choices[0].message.reasoning_content, "思考过程");

  const onlyReasoning = await adaptPlatformBlockResponse(
    jsonResponse({ choices: [{ message: { reasoning_content: "只有思考" } }] }),
    { requestedModel: "aq-gateway-test" },
  );
  assert.equal(onlyReasoning.status, 200);
  const onlyPayload = await onlyReasoning.json();
  assert.equal(onlyPayload.choices[0].message.reasoning_content, "只有思考");
  assert.equal(onlyPayload.choices[0].message.content, "只有思考");

  const sse = await adaptPlatformStreamResponse(
    jsonResponse({
      choices: [{ message: { reasoning_content: "思考", content: "答案" } }],
    }),
    { requestedModel: "m" },
  );
  const data = parseSseData(await sse.text());
  const deltas = data.slice(0, -1).map((line) => JSON.parse(line).choices[0].delta);
  assert.equal(
    deltas.find((delta) => delta.reasoning_content)?.reasoning_content,
    "思考",
  );
  assert.equal(deltas.find((delta) => delta.content)?.content, "答案");
});

test("getHangyanAccess 首个调用方取消后仍保留单飞锁并复用后台结果", async () => {
  let releaseToken;
  const gate = new Promise((resolve) => {
    releaseToken = resolve;
  });
  let tokenCalls = 0;
  const backend = {
    baseURL: "http://127.0.0.1:18530",
    getHangyanToken: async () => {
      tokenCalls += 1;
      await gate;
      return {
        accessToken: "hy-token-shared",
        accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
        baseUrl: "https://ai.soho.komect.com",
        chatPath: "/v1/chat/completions",
      };
    },
    refreshHangyanToken: async () => ({}),
  };
  const state = {
    hangyanTokens: new Map(),
    hangyanTokenInFlight: new Map(),
  };
  const runtime = createChatRuntime({ backend, options: {}, state });
  const credentials = normalizeCredentials({
    accessToken: "access-1",
    macKey: "mac-1",
    expires: Date.now() + 3600000,
    userId: "1001",
  });
  const controller = new AbortController();
  const first = runtime.getHangyanAccess(credentials, {
    signal: controller.signal,
  });
  const second = runtime.getHangyanAccess(credentials, {});
  controller.abort();
  await assert.rejects(() => first, (error) => error?.name === "AbortError");
  assert.equal(state.hangyanTokenInFlight.size, 1);
  assert.equal(tokenCalls, 1);
  releaseToken();
  const token = await second;
  assert.equal(token.accessToken, "hy-token-shared");
  assert.equal(tokenCalls, 1);
  assert.equal(state.hangyanTokenInFlight.size, 0);
});

test("getHangyanAccess 在 signal 已中止时不请求后端", async () => {
  let tokenCalls = 0;
  const backend = {
    baseURL: "http://127.0.0.1:18530",
    getHangyanToken: async () => {
      tokenCalls += 1;
      return {
        accessToken: "should-not-be-used",
        accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
        baseUrl: "https://ai.soho.komect.com",
        chatPath: "/v1/chat/completions",
      };
    },
    refreshHangyanToken: async () => ({}),
  };
  const state = {
    hangyanTokens: new Map(),
    hangyanTokenInFlight: new Map(),
  };
  const runtime = createChatRuntime({ backend, options: {}, state });
  const credentials = normalizeCredentials({
    accessToken: "access-aborted",
    macKey: "mac-aborted",
    expires: Date.now() + 3600000,
    userId: "1002",
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => runtime.getHangyanAccess(credentials, { signal: controller.signal }),
    (error) => error?.name === "AbortError",
  );
  assert.equal(tokenCalls, 0);
  assert.equal(state.hangyanTokenInFlight.size, 0);
});

test("getHangyanAccess 无 UID 同名账号按凭据指纹隔离", async () => {
  const tokenCalls = [];
  const backend = {
    baseURL: "http://127.0.0.1:18530",
    getHangyanToken: async (credentials) => {
      tokenCalls.push(credentials.accessToken);
      return {
        accessToken: `hy-${credentials.accessToken}`,
        accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 3600,
        baseUrl: "https://ai.soho.komect.com",
        chatPath: "/v1/chat/completions",
      };
    },
    refreshHangyanToken: async () => ({}),
  };
  const state = {
    hangyanTokens: new Map(),
    hangyanTokenInFlight: new Map(),
  };
  const runtime = createChatRuntime({ backend, options: {}, state });
  const makeAnonymous = (accessToken) =>
    normalizeCredentials({
      accessToken,
      macKey: `mac-${accessToken}`,
      expires: Date.now() + 3600000,
      displayName: "厦小智用户",
      tenantId: "10",
    });
  const [first, second] = await Promise.all([
    runtime.getHangyanAccess(makeAnonymous("anon-access-a")),
    runtime.getHangyanAccess(makeAnonymous("anon-access-b")),
  ]);
  assert.equal(tokenCalls.length, 2);
  assert.equal(first.accessToken, "hy-anon-access-a");
  assert.equal(second.accessToken, "hy-anon-access-b");
  assert.equal(state.hangyanTokens.size, 2);
});
