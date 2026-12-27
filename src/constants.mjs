export const PROVIDER = "xiaxiaozhi";
export const PROVIDER_NAME = "厦小智";
export const NPM = "@ai-sdk/openai-compatible";

export const DEFAULT_BACKEND_URL = "http://127.0.0.1:18530";
export const DEFAULT_REMOTE_BACKEND_URL = "https://fxz.cmfj-ai.com";
export const DEFAULT_DESKTOP_PATH = "D:\\Program\\fxz-desktop-xiaxiaozhi";
export const DEFAULT_NETWORK_PROFILE = "school";
export const DEFAULT_LOCAL_KEY_NAME = "Magpie 插件";

export const ENTERPRISE_API_PREFIX = "/uni-interface-service/assistant/auth/enterprise";
export const DEFAULT_ENTERPRISE_TENANT_KEYWORD = "厦门大学";
export const DEFAULT_ENTERPRISE_TENANT_ID = "10";
export const ENTERPRISE_CALLBACK_PORTS = [
  18570, 18560, 18550, 18540, 18530, 18520, 18510, 18500,
];

export const DEFAULT_HANGYAN_BASE_URL = "https://ai.soho.komect.com";
export const DEFAULT_HANGYAN_CHAT_PATH = "/ai/llm/gw/v1/chat/completions";
export const DEFAULT_HANGYAN_MODELS_PATH = "/ai/llm/gw/v1/models/getAvailableModels";

export const HANGYAN_MODEL_PREFIX = "lingxi-hangyan-";
export const PLATFORM_MODEL_PREFIX = "aq-gateway-";
export const SESSION_ID_HEADER = "x-xiaxiaozhi-session-id";
export const CONVERSATION_ID_PREFIX = "magpie";
export const DEFAULT_OUTPUT_TOKENS = 32768;

export const HANGYAN_CHAT_FIELDS = [
  "model",
  "messages",
  "stream",
  "stream_options",
  "temperature",
  "top_p",
  "top_k",
  "n",
  "stop",
  "presence_penalty",
  "frequency_penalty",
  "seed",
  "logit_bias",
  "logprobs",
  "top_logprobs",
  "max_tokens",
  "max_completion_tokens",
  "response_format",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "reasoning_effort",
  "thinking",
  "enable_thinking",
  "chat_template_kwargs",
  "modalities",
  "audio",
  "prediction",
  "user",
];

export const SUCCESS_CODES = new Set(["0", "200", "1", "0000", "SUCCESS", "OK"]);
export const AUTH_FAILURE_CODES = new Set([
  "401",
  "TOKEN_INVALID",
  "TOKEN_EXPIRED",
  "AUTH_EXPIRED",
  "SESSION_EXPIRED",
  "UNAUTHORIZED",
]);

export const RSA_PUBLIC_KEYS = {
  login:
    "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCHSKnI5sAVZjJgTvz3LPIAtZpUVLXLkjhiusYQmSX2tcuExAjpA+1+tsPtf6az7zcI76DBMLsr7fIZ/ekZVEOv0D6rniPL/rjjJLcDNtWviWoLG5tGH4IDelxVrIa6GpRXtT6whqj+Inykkc7eNI+cZwwC+Xu0b2kiwvHWu6xWDQIDAQAB",
  check:
    "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCvrz8jdw6T5lH0lOOilhj1pZgz4/0hE0A67i0+lxINtw3AD7FpQmiYO/P2qofEVS5F/Hq/vrLeKVeEjyK8E3VFn2MB8ibVqFbBRxnbxMIpm+X95DSR6irDBQIc8Nq41HJy1bULE8KQrc5uvWStee2h7KyIIAWLQUhiV1vbm6CWMwIDAQAB",
};

export const FALLBACK_MODELS = [
  {
    id: "aq-gateway-deepseek-v4-flash_xiamendx",
    name: "DeepSeek-V4.1-Flash",
    context: 900000,
    image: true,
    kind: "platform",
    tag: "限时福利",
  },
  {
    id: "lingxi-hangyan-ydy-minimax-m4",
    name: "MiniMax-M4(MOMA)",
    context: 1024000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-glm-5.4",
    name: "GLM-5.4(MoMA)",
    context: 1000000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-deepseek-v4.1-flash",
    name: "DeepSeek-V4.1-Flash(MOMA)",
    context: 1000000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-deepseek-v4-pro",
    name: "DeepSeek-V4-Pro(MoMA)",
    context: 1000000,
    image: false,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-glm-5.3",
    name: "GLM-5.3(MOMA)",
    context: 1000000,
    image: false,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-glm-5.3-flash",
    name: "GLM-5.3-Flash(MOMA)",
    context: 1000000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-glm-5.2",
    name: "GLM-5.2(MoMA)",
    context: 1000000,
    image: false,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-glm-5.1",
    name: "GLM-5.1(MoMA)",
    context: 200000,
    image: false,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-minimax-m3",
    name: "MiniMax-M3(MoMA)",
    context: 1000000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-minimax-m2.5",
    name: "MiniMax-M2.5(MoMA)",
    context: 200000,
    image: false,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-qwen3.7-max",
    name: "Qwen3.7-Max(MoMA)",
    context: 991000,
    image: false,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-qwen3.7-plus",
    name: "Qwen3.7-plus(MoMA)",
    context: 991000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-qwen3.6-plus",
    name: "Qwen3.6-Plus(MoMA)",
    context: 991000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-kimi-k3",
    name: "Kimi-K3(MoMA)",
    context: 1000000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-kimi-k27-code",
    name: "Kimi-K2.7-code(MOMA)",
    context: 224000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-kimi-k2.6",
    name: "Kimi-K2.6(MoMA)",
    context: 224000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-auto-cost",
    name: "成本优先",
    context: 1000000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-auto-balanced",
    name: "均衡模式",
    context: 1000000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-auto-quality",
    name: "效果优先",
    context: 1024000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-hy4",
    name: "hy4(MOMA)",
    context: 98304,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-hy4-flash",
    name: "hy4-flash(MOMA)",
    context: 1024000,
    image: true,
    kind: "hangyan",
    tag: "个人套餐",
  },
  {
    id: "lingxi-hangyan-ydy-hy3",
    name: "hy3(MOMA)",
    context: 256000,
    image: false,
    kind: "hangyan",
    tag: "个人套餐",
  },
];

export const GRANT_OUTCOMES = {
  already: new Set([
    "ALREADY_RECEIVED",
    "ALREADY_RECEIVED_TODAY",
    "TODAY_RECEIVED",
    "FIRST_GIFT_RECEIVED_TODAY",
    "DAILY_GIFT_RECEIVED_TODAY",
  ]),
  quota: "QUOTA_EXHAUSTED",
  totalLimit: "DAILY_TOTAL_LIMIT_REACHED",
  firstPriority: "FIRST_GIFT_PRIORITY",
  notVisible: "ACTIVITY_NOT_VISIBLE",
  disabled: "GIFT_DISABLED",
};
