import {
  credentialsFromAuth,
  credentialFingerprint,
  isCompleteCredentials,
} from "./credentials.mjs";
import {
  ApiError,
  AuthExpiredError,
  BackendUnavailableError,
  sanitizeMessage,
} from "./errors.mjs";
import { waitForPromise } from "./http.mjs";

const numberFormatter = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 2,
});
const MAX_USAGE_CACHE_ENTRIES = 64;

export function formatNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "0";
  return numberFormatter.format(number);
}

function asNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function roundAmount(value) {
  return Math.round(value * 100) / 100;
}

function parseDateValue(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e11 ? value * 1000 : value;
    return ms > 0 ? new Date(ms).toISOString() : null;
  }
  const text = String(value).trim();
  if (!text) return null;
  let candidate = text;
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(text)) {
    candidate = `${text.replace(" ", "T")}+08:00`;
  }
  const parsed = Date.parse(candidate);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function resolveUnit(accountInfo) {
  const unit =
    String(accountInfo?.quotaDisplayUnit ?? accountInfo?.quotaUnit ?? "Token").trim() ||
    "Token";
  let rate = Number(accountInfo?.cloudPowerExchangeRate);
  if (!Number.isFinite(rate) || rate <= 0) rate = 1;
  return { unit, rate };
}

function convertAmount(raw, unit, rate) {
  const number = Number(raw);
  if (!Number.isFinite(number)) return 0;
  if (unit === "算力豆" && rate > 0 && rate !== 1) {
    return roundAmount(number / rate);
  }
  return roundAmount(number);
}

export function buildUsage({
  activitySummary = null,
  accountInfo = null,
  hangyanBalance = null,
  user = "",
  plan = "厦小智",
  error = "",
  signIn = "kept",
} = {}) {
  const { unit, rate } = resolveUnit(accountInfo);
  const windows = [];
  const activityBalance = asNumber(activitySummary?.balance);
  const totalReceived = asNumber(activitySummary?.totalReceived);
  const totalConsumed = asNumber(activitySummary?.totalConsumed);
  const hangyanCredit =
    hangyanBalance?.status === "ok" ? asNumber(hangyanBalance?.computeCredit) : null;
  let topBalance = "";

  if (activityBalance !== null) {
    const balance = convertAmount(activityBalance, unit, rate);
    const balanceText = `${formatNumber(balance)} ${unit}`;
    const parts = [`余额 ${balanceText}`];
    if (totalReceived !== null) {
      parts.push(`累计领取 ${formatNumber(convertAmount(totalReceived, unit, rate))} ${unit}`);
    }
    if (totalConsumed !== null) {
      parts.push(`已用 ${formatNumber(convertAmount(totalConsumed, unit, rate))} ${unit}`);
    }
    windows.push({
      name: "活动赠送算力",
      balance,
      balanceText,
      unit,
      free: true,
      display: parts.join(" · "),
    });
    topBalance = balanceText;
  }

  if (accountInfo) {
    const totalRaw = asNumber(accountInfo.tokenLimitMonthly ?? accountInfo.totalQuota);
    const usedRaw = asNumber(accountInfo.tokenUsedMonthly ?? accountInfo.usedQuota);
    const resetsAt = parseDateValue(accountInfo.nextResetAt);
    if (totalRaw !== null && totalRaw > 0) {
      const used = Math.min(Math.max(usedRaw ?? 0, 0), totalRaw);
      const remaining = Math.max(totalRaw - used, 0);
      const amount = convertAmount(used, unit, rate);
      const limit = convertAmount(totalRaw, unit, rate);
      windows.push({
        name: "月度额度",
        used: Math.round((used / totalRaw) * 10000) / 100,
        amount,
        limit,
        unit,
        display: `${formatNumber(amount)} / ${formatNumber(limit)} ${unit}`,
        ...(resetsAt ? { resetsAt } : {}),
      });
      if (!topBalance) {
        topBalance = `${formatNumber(convertAmount(remaining, unit, rate))} ${unit}`;
      }
    } else if (usedRaw !== null && usedRaw > 0) {
      windows.push({
        name: "本月 Token 用量",
        aside: true,
        display: `已用 ${formatNumber(convertAmount(usedRaw, unit, rate))} ${unit}`,
      });
    }
  }

  if (hangyanCredit !== null) {
    const text = `${formatNumber(hangyanCredit)} 算力豆`;
    windows.push({
      name: "个人套餐算力豆",
      balance: hangyanCredit,
      balanceText: text,
      unit: "算力豆",
      free: true,
      display: `余额 ${text}`,
    });
    if (!topBalance) topBalance = text;
  }

  return {
    ...(plan ? { plan } : {}),
    ...(user ? { user } : {}),
    ...(topBalance ? { balance: topBalance } : {}),
    ...(error ? { error } : {}),
    signIn,
    windows,
  };
}

function usageCacheKey(credentials) {
  const owner = credentials.accountId || credentials.uid || "account";
  return `${owner}|${credentialFingerprint(credentials)}`;
}

export function invalidateUsageCache(state, credentials) {
  const current = Number(state.usageEpoch);
  state.usageEpoch = (Number.isFinite(current) ? current : 0) + 1;
  if (!(state.usageCache instanceof Map)) return;
  const fp = credentialFingerprint(credentials);
  const prefix = credentials?.uid
    ? `${credentials.accountId || credentials.uid}|`
    : "";
  for (const key of [...state.usageCache.keys()]) {
    const text = String(key);
    if ((prefix && text.startsWith(prefix)) || text.endsWith(`|${fp}`)) {
      state.usageCache.delete(key);
    }
  }
}

