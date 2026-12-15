import {
  credentialsFromAuth,
  credentialFingerprint,
  isCompleteCredentials,
} from "./credentials.mjs";
import { GRANT_OUTCOMES } from "./constants.mjs";
import {
  ApiError,
  AuthExpiredError,
  BackendUnavailableError,
  sanitizeMessage,
} from "./errors.mjs";
import { formatNumber } from "./usage.mjs";

const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function nextMidnightShanghai(nowMs = Date.now()) {
  const shifted = nowMs + CST_OFFSET_MS;
  const nextDayStart = Math.floor(shifted / DAY_MS + 1) * DAY_MS;
  return new Date(nextDayStart - CST_OFFSET_MS).toISOString();
}

export function shanghaiDateKey(nowMs = Date.now()) {
  const shifted = new Date(nowMs + CST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

export function parseBeijingTime(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e11 ? value * 1000 : value;
  }
  const text = String(value).trim();
  if (!text) return null;
  let candidate = text;
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(text)) {
    candidate = `${text.replace(" ", "T")}+08:00`;
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    candidate = `${text}T00:00:00+08:00`;
  }
  const parsed = Date.parse(candidate);
  return Number.isFinite(parsed) ? parsed : null;
}

function reasonKey(value) {
  return String(value ?? "").trim().toUpperCase();
}

export function mapGrantReason(value) {
  const key = reasonKey(value);
  if (!key) return null;
  if (
    GRANT_OUTCOMES.already.has(key) ||
    key.endsWith("_RECEIVED_TODAY") ||
    key.includes("ALREADY_RECEIVED")
  ) {
    return { outcome: "done", message: "今日福利已领取。" };
  }
  if (key.includes(GRANT_OUTCOMES.quota) || key === "QUOTA_EXHAUSTED") {
    return { outcome: "ineligible", message: "今日福利名额已用完。" };
  }
  if (key.includes(GRANT_OUTCOMES.totalLimit)) {
    return { outcome: "ineligible", message: "累计领取已达上限。" };
  }
  if (key.includes(GRANT_OUTCOMES.firstPriority)) {
    return { outcome: "ineligible", message: "请先领取新人福利。" };
  }
  if (key.includes(GRANT_OUTCOMES.notVisible)) {
    return { outcome: "ineligible", message: "活动暂不可参与。" };
  }
  if (key.includes(GRANT_OUTCOMES.disabled)) {
    return { outcome: "inactive", message: "活动福利已关闭。" };
  }
  if (
    /NOT_ELIGIBLE|NOT_COLLEGE_USER|NOT_PACKAGE_USER|NO_ELIGIBILITY|NOT_ACTIVE/.test(key)
  ) {
    return { outcome: "ineligible", message: "当前账号暂不可参与该活动。" };
  }
  return null;
}

export function evaluateCheckin({ config = null, eligibility = null, now = Date.now() } = {}) {
  if (isObject(config)) {
    if (config.enabled === false) {
      return { action: null, outcome: "inactive", message: "厦小智每日福利活动未开启。" };
    }
    if (config.activityActive === false) {
      return { action: null, outcome: "inactive", message: "厦小智每日福利活动当前未进行。" };
    }
    const startAt = parseBeijingTime(config.startAt);
    if (startAt !== null && startAt > now) {
      return { action: null, outcome: "inactive", message: "厦小智每日福利活动尚未开始。" };
    }
    const endAt = parseBeijingTime(config.endAt);
    if (endAt !== null && endAt < now) {
      return { action: null, outcome: "inactive", message: "厦小智每日福利活动已结束。" };
    }
  }
  if (!isObject(eligibility)) {
    return { action: null, outcome: "failed", message: "未能读取厦小智活动资格信息。" };
  }
  if (eligibility.activityActive === false) {
    return { action: null, outcome: "inactive", message: "厦小智每日福利活动当前未进行。" };
  }
  if (eligibility.showActivity === false || eligibility.eligibilityUnknown === true) {
    return { action: null, outcome: "ineligible", message: "当前账号暂不可参与活动。" };
  }
  const first = isObject(eligibility.firstGift) ? eligibility.firstGift : null;
  const daily = isObject(eligibility.dailyGift) ? eligibility.dailyGift : null;
  const firstClaimable =
    first?.canReceive === true && config?.firstGiftEnabled !== false;
  const dailyClaimable =
    daily?.canReceive === true && config?.dailyGiftEnabled !== false;
  if (firstClaimable) {
    return { action: "FIRST_LOGIN", outcome: "claim", message: "可领取新人福利。" };
  }
  if (dailyClaimable) {
    return { action: "DAILY", outcome: "claim", message: "可领取每日登录福利。" };
  }
  if (first?.canReceive === true && config?.firstGiftEnabled === false) {
    return { action: null, outcome: "ineligible", message: "新人福利已关闭。" };
  }
  if (daily?.canReceive === true && config?.dailyGiftEnabled === false) {
    return { action: null, outcome: "inactive", message: "每日登录福利已关闭。" };
  }
  for (const value of [
    first?.receivedToday === true ? "ALREADY_RECEIVED_TODAY" : "",
    daily?.receivedToday === true ? "ALREADY_RECEIVED_TODAY" : "",
    daily?.blockReason,
    first?.blockReason,
    eligibility.blockReason,
  ]) {
    const mapped = mapGrantReason(value);
    if (mapped) return { action: null, ...mapped };
  }
  if (first?.received === true && daily?.received === true) {
    return { action: null, outcome: "done", message: "今日福利已领取。" };
  }
  if (
    first?.quotaExhausted === true ||
    daily?.quotaExhausted === true
  ) {
    return { action: null, outcome: "ineligible", message: "今日福利名额已用完。" };
  }
  if (config?.dailyGiftEnabled === false && first?.received === true) {
    return { action: null, outcome: "inactive", message: "每日登录福利已关闭。" };
  }
  return { action: null, outcome: "ineligible", message: "当前账号暂不可领取今日福利。" };
}

