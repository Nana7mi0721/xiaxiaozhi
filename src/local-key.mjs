import { credentialFingerprint } from "./credentials.mjs";
import {
  AuthExpiredError,
  BackendUnavailableError,
  UpstreamChatError,
  sanitizeMessage,
} from "./errors.mjs";

function mapKeyFor(credentials, backend) {
  const owner =
    credentials?.uid ||
    credentials?.accountId ||
    credentialFingerprint(credentials);
  return `${owner}|${backend.baseURL}`;
}

export function createKeyState(auth, credentials, state, backend) {
  if (!(state.localKeys instanceof Map)) state.localKeys = new Map();
  const key = mapKeyFor(credentials, backend);
  const fingerprint = credentialFingerprint(credentials);
  const cached = state.localKeys.get(key);
  const saved = {
    key: String(auth?.localApiKey ?? "").trim(),
    id: String(auth?.localApiKeyId ?? "").trim(),
    fingerprint,
  };
  let chosen = saved;
  if (saved.key) {
    if (cached?.key && cached.fingerprint === fingerprint && cached.key !== saved.key) {
      chosen = { ...cached };
    }
  } else if (cached?.key) {
    chosen = { ...cached, fingerprint };
  }
  state.localKeys.set(key, { ...chosen });
  return { ...chosen };
}

export async function attachLocalKey(backend, credentials, options, { signal } = {}) {
  const created = await backend.createApiKey(credentials, options.localApiKeyName, { signal });
  return {
    localApiKey: typeof created.key === "string" ? created.key : "",
    localApiKeyId:
      created.id !== undefined && created.id !== null ? String(created.id) : "",
  };
}

export async function ensureLocalKey(
  backend,
  credentials,
  auth,
  keyState,
  options,
  state,
  { forceNew = false, signal } = {},
) {
  if (!(state.localKeys instanceof Map)) state.localKeys = new Map();
  const key = mapKeyFor(credentials, backend);
  const fingerprint = credentialFingerprint(credentials);
  const cached = state.localKeys.get(key);
  if (!forceNew) {
    if (keyState?.key) return keyState.key;
    if (cached?.key) {
      if (keyState) Object.assign(keyState, cached);
      return cached.key;
    }
    const createdState = createKeyState(auth, credentials, state, backend);
    if (createdState.key) {
      if (keyState) Object.assign(keyState, createdState);
      return createdState.key;
    }
  }
  let created;
  try {
    created = await backend.createApiKey(credentials, options.localApiKeyName, { signal });
  } catch (error) {
    if (error instanceof AuthExpiredError || error instanceof BackendUnavailableError) {
      throw error;
    }
    throw new UpstreamChatError(
      `无法创建厦小智本地访问令牌：${sanitizeMessage(
        error?.userMessage ?? error?.message,
        "请在厦小智『我的空间 > 令牌管理』检查权限后重试。",
      )}`,
      {
        status: 502,
        code: "LOCAL_KEY_CREATE_FAILED",
        type: "upstream_error",
        signIn: "kept",
      },
    );
  }
  const oldId = forceNew
    ? String(keyState?.id ?? cached?.id ?? "").trim()
    : "";
  const next = {
    key: created.key,
    id: created.id !== undefined && created.id !== null ? String(created.id) : "",
    fingerprint,
  };
  state.localKeys.set(key, next);
  if (keyState) Object.assign(keyState, next);
  if (oldId && oldId !== next.id) {
    void backend.deleteApiKey(credentials, oldId).catch(() => {});
  }
  return next.key;
}
