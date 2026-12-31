import test from "node:test";
import assert from "node:assert/strict";
import {
  buildUsage,
  createUsageHook,
  formatNumber,
  invalidateUsageCache,
  readUsage,
} from "../src/usage.mjs";
import {
  createCheckinHook,
  evaluateCheckin,
  mapGrantReason,
  nextMidnightShanghai,
  parseBeijingTime,
  shanghaiDateKey,
} from "../src/checkin.mjs";
import {
  credentialFingerprint,
  normalizeCredentials,
  toAuthSuccess,
} from "../src/credentials.mjs";
import {
  ApiError,
  AuthExpiredError,
  BackendUnavailableError,
} from "../src/errors.mjs";

test("formatNumber 格式化整数与小数", () => {
  assert.equal(formatNumber(9549635), "9,549,635");
  assert.equal(formatNumber(1234.567), "1,234.57");
  assert.equal(formatNumber("not-a-number"), "0");
});

test("buildUsage 在 Token 单位下保留原始值并显示月度用量", () => {
  const usage = buildUsage({
    activitySummary: {
      balance: 9549635,
      totalReceived: 10000000,
      totalConsumed: 449635,
    },
    accountInfo: {
      quotaDisplayUnit: "Token",
      quotaUnit: "算力豆",
      cloudPowerExchangeRate: 1700,
      tokenLimitMonthly: 0,
      tokenUsedMonthly: 12345,
    },
    user: "测试用户",
  });
  assert.equal(usage.plan, "厦小智");
  assert.equal(usage.user, "测试用户");
  assert.equal(usage.balance, "9,549,635 Token");
  assert.equal(usage.signIn, "kept");
  const activity = usage.windows.find((item) => item.name === "活动赠送算力");
  assert.equal(activity.balance, 9549635);
  assert.equal(activity.balanceText, "9,549,635 Token");
  assert.equal(activity.unit, "Token");
  assert.equal(
    activity.display,
    "余额 9,549,635 Token · 累计领取 10,000,000 Token · 已用 449,635 Token",
  );
  const monthly = usage.windows.find((item) => item.name === "本月 Token 用量");
  assert.equal(monthly.display, "已用 12,345 Token");
  assert.equal(monthly.aside, true);
});

test("buildUsage 在算力豆单位下按兑换比例换算并显示月度额度", () => {
  const usage = buildUsage({
    activitySummary: { balance: 1700, totalReceived: 3400, totalConsumed: 1700 },
    accountInfo: {
      quotaDisplayUnit: "算力豆",
      cloudPowerExchangeRate: 1700,
      tokenLimitMonthly: 1700,
      tokenUsedMonthly: 850,
      nextResetAt: "2026-12-01 00:00:00",
    },
    hangyanBalance: { status: "ok", computeCredit: 230.5 },
  });
  assert.equal(usage.balance, "1 算力豆");
  const activity = usage.windows.find((item) => item.name === "活动赠送算力");
  assert.equal(activity.balance, 1);
  assert.equal(
    activity.display,
    "余额 1 算力豆 · 累计领取 2 算力豆 · 已用 1 算力豆",
  );
  const quota = usage.windows.find((item) => item.name === "月度额度");
  assert.equal(quota.amount, 0.5);
  assert.equal(quota.limit, 1);
  assert.equal(quota.unit, "算力豆");
  assert.equal(quota.used, 50);
  assert.equal(quota.display, "0.5 / 1 算力豆");
  assert.equal(quota.resetsAt, "2026-11-30T16:00:00.000Z");
  const hangyan = usage.windows.find((item) => item.name === "个人套餐算力豆");
  assert.equal(hangyan.balance, 230.5);
  assert.equal(hangyan.balanceText, "230.5 算力豆");
  assert.equal(hangyan.display, "余额 230.5 算力豆");
});

test("buildUsage 支持仅个人套餐余额、错误响应与空计划", () => {
  assert.deepEqual(
    buildUsage({
      hangyanBalance: { status: "ok", computeCredit: 88 },
      plan: "",
      user: "",
    }),
    {
      balance: "88 算力豆",
      signIn: "kept",
      windows: [
        {
          name: "个人套餐算力豆",
          balance: 88,
          balanceText: "88 算力豆",
          unit: "算力豆",
          free: true,
          display: "余额 88 算力豆",
        },
      ],
    },
  );
  assert.deepEqual(buildUsage({ error: "读取失败", signIn: "expired", plan: "" }), {
    error: "读取失败",
    signIn: "expired",
    windows: [],
  });
});

