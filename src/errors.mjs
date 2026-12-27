import { AUTH_FAILURE_CODES } from "./constants.mjs";

export function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

export function sanitizeMessage(value, fallback = "操作失败，请稍后重试", max = 300) {
  let text = typeof value === "string" ? value : "";
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***")
    .replace(/MAC\s+id="[^"]*"[^\r\n]*/gi, "MAC ***")
    .replace(/[A-Za-z0-9_-]{48,}={0,2}/g, "***")
    .replace(/(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, "$1****$2")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) text = fallback;
  return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text;
}

export class AppError extends Error {
  constructor({
    message,
    status = 500,
    code = "INTERNAL_ERROR",
    type = "server_error",
    signIn = "kept",
    raw = null,
  }) {
    super(message || "操作失败，请稍后重试");
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.type = type;
    this.signIn = signIn;
    this.raw = raw;
    this.userMessage = sanitizeMessage(message, "操作失败，请稍后重试", 400);
  }
}

export class AuthExpiredError extends AppError {
  constructor(message = "厦小智登录已失效，请重新登录。") {
    super({
      message,
      status: 401,
      code: "TOKEN_EXPIRED",
      type: "authentication_error",
      signIn: "expired",
    });
    this.name = "AuthExpiredError";
  }
}

export class BackendUnavailableError extends AppError {
  constructor(
    message = "无法连接厦小智服务。请检查网络连接或插件选项 backendURL / remoteBackendURL。",
  ) {
    super({
      message,
      status: 503,
      code: "BACKEND_UNAVAILABLE",
      type: "service_unavailable",
      signIn: "kept",
    });
    this.name = "BackendUnavailableError";
  }
}

export class ApiError extends AppError {
  constructor({
    status = 502,
    code = "API_ERROR",
    message = "厦小智服务请求失败，请稍后重试。",
    type = "api_error",
    signIn = "kept",
    raw = null,
  } = {}) {
    super({ message, status, code: String(code), type, signIn, raw });
    this.name = "ApiError";
  }
}

export class InputError extends AppError {
  constructor(message = "请求参数无效。") {
    super({
      message,
      status: 400,
      code: "INVALID_REQUEST",
      type: "invalid_request_error",
      signIn: "kept",
    });
    this.name = "InputError";
  }
}

export class UpstreamChatError extends AppError {
  constructor(
    message = "厦小智上游未返回有效内容，请稍后重试。",
    { status = 502, code = "UPSTREAM_ERROR", type = "upstream_error", signIn = "kept" } = {},
  ) {
    super({ message, status, code, type, signIn });
    this.name = "UpstreamChatError";
  }
}

export function isAuthFailureCode(value) {
  return AUTH_FAILURE_CODES.has(String(value ?? "").trim().toUpperCase());
}
