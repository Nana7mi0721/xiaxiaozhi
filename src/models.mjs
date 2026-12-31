import {
  DEFAULT_OUTPUT_TOKENS,
  FALLBACK_MODELS,
  HANGYAN_MODEL_PREFIX,
  NPM,
  PLATFORM_MODEL_PREFIX,
} from "./constants.mjs";

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : fallback;
}

export function fallbackCatalog() {
  return FALLBACK_MODELS.map((model) => ({ ...model }));
}

export function normalizeModelKind(entry, id) {
  const invokeMode = String(entry?.invokeMode ?? entry?.invoke_mode ?? "").trim().toUpperCase();
  const sourceType = String(
    entry?.modelSourceType ?? entry?.model_source_type ?? "",
  )
    .trim()
    .toUpperCase();
  if (
    id.startsWith(HANGYAN_MODEL_PREFIX) ||
    invokeMode === "CLIENT_DIRECT" ||
    sourceType === "USER_CUSTOM_DIRECT" ||
    entry?.clientDirect === true
  ) {
    return "hangyan";
  }
  if (
    id.startsWith(PLATFORM_MODEL_PREFIX) ||
    invokeMode === "PLATFORM_PROXY" ||
    sourceType === "SYSTEM_PLATFORM_KEY"
  ) {
    return "platform";
  }
  return "platform";
}

function cleanDescription(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

export function normalizeCatalogEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const id = String(entry.modelCode ?? entry.id ?? entry.model ?? "").trim();
  if (!id) return null;
  const name = String(entry.displayName ?? entry.name ?? id).trim() || id;
  const kind = normalizeModelKind(entry, id);
  const context = positiveInt(entry.contextSize ?? entry.context_size ?? entry.context, 128000);
  const image =
    entry.supportImageInput === true ||
    entry.support_image_input === true ||
    entry.capabilities?.input?.image === true ||
    entry.modalities?.input?.includes?.("image") === true;
  const tag = kind === "hangyan" ? "个人套餐" : "限时福利";
  return {
    id,
    name,
    context,
    image,
    kind,
    tag,
    description: cleanDescription(entry.modelDescription ?? entry.description),
  };
}

export function normalizeCatalog(input) {
  const list = Array.isArray(input)
    ? input
    : Array.isArray(input?.models)
      ? input.models
      : Array.isArray(input?.options)
        ? input.options
        : Array.isArray(input?.list)
          ? input.list
          : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (item?.enabled === false) continue;
    const model = normalizeCatalogEntry(item);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    out.push(model);
  }
  return out;
}

export function toConfigModel(model) {
  return {
    id: model.id,
    name: model.name,
    limit: {
      context: model.context,
      output: Math.min(DEFAULT_OUTPUT_TOKENS, model.context),
    },
    reasoning: false,
    attachment: model.image === true,
    tool_call: model.kind === "hangyan",
    modalities: {
      input: model.image ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    tag: model.tag,
  };
}

export function buildConfigModels(catalog) {
  const out = {};
  for (const model of catalog) out[model.id] = toConfigModel(model);
  return out;
}

export function toProviderModel(model, baseURL) {
  return {
    id: model.id,
    name: model.name,
    api: {
      id: model.id,
      url: `${String(baseURL).replace(/\/+$/, "")}/v1`,
      npm: NPM,
    },
    limit: {
      context: model.context,
      output: Math.min(DEFAULT_OUTPUT_TOKENS, model.context),
    },
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: model.image === true,
      toolcall: model.kind === "hangyan",
      input: { text: true, image: model.image === true },
      output: { text: true },
    },
    modalities: {
      input: model.image ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    temperature: true,
    status: "active",
    tag: model.tag,
  };
}

export function buildProviderModels(catalog, baseURL) {
  const out = {};
  for (const model of catalog) out[model.id] = toProviderModel(model, baseURL);
  return out;
}

export function normalizeRequestedModelId(value, catalog = []) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const providerPrefix = "xiaxiaozhi/";
  const withoutProvider = text.startsWith(providerPrefix)
    ? text.slice(providerPrefix.length)
    : text;
  const models = Array.isArray(catalog) ? catalog : [];
  const parts = withoutProvider.split("/").filter(Boolean);
  const tail = parts.length ? parts[parts.length - 1] : text;
  for (const candidate of new Set([text, withoutProvider, tail])) {
    if (!candidate) continue;
    if (
      models.find((model) => model.id === candidate) ||
      FALLBACK_MODELS.find((model) => model.id === candidate)
    ) {
      return candidate;
    }
  }
  return withoutProvider.includes("/") ? withoutProvider : tail;
}

export function hangyanUpstreamModel(modelId) {
  const id = normalizeRequestedModelId(modelId);
  return id.startsWith(HANGYAN_MODEL_PREFIX)
    ? id.slice(HANGYAN_MODEL_PREFIX.length)
    : id;
}

export function resolveModelRoute(rawModel, catalog = []) {
  const id = normalizeRequestedModelId(rawModel, catalog);
  const models = Array.isArray(catalog) ? catalog : [];
  const meta =
    models.find((model) => model.id === id) ||
    FALLBACK_MODELS.find((model) => model.id === id) ||
    null;
  const kind =
    meta?.kind ||
    (id.startsWith(HANGYAN_MODEL_PREFIX) ? "hangyan" : "platform");
  return {
    id,
    kind,
    meta: meta
      ? { ...meta }
      : {
          id,
          name: id,
          context: 128000,
          image: false,
          kind,
          tag: kind === "hangyan" ? "个人套餐" : "限时福利",
        },
    upstreamModel: kind === "hangyan" ? hangyanUpstreamModel(id) : id,
  };
}