test("usage hook 读取余额、使用缓存并处理未登录/登录失效/服务不可用", async () => {
  let summaryCalls = 0;
  let markDownCalls = 0;
  const backend = {
    baseURL: "http://127.0.0.1:18530",
    ensureRunning: async () => true,
    markDown() {
      markDownCalls += 1;
    },
    getActivitySummary: async () => {
      summaryCalls += 1;
      return { balance: 1000, totalReceived: 1500, totalConsumed: 500 };
    },
    getTokenAccount: async () => null,
    getHangyanBalance: async () => null,
  };
  const credentials = normalizeCredentials({
    accessToken: "access-1",
    macKey: "mac-1",
    refreshToken: "refresh-1",
    expires: Date.now() + 3600000,
    userId: "1001",
    displayName: "测试用户",
    tenantId: "10",
  });
  const auth = toAuthSuccess(credentials);
  const state = { usageCache: new Map() };
  const options = { usageCacheMs: 20000 };
  const hook = createUsageHook({ backend, options, state });

  const first = await hook(async () => auth);
  assert.equal(first.signIn, "kept");
  assert.equal(first.plan, "厦小智");
  assert.equal(first.user, "测试用户");
  assert.equal(first.balance, "1,000 Token");
  assert.equal(summaryCalls, 1);

  const second = await hook(async () => auth);
  assert.equal(summaryCalls, 1);
  assert.deepEqual(second, first);

  const noAuth = await hook(async () => {
    throw new Error("not logged in");
  });
  assert.equal(noAuth.signIn, "expired");
  assert.match(noAuth.error, /未登录或登录已失效/);

  const expiredHook = createUsageHook({
    backend: {
      ...backend,
      getActivitySummary: async () => {
        throw new AuthExpiredError();
      },
    },
    options,
    state: { usageCache: new Map() },
  });
  const expired = await expiredHook(async () => auth);
  assert.equal(expired.signIn, "expired");
  assert.equal(expired.error, "厦小智登录已失效，请重新登录。");
  assert.deepEqual(expired.windows, []);

  const unavailableHook = createUsageHook({
    backend: {
      ...backend,
      getActivitySummary: async () => {
        throw new BackendUnavailableError();
      },
      getTokenAccount: async () => {
        throw new BackendUnavailableError();
      },
      getHangyanBalance: async () => {
        throw new BackendUnavailableError();
      },
      markDown() {
        markDownCalls += 1;
      },
    },
    options,
    state: { usageCache: new Map() },
  });
  const unavailable = await unavailableHook(async () => auth);
  assert.equal(unavailable.signIn, "kept");
  assert.match(unavailable.error, /无法连接厦小智服务/);
  assert.equal(markDownCalls, 1);
});

test("nextMidnightShanghai 与 parseBeijingTime 正确处理北京时间", () => {
  assert.equal(
    nextMidnightShanghai(Date.parse("2026-12-15T03:00:00Z")),
    "2026-12-15T16:00:00.000Z",
  );
  assert.equal(
    nextMidnightShanghai(Date.parse("2026-12-15T15:59:59Z")),
    "2026-12-15T16:00:00.000Z",
  );
  assert.equal(
    nextMidnightShanghai(Date.parse("2026-12-15T16:00:00Z")),
    "2026-12-16T16:00:00.000Z",
  );
  assert.equal(
    parseBeijingTime("2026-12-15 00:00:00"),
    Date.parse("2026-12-14T16:00:00.000Z"),
  );
  assert.equal(
    parseBeijingTime("2026-12-15"),
    Date.parse("2026-12-14T16:00:00.000Z"),
  );
  assert.equal(parseBeijingTime(1700000000), 1700000000000);
  assert.equal(parseBeijingTime("invalid"), null);
  assert.equal(parseBeijingTime(""), null);
});

test("mapGrantReason 映射活动接口返回码", () => {
  assert.deepEqual(mapGrantReason("ALREADY_RECEIVED_TODAY"), {
    outcome: "done",
    message: "今日福利已领取。",
  });
  assert.deepEqual(mapGrantReason("DAILY_GIFT_RECEIVED_TODAY"), {
    outcome: "done",
    message: "今日福利已领取。",
  });
  assert.equal(mapGrantReason("QUOTA_EXHAUSTED").outcome, "ineligible");
  assert.equal(mapGrantReason("DAILY_TOTAL_LIMIT_REACHED").outcome, "ineligible");
  assert.equal(mapGrantReason("FIRST_GIFT_PRIORITY").outcome, "ineligible");
  assert.equal(mapGrantReason("ACTIVITY_NOT_VISIBLE").outcome, "ineligible");
  assert.equal(mapGrantReason("GIFT_DISABLED").outcome, "inactive");
  assert.equal(mapGrantReason("NOT_COLLEGE_USER").outcome, "ineligible");
  assert.equal(mapGrantReason("SOMETHING_ELSE"), null);
  assert.equal(mapGrantReason(""), null);
});

function checkinConfig(overrides = {}) {
  return {
    enabled: true,
    activityActive: true,
    firstGiftEnabled: true,
    dailyGiftEnabled: true,
    startAt: null,
    endAt: null,
    ...overrides,
  };
}

function checkinEligibility(overrides = {}) {
  return {
    showActivity: true,
    activityActive: true,
    eligibilityUnknown: false,
    firstGift: { canReceive: false, received: false, receivedToday: false, amount: 300 },
    dailyGift: { canReceive: false, received: false, receivedToday: false, amount: 100 },
    ...overrides,
  };
}

