import { createHash, randomUUID } from "node:crypto";
import {
  CONVERSATION_ID_PREFIX,
  HANGYAN_CHAT_FIELDS,
  SUCCESS_CODES,
} from "./constants.mjs";
import {
  BackendUnavailableError,
  InputError,
  UpstreamChatError,
  isAbortError,
  isAuthFailureCode,
  sanitizeMessage,
} from "./errors.mjs";
import {
  extractErrorMessage,
  jsonResponse,
  parseJsonSafe,
  readResponseText,
} from "./http.mjs";

const MAX_SSE_BUFFER = 8 * 1024 * 1024;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (!isObject(part)) return "";
        if (typeof part.text === "string") return part.text;
        if (typeof part.content === "string") return part.content;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (isObject(content)) {
    if (typeof content.text === "string") return content.text;
    if (typeof content.content === "string") return content.content;
  }
  return "";
}

function imageUrlPart(value) {
  if (typeof value === "string" && value.trim()) {
    return { type: "image_url", image_url: { url: value.trim() } };
  }
  if (!isObject(value)) return null;
  let url = "";
  if (typeof value.url === "string") url = value.url.trim();
  else if (typeof value.image_url === "string") url = value.image_url.trim();
  else if (isObject(value.image_url) && typeof value.image_url.url === "string") {
    url = value.image_url.url.trim();
  }
  if (!url && isObject(value.source)) {
    if (value.source.type === "base64" && typeof value.source.data === "string") {
      const mediaType = String(value.source.media_type || "image/png").trim();
      url = `data:${mediaType};base64,${value.source.data}`;
    } else if (value.source.type === "url" && typeof value.source.url === "string") {
      url = value.source.url.trim();
    }
  }
  if (!url) return null;
  const part = { type: "image_url", image_url: { url } };
  const detail = value.detail ?? value.image_url?.detail;
  if (typeof detail === "string" && detail.trim()) part.image_url.detail = detail.trim();
  return part;
}

export function normalizeContentForPlatform(content) {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (isObject(content)) return contentToText(content);
  if (!Array.isArray(content)) return String(content);
  const parts = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item) parts.push({ type: "text", text: item });
      continue;
    }
    if (!isObject(item)) continue;
    const type = String(item.type ?? "").trim().toLowerCase();
    if (type === "text" || type === "input_text" || type === "output_text") {
      const text =
        typeof item.text === "string"
          ? item.text
          : typeof item.content === "string"
            ? item.content
            : "";
      if (text) parts.push({ type: "text", text });
      continue;
    }
    if (type === "image_url" || type === "input_image" || type === "image") {
      const image = imageUrlPart(item);
      if (image) parts.push(image);
      continue;
    }
    if (typeof item.text === "string" && item.text) {
      parts.push({ type: "text", text: item.text });
    }
  }
  const hasImage = parts.some((part) => part.type === "image_url");
  if (!hasImage) {
    return parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
  }
  return parts;
}

function normalizeRole(role) {
  const value = String(role ?? "").trim().toLowerCase();
  if (value === "developer") return "system";
  if (["system", "user", "assistant", "tool", "function"].includes(value)) return value;
  return "user";
}

function normalizeHistory(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((message) => isObject(message))
    .map((message) => ({
      role: normalizeRole(message.role),
      content: message.content,
      name: typeof message.name === "string" ? message.name : "",
      toolCallId:
        typeof message.tool_call_id === "string" ? message.tool_call_id : "",
    }));
}

function extractConversationSeed(messages) {
  const list = normalizeHistory(messages);
  let firstUserText = "";
  let firstSystemText = "";
  for (const message of list) {
    if (!firstSystemText && message.role === "system") {
      firstSystemText = contentToText(message.content).trim();
    }
    if (!firstUserText && message.role === "user") {
      firstUserText = contentToText(message.content).trim();
    }
    if (firstUserText && firstSystemText) break;
  }
  return { firstUserText, firstSystemText };
}