function pruneUsageCache(state, { keepKey = "", now = Date.now() } = {}) {
  if (!(state.usageCache instanceof Map)) return;
  for (const [key, entry] of [...state.usageCache.entries()]) {
    if (key === keepKey) continue;
    const ttl = Number(entry?.ttl);
    const at = Number(entry?.at);
    if (!Number.isFinite(ttl) || !Number.isFinite(at) || now - at >= ttl) {
      state.usageCache.delete(key);
    }
  }
  while (state.usageCache.size > MAX_USAGE_CACHE_ENTRIES) {
    let candidate = null;
    for (const key of state.usageCache.keys()) {
      if (key !== keepKey) {
        candidate = key;
        break;
      }
    }
    if (candidate === null) break;
    state.usageCache.delete(candidate);
  }
}

export async function readUsage({
  backend,
  credentials,
  options,
  state,
  signal,
}) {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  if (!(state.usageCache instanceof Map)) state.usageCache = new Map();
  if (!(state.usageInFlight instanceof Map)) state.usageInFlight = new Map();
  if (!Number.isFinite(Number(state.usageEpoch))) state.usageEpoch = 0;
  const epoch = state.usageEpoch;
  const cacheKey = usageCacheKey(credentials);
  pruneUsageCache(state);
  const cached = state.usageCache.get(cacheKey);
  if (cached && Date.now() - cached.at < cached.ttl) return cached.value;
  if (cached) state.usageCache.delete(cacheKey);
  const inFlight = state.usageInFlight;
  const existing = inFlight.get(cacheKey);
  if (existing?.epoch === epoch) return waitForPromise(existing.task, signal);

  const user =
    credentials.displayName ||
    credentials.mobileMasked ||
    credentials.loginName ||
    credentials.uid ||
    "厦小智用户";

  const cacheResult = (value, ttl) => {
    if (state.usageEpoch !== epoch) return value;
    state.usageCache.delete(cacheKey);
    state.usageCache.set(cacheKey, { at: Date.now(), ttl, value });
    pruneUsageCache(state, { keepKey: cacheKey });
    return value;
  };

  let task;
  task = (async () => {
    await backend.ensureRunning();
    const results = await Promise.allSettled([
      backend.getActivitySummary(credentials),
      backend.getTokenAccount(credentials),
      backend.getHangyanBalance(credentials),
    ]);
    const authFailure = results.find(
      (result) => result.status === "rejected" && result.reason instanceof AuthExpiredError,
    );
    if (authFailure) {
      return cacheResult(
        {
          error: "厦小智登录已失效，请重新登录。",
          signIn: "expired",
          windows: [],
        },
        3000,
      );
    }
    const activitySummary = results[0].status === "fulfilled" ? results[0].value : null;
    const accountInfo = results[1].status === "fulfilled" ? results[1].value : null;
    const hangyanBalance = results[2].status === "fulfilled" ? results[2].value : null;
    const value = buildUsage({
      activitySummary,
      accountInfo,
      hangyanBalance,
      user,
      plan: "厦小智",
      signIn: "kept",
    });
    if (!value.windows.length) {
      const firstError = results.find((result) => result.status === "rejected");
      if (firstError?.status === "rejected") {
        const reason = firstError.reason;
        if (reason instanceof BackendUnavailableError) {
          backend.markDown?.();
          return cacheResult(
            {
              error: reason.userMessage,
              signIn: "kept",
              windows: [],
            },
            3000,
          );
        }
        const message =
          reason instanceof ApiError
            ? reason.userMessage
            : sanitizeMessage(reason?.message, "读取厦小智余额失败，请稍后重试。");
        return cacheResult(
          {
            error: message,
            signIn: "kept",
            windows: [],
          },
          5000,
        );
      }
      return cacheResult(
        {
          error: "暂未读取到余额信息。",
          signIn: "kept",
          windows: [],
        },
        5000,
      );
    }
    return cacheResult(value, options.usageCacheMs);
  })().finally(() => {
    if (inFlight.get(cacheKey)?.task === task) inFlight.delete(cacheKey);
  });
  inFlight.set(cacheKey, { epoch, task });
  task.catch(() => {});
  return waitForPromise(task, signal);
}

export function createUsageHook({ backend, options, state }) {
  return async function usage(getAuth, _provider, hookOptions = {}) {
    let auth;
    try {
      auth = await getAuth();
    } catch {
      auth = null;
    }
    const credentials = credentialsFromAuth(auth);
    if (!credentials || !isCompleteCredentials(credentials)) {
      return {
        error: "未登录或登录已失效，请重新登录。",
        signIn: "expired",
        windows: [],
      };
    }
    try {
      return await readUsage({
        backend,
        credentials,
        options,
        state,
        signal: hookOptions?.signal,
      });
    } catch (error) {
      if (error instanceof AuthExpiredError) {
        return {
          error: "厦小智登录已失效，请重新登录。",
          signIn: "expired",
          windows: [],
        };
      }
      if (error instanceof BackendUnavailableError) {
        backend.markDown?.();
        return {
          error: error.userMessage,
          signIn: "kept",
          windows: [],
        };
      }
      return {
        error: sanitizeMessage(
          error?.userMessage ?? error?.message,
          "读取厦小智余额失败，请稍后重试。",
        ),
        signIn: "kept",
        windows: [],
      };
    }
  };
}