function claimErrorMessage(error) {
  if (error instanceof ApiError) {
    return error.userMessage || error.message;
  }
  return sanitizeMessage(
    error?.userMessage ?? error?.message,
    "领取今日福利失败，请稍后重试。",
    300,
  );
}

function inspectClaimResult(result) {
  if (result === null || result === undefined || result === true) {
    return { claimed: true, result: {} };
  }
  if (!isObject(result)) {
    return { claimed: true, result: {} };
  }
  const reasonMapped = mapGrantReason(
    result.code ?? result.blockReason ?? result.reason ?? "",
  );
  if (result.success === false) {
    if (reasonMapped) return { claimed: false, mapped: reasonMapped, result };
    const message = claimErrorMessage(result);
    const messageMapped = mapGrantReason(message);
    if (messageMapped) return { claimed: false, mapped: messageMapped, result };
    if (/已领取|已签到|already/i.test(message)) {
      return {
        claimed: false,
        mapped: { outcome: "done", message: "今日福利已领取。" },
        result,
      };
    }
    return {
      claimed: false,
      mapped: { outcome: "failed", message },
      result,
    };
  }
  if (
    result.success === true ||
    result.receiveRecordId ||
    result.balance !== undefined ||
    result.amount !== undefined ||
    result.giftType
  ) {
    return { claimed: true, result };
  }
  if (reasonMapped) return { claimed: false, mapped: reasonMapped, result };
  const message = claimErrorMessage(result);
  const messageMapped = mapGrantReason(message);
  if (messageMapped) return { claimed: false, mapped: messageMapped, result };
  if (/已领取|already/i.test(message)) {
    return {
      claimed: false,
      mapped: { outcome: "done", message: "今日福利已领取。" },
      result,
    };
  }
  if (/成功|success/i.test(message)) return { claimed: true, result };
  return {
    claimed: false,
    mapped: { outcome: "failed", message: message || "领取今日福利失败，请稍后重试。" },
    result,
  };
}

function clearUsageCache(state, credentials) {
  if (!(state.usageCache instanceof Map)) return;
  const prefix = `${credentials.accountId || credentials.uid || "account"}|`;
  for (const key of [...state.usageCache.keys()]) {
    if (String(key).startsWith(prefix)) state.usageCache.delete(key);
  }
}