test("evaluateCheckin 判断新人/每日福利、互斥与关闭状态", () => {
  assert.equal(
    evaluateCheckin({ config: checkinConfig(), eligibility: checkinEligibility() }).outcome,
    "ineligible",
  );
  assert.deepEqual(
    evaluateCheckin({
      config: checkinConfig(),
      eligibility: checkinEligibility({
        firstGift: { canReceive: true },
        dailyGift: { canReceive: true },
      }),
    }),
    { action: "FIRST_LOGIN", outcome: "claim", message: "可领取新人福利。" },
  );
  assert.deepEqual(
    evaluateCheckin({
      config: checkinConfig({ firstGiftEnabled: false }),
      eligibility: checkinEligibility({
        firstGift: { canReceive: true },
        dailyGift: { canReceive: true },
      }),
    }),
    { action: "DAILY", outcome: "claim", message: "可领取每日登录福利。" },
  );
  assert.equal(
    evaluateCheckin({
      config: checkinConfig({ dailyGiftEnabled: false }),
      eligibility: checkinEligibility({
        firstGift: { canReceive: true },
        dailyGift: { canReceive: true },
      }),
    }).action,
    "FIRST_LOGIN",
  );
  assert.equal(
    evaluateCheckin({
      config: checkinConfig(),
      eligibility: checkinEligibility({ dailyGift: { canReceive: true } }),
    }).action,
    "DAILY",
  );
  assert.equal(
    evaluateCheckin({
      config: checkinConfig(),
      eligibility: checkinEligibility({
        firstGift: { canReceive: false, receivedToday: true },
      }),
    }).outcome,
    "done",
  );
  assert.equal(
    evaluateCheckin({
      config: checkinConfig(),
      eligibility: checkinEligibility({
        firstGift: { canReceive: false, blockReason: "FIRST_GIFT_PRIORITY" },
      }),
    }).message,
    "请先领取新人福利。",
  );
  assert.equal(
    evaluateCheckin({
      config: checkinConfig({ firstGiftEnabled: false }),
      eligibility: checkinEligibility({ firstGift: { canReceive: true } }),
    }).message,
    "新人福利已关闭。",
  );
  assert.equal(
    evaluateCheckin({
      config: checkinConfig({ dailyGiftEnabled: false }),
      eligibility: checkinEligibility({ dailyGift: { canReceive: true } }),
    }).message,
    "每日登录福利已关闭。",
  );
  assert.equal(
    evaluateCheckin({
      config: checkinConfig(),
      eligibility: checkinEligibility({
        firstGift: { received: true },
        dailyGift: { received: true },
      }),
    }).outcome,
    "done",
  );
  assert.equal(
    evaluateCheckin({
      config: checkinConfig(),
      eligibility: checkinEligibility({ showActivity: false }),
    }).outcome,
    "ineligible",
  );
});

test("evaluateCheckin 处理活动配置时间与异常输入", () => {
  const now = Date.parse("2026-12-15T03:00:00Z");
  assert.equal(
    evaluateCheckin({ config: checkinConfig({ enabled: false }), eligibility: checkinEligibility() }).outcome,
    "inactive",
  );
  assert.equal(
    evaluateCheckin({ config: checkinConfig({ activityActive: false }), eligibility: checkinEligibility() }).outcome,
    "inactive",
  );
  assert.equal(
    evaluateCheckin({
      config: checkinConfig({ startAt: "2026-12-15 12:00:00" }),
      eligibility: checkinEligibility(),
      now,
    }).message,
    "厦小智每日福利活动尚未开始。",
  );
  assert.equal(
    evaluateCheckin({
      config: checkinConfig({ endAt: "2026-12-15 10:00:00" }),
      eligibility: checkinEligibility(),
      now,
    }).message,
    "厦小智每日福利活动已结束。",
  );
  assert.equal(evaluateCheckin({ config: checkinConfig(), eligibility: null }).outcome, "failed");
});

function makeAuth(uid = "1001") {
  const credentials = normalizeCredentials({
    accessToken: `access-${uid}`,
    macKey: `mac-${uid}`,
    refreshToken: `refresh-${uid}`,
    expires: Date.now() + 3600000,
    userId: uid,
    displayName: "测试用户",
    tenantId: "10",
  });
  return { credentials, auth: toAuthSuccess(credentials) };
}

function makeCheckinBackend(overrides = {}) {
  const calls = {
    config: 0,
    eligibility: 0,
    receive: 0,
    markDown: 0,
    receivedPayload: null,
  };
  return {
    baseURL: "http://127.0.0.1:18530",
    calls,
    ensureRunning: async () => true,
    markDown() {
      calls.markDown += 1;
    },
    getActivityConfig: async () => {
      calls.config += 1;
      return {
        enabled: true,
        activityActive: true,
        firstGiftEnabled: true,
        dailyGiftEnabled: true,
      };
    },
    getActivityEligibility: async () => {
      calls.eligibility += 1;
      return {
        showActivity: true,
        firstGift: { canReceive: false, received: false, receivedToday: false },
        dailyGift: {
          canReceive: true,
          received: false,
          receivedToday: false,
          amount: 500,
        },
      };
    },
    receiveActivityGift: async (_credentials, payload) => {
      calls.receive += 1;
      calls.receivedPayload = payload;
      return {
        success: true,
        receiveRecordId: "record-1",
        amount: 500,
        message: "领取成功",
      };
    },
    ...overrides,
  };
}

