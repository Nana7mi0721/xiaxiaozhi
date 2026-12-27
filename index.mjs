import { createHash } from "node:crypto";
import {
  PROVIDER,
  PROVIDER_NAME,
  NPM,
  SESSION_ID_HEADER,
} from "./src/constants.mjs";
import { resolveOptions } from "./src/options.mjs";
import { createBackendClient } from "./src/backend.mjs";
import { createLoginMethods, createRefreshHook } from "./src/login.mjs";
import { createLoaderOptions } from "./src/chat.mjs";
import { createUsageHook, buildUsage } from "./src/usage.mjs";
import {
  createCheckinHook,
  evaluateCheckin,
  nextMidnightShanghai,
} from "./src/checkin.mjs";
import {
  buildConfigModels,
  buildProviderModels,
  fallbackCatalog,
  normalizeCatalog,
} from "./src/models.mjs";
import {
  AuthExpiredError,
  BackendUnavailableError,
  sanitizeMessage,
} from "./src/errors.mjs";
import {
  credentialFingerprint,
  credentialsFromAuth,
  normalizeCredentials,
  toAuthSuccess,
} from "./src/credentials.mjs";
import { createNonce, signMacRequest } from "./src/mac.mjs";
import { encryptPhoneForCheck, encryptPhoneForSms } from "./src/rsa.mjs";
import {
  aggregateLocalBlockPayload,
  adaptLocalBlockResponse,
  adaptLocalStreamResponse,
  buildHangyanPayload,
  buildLocalChatPayload,
  buildLocalMessages,
  deriveConversationId,
  mapLocalChatError,
  parseSseStream,
} from "./src/local-chat.mjs";

const AUTH_OPTIONS = [
  {
    key: "auto_start",
    label: "自动启动厦小智",
    labels: {
      zh: "自动启动厦小智",
      en: "Start XiaXiaoZhi automatically",
    },
    description:
      "本地后端未运行时，自动启动已安装的厦小智客户端（--hidden）。",
    descriptions: {
      zh: "本地后端未运行时，自动启动已安装的厦小智客户端（--hidden）。",
      en: "Start the installed XiaXiaoZhi desktop client (--hidden) when the local backend is not running.",
    },
    default: true,
    placement: "top",
  },
  {
    key: "debug",
    label: "调试日志",
    labels: {
      zh: "调试日志",
      en: "Debug logs",
    },
    description: "仅记录请求路径、状态码和错误摘要，不记录令牌或手机号。",
    descriptions: {
      zh: "仅记录请求路径、状态码和错误摘要，不记录令牌或手机号。",
      en: "Log request paths, status codes and sanitized errors only; never tokens or phone numbers.",
    },
    default: false,
    placement: "top",
  },
];

