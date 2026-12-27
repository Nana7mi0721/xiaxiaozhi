import { credentialFingerprint } from "./credentials.mjs";
import {
  AuthExpiredError,
  BackendUnavailableError,
  UpstreamChatError,
  sanitizeMessage,
} from "./errors.mjs";
import { waitForPromise } from "./http.mjs";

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
  { forceNew = false, failedKey = "", signal } = {},
) {
  if (!(state.localKeys instanceof Map)) state.localKeys = new Map();
  const key = mapKeyFor(credentials, backend);
  const fingerprint = credentialFingerprint(credentials);
  const cached = state.localKeys.get(key);
  const applyKeyState = (value) => {
    if (keyState && value) Object.assign(keyState, value);
  };
  if (!forceNew) {
    if (keyState?.key) return keyState.key;
    if (cached?.key) {
      applyKeyState(cached);
      return cached.key;
    }
    const createdState = createKeyState(auth, credentials, state, backend);
    if (createdState.key) {
      applyKeyState(createdState);
      return createdState.key;
    }
  } else {
    if (failedKey && keyState?.key && keyState.key !== failedKey) return keyState.key;
    if (failedKey && cached?.key && cached.key !== failedKey) {
      applyKeyState(cached);
      return cached.key;
    }
  }
  if (!(state.localKeyInFlight instanceof Map)) state.localKeyInFlight = new Map();
  const inFlight = state.localKeyInFlight;
  const existing = inFlight.get(key);
  if (existing) {
    const result = await waitForPromise(existing, signal);
    applyKeyState(result);
    return result.key;
  }
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const previousId = String(cached?.id ?? keyState?.id ?? "").trim();
  let creation;
  creation = (async () => {
    let created;
    try {
      created = await backend.createApiKey(credentials, options.localApiKeyName);
    } catch (error) {
      if (error instanceof AuthExpiredError || error instanceof BackendUnavailableError) {
        throw error;
      }
      if (
        Number(error?.status ?? 0) === 403 ||
        String(error?.code ?? "").toUpperCase() === "FORBIDDEN"
      ) {
        throw new UpstreamChatError(
          "当前厦小智账号没有创建本地访问令牌的权限，纯云端模式下无法调用平台模型；请改用厦小智客户端，或联系管理员开通令牌管理权限。",
          {
            status: 403,
            code: "LOCAL_KEY_FORBIDDEN",
            type: "permission_error",
            signIn: "kept",
          },
        );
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
    const next = {
      key: created.key,
      id: created.id !== undefined && created.id !== null ? String(created.id) : "",
      fingerprint,
    };
    state.localKeys.set(key, next);
    if (previousId && previousId !== next.id) {
      void backend.deleteApiKey(credentials, previousId).catch(() => {});
    }
    return next;
  })().finally(() => {
    if (inFlight.get(key) === creation) inFlight.delete(key);
  });
  inFlight.set(key, creation);
  creation.catch(() => {});
  const result = await waitForPromise(creation, signal);
  applyKeyState(result);
  return result.key;
}