export function createCheckinHook({ backend, state }) {
  if (!(state.checkinLocks instanceof Map)) state.checkinLocks = new Map();

  return async function checkin(getAuth, _provider) {
    let auth;
    try {
      auth = await getAuth();
    } catch {
      auth = null;
    }
    const credentials = credentialsFromAuth(auth);
    if (!credentials || !isCompleteCredentials(credentials)) {
      return {
        outcome: "failed",
        message: "未登录或登录已失效，请重新登录。",
        signIn: "expired",
      };
    }
    const owner = credentials.uid || credentials.accountId || credentialFingerprint(credentials);
    const lockKey = `${owner}|${backend.baseURL}`;
    if (state.checkinLocks.has(lockKey)) {
      return state.checkinLocks.get(lockKey);
    }
    const run = (async () => {
      try {
        await backend.ensureRunning();
        const now = Date.now();
        const [configRes, eligibilityRes] = await Promise.allSettled([
          backend.getActivityConfig(credentials),
          backend.getActivityEligibility(credentials),
        ]);
        if (
          configRes.status === "rejected" &&
          configRes.reason instanceof AuthExpiredError
        ) {
          return {
            outcome: "failed",
            message: "厦小智登录已失效，请重新登录。",
            signIn: "expired",
          };
        }
        if (
          eligibilityRes.status === "rejected" &&
          eligibilityRes.reason instanceof AuthExpiredError
        ) {
          return {
            outcome: "failed",
            message: "厦小智登录已失效，请重新登录。",
            signIn: "expired",
          };
        }
        if (eligibilityRes.status === "rejected") {
          const error = eligibilityRes.reason;
          if (error instanceof BackendUnavailableError) {
            backend.markDown?.();
            return {
              outcome: "failed",
              message: error.userMessage,
              signIn: "kept",
            };
          }
          return {
            outcome: "failed",
            message: claimErrorMessage(error),
            signIn: "kept",
          };
        }
        const config = configRes.status === "fulfilled" ? configRes.value : null;
        const eligibility = eligibilityRes.value;
        const evaluation = evaluateCheckin({ config, eligibility, now });
        if (evaluation.outcome !== "claim") {
          return {
            outcome: evaluation.outcome,
            message: evaluation.message,
            ...(evaluation.outcome === "done"
              ? { until: nextMidnightShanghai(now) }
              : {}),
            signIn: "kept",
          };
        }
        const giftType = evaluation.action;
        const idempotencyKey = `${credentials.uid || credentials.ownerUserId || "user"}-${giftType}-${shanghaiDateKey(now)}`;
        let result;
        try {
          result = await backend.receiveActivityGift(
            credentials,
            { giftType, idempotencyKey },
          );
        } catch (error) {
          if (error instanceof AuthExpiredError) {
            return {
              outcome: "failed",
              message: "厦小智登录已失效，请重新登录。",
              signIn: "expired",
            };
          }
          if (error instanceof BackendUnavailableError) {
            backend.markDown?.();
            return {
              outcome: "failed",
              message: error.userMessage,
              signIn: "kept",
            };
          }
          const codeMapped = mapGrantReason(error?.code);
          if (codeMapped) {
            return {
              outcome: codeMapped.outcome,
              message: codeMapped.message,
              ...(codeMapped.outcome === "done"
                ? { until: nextMidnightShanghai(now) }
                : {}),
              signIn: "kept",
            };
          }
          const message = claimErrorMessage(error);
          const messageMapped = mapGrantReason(message);
          if (messageMapped) {
            return {
              outcome: messageMapped.outcome,
              message: messageMapped.message,
              ...(messageMapped.outcome === "done"
                ? { until: nextMidnightShanghai(now) }
                : {}),
              signIn: "kept",
            };
          }
          if (/已领取|已签到|already/i.test(message)) {
            return {
              outcome: "done",
              message: "今日福利已领取。",
              until: nextMidnightShanghai(now),
              signIn: "kept",
            };
          }
          return {
            outcome: "failed",
            message,
            signIn: "kept",
          };
        }
        const inspected = inspectClaimResult(result);
        if (!inspected.claimed) {
          return {
            outcome: inspected.mapped.outcome,
            message: inspected.mapped.message,
            ...(inspected.mapped.outcome === "done"
              ? { until: nextMidnightShanghai(now) }
              : {}),
            signIn: "kept",
          };
        }
        const fallbackAmount =
          giftType === "FIRST_LOGIN"
            ? eligibility.firstGift?.amount
            : eligibility.dailyGift?.amount;
        const amount = Number(inspected.result?.amount ?? fallbackAmount);
        const credit = Number.isFinite(amount) && amount > 0 ? amount : 0;
        const rawMessage = sanitizeMessage(
          inspected.result?.message,
          credit > 0
            ? `领取成功，获得 ${formatNumber(credit)} 活动算力。`
            : "领取成功。",
          300,
        );
        clearUsageCache(state, credentials);
        return {
          outcome: "claimed",
          credit,
          message: rawMessage,
          until: nextMidnightShanghai(now),
          signIn: "kept",
        };
      } catch (error) {
        if (error instanceof AuthExpiredError) {
          return {
            outcome: "failed",
            message: "厦小智登录已失效，请重新登录。",
            signIn: "expired",
          };
        }
        if (error instanceof BackendUnavailableError) {
          backend.markDown?.();
          return {
            outcome: "failed",
            message: error.userMessage,
            signIn: "kept",
          };
        }
        return {
          outcome: "failed",
          message: claimErrorMessage(error),
          signIn: "kept",
        };
      }
    })();
    state.checkinLocks.set(lockKey, run);
    try {
      return await run;
    } finally {
      if (state.checkinLocks.get(lockKey) === run) {
        state.checkinLocks.delete(lockKey);
      }
    }
  };
}