export const XiaXiaozhiPlugin = async (input = {}, options = {}) => {
  const opts = resolveOptions(input, options);
  const state = {
    catalog: null,
    usageCache: new Map(),
    usageInFlight: new Map(),
    checkinLocks: new Map(),
    hangyanTokens: new Map(),
    hangyanTokenInFlight: new Map(),
    localKeys: new Map(),
    localKeyInFlight: new Map(),
  };

  const log = (level, message) => {
    try {
      input?.client?.app?.log?.({
        body: { service: PROVIDER, level, message },
      });
    } catch {}
    if (opts.debug) {
      try {
        console.error(`[${PROVIDER}] ${level}: ${message}`);
      } catch {}
    }
  };

  const backend = createBackendClient({ options: opts, log });

  const catalogKey = (credentials) =>
    `${credentials.uid || credentials.accountId || "account"}|${credentialFingerprint(credentials)}`;

  async function providerModels(_provider, context = {}) {
    const auth = context?.auth;
    if (!auth) return buildProviderModels(fallbackCatalog(), backend.publicBaseURL);
    const credentials = credentialsFromAuth(auth);
    if (!credentials?.accessToken || !credentials?.macKey) {
      throw Object.assign(new Error("厦小智登录已失效，请重新登录。"), {
        signIn: "expired",
      });
    }
    const key = catalogKey(credentials);
    if (
      !context?.refresh &&
      state.catalog?.key === key &&
      Date.now() - state.catalog.at < opts.catalogCacheMs
    ) {
      return buildProviderModels(state.catalog.models, backend.publicBaseURL);
    }
    try {
      await backend.ensureRunning({ signal: context?.signal });
      const raw = await backend.getModelOptions(credentials, {
        signal: context?.signal,
      });
      const models = normalizeCatalog(raw);
      if (!models.length) {
        const fallback = buildProviderModels(fallbackCatalog(), backend.publicBaseURL);
        fallback[Symbol.for("magpie.fellBack")] = true;
        fallback[Symbol.for("magpie.fellBackWhy")] =
          "厦小智返回的模型目录为空，已显示内置模型列表。";
        return fallback;
      }
      state.catalog = { key, at: Date.now(), models };
      return buildProviderModels(models, backend.publicBaseURL);
    } catch (error) {
      if (error instanceof AuthExpiredError) {
        throw Object.assign(new Error("厦小智登录已失效，请重新登录。"), {
          signIn: "expired",
        });
      }
      if (error instanceof BackendUnavailableError) backend.markDown();
      log(
        "warn",
        `模型目录刷新失败，使用内置列表：${sanitizeMessage(
          error?.userMessage ?? error?.message,
          "无法连接厦小智本地服务",
          180,
        )}`,
      );
      const fallback = buildProviderModels(fallbackCatalog(), backend.publicBaseURL);
      fallback[Symbol.for("magpie.fellBack")] = true;
      fallback[Symbol.for("magpie.fellBackWhy")] = sanitizeMessage(
        error?.userMessage ?? error?.message,
        "无法刷新厦小智模型目录，已显示内置模型列表。",
        200,
      );
      return fallback;
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      const entry = (cfg.provider[PROVIDER] ??= {});
      entry.name ??= PROVIDER_NAME;
      entry.npm ??= NPM;
      entry.api ??= `${backend.publicBaseURL}/v1`;
      entry.models ??= buildConfigModels(fallbackCatalog());
    },

    auth: {
      provider: PROVIDER,
      methods: createLoginMethods({ backend, options: opts }),
      loader: async (getAuth) => {
        const auth = await getAuth();
        return createLoaderOptions({
          backend,
          options: opts,
          state,
          log,
          auth,
          getAuth,
        });
      },
      usage: createUsageHook({ backend, options: opts, state }),
      checkin: createCheckinHook({ backend, state }),
      refresh: createRefreshHook({ backend }),
      options: AUTH_OPTIONS,
    },

    provider: {
      id: PROVIDER,
      models: providerModels,
    },

    "chat.headers": async (hookInput, output) => {
      if (hookInput?.model?.providerID !== PROVIDER) return;
      const sessionId = String(
        hookInput?.sessionID || hookInput?.message?.sessionID || "",
      ).trim();
      if (!sessionId) return;
      const hash = createHash("sha256").update(sessionId).digest("hex");
      output.headers[SESSION_ID_HEADER] = hash;
    },
  };
};

export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  fallbackCatalog,
  normalizeCatalog,
  buildConfigModels,
  buildProviderModels,
  resolveOptions,
  buildUsage,
  evaluateCheckin,
  nextMidnightShanghai,
  normalizeCredentials,
  credentialsFromAuth,
  credentialFingerprint,
  toAuthSuccess,
  createNonce,
  signMacRequest,
  encryptPhoneForSms,
  encryptPhoneForCheck,
  buildLocalMessages,
  deriveConversationId,
  buildLocalChatPayload,
  buildHangyanPayload,
  parseSseStream,
  aggregateLocalBlockPayload,
  adaptLocalStreamResponse,
  adaptLocalBlockResponse,
  mapLocalChatError,
};