export function buildPlatformMessages(messages) {
  const list = normalizeHistory(messages);
  if (!list.length) throw new InputError("messages 不能为空。");
  let lastUserIndex = -1;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index].role === "user") {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0) throw new InputError("messages 中缺少 user 消息。");
  const systemParts = [];
  for (const message of list) {
    if (message.role !== "system") continue;
    const text = contentToText(message.content).trim();
    if (text) systemParts.push(text);
  }
  const lastUser = list[lastUserIndex];
  const trailingTools = list
    .slice(lastUserIndex + 1)
    .filter((message) => message.role === "tool" || message.role === "function");
  let userContent = normalizeContentForPlatform(lastUser.content);
  if (trailingTools.length) {
    const toolText = trailingTools
      .map((message, index) => {
        const label = message.name || message.toolCallId || `工具${index + 1}`;
        return `[工具结果 ${label}]\n${contentToText(message.content)}`.trim();
      })
      .filter(Boolean)
      .join("\n\n");
    if (typeof userContent === "string") {
      userContent = userContent ? `${userContent}\n\n${toolText}` : toolText;
    } else if (Array.isArray(userContent)) {
      userContent = [...userContent, { type: "text", text: toolText }];
    }
  }
  const emptyUser =
    typeof userContent === "string"
      ? !userContent.trim()
      : !Array.isArray(userContent) || userContent.length === 0;
  if (emptyUser) throw new InputError("最后一条 user 消息内容为空。");
  const out = [];
  const systemText = systemParts.join("\n\n").trim();
  if (systemText) out.push({ role: "system", content: systemText });
  out.push({ role: "user", content: userContent });
  return out;
}

function hashId(prefix, value) {
  return `${CONVERSATION_ID_PREFIX}-${prefix}-${createHash("sha256")
    .update(String(value))
    .digest("hex")
    .slice(0, 32)}`;
}