test("checkin hook 领取福利、清理余额缓存并返回至次日零点", async () => {
  const { auth } = makeAuth("1001");
  const backend = makeCheckinBackend();
  const state = {
    checkinLocks: new Map(),
    usageCache: new Map([
      ["厦小智-1001|fp1", { at: 0, ttl: 1, value: {} }],
      ["厦小智-2002|fp2", { at: 0, ttl: 1, value: {} }],
    ]),
  };
  const hook = createCheckinHook({ backend, state });
  const result = await hook(async () => auth);
  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 500);
  assert.equal(result.message, "领取成功");
  assert.equal(result.signIn, "kept");
  assert.ok(Date.parse(result.until) > Date.now());
  assert.equal(backend.calls.receive, 1);
  assert.equal(backend.calls.receivedPayload.giftType, "DAILY");
  assert.match(backend.calls.receivedPayload.idempotencyKey, /^1001-DAILY-\d{8}$/);
  assert.equal(state.usageCache.has("厦小智-1001|fp1"), false);
  assert.equal(state.usageCache.has("厦小智-2002|fp2"), true);
  assert.equal(state.usageEpoch, 1);
});

test("shanghaiDateKey 按北京时间自然日生成签到幂等键", () => {
  assert.equal(shanghaiDateKey(Date.parse("2026-12-15T15:59:59Z")), "20261215");
  assert.equal(shanghaiDateKey(Date.parse("2026-12-15T16:00:00Z")), "20261216");
  assert.equal(shanghaiDateKey(Date.parse("2026-12-15T03:00:00Z")), "20261215");
});

