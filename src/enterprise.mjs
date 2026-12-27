import { createHash, randomBytes } from "node:crypto";
import { InputError } from "./errors.mjs";

function base64URL(buffer) {
  return Buffer.from(buffer)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function createEnterprisePkce() {
  const verifier = base64URL(randomBytes(32));
  const state = base64URL(randomBytes(32));
  const challenge = base64URL(createHash("sha256").update(verifier).digest());
  return { verifier, state, challenge };
}

export function normalizeEnterpriseAttempt(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new InputError("厦小智企业认证未返回有效的事务信息。");
  }
  const attemptId = String(data.attemptId ?? data.attempt_id ?? "").trim();
  const attemptToken = String(data.attemptToken ?? data.attempt_token ?? "").trim();
  const authorizeUrl = String(data.authorizeUrl ?? data.authorize_url ?? "").trim();
  if (!attemptId || !attemptToken || !authorizeUrl) {
    throw new InputError("厦小智企业认证未返回有效的登录地址。");
  }
  let parsed;
  try {
    parsed = new URL(authorizeUrl);
  } catch {
    throw new InputError("厦小智企业认证返回的登录地址无效。");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new InputError("厦小智企业认证返回的登录地址不安全。");
  }
  return {
    attemptId,
    attemptToken,
    authorizeUrl: parsed.href,
    version: String(data.version ?? "").trim(),
    status: String(data.status ?? "").trim().toUpperCase(),
    expiresAt: Number(data.expiresAt ?? 0) || 0,
    callbackMode: String(data.callbackMode ?? "").trim(),
    tenantId: String(data.tenantId ?? data.tenant_id ?? "").trim(),
    tenantName: String(data.tenantName ?? data.tenant_name ?? "").trim(),
  };
}

export function enterpriseStatus(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return "";
  const sources = [
    data,
    data.data && typeof data.data === "object" ? data.data : null,
    data.result && typeof data.result === "object" ? data.result : null,
  ].filter(Boolean);
  for (const source of sources) {
    const status = String(
      source.status ?? source.state ?? source.authStatus ?? "",
    ).trim();
    if (status) return status.toUpperCase();
  }
  return "";
}

function hasCredentials(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Boolean(
    value.accessToken ||
      value.access_token ||
      value.macKey ||
      value.mac_key ||
      value.user?.accessToken ||
      value.tokenInfo?.accessToken,
  );
}

export function extractEnterpriseCredentials(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const candidates = [
    data.credentials,
    data.loginResult,
    data.auth,
    data.session,
    data.tokenInfo,
    data.result?.credentials,
    data.result,
    data.data?.credentials,
    data.data,
    data,
  ];
  for (const candidate of candidates) {
    if (hasCredentials(candidate)) {
      const tenantId =
        candidate.tenantId ??
        candidate.tenant_id ??
        data.tenantId ??
        data.tenant_id ??
        data.result?.tenantId ??
        data.result?.tenant_id ??
        data.data?.tenantId ??
        data.data?.tenant_id ??
        "";
      return {
        ...candidate,
        tenantId: String(tenantId).trim(),
        loginTenantId: String(
          candidate.loginTenantId ??
            candidate.login_tenant_id ??
            data.result?.loginTenantId ??
            data.result?.login_tenant_id ??
            tenantId ??
            "",
        ).trim(),
      };
    }
  }
  return null;
}

export function needsPhoneBinding(data) {
  return enterpriseStatus(data) === "NEED_PHONE";
}

export function enterpriseDisplayName(data) {
  if (!data || typeof data !== "object") return "";
  const sources = [
    data,
    data.data && typeof data.data === "object" ? data.data : null,
    data.result && typeof data.result === "object" ? data.result : null,
  ].filter(Boolean);
  for (const source of sources) {
    const name = String(
      source.displayName ??
        source.display_name ??
        source.userName ??
        source.name ??
        source.mobileMasked ??
        source.mobile_masked ??
        "",
    ).trim();
    if (name) return name;
  }
  return "";
}