export function deriveConversationId({
  sessionHash = "",
  requestHeaders,
  messages,
  accountId = "",
}) {
  const hash = String(sessionHash ?? "").trim();
  if (/^[a-f0-9]{16,128}$/i.test(hash)) return `${CONVERSATION_ID_PREFIX}-s-${hash.slice(0, 32)}`;
  const headers = requestHeaders instanceof Headers ? requestHeaders : new Headers(requestHeaders ?? {});
  for (const key of ["x-session-id", "x-conversation-id", "x-thread-id", "x-opencode-session"]) {
    const value = String(headers.get(key) ?? "").trim();
    if (value) return hashId("h", `${accountId}\0${value}`);
  }
  const { firstUserText, firstSystemText } = extractConversationSeed(messages);
  const seed = [firstSystemText, firstUserText].filter(Boolean).join("\0");
  if (!seed) return `${CONVERSATION_ID_PREFIX}-r-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  return hashId("c", `${accountId}\0${seed}`);
}

export function buildPlatformChatPayload({ model, messages, conversationId, stream }) {
  const localMessages = buildPlatformMessages(messages);
  return {
    model,
    conversationId,
    messages: localMessages,
    ...(stream ? { stream: true } : {}),
  };
}

export function buildHangyanPayload(body, route) {
  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    throw new InputError("messages 不能为空。");
  }
  const out = { model: route.upstreamModel, messages: body.messages };
  for (const key of HANGYAN_CHAT_FIELDS) {
    if (key === "messages" || key === "model") continue;
    if (body[key] !== undefined) out[key] = body[key];
  }
  if (body.stream !== undefined) out.stream = body.stream === true;
  return out;
}

function looksLikeQuotaError(text) {
  return /余额不足|算力豆.*用完|算力.*用完|quota[_\s-]?exceeded|quota[_\s-]?exhausted|额度不足|请前往购买/i.test(
    String(text ?? ""),
  );
}

function looksLikeRateLimit(text) {
  return /rate[_\s-]?limit|too many requests|请求过于频繁|操作过于频繁|请求过多|限流/i.test(
    String(text ?? ""),
  );
}

function looksLikeInvalidKey(text) {
  return /api\s*密钥无效|invalid[_\s-]?api[_\s-]?key/i.test(String(text ?? ""));
}

export function mapPlatformChatError(rawMessage, { status = 502, code = "" } = {}) {
  const raw = String(rawMessage ?? "").trim();
  const friendly = sanitizeMessage(raw, "厦小智平台模型请求失败，请稍后重试。", 300);
  if (isAuthFailureCode(code) || looksLikeInvalidKey(raw) || status === 401) {
    return new UpstreamChatError(
      "厦小智登录凭据无效或已过期，请重新登录插件。",
      {
        status: 401,
        code: "PLATFORM_AUTH_INVALID",
        type: "authentication_error",
        signIn: "expired",
      },
    );
  }
  if (looksLikeQuotaError(raw)) {
    const message = /[\u4e00-\u9fff]/.test(raw)
      ? friendly
      : "厦小智活动算力余额不足，请领取活动算力或切换其他模型。";
    return new UpstreamChatError(message, {
      status: 403,
      code: "quota_exceeded",
      type: "quota_exceeded",
      signIn: "kept",
    });
  }
  if (looksLikeRateLimit(raw) || status === 429) {
    return new UpstreamChatError(
      /[\u4e00-\u9fff]/.test(raw) ? friendly : "请求过于频繁，请稍后重试。",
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
  if (status === 403) {
    return new UpstreamChatError(friendly, {
      status: 403,
      code: "permission_error",
      type: "permission_error",
      signIn: "kept",
    });
  }
  if (status >= 500) {
    return new UpstreamChatError("厦小智平台模型暂时不可用，请稍后重试。", {
      status: 502,
      code: "PLATFORM_UPSTREAM_ERROR",
      type: "upstream_error",
      signIn: "kept",
    });
  }
  return new UpstreamChatError(friendly, {
    status: 502,
    code: "UPSTREAM_ERROR",
    type: "upstream_error",
    signIn: "kept",
  });
}

function extractTextFromValue(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return contentToText(value);
  if (isObject(value)) return contentToText(value);
  return "";
}

export function extractPlatformChunk(payload) {
  if (!isObject(payload)) {
    return { content: "", reasoning: "", finishReason: null, error: "", errorCode: "" };
  }
  const errorMessage =
    payload.error !== undefined
      ? extractErrorMessage(payload, "")
      : payload.code !== undefined && !SUCCESS_CODES.has(String(payload.code).trim().toUpperCase()) && !payload.choices
        ? extractErrorMessage(payload, "")
        : "";
  const errorCode = String(
    [payload.error?.code, payload.error?.type, payload.code].find(
      (value) => value !== undefined && value !== null && String(value).trim(),
    ) ?? "",
  );
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
  const delta = isObject(choice?.delta)
    ? choice.delta
    : isObject(choice?.message)
      ? choice.message
      : {};
  const content =
    extractTextFromValue(delta.content) ||
    (typeof choice?.text === "string" ? choice.text : "") ||
    (!choice ? extractTextFromValue(payload.content) : "");
  const reasoning =
    typeof delta.reasoning_content === "string"
      ? delta.reasoning_content
      : typeof delta.reasoning === "string"
        ? delta.reasoning
        : typeof payload.reasoning_content === "string"
          ? payload.reasoning_content
          : typeof payload.reasoning === "string"
            ? payload.reasoning
            : "";
  return {
    content,
    reasoning,
    finishReason:
      typeof choice?.finish_reason === "string" && choice.finish_reason
        ? choice.finish_reason
        : null,
    error: errorMessage,
    errorCode,
  };
}

function errorFromPlatformChunk(chunk) {
  if (isAuthFailureCode(chunk.errorCode)) {
    return mapPlatformChatError(chunk.error || chunk.errorCode, {
      code: chunk.errorCode,
    });
  }
  return chunk.error ? mapPlatformChatError(chunk.error) : null;
}

export async function* parseSseStream(body, { signal } = {}) {
  if (!body || typeof body.getReader !== "function") return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines = [];
  let eventName = "";
  let completed = false;
  const cancelReader = () => {
    try {
      void Promise.resolve(reader.cancel()).catch(() => {});
    } catch {}
  };
  const onAbort = () => cancelReader();
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const flushEvent = () => {
    if (!dataLines.length) {
      eventName = "";
      return null;
    }
    const data = dataLines.join("\n");
    const event = eventName;
    dataLines = [];
    eventName = "";
    return { event, data };
  };
  try {
    while (true) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newline = -1;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          const event = flushEvent();
          if (event) yield event;
          continue;
        }
        if (line.startsWith(":")) continue;
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).replace(/^ /, ""));
          continue;
        }
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        }
      }
      if (buffer.length > MAX_SSE_BUFFER) {
        throw new UpstreamChatError("上游流式响应过大，已中断。", {
          status: 502,
          code: "STREAM_TOO_LARGE",
        });
      }
    }
    if (signal?.aborted) return;
    buffer += decoder.decode();
    if (buffer) {
      let line = buffer;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
      else if (line.startsWith("event:")) eventName = line.slice(6).trim();
    }
    const event = flushEvent();
    if (event) yield event;
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
    if (!completed) {
      try {
        await reader.cancel();
      } catch {}
    }
    try {
      reader.releaseLock();
    } catch {}
  }
}

function consumePayloadValue(value, output) {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    const body = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
    if (!body || body === "[DONE]") return;
    if (body.startsWith("{") || body.startsWith("[")) {
      const parsed = parseJsonSafe(body);
      if (parsed !== null) {
        consumePayloadValue(parsed, output);
        return;
      }
    }
    output.content.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) consumePayloadValue(item, output);
    return;
  }
  if (!isObject(value)) return;
  const chunk = extractPlatformChunk(value);
  const error = errorFromPlatformChunk(chunk);
  if (error) throw error;
  if (chunk.content) output.content.push(chunk.content);
  if (chunk.reasoning) output.reasoning.push(chunk.reasoning);
}

function aggregatePlatformBlockParts(payload) {
  const output = { content: [], reasoning: [] };
  consumePayloadValue(payload, output);
  const content = output.content.join("");
  const reasoning = output.reasoning.join("");
  if (!content.trim() && !reasoning.trim()) {
    throw new UpstreamChatError(
      "厦小智平台模型未返回内容，可能是活动算力不足、模型暂不可用或请求被限制。请稍后重试或切换其他模型。",
      { status: 502, code: "EMPTY_RESPONSE", type: "upstream_error" },
    );
  }
  return { content, reasoning };
}

export function aggregatePlatformBlockPayload(payload) {
  const { content, reasoning } = aggregatePlatformBlockParts(payload);
  return content.trim() ? content : reasoning;
}

function chunkObject({ id, created, model, delta, finishReason = null }) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function sseHeaders() {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "x-magpie-sign-in": "kept",
  };
}

function responseFromParts(content, reasoning, requestedModel) {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const text = content.trim() ? content : reasoning;
  const stream = new ReadableStream({
    start(controller) {
      const send = (object) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(object)}\n\n`));
      send(chunkObject({ id, created, model: requestedModel, delta: { role: "assistant" } }));
      if (reasoning) {
        send(chunkObject({ id, created, model: requestedModel, delta: { reasoning_content: reasoning } }));
      }
      if (text) {
        send(chunkObject({ id, created, model: requestedModel, delta: { content: text } }));
      }
      send(chunkObject({ id, created, model: requestedModel, delta: {}, finishReason: "stop" }));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: sseHeaders() });
}