test("checkin hook 同一自然日使用稳定的幂等键", async () => {
  const { auth } = makeAuth("1001");
  const first = makeCheckinBackend();
  const second = makeCheckinBackend();
  const firstHook = createCheckinHook({
    backend: first,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  const secondHook = createCheckinHook({
    backend: second,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  await firstHook(async () => auth);
  await secondHook(async () => auth);
  assert.match(first.calls.receivedPayload.idempotencyKey, /^1001-DAILY-\d{8}$/);
  assert.equal(
    first.calls.receivedPayload.idempotencyKey,
    second.calls.receivedPayload.idempotencyKey,
  );
});

test("checkin hook 将已领取响应与错误映射为 done", async () => {
  const { auth } = makeAuth("1001");
  const responseBackend = makeCheckinBackend();
  responseBackend.receiveActivityGift = async (_credentials, payload) => {
    responseBackend.calls.receive += 1;
    responseBackend.calls.receivedPayload = payload;
    return {
      success: false,
      code: "DAILY_GIFT_RECEIVED_TODAY",
      message: "今日福利已领取",
    };
  };
  const responseHook = createCheckinHook({
    backend: responseBackend,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  const fromBody = await responseHook(async () => auth);
  assert.equal(fromBody.outcome, "done");
  assert.equal(fromBody.message, "今日福利已领取。");
  assert.ok(Date.parse(fromBody.until) > Date.now());
  assert.equal(fromBody.signIn, "kept");

  const errorBackend = makeCheckinBackend();
  errorBackend.receiveActivityGift = async () => {
    errorBackend.calls.receive += 1;
    throw new ApiError({
      status: 400,
      code: "ALREADY_RECEIVED",
      message: "已领取",
    });
  };
  const errorHook = createCheckinHook({
    backend: errorBackend,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  const fromError = await errorHook(async () => auth);
  assert.equal(fromError.outcome, "done");
  assert.equal(fromError.message, "今日福利已领取。");
  assert.equal(fromError.signIn, "kept");
});

test("checkin hook 并发调用只领取一次", async () => {
  const { auth } = makeAuth("1001");
  const backend = makeCheckinBackend();
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  backend.receiveActivityGift = async () => {
    backend.calls.receive += 1;
    await gate;
    return { success: true, amount: 500 };
  };
  const hook = createCheckinHook({
    backend,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  const first = hook(async () => auth);
  const second = hook(async () => auth);
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseGate();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(backend.calls.receive, 1);
  assert.equal(r1.outcome, "claimed");
  assert.equal(r1, r2);
});

test("checkin hook 在不可领取、登录失效、服务不可用和未登录时正确返回", async () => {
  const { auth } = makeAuth("1001");
  const ineligibleBackend = makeCheckinBackend();
  ineligibleBackend.getActivityEligibility = async () => {
    ineligibleBackend.calls.eligibility += 1;
    return {
      showActivity: true,
      firstGift: { canReceive: false, receivedToday: true },
      dailyGift: { canReceive: false, receivedToday: false },
    };
  };
  const ineligibleHook = createCheckinHook({
    backend: ineligibleBackend,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  const ineligible = await ineligibleHook(async () => auth);
  assert.equal(ineligible.outcome, "done");
  assert.equal(ineligibleBackend.calls.receive, 0);

  const expiredBackend = makeCheckinBackend();
  expiredBackend.getActivityEligibility = async () => {
    throw new AuthExpiredError();
  };
  const expiredHook = createCheckinHook({
    backend: expiredBackend,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  const expired = await expiredHook(async () => auth);
  assert.equal(expired.outcome, "failed");
  assert.equal(expired.signIn, "expired");
  assert.equal(expiredBackend.calls.receive, 0);

  const downBackend = makeCheckinBackend();
  downBackend.getActivityEligibility = async () => {
    throw new BackendUnavailableError();
  };
  const downHook = createCheckinHook({
    backend: downBackend,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  await assert.rejects(
    () => downHook(async () => auth),
    (error) =>
      error instanceof BackendUnavailableError &&
      /无法连接厦小智服务/.test(error.userMessage),
  );
  assert.equal(downBackend.calls.markDown, 1);

  const noAuthHook = createCheckinHook({
    backend: makeCheckinBackend(),
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  const noAuth = await noAuthHook(async () => {
    throw new Error("not logged in");
  });
  assert.equal(noAuth.outcome, "failed");
  assert.equal(noAuth.signIn, "expired");
  assert.match(noAuth.message, /未登录或登录已失效/);
});

test("readUsage 并发请求按 cacheKey 去重", async () => {
  let summaryCalls = 0;
  let tokenCalls = 0;
  let hangyanCalls = 0;
  const backend = {
    ensureRunning: async () => true,
    getActivitySummary: async () => {
      summaryCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { balance: 500 };
    },
    getTokenAccount: async () => {
      tokenCalls += 1;
      return null;
    },
    getHangyanBalance: async () => {
      hangyanCalls += 1;
      return null;
    },
  };
  const credentials = normalizeCredentials({
    accessToken: "access-dedupe",
    macKey: "mac-dedupe",
    expires: Date.now() + 3600000,
    userId: "1001",
    displayName: "测试用户",
  });
  const state = { usageCache: new Map(), usageInFlight: new Map() };
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      readUsage({
        backend,
        credentials,
        options: { usageCacheMs: 20000 },
        state,
      }),
    ),
  );
  assert.equal(summaryCalls, 1);
  assert.equal(tokenCalls, 1);
  assert.equal(hangyanCalls, 1);
  assert.ok(results.every((result) => result.balance === "500 Token"));
});

test("readUsage 清理过期条目并限制缓存容量", async () => {
  const backend = {
    ensureRunning: async () => true,
    getActivitySummary: async () => ({ balance: 100 }),
    getTokenAccount: async () => null,
    getHangyanBalance: async () => null,
  };
  const credentials = normalizeCredentials({
    accessToken: "access-cap",
    macKey: "mac-cap",
    expires: Date.now() + 3600000,
    userId: "2002",
    displayName: "缓存用户",
  });
  const now = Date.now();
  const state = { usageCache: new Map(), usageInFlight: new Map() };
  for (let index = 0; index < 70; index += 1) {
    state.usageCache.set(`other-${index}|fp`, {
      at: now,
      ttl: 60000,
      value: { balance: `${index} Token`, windows: [] },
    });
  }
  state.usageCache.set("stale|fp", { at: now - 120000, ttl: 1000, value: {} });
  await readUsage({
    backend,
    credentials,
    options: { usageCacheMs: 20000 },
    state,
  });
  assert.equal(state.usageCache.has("stale|fp"), false);
  assert.equal(state.usageCache.size, 64);
  assert.ok(
    [...state.usageCache.values()].some(
      (entry) => entry.value.balance === "100 Token",
    ),
  );
});

test("readUsage 首个调用方取消后仍保留单飞锁并复用后台结果", async () => {
  let releaseSummary;
  const gate = new Promise((resolve) => {
    releaseSummary = resolve;
  });
  let summaryCalls = 0;
  let summaryStartedResolve;
  const summaryStarted = new Promise((resolve) => {
    summaryStartedResolve = resolve;
  });
  const backend = {
    ensureRunning: async () => true,
    getActivitySummary: async () => {
      summaryCalls += 1;
      summaryStartedResolve();
      await gate;
      return { balance: 321 };
    },
    getTokenAccount: async () => null,
    getHangyanBalance: async () => null,
  };
  const credentials = normalizeCredentials({
    accessToken: "access-lock",
    macKey: "mac-lock",
    expires: Date.now() + 3600000,
    userId: "3003",
    displayName: "锁测试",
  });
  const state = { usageCache: new Map(), usageInFlight: new Map() };
  const controller = new AbortController();
  const first = readUsage({
    backend,
    credentials,
    options: { usageCacheMs: 20000 },
    state,
    signal: controller.signal,
  });
  const second = readUsage({
    backend,
    credentials,
    options: { usageCacheMs: 20000 },
    state,
  });
  controller.abort();
  await assert.rejects(() => first, (error) => error?.name === "AbortError");
  await summaryStarted;
  assert.equal(state.usageInFlight.size, 1);
  assert.equal(summaryCalls, 1);
  releaseSummary();
  const usage = await second;
  assert.equal(usage.balance, "321 Token");
  assert.equal(summaryCalls, 1);
  assert.equal(state.usageInFlight.size, 0);
});

test("readUsage 在 signal 已中止时不请求后端", async () => {
  let backendCalls = 0;
  const backend = {
    ensureRunning: async () => {
      backendCalls += 1;
      return true;
    },
    getActivitySummary: async () => {
      backendCalls += 1;
      return { balance: 1 };
    },
    getTokenAccount: async () => {
      backendCalls += 1;
      return null;
    },
    getHangyanBalance: async () => {
      backendCalls += 1;
      return null;
    },
  };
  const credentials = normalizeCredentials({
    accessToken: "access-aborted",
    macKey: "mac-aborted",
    expires: Date.now() + 3600000,
    userId: "4004",
    displayName: "中止测试",
  });
  const state = { usageCache: new Map(), usageInFlight: new Map() };
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      readUsage({
        backend,
        credentials,
        options: { usageCacheMs: 20000 },
        state,
        signal: controller.signal,
      }),
    (error) => error?.name === "AbortError",
  );
  assert.equal(backendCalls, 0);
  assert.equal(state.usageInFlight.size, 0);
});

test("无 UID 同名账号并发签到按凭据指纹隔离", async () => {
  const makeAnonymousAuth = (accessToken) =>
    toAuthSuccess(
      normalizeCredentials({
        accessToken,
        macKey: `mac-${accessToken}`,
        expires: Date.now() + 3600000,
        displayName: "厦小智用户",
        tenantId: "10",
      }),
    );
  const authA = makeAnonymousAuth("anon-access-a");
  const authB = makeAnonymousAuth("anon-access-b");
  const backend = makeCheckinBackend();
  const received = [];
  backend.receiveActivityGift = async (credentials, payload) => {
    backend.calls.receive += 1;
    received.push({ accessToken: credentials.accessToken, payload });
    return { success: true, amount: 500 };
  };
  const hook = createCheckinHook({
    backend,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  const [first, second] = await Promise.all([
    hook(async () => authA),
    hook(async () => authB),
  ]);
  assert.equal(first.outcome, "claimed");
  assert.equal(second.outcome, "claimed");
  assert.equal(backend.calls.receive, 2);
  assert.equal(received.length, 2);
  assert.notEqual(received[0].payload.idempotencyKey, received[1].payload.idempotencyKey);
  assert.ok(
    received.every(({ payload }) => /^fp-[a-f0-9]{16}-DAILY-\d{8}$/.test(payload.idempotencyKey)),
  );
});

test("签到锁在同一账号切换后端地址时保持共享", async () => {
  const { auth } = makeAuth("1001");
  const backend = makeCheckinBackend();
  let releaseReceive;
  let receiveStartedResolve;
  const receiveGate = new Promise((resolve) => {
    releaseReceive = resolve;
  });
  const receiveStarted = new Promise((resolve) => {
    receiveStartedResolve = resolve;
  });
  backend.receiveActivityGift = async () => {
    backend.calls.receive += 1;
    receiveStartedResolve();
    await receiveGate;
    return { success: true, amount: 500 };
  };
  const hook = createCheckinHook({
    backend,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  const first = hook(async () => auth);
  await receiveStarted;
  backend.baseURL = "https://fxz.example.com";
  const second = hook(async () => auth);
  releaseReceive();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(backend.calls.receive, 1);
  assert.equal(firstResult, secondResult);
});

test("checkin hook 将无效或瞬时领取响应抛为重试错误", async () => {
  const { auth } = makeAuth("1001");
  const cases = [
    [false, /领取今日福利返回异常/],
    ["success", /领取今日福利返回异常/],
    [[], /领取今日福利返回异常/],
    [{ success: false, message: "unsuccessful" }, /unsuccessful/],
    [{ message: "unsuccessful" }, /unsuccessful/],
    [{ success: false, message: "网络异常" }, /网络异常/],
  ];
  for (const [response, expected] of cases) {
    const backend = makeCheckinBackend();
    backend.receiveActivityGift = async () => response;
    const state = { checkinLocks: new Map(), usageCache: new Map() };
    const hook = createCheckinHook({ backend, state });
    await assert.rejects(
      () => hook(async () => auth),
      (error) => error instanceof ApiError && error.code === "CHECKIN_CLAIM_FAILED" && expected.test(error.message),
    );
    assert.equal(state.usageEpoch, undefined);
  }

  for (const response of [null, undefined, true]) {
    const backend = makeCheckinBackend();
    backend.receiveActivityGift = async () => response;
    const hook = createCheckinHook({
      backend,
      state: { checkinLocks: new Map(), usageCache: new Map() },
    });
    const result = await hook(async () => auth);
    assert.equal(result.outcome, "claimed");
    assert.equal(result.credit, 500);
  }
});

test("checkin hook 优先映射已识别业务拒绝", async () => {
  const { auth } = makeAuth("1001");
  const cases = [
    [{ success: true, code: "ALREADY_RECEIVED", amount: 500 }, "done"],
    [{ success: true, code: "QUOTA_EXHAUSTED", amount: 500 }, "ineligible"],
    [{ success: false, code: "NOT_ELIGIBLE" }, "ineligible"],
    [{ success: false, code: "GIFT_DISABLED" }, "inactive"],
    [
      { success: false, code: "UNKNOWN", blockReason: "QUOTA_EXHAUSTED" },
      "ineligible",
    ],
  ];
  for (const [response, outcome] of cases) {
    const backend = makeCheckinBackend();
    backend.receiveActivityGift = async () => response;
    const hook = createCheckinHook({
      backend,
      state: { checkinLocks: new Map(), usageCache: new Map() },
    });
    const result = await hook(async () => auth);
    assert.equal(result.outcome, outcome);
    assert.equal(result.signIn, "kept");
  }
});

test("checkin hook 跨上海午夜重采幂等键与 until", async (t) => {
  const { auth } = makeAuth("1001");
  const beforeMidnight = Date.parse("2026-12-15T15:59:59Z");
  const afterMidnight = Date.parse("2026-12-15T16:00:01Z");
  const times = [
    beforeMidnight,
    afterMidnight,
    afterMidnight,
    beforeMidnight,
    afterMidnight,
    afterMidnight,
  ];
  t.mock.method(Date, "now", () => times.shift() ?? afterMidnight);

  const successBackend = makeCheckinBackend();
  successBackend.receiveActivityGift = async (_credentials, payload) => {
    successBackend.calls.receive += 1;
    successBackend.calls.receivedPayload = payload;
    return { success: true, amount: 500 };
  };
  const successHook = createCheckinHook({
    backend: successBackend,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  const claimed = await successHook(async () => auth);
  assert.equal(
    successBackend.calls.receivedPayload.idempotencyKey,
    "1001-DAILY-20261216",
  );
  assert.equal(claimed.until, "2026-12-16T16:00:00.000Z");

  const errorBackend = makeCheckinBackend();
  errorBackend.receiveActivityGift = async () => {
    throw new ApiError({
      status: 400,
      code: "ALREADY_RECEIVED",
      message: "已领取",
    });
  };
  const errorHook = createCheckinHook({
    backend: errorBackend,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });
  const done = await errorHook(async () => auth);
  assert.equal(done.outcome, "done");
  assert.equal(done.until, "2026-12-16T16:00:00.000Z");
});

test("checkin 资格查询跨午夜返回 done 时使用未来 until", async (t) => {
  const { auth } = makeAuth("1001");
  const beforeMidnight = Date.parse("2026-12-15T15:59:59Z");
  const afterMidnight = Date.parse("2026-12-15T16:00:01Z");
  let current = beforeMidnight;
  t.mock.method(Date, "now", () => current);
  const backend = makeCheckinBackend();
  backend.getActivityEligibility = async () => {
    backend.calls.eligibility += 1;
    current = afterMidnight;
    return {
      showActivity: true,
      firstGift: { canReceive: false, receivedToday: true },
      dailyGift: { canReceive: false, received: false, receivedToday: false },
    };
  };
  const hook = createCheckinHook({
    backend,
    state: { checkinLocks: new Map(), usageCache: new Map() },
  });

  const result = await hook(async () => auth);

  assert.equal(result.outcome, "done");
  assert.equal(result.until, "2026-12-16T16:00:00.000Z");
  assert.ok(Date.parse(result.until) > current);
});

test("签到与用量时间解析支持无偏移小数秒", () => {
  const expected = Date.parse("2026-12-14T16:00:00.123Z");
  assert.equal(parseBeijingTime("2026-12-15 00:00:00.123"), expected);
  assert.equal(parseBeijingTime("2026-12-15T00:00:00.123456"), expected);
  const usage = buildUsage({
    accountInfo: {
      tokenLimitMonthly: 100,
      nextResetAt: "2026-12-15 00:00:00.123",
    },
  });
  const monthly = usage.windows.find((item) => item.name === "月度额度");
  assert.equal(monthly.resetsAt, "2026-12-14T16:00:00.123Z");
});

test("invalidateUsageCache 按 uid 与凭据指纹精准清理并递增代次", () => {
  const first = makeAuth("1001").credentials;
  const second = makeAuth("2002").credentials;
  const firstFingerprint = credentialFingerprint(first);
  const secondFingerprint = credentialFingerprint(second);
  const firstKey = `${first.accountId}|${firstFingerprint}`;
  const secondKey = `${second.accountId}|${secondFingerprint}`;
  const state = {
    usageEpoch: 4,
    usageCache: new Map([
      [`${first.accountId}|old-fingerprint`, { at: 0, ttl: 1, value: {} }],
      [`${second.accountId}|${firstFingerprint}`, { at: 0, ttl: 1, value: {} }],
      [secondKey, { at: 0, ttl: 1, value: {} }],
      ["unrelated|fingerprint", { at: 0, ttl: 1, value: {} }],
    ]),
  };

  invalidateUsageCache(state, first);
  assert.equal(state.usageEpoch, 5);
  assert.equal(state.usageCache.has(firstKey), false);
  assert.equal(state.usageCache.has(`${first.accountId}|old-fingerprint`), false);
  assert.equal(
    state.usageCache.has(`${second.accountId}|${firstFingerprint}`),
    false,
  );
  assert.equal(state.usageCache.has(secondKey), true);
  assert.equal(state.usageCache.has("unrelated|fingerprint"), true);

  invalidateUsageCache(state, second);
  assert.equal(state.usageEpoch, 6);
  assert.equal(state.usageCache.has(secondKey), false);
  assert.equal(state.usageCache.has("unrelated|fingerprint"), true);
});

test("invalidateUsageCache 无 UID 时仅按凭据指纹清理", () => {
  const makeAnonymous = (accessToken) =>
    normalizeCredentials({
      accessToken,
      macKey: `mac-${accessToken}`,
      expires: Date.now() + 3600000,
      displayName: "厦小智用户",
    });
  const first = makeAnonymous("anon-cache-a");
  const second = makeAnonymous("anon-cache-b");
  const firstKey = `${first.accountId}|${credentialFingerprint(first)}`;
  const secondKey = `${second.accountId}|${credentialFingerprint(second)}`;
  const state = {
    usageCache: new Map([
      [firstKey, { at: 0, ttl: 1, value: {} }],
      [secondKey, { at: 0, ttl: 1, value: {} }],
    ]),
  };

  invalidateUsageCache(state, first);
  assert.equal(state.usageEpoch, 1);
  assert.equal(state.usageCache.has(firstKey), false);
  assert.equal(state.usageCache.has(secondKey), true);
});

test("readUsage 在缓存命中前遵守已中止 signal", async () => {
  let backendCalls = 0;
  const backend = {
    ensureRunning: async () => {
      backendCalls += 1;
      return true;
    },
  };
  const credentials = normalizeCredentials({
    accessToken: "access-aborted-cache",
    macKey: "mac-aborted-cache",
    expires: Date.now() + 3600000,
    userId: "5005",
    displayName: "缓存中止测试",
  });
  const cacheKey = `${credentials.accountId}|${credentialFingerprint(credentials)}`;
  const cached = { balance: "123 Token", windows: [] };
  const state = {
    usageCache: new Map([[cacheKey, { at: Date.now(), ttl: 20000, value: cached }]]),
    usageInFlight: new Map(),
  };
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () =>
      readUsage({
        backend,
        credentials,
        options: { usageCacheMs: 20000 },
        state,
        signal: controller.signal,
      }),
    (error) => error?.name === "AbortError",
  );
  assert.equal(backendCalls, 0);
  assert.equal(state.usageCache.get(cacheKey)?.value, cached);
});

test("readUsage 失效后新调用不复用旧代次单飞", async () => {
  let releaseFirst;
  let firstStartedResolve;
  let secondStartedResolve;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const firstStarted = new Promise((resolve) => {
    firstStartedResolve = resolve;
  });
  const secondStarted = new Promise((resolve) => {
    secondStartedResolve = resolve;
  });
  let summaryCalls = 0;
  const backend = {
    ensureRunning: async () => true,
    getActivitySummary: async () => {
      summaryCalls += 1;
      if (summaryCalls === 1) {
        firstStartedResolve();
        await firstGate;
        return { balance: 100 };
      }
      secondStartedResolve();
      return { balance: 200 };
    },
    getTokenAccount: async () => null,
    getHangyanBalance: async () => null,
  };
  const credentials = normalizeCredentials({
    accessToken: "access-epoch-window",
    macKey: "mac-epoch-window",
    expires: Date.now() + 3600000,
    userId: "6007",
    displayName: "代次窗口测试",
  });
  const state = { usageCache: new Map(), usageInFlight: new Map() };
  const firstRead = readUsage({
    backend,
    credentials,
    options: { usageCacheMs: 20000 },
    state,
  });
  await firstStarted;
  invalidateUsageCache(state, credentials);
  const secondRead = readUsage({
    backend,
    credentials,
    options: { usageCacheMs: 20000 },
    state,
  });
  await secondStarted;
  releaseFirst();

  const [first, second] = await Promise.all([firstRead, secondRead]);
  assert.equal(first.balance, "100 Token");
  assert.equal(second.balance, "200 Token");
  assert.equal(summaryCalls, 2);
  assert.equal(state.usageInFlight.size, 0);
});

test("readUsage 失效后的旧请求不会回填缓存", async () => {
  let releaseFirst;
  let firstStartedResolve;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const firstStarted = new Promise((resolve) => {
    firstStartedResolve = resolve;
  });
  let summaryCalls = 0;
  const backend = {
    ensureRunning: async () => true,
    getActivitySummary: async () => {
      summaryCalls += 1;
      if (summaryCalls === 1) {
        firstStartedResolve();
        await firstGate;
        return { balance: 100 };
      }
      return { balance: 200 };
    },
    getTokenAccount: async () => null,
    getHangyanBalance: async () => null,
  };
  const credentials = normalizeCredentials({
    accessToken: "access-epoch",
    macKey: "mac-epoch",
    expires: Date.now() + 3600000,
    userId: "6006",
    displayName: "代次测试",
  });
  const cacheKey = `${credentials.accountId}|${credentialFingerprint(credentials)}`;
  const state = { usageCache: new Map(), usageInFlight: new Map() };
  const firstRead = readUsage({
    backend,
    credentials,
    options: { usageCacheMs: 20000 },
    state,
  });
  await firstStarted;
  invalidateUsageCache(state, credentials);
  releaseFirst();

  const first = await firstRead;
  assert.equal(first.balance, "100 Token");
  assert.equal(state.usageEpoch, 1);
  assert.equal(state.usageCache.has(cacheKey), false);
  assert.equal(state.usageInFlight.size, 0);

  const second = await readUsage({
    backend,
    credentials,
    options: { usageCacheMs: 20000 },
    state,
  });
  assert.equal(second.balance, "200 Token");
  assert.equal(summaryCalls, 2);
  assert.equal(state.usageCache.get(cacheKey)?.value, second);
});
