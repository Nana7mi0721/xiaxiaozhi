import { createHash } from "node:crypto";
import { InputError, AuthExpiredError } from "./errors.mjs";

const NESTED_KEYS = ["user", "currentUser", "session", "auth", "tokenInfo", "loginResult"];

function normalizeKey(key) {
  return String(key ?? "")
    .replace(/[_\-\s]/g, "")
    .toLowerCase();
}

function objectCandidates(raw) {
  const list = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return list;
  list.push(raw);
  for (const key of NESTED_KEYS) {
    if (raw[key] && typeof raw[key] === "object" && !Array.isArray(raw[key])) {
      list.push(raw[key]);
    }
  }
  return list;
}

function pick(raw, names) {
  for (const candidate of objectCandidates(raw)) {
    const map = new Map();
    for (const [key, value] of Object.entries(candidate)) {
      map.set(normalizeKey(key), value);
    }
    for (const name of names) {
      const value = map.get(normalizeKey(name));
      if (value !== undefined && value !== null && value !== "") return value;
    }
  }
  return undefined;
}

function pickString(raw, names, fallback = "") {
  const value = pick(raw, names);
  if (value === undefined || value === null) return fallback;
  const text = String(value).trim();
  return text || fallback;
}

export function normalizeExpiryMs(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return null;
    if (value < 1e11) return Math.round(value * 1000);
    if (value < 1e14) return Math.round(value);
  }
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) {
    const number = Number(text);
    if (!Number.isFinite(number) || number <= 0) return null;
    if (number < 1e11) return Math.round(number * 1000);
    if (number < 1e14) return Math.round(number);
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function normalizeExpiryString(value, expiresMs) {
  if (expiresMs && Number.isFinite(Number(expiresMs)) && Number(expiresMs) > 0) {
    return new Date(Number(expiresMs)).toISOString();
  }
  if (typeof value === "string" && value.trim()) return value.trim();
  return "";
}

export function buildAccountId(userId, displayName) {
  const id = String(userId ?? "").trim();
  if (id) return `厦小智-${id}`;
  const name = String(displayName ?? "").trim();
  return name ? `厦小智-${name}` : "厦小智";
}

export function credentialFingerprint(credentials) {
  const value = String(credentials?.accessToken ?? credentials?.access ?? "");
  if (!value) return "anonymous";
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function normalizeCredentials(raw, fallback = {}) {
  const rawExpires = pick(raw, [
    "expiresAt",
    "expireAt",
    "expiration",
    "expiredAt",
    "expires",
  ]);
  const expiresMs =
    normalizeExpiryMs(rawExpires) ??
    normalizeExpiryMs(fallback.expires) ??
    normalizeExpiryMs(fallback.expiresMs) ??
    null;
  const accessToken = pickString(raw, [
    "accessToken",
    "access_token",
    "access",
    "token",
  ], String(fallback.accessToken ?? fallback.access ?? "").trim());
  const macKey = pickString(raw, [
    "macKey",
    "mac_key",
    "mac",
    "signKey",
  ], String(fallback.macKey ?? "").trim());
  const refreshToken = pickString(raw, [
    "refreshToken",
    "refresh_token",
    "refresh",
  ], String(fallback.refreshToken ?? fallback.refresh ?? "").trim());
  const tenantList = pick(raw, ["tenantList", "tenants", "tenant_list"]);
  const loginTenantId = pickString(raw, [
    "loginTenantId",
    "login_tenant_id",
  ], String(fallback.loginTenantId ?? "").trim());
  let tenantId = pickString(raw, ["tenantId", "tenant_id", "curTenantId"], "");
  if (!tenantId) tenantId = loginTenantId;
  if (!tenantId && Array.isArray(tenantList) && tenantList.length) {
    const matched =
      tenantList.find((item) => String(item?.tenantId ?? "") === loginTenantId) ||
      tenantList.find((item) => item?.isDefault === true || item?.current === true) ||
      tenantList[0];
    if (matched && matched.tenantId !== undefined && matched.tenantId !== null) {
      tenantId = String(matched.tenantId);
    }
  }
  if (!tenantId) tenantId = String(fallback.tenantId ?? "").trim();
  const rawUserId = pickString(raw, ["rawUserId", "raw_user_id"], String(fallback.rawUserId ?? "").trim());
  const ownerUserId = pickString(raw, [
    "ownerUserId",
    "owner_user_id",
    "userId",
    "user_id",
  ], String(fallback.ownerUserId ?? fallback.userId ?? "").trim());
  const externalUserId = pickString(raw, [
    "externalUserId",
    "external_user_id",
  ], String(fallback.externalUserId ?? "").trim());
  const userId = pickString(raw, [
    "userId",
    "user_id",
    "ownerUserId",
    "owner_user_id",
  ], ownerUserId || externalUserId || rawUserId);
  const displayName = pickString(raw, [
    "displayName",
    "display_name",
    "name",
    "nickname",
  ], String(fallback.displayName ?? "").trim());
  const mobileMasked = pickString(raw, [
    "mobileMasked",
    "mobile_masked",
    "maskedMobile",
    "mobile",
  ], String(fallback.mobileMasked ?? "").trim());
  const loginName = pickString(raw, ["loginName", "login_name"], String(fallback.loginName ?? "").trim());
  const authMode = pickString(raw, ["authMode", "auth_mode"], String(fallback.authMode ?? "").trim());
  const phoneCipher = pickString(raw, [
    "phoneCipher",
    "phone_cipher",
  ], String(fallback.phoneCipher ?? "").trim());
  const sessionId = pickString(raw, ["sessionId", "session_id"], String(fallback.sessionId ?? "").trim());
  const loginType = pickString(raw, ["loginType", "login_type"], String(fallback.loginType ?? "").trim());
  const expiresAt = normalizeExpiryString(rawExpires ?? fallback.expiresAt, expiresMs);
  const safeDisplay = displayName || mobileMasked || loginName || (userId ? `用户 ${userId}` : "厦小智用户");
  return {
    accessToken,
    macKey,
    refreshToken,
    expires: expiresMs,
    expiresMs,
    expiresAt,
    sessionId,
    tenantId,
    loginTenantId: loginTenantId || tenantId,
    ownerUserId,
    userId,
    rawUserId,
    externalUserId,
    displayName: safeDisplay,
    loginName,
    mobileMasked,
    authMode,
    phoneCipher,
    loginType,
    accountId: buildAccountId(userId || ownerUserId || externalUserId, safeDisplay),
    uid: String(userId || ownerUserId || externalUserId || "").trim(),
    localApiKey: pickString(raw, ["localApiKey", "local_api_key"], String(fallback.localApiKey ?? "").trim()),
    localApiKeyId: pickString(raw, ["localApiKeyId", "local_api_key_id"], String(fallback.localApiKeyId ?? "").trim()),
  };
}

export function isCompleteCredentials(credentials) {
  return Boolean(
    credentials?.accessToken &&
      credentials?.macKey &&
      Number.isFinite(Number(credentials?.expires)) &&
      Number(credentials?.expires) > 0,
  );
}

export function isCredentialExpired(credentials, now = Date.now()) {
  const expires = Number(credentials?.expires);
  return !Number.isFinite(expires) || expires <= now;
}

export function credentialsFromAuth(auth) {
  if (!auth || typeof auth !== "object") return null;
  const normalized = normalizeCredentials({
    ...auth,
    accessToken: auth.accessToken ?? auth.access,
    refreshToken: auth.refreshToken ?? auth.refresh,
    expiresAt: auth.expiresAt ?? (Number(auth.expires) > 0 ? new Date(Number(auth.expires)).toISOString() : ""),
    expires: auth.expires,
  });
  return normalized;
}

export function requireCredentials(auth) {
  const credentials = credentialsFromAuth(auth);
  if (!credentials || !isCompleteCredentials(credentials)) {
    throw new AuthExpiredError();
  }
  return credentials;
}

export function toAuthSuccess(credentials, extra = {}) {
  if (!credentials || !isCompleteCredentials(credentials)) {
    throw new InputError("登录响应缺少必要凭据，请稍后重试。");
  }
  const accountId = credentials.accountId || buildAccountId(credentials.userId, credentials.displayName);
  const uid = String(credentials.uid || credentials.userId || credentials.ownerUserId || "").trim();
  return {
    type: "success",
    access: credentials.accessToken,
    refresh: credentials.refreshToken || "",
    expires: Number(credentials.expires),
    macKey: credentials.macKey,
    refreshToken: credentials.refreshToken || "",
    expiresAt: credentials.expiresAt,
    sessionId: credentials.sessionId || "",
    tenantId: String(credentials.tenantId ?? "0"),
    loginTenantId: String(credentials.loginTenantId ?? credentials.tenantId ?? "0"),
    ownerUserId: String(credentials.ownerUserId || credentials.userId || "").trim(),
    userId: String(credentials.userId || credentials.ownerUserId || "").trim(),
    rawUserId: credentials.rawUserId || "",
    externalUserId: credentials.externalUserId || "",
    displayName: credentials.displayName || "厦小智用户",
    loginName: credentials.loginName || "",
    mobileMasked: credentials.mobileMasked || "",
    authMode: credentials.authMode || "",
    phoneCipher: credentials.phoneCipher || "",
    loginType: credentials.loginType || "",
    accountId,
    uid,
    localApiKey: credentials.localApiKey || "",
    localApiKeyId: credentials.localApiKeyId || "",
    ...extra,
  };
}