export async function adaptPlatformStreamResponse(upstreamResponse, { requestedModel, signal } = {}) {
  const contentType = String(upstreamResponse.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream")) {
    const text = await readResponseText(upstreamResponse, { signal });
    const payload = parseJsonSafe(text);
    if (payload === null) {
      throw mapPlatformChatError(text, { status: upstreamResponse.status });
    }
    const { content, reasoning } = aggregatePlatformBlockParts(payload);
    return responseFromParts(content, reasoning, requestedModel);
  }
  if (signal?.aborted) {
    const reason = signal.reason ?? new DOMException("Aborted", "AbortError");
    try {
      void Promise.resolve(upstreamResponse.body?.cancel?.(reason)).catch(() => {});
    } catch {}
    throw reason;
  }
  let closed = false;
  let streamController = null;
  const abortReason = () =>
    signal?.reason ?? new DOMException("Aborted", "AbortError");
  const streamAbort = new AbortController();
  const abortStream = () => {
    if (!streamAbort.signal.aborted) streamAbort.abort(abortReason());
  };
  const iterator = parseSseStream(upstreamResponse.body, {
    signal: streamAbort.signal,
  })[Symbol.asyncIterator]();
  let iteratorClosing = null;
  const closeIterator = () => {
    abortStream();
    if (!iteratorClosing) {
      iteratorClosing = (async () => {
        try {
          await iterator.return?.();
        } catch {}
      })();
    }
    return iteratorClosing;
  };
  const onExternalAbort = () => abortStream();
  const detachAbort = () => {
    signal?.removeEventListener?.("abort", onExternalAbort);
    signal?.removeEventListener?.("abort", onAbort);
  };
  const cleanup = () => {
    detachAbort();
    return closeIterator();
  };
  const onAbort = () => {
    if (closed) return;
    closed = true;
    void cleanup();
    try {
      streamController?.error(abortReason());
    } catch {}
  };
  if (signal) {
    if (signal.aborted) {
      abortStream();
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true });
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  let first = null;
  let finishReason = null;
  try {
    while (true) {
      if (signal?.aborted || streamAbort.signal.aborted) throw abortReason();
      const next = await iterator.next();
      if (next.done) break;
      const raw = String(next.value?.data ?? "").trim();
      if (!raw) continue;
      if (raw === "[DONE]") break;
      const parsed = parseJsonSafe(raw);
      if (parsed === null) continue;
      const chunk = extractPlatformChunk(parsed);
      const error = errorFromPlatformChunk(chunk);
      if (error) throw error;
      if (chunk.finishReason) finishReason = chunk.finishReason;
      if (chunk.content || chunk.reasoning) {
        first = chunk;
        break;
      }
    }
  } catch (error) {
    detachAbort();
    await closeIterator();
    if (signal?.aborted) throw abortReason();
    throw error;
  }
  if (signal?.aborted || streamAbort.signal.aborted) {
    detachAbort();
    await closeIterator();
    throw abortReason();
  }
  if (!first) {
    detachAbort();
    await closeIterator();
    throw new UpstreamChatError(
      "厦小智平台模型未返回内容，可能是活动算力不足、模型暂不可用或请求被限制。请稍后重试或切换其他模型。",
      { status: 502, code: "EMPTY_RESPONSE", type: "upstream_error" },
    );
  }
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const pending = [
    chunkObject({ id, created, model: requestedModel, delta: { role: "assistant" } }),
    chunkObject({
      id,
      created,
      model: requestedModel,
      delta: {
        ...(first.content ? { content: first.content } : {}),
        ...(first.reasoning ? { reasoning_content: first.reasoning } : {}),
      },
    }),
  ];
  let completionPending = false;
  const queueFinish = (controller) => {
    completionPending = true;
    controller.enqueue(
      encoder.encode(
        `data: ${JSON.stringify(
          chunkObject({
            id,
            created,
            model: requestedModel,
            delta: {},
            finishReason: finishReason || "stop",
          }),
        )}\n\n`,
      ),
    );
  };
  const stream = new ReadableStream({
    highWaterMark: 0,
    async pull(controller) {
      streamController = controller;
      if (closed) {
        try {
          controller.error(abortReason());
        } catch {}
        return;
      }
      if (pending.length) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(pending.shift())}\n\n`));
        return;
      }
      if (completionPending) {
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        closed = true;
        controller.close();
        await cleanup();
        return;
      }
      try {
        while (!closed) {
          const next = await iterator.next();
          if (next.done) {
            if (!finishReason) {
              throw new UpstreamChatError("厦小智平台流式响应中断，请稍后重试。", {
                status: 502,
                code: "STREAM_INCOMPLETE",
                type: "upstream_error",
              });
            }
            queueFinish(controller);
            return;
          }
          const raw = String(next.value?.data ?? "").trim();
          if (!raw) continue;
          if (raw === "[DONE]") {
            queueFinish(controller);
            return;
          }
          const parsed = parseJsonSafe(raw);
          if (parsed === null) continue;
          const chunk = extractPlatformChunk(parsed);
          const error = errorFromPlatformChunk(chunk);
          if (error) throw error;
          if (chunk.finishReason) finishReason = chunk.finishReason;
          if (chunk.content || chunk.reasoning) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify(
                  chunkObject({
                    id,
                    created,
                    model: requestedModel,
                    delta: {
                      ...(chunk.content ? { content: chunk.content } : {}),
                      ...(chunk.reasoning ? { reasoning_content: chunk.reasoning } : {}),
                    },
                  }),
                )}\n\n`,
              ),
            );
            return;
          }
        }
      } catch (error) {
        if (closed) return;
        closed = true;
        void cleanup();
        try {
          controller.error(error);
        } catch {}
      }
    },
    async cancel() {
      closed = true;
      await cleanup();
    },
  });
  return new Response(stream, { status: 200, headers: sseHeaders() });
}

