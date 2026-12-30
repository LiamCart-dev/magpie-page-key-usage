import os from "node:os";
import path from "node:path";

export const PLUGIN_ID = "magpie-page-key-usage";
export const DEFAULT_PORT = 3496;
export const CURRENCIES = ["cny", "usd"];
export const PRICING_SOURCE = "magpie-catalog";
export const OPTIONS_VERSION = 2;

export function resolveConfigDir(input) {
  if (input && typeof input.directory === "string" && input.directory.trim()) {
    return input.directory.trim();
  }
  if (process.env.MAGPIE_CONFIG_DIR) return process.env.MAGPIE_CONFIG_DIR;
  return path.join(os.homedir(), ".config", "magpie");
}

export function resolveCacheDir() {
  if (process.env.MAGPIE_KEY_USAGE_CACHE_DIR) return process.env.MAGPIE_KEY_USAGE_CACHE_DIR;
  return path.join(os.homedir(), ".cache", "magpie", "key-usage");
}

export function defaultOptions() {
  return {
    version: OPTIONS_VERSION,
    port: DEFAULT_PORT,
    currency: "cny",
    usdCny: 0,
    includeAnonymous: true,
    pricing: {
      source: PRICING_SOURCE,
      zeroCostProviders: [],
      providerMultipliers: {},
      customRates: {},
    },
  };
}

const RATE_FIELDS = [
  "inputPer1M",
  "outputPer1M",
  "cacheReadPer1M",
  "cacheWrite5mPer1M",
  "cacheWrite1hPer1M",
];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function mergePricing(base, patch) {
  const out = {
    source: PRICING_SOURCE,
    zeroCostProviders: [...base.zeroCostProviders],
    providerMultipliers: { ...base.providerMultipliers },
    customRates: { ...base.customRates },
  };
  if (!isPlainObject(patch)) return out;
  if (Array.isArray(patch.zeroCostProviders)) {
    out.zeroCostProviders = patch.zeroCostProviders.filter((name) => typeof name === "string" && name.trim());
  }
  if (isPlainObject(patch.providerMultipliers)) {
    for (const [provider, value] of Object.entries(patch.providerMultipliers)) {
      if (finiteNonNegative(value)) out.providerMultipliers[provider] = value;
    }
  }
  if (isPlainObject(patch.customRates)) {
    for (const [model, rate] of Object.entries(patch.customRates)) {
      if (!isPlainObject(rate)) continue;
      if (!RATE_FIELDS.every((field) => finiteNonNegative(rate[field]))) continue;
      out.customRates[model] = Object.fromEntries(RATE_FIELDS.map((field) => [field, rate[field]]));
    }
  }
  return out;
}

export function normalizeOptions(raw) {
  const defaults = defaultOptions();
  if (!isPlainObject(raw)) return defaults;
  const port = Number(raw.port);
  const usdCny = Number(raw.usdCny);
  return {
    version: OPTIONS_VERSION,
    port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : defaults.port,
    currency: CURRENCIES.includes(raw.currency) ? raw.currency : defaults.currency,
    usdCny: Number.isFinite(usdCny) && usdCny >= 0 ? usdCny : defaults.usdCny,
    includeAnonymous: raw.includeAnonymous === false ? false : defaults.includeAnonymous,
    pricing: mergePricing(defaults.pricing, raw.pricing),
  };
}

export function migrateOptions(raw) {
  if (!isPlainObject(raw)) return { options: defaultOptions(), migrated: false };
  const version = Number(raw.version);
  if (Number.isInteger(version) && version >= OPTIONS_VERSION) {
    return { options: normalizeOptions(raw), migrated: false };
  }
  return {
    options: normalizeOptions({ ...raw, usdCny: 0, includeAnonymous: true }),
    migrated: true,
  };
}

function assert(condition, message) {
  if (!condition) throw new RangeError(message);
}

export function applyOptionsPatch(current, patch) {
  const body = isPlainObject(patch) && isPlainObject(patch.options) ? patch.options : patch;
  assert(isPlainObject(body), "options must be an object");

  for (const key of Object.keys(body)) {
    assert(
      ["port", "currency", "usdCny", "includeAnonymous", "pricing"].includes(key),
      `unknown option: ${key}`,
    );
  }

  const next = normalizeOptions(current);

  if ("port" in body) {
    assert(Number.isInteger(body.port) && body.port > 0 && body.port <= 65535, "port must be 1..65535");
    next.port = body.port;
  }
  if ("currency" in body) {
    assert(CURRENCIES.includes(body.currency), "currency must be cny or usd");
    next.currency = body.currency;
  }
  if ("usdCny" in body) {
    assert(typeof body.usdCny === "number" && Number.isFinite(body.usdCny) && body.usdCny >= 0, "usdCny must be a non-negative number");
    next.usdCny = body.usdCny;
  }
  if ("includeAnonymous" in body) {
    assert(typeof body.includeAnonymous === "boolean", "includeAnonymous must be a boolean");
    next.includeAnonymous = body.includeAnonymous;
  }
  if ("pricing" in body) {
    const pricing = body.pricing;
    assert(isPlainObject(pricing), "pricing must be an object");
    if ("source" in pricing) {
      assert(pricing.source === PRICING_SOURCE, `pricing.source must be ${PRICING_SOURCE}`);
    }
    if ("zeroCostProviders" in pricing) {
      assert(
        Array.isArray(pricing.zeroCostProviders) && pricing.zeroCostProviders.every((name) => typeof name === "string"),
        "zeroCostProviders must be an array of strings",
      );
    }
    if ("providerMultipliers" in pricing) {
      assert(isPlainObject(pricing.providerMultipliers), "providerMultipliers must be an object");
      for (const [provider, value] of Object.entries(pricing.providerMultipliers)) {
        assert(finiteNonNegative(value), `providerMultipliers.${provider} must be a non-negative number`);
      }
    }
    if ("customRates" in pricing) {
      assert(isPlainObject(pricing.customRates), "customRates must be an object");
      for (const [model, rate] of Object.entries(pricing.customRates)) {
        assert(isPlainObject(rate), `customRates.${model} must be an object`);
        for (const field of RATE_FIELDS) {
          assert(finiteNonNegative(rate[field]), `customRates.${model}.${field} must be a non-negative number`);
        }
      }
    }
    const replacement = {
      source: PRICING_SOURCE,
      zeroCostProviders:
        "zeroCostProviders" in pricing
          ? pricing.zeroCostProviders.filter((name) => name.trim())
          : next.pricing.zeroCostProviders,
      providerMultipliers:
        "providerMultipliers" in pricing ? { ...pricing.providerMultipliers } : next.pricing.providerMultipliers,
      customRates: {},
    };
    if ("customRates" in pricing) {
      for (const [model, rate] of Object.entries(pricing.customRates)) {
        replacement.customRates[model] = Object.fromEntries(RATE_FIELDS.map((field) => [field, rate[field]]));
      }
    } else {
      replacement.customRates = next.pricing.customRates;
    }
    next.pricing = replacement;
  }
  next.version = OPTIONS_VERSION;
  return next;
}

export function parseIncludeAnonymous(value) {
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new RangeError("includeAnonymous must be 0 or 1");
}