export async function adaptPlatformBlockResponse(
  upstreamResponse,
  { requestedModel, signal } = {},
) {
  const text = await readResponseText(upstreamResponse, { signal });
  const payload = parseJsonSafe(text);
  if (payload === null) {
    throw new UpstreamChatError("厦小智平台模型返回了无法解析的数据，请稍后重试。", {
      status: 502,
      code: "INVALID_RESPONSE",
    });
  }
  const { content, reasoning } = aggregatePlatformBlockParts(payload);
  const messageContent = content.trim() ? content : reasoning;
  return jsonResponse(
    200,
    {
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: requestedModel,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: messageContent,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
          },
          finish_reason: "stop",
        },
      ],
    },
    { "x-magpie-sign-in": "kept" },
  );
}

export async function readPlatformErrorResponse(response, { signal } = {}) {
  let text = "";
  try {
    text = await readResponseText(response, { signal });
  } catch (error) {
    if (
      isAbortError(error) ||
      signal?.aborted ||
      error instanceof BackendUnavailableError ||
      error?.code === "RESPONSE_TOO_LARGE"
    ) {
      throw error;
    }
  }
  const payload = parseJsonSafe(text);
  const message =
    payload !== null
      ? extractErrorMessage(payload, text || `HTTP ${response.status}`)
      : text || `HTTP ${response.status}`;
  const code = payload !== null ? extractPlatformChunk(payload).errorCode : "";
  return mapPlatformChatError(message, { status: response.status, code });
}
