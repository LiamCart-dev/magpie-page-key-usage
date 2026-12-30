import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// USD per 1M tokens. The snapshot is the last-resort fallback for hosts whose
// Magpie cache has no matching model.
export const CATALOG_RATES = {
  "claude-opus-4-5": { inputPer1M: 5, outputPer1M: 25, cacheReadPer1M: 0.5, cacheWrite5mPer1M: 6.25, cacheWrite1hPer1M: 10 },
  "claude-opus-4-1": { inputPer1M: 15, outputPer1M: 75, cacheReadPer1M: 1.5, cacheWrite5mPer1M: 18.75, cacheWrite1hPer1M: 30 },
  "claude-sonnet-4-5": { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3, cacheWrite5mPer1M: 3.75, cacheWrite1hPer1M: 6 },
  "claude-haiku-4-5": { inputPer1M: 1, outputPer1M: 5, cacheReadPer1M: 0.1, cacheWrite5mPer1M: 1.25, cacheWrite1hPer1M: 2 },
  "gpt-5": { inputPer1M: 1.25, outputPer1M: 10, cacheReadPer1M: 0.125, cacheWrite5mPer1M: 1.25, cacheWrite1hPer1M: 1.25 },
  "gpt-5-mini": { inputPer1M: 0.25, outputPer1M: 2, cacheReadPer1M: 0.025, cacheWrite5mPer1M: 0.25, cacheWrite1hPer1M: 0.25 },
  "gpt-4.1": { inputPer1M: 2, outputPer1M: 8, cacheReadPer1M: 0.5, cacheWrite5mPer1M: 2, cacheWrite1hPer1M: 2 },
  "gemini-2.5-pro": { inputPer1M: 1.25, outputPer1M: 10, cacheReadPer1M: 0.31, cacheWrite5mPer1M: 1.25, cacheWrite1hPer1M: 1.25 },
  "gemini-2.5-flash": { inputPer1M: 0.3, outputPer1M: 2.5, cacheReadPer1M: 0.075, cacheWrite5mPer1M: 0.3, cacheWrite1hPer1M: 0.3 },
  "deepseek-chat": { inputPer1M: 0.27, outputPer1M: 1.1, cacheReadPer1M: 0.07, cacheWrite5mPer1M: 0.27, cacheWrite1hPer1M: 0.27 },
  "deepseek-reasoner": { inputPer1M: 0.55, outputPer1M: 2.19, cacheReadPer1M: 0.14, cacheWrite5mPer1M: 0.55, cacheWrite1hPer1M: 0.55 },
  "qwen3-coder": { inputPer1M: 0.3, outputPer1M: 1.2, cacheReadPer1M: 0.075, cacheWrite5mPer1M: 0.3, cacheWrite1hPer1M: 0.3 },
  "kimi-k2": { inputPer1M: 0.6, outputPer1M: 2.5, cacheReadPer1M: 0.15, cacheWrite5mPer1M: 0.6, cacheWrite1hPer1M: 0.6 },
  "glm-4.6": { inputPer1M: 0.6, outputPer1M: 2.2, cacheReadPer1M: 0.11, cacheWrite5mPer1M: 0.6, cacheWrite1hPer1M: 0.6 },
};

export const OFFICIAL_PROVIDERS = new Set([
  "deepseek",
  "anthropic",
  "openai",
  "google",
  "zhipuai",
  "moonshotai",
  "minimax",
  "alibaba",
  "dashscope",
  "xai",
  "volcengine",
  "byteplus",
  "tencent-tokenhub",
  "mistral",
  "cohere",
]);

export const FALLBACK_USD_CNY = 7.3;

const RATE_FIELDS = [
  "inputPer1M",
  "outputPer1M",
  "cacheReadPer1M",
  "cacheWrite5mPer1M",
  "cacheWrite1hPer1M",
];


function nonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function positive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function rateTotal(rate) {
  return RATE_FIELDS.reduce((sum, field) => sum + rate[field], 0);
}

function stripProviderPrefix(text) {
  const slash = text.lastIndexOf("/");
  return slash >= 0 ? text.slice(slash + 1) : text;
}

const RELEASE_SUFFIX_PATTERNS = [
  /-ga-\d{6,8}$/,
  /-preview$/,
  /-fast$/,
  /-\d{4,8}$/,
];

const EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh)$/;

export function normalizeModelName(model) {
  let text = String(model ?? "").trim().toLowerCase();
  if (!text) return null;
  text = stripProviderPrefix(text);
  text = text.replace(/\s+/g, "-").replace(/\./g, "-");
  text = text.replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  for (let pass = 0; pass < 4; pass += 1) {
    const before = text;
    for (const pattern of RELEASE_SUFFIX_PATTERNS) text = text.replace(pattern, "");
    text = text.replace(/-+/g, "-").replace(/^-+|-+$/g, "");
    if (text === before) break;
  }
  return text || null;
}

function candidateModelNames(model) {
  const out = [];
  const add = (value) => {
    if (value && !out.includes(value)) out.push(value);
  };
  const rawFull = String(model ?? "").trim().toLowerCase();
  if (!rawFull) return out;
  const raw = stripProviderPrefix(rawFull);
  const base = normalizeModelName(model);
  add(base);
  const dashed = raw.replace(/\s+/g, "-").replace(/\./g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  let trimmed = dashed;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = trimmed.replace(EFFORT_SUFFIX, "");
    if (next === trimmed) break;
    trimmed = next;
  }
  add(normalizeModelName(trimmed));
  if (trimmed.startsWith("sn-")) add(normalizeModelName(trimmed.slice(3)));
  if (base?.startsWith("sn-")) add(base.slice(3));
  return out;
}

export function isFreeModelName(model) {
  const name = normalizeModelName(model);
  return Boolean(name) && /(?:-|:)free$/.test(name);
}

function longestPrefixRate(table, name) {
  let cursor = name.length;
  while (cursor > 0) {
    const dash = name.lastIndexOf("-", cursor - 1);
    const colon = name.lastIndexOf(":", cursor - 1);
    const boundary = Math.max(dash, colon);
    if (boundary <= 0) return null;
    const entry = table.get(name.slice(0, boundary));
    if (entry) return entry.rate ?? entry;
    cursor = boundary;
  }
  return null;
}

function staticRateTable() {
  const table = new Map();
  for (const [key, rate] of Object.entries(CATALOG_RATES)) {
    const name = normalizeModelName(key);
    if (name && !table.has(name)) table.set(name, rate);
  }
  return table;
}

const STATIC_RATES = staticRateTable();

export function catalogRate(model) {
  const name = normalizeModelName(model);
  if (!name) return null;
  return STATIC_RATES.get(name) || longestPrefixRate(STATIC_RATES, name);
}

export function resolveMagpieCacheDir(options = {}) {
  if (typeof options.magpieCacheDir === "string" && options.magpieCacheDir.trim()) {
    return options.magpieCacheDir.trim();
  }
  if (process.env.MAGPIE_CACHE_DIR) return process.env.MAGPIE_CACHE_DIR;
  return path.join(os.homedir(), ".cache", "magpie");
}

export function resolveMagpieConfigDir(options = {}) {
  if (typeof options.configDir === "string" && options.configDir.trim()) {
    return options.configDir.trim();
  }
  if (process.env.MAGPIE_CONFIG_DIR) return process.env.MAGPIE_CONFIG_DIR;
  return path.join(os.homedir(), ".config", "magpie");
}

export function resolveOpencodeCacheDir(options = {}) {
  if (typeof options.opencodeCacheDir === "string" && options.opencodeCacheDir.trim()) {
    return options.opencodeCacheDir.trim();
  }
  return path.join(os.homedir(), ".cache", "opencode");
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function isClaudeModel(modelId, provider) {
  const providerKey = String(provider ?? "").trim().toLowerCase();
  const name = String(modelId ?? "").trim().toLowerCase();
  return providerKey === "claude" || providerKey === "anthropic" || name.includes("claude");
}

function buildTiers(rawTiers, base, claude) {
  const tiers = [];
  if (!Array.isArray(rawTiers)) return tiers;
  for (const raw of rawTiers) {
    if (!raw || typeof raw !== "object") continue;
    const above = [raw.above, raw.tier?.size].find((value) => Number.isFinite(value) && value > 0);
    if (above === undefined) continue;
    const input = [raw.input, raw.inputPer1M].find(nonNegative) ?? base.inputPer1M;
    const output = [raw.output, raw.outputPer1M].find(nonNegative) ?? base.outputPer1M;
    const cacheRead = [raw.cache_read, raw.cacheReadPer1M].find(nonNegative) ?? base.cacheReadPer1M;
    const cacheWrite = [raw.cache_write, raw.cacheWrite5mPer1M].find(nonNegative) ?? base.cacheWrite5mPer1M;
    const cacheWrite1h =
      [raw.cache_write_1h, raw.cacheWrite1hPer1M].find(nonNegative) ??
      (claude ? input * 2 : cacheWrite);
    tiers.push({
      above: Math.trunc(above),
      inputPer1M: input,
      outputPer1M: output,
      cacheReadPer1M: cacheRead,
      cacheWrite5mPer1M: cacheWrite,
      cacheWrite1hPer1M: cacheWrite1h,
    });
  }
  return tiers.sort((left, right) => left.above - right.above);
}

function rateFromPrice(price, { modelId = "", provider = "", legacyFallback = true } = {}) {
  if (!price || typeof price !== "object" || Array.isArray(price)) return null;
  const input = [price.input, price.inputPer1M].find(nonNegative);
  if (input === undefined) return null;
  const fallback = legacyFallback ? input : 0;
  const output = [price.output, price.outputPer1M].find(nonNegative) ?? fallback;
  const cacheRead = [price.cache_read, price.cacheReadPer1M].find(nonNegative) ?? fallback;
  const cacheWrite = [price.cache_write, price.cacheWrite5mPer1M, price.cache_write_5m].find(nonNegative) ?? fallback;
  const claude = isClaudeModel(modelId, provider);
  const cacheWrite1h =
    [price.cache_write_1h, price.cacheWrite1hPer1M].find(nonNegative) ?? (claude ? input * 2 : cacheWrite);
  const rate = {
    inputPer1M: input,
    outputPer1M: output,
    cacheReadPer1M: cacheRead,
    cacheWrite5mPer1M: cacheWrite,
    cacheWrite1hPer1M: cacheWrite1h,
  };
  const tiers = buildTiers(price.tiers, rate, claude);
  if (!tiers.length && price.context_over_200k && typeof price.context_over_200k === "object") {
    tiers.push(...buildTiers([{ above: 200000, ...price.context_over_200k }], rate, claude));
  }
  if (tiers.length) rate.tiers = tiers;
  return rate;
}

function rateFromV2Cost(cost, { modelId = "", provider = "" } = {}) {
  if (!cost || typeof cost !== "object") return null;
  const text = cost.text;
  if (!text || typeof text !== "object") return null;
  const inputEntry = text.input && typeof text.input === "object" ? text.input : null;
  if (!inputEntry) return null;
  const input = [inputEntry.price].find(nonNegative);
  if (input === undefined) return null;
  const outputEntry = text.output && typeof text.output === "object" ? text.output : null;
  const output = [outputEntry?.price].find(nonNegative) ?? 0;
  const cache = inputEntry.cache && typeof inputEntry.cache === "object" ? inputEntry.cache : null;
  const cacheRead = [cache?.read].find(nonNegative) ?? 0;
  const cacheWrite = [cache?.write].find(nonNegative) ?? 0;
  const claude = isClaudeModel(modelId, provider);
  const rate = {
    inputPer1M: input,
    outputPer1M: output,
    cacheReadPer1M: cacheRead,
    cacheWrite5mPer1M: cacheWrite,
    cacheWrite1hPer1M: claude ? input * 2 : cacheWrite,
  };
  return rate;
}

function stripPeak(rate) {
  if (!rate || !rate.peak) return rate;
  const copy = { ...rate };
  delete copy.peak;
  return copy;
}

function peakFromStateModel(model) {
  const list = model?.list;
  const kind = typeof list?.peak === "string" ? list.peak.trim() : "";
  if (!kind) return null;
  const rawHours = model?.peakHours?.hours;
  if (!Array.isArray(rawHours)) return null;
  const hours = [];
  for (const pair of rawHours) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const start = Number(pair[0]);
    const end = Number(pair[1]);
    if (Number.isFinite(start) && Number.isFinite(end)) hours.push([start, end]);
  }
  return hours.length ? { kind, hours } : null;
}

function modelFiles(dirs) {
  const directory = path.join(dirs.magpieCacheDir, "models");
  try {
    return fs
      .readdirSync(directory)
      .filter((file) => file.endsWith(".json"))
      .sort()
      .map((file) => path.join(directory, file));
  } catch {
    return [];
  }
}

function providerPriority(provider) {
  const name = String(provider ?? "").trim().toLowerCase();
  if (OFFICIAL_PROVIDERS.has(name)) return 0;
  if (name === "openrouter") return 1;
  return 2;
}

function putBest(index, key, rate, rank) {
  const existing = index.get(key);
  if (!existing || rank < existing.rank) index.set(key, { rate, rank });
}

function addGlobalEntry(index, modelId, provider, rate, tier) {
  const name = normalizeModelName(modelId);
  if (!name || !rate) return;
  const rank = tier * 10 + providerPriority(provider);
  putBest(index, name, stripPeak(rate), rank);
}

function addProviderMapEntry(map, provider, modelId, rate) {
  if (!provider || !modelId || !rate) return;
  const providerKey = String(provider).trim().toLowerCase();
  let entries = map.get(providerKey);
  if (!entries) {
    entries = [];
    map.set(providerKey, entries);
  }
  entries.push({ id: String(modelId), lower: String(modelId).trim().toLowerCase(), norm: normalizeModelName(modelId), rate });
}

function buildStateModelMap(parsed) {
  const list = Array.isArray(parsed?.providers?.providers)
    ? parsed.providers.providers
    : Array.isArray(parsed?.providers)
      ? parsed.providers
      : Array.isArray(parsed?.providers?.list)
        ? parsed.providers.list
        : [];
  const map = new Map();
  for (const provider of list) {
    if (!provider || typeof provider !== "object" || !provider.id) continue;
    const models = new Map();
    for (const model of provider.models || []) {
      if (!model || typeof model !== "object") continue;
      const id = model.id ?? model.ID;
      if (!id) continue;
      models.set(String(id).trim().toLowerCase(), model);
    }
    map.set(String(provider.id).trim().toLowerCase(), models);
  }
  return map;
}

function buildIndex(dirs) {
  const state = {
    providersState: buildStateModelMap(readJson(path.join(dirs.magpieCacheDir, "providers-state.json"))),
    modelFiles: new Map(),
    md1: readJson(path.join(dirs.magpieCacheDir, "models.json")),
    v2: readJson(path.join(dirs.magpieCacheDir, "v2.json")),
    labs: readJson(path.join(dirs.magpieCacheDir, "labs.json")),
    settings: readJson(path.join(dirs.configDir, "settings.json")),
    opencode: readJson(path.join(dirs.opencodeCacheDir, "models.json")),
    byModel: new Map(),
    byProvider: new Map(),
    labsIndex: new Map(),
    canonicalIndex: new Map(),
    resolveCache: new Map(),
    fxRate: null,
  };
  if (!state.md1 || typeof state.md1 !== "object" || Array.isArray(state.md1)) state.md1 = {};
  if (!state.v2 || typeof state.v2 !== "object" || Array.isArray(state.v2)) state.v2 = {};
  if (!state.labs || typeof state.labs !== "object" || Array.isArray(state.labs)) state.labs = {};
  if (!state.opencode || typeof state.opencode !== "object" || Array.isArray(state.opencode)) state.opencode = {};
  const settingsPrices = state.settings?.modelPrices;
  state.userPrices = settingsPrices && typeof settingsPrices === "object" && !Array.isArray(settingsPrices) ? settingsPrices : {};

  for (const [provider, models] of state.providersState) {
    for (const [lower, model] of models) {
      const rate = rateFromPrice(model.list, { modelId: model.id ?? lower, provider, legacyFallback: true });
      if (!rate || rateTotal(rate) === 0) continue;
      const peak = peakFromStateModel(model);
      if (peak) rate.peak = peak;
      addGlobalEntry(state.byModel, model.id ?? lower, provider, rate, 0);
      addProviderMapEntry(state.byProvider, provider, model.id ?? lower, rate);
    }
  }

  for (const file of modelFiles(dirs)) {
    const parsed = readJson(file);
    const models = Array.isArray(parsed?.models) ? parsed.models : [];
    const fallbackProvider = path.basename(file, ".json");
    for (const model of models) {
      const provider = model?.Provider || fallbackProvider;
      const id = model?.ID ?? model?.id;
      const rate = rateFromPrice(model?.Price ?? model?.price ?? model?.cost, { modelId: id, provider, legacyFallback: true });
      if (!rate || rateTotal(rate) === 0) continue;
      addGlobalEntry(state.byModel, id, provider, rate, 0);
      addProviderMapEntry(state.byProvider, provider, id, rate);
      addProviderMapEntry(state.byProvider, fallbackProvider, id, rate);
    }
  }

  for (const [source, tier] of [[state.md1, 1], [state.v2, 1], [state.opencode, 3]]) {
    for (const [provider, entry] of Object.entries(source)) {
      const models = entry?.models;
      if (!models || typeof models !== "object" || Array.isArray(models)) continue;
      for (const [modelId, model] of Object.entries(models)) {
        let rate;
        if (source === state.v2) {
          rate = rateFromV2Cost(model?.cost, { modelId, provider });
          const canonical = model?.canonical_id;
          if (canonical && typeof canonical === "string" && canonical.includes("/")) {
            const [cp, cm] = canonical.split("/", 2);
            for (const name of candidateModelNames(cm)) {
              let list = state.canonicalIndex.get(name);
              if (!list) state.canonicalIndex.set(name, (list = []));
              list.push({ provider: cp, model: cm });
            }
          }
        } else {
          rate = rateFromPrice(model?.cost ?? model?.Price ?? model?.price, { modelId, provider, legacyFallback: false });
          const canonical = model?.canonical_model_id;
          if (canonical && typeof canonical === "string" && canonical.includes("/")) {
            const [cp, cm] = canonical.split("/", 2);
            for (const name of candidateModelNames(cm)) {
              let list = state.canonicalIndex.get(name);
              if (!list) state.canonicalIndex.set(name, (list = []));
              list.push({ provider: cp, model: cm });
            }
          }
        }
        if (!rate || rateTotal(rate) === 0) continue;
        addGlobalEntry(state.byModel, modelId, provider, rate, tier);
        addProviderMapEntry(state.byProvider, provider, modelId, rate);
      }
    }
  }

  for (const [key, entry] of Object.entries(state.labs)) {
    if (typeof key !== "string" || !key.includes("/")) continue;
    const slash = key.indexOf("/");
    const provider = key.slice(0, slash);
    const modelId = key.slice(slash + 1);
    for (const name of candidateModelNames(modelId)) {
      let list = state.labsIndex.get(name);
      if (!list) state.labsIndex.set(name, (list = []));
      list.push({ provider, model: modelId });
      let canon = state.canonicalIndex.get(name);
      if (!canon) state.canonicalIndex.set(name, (canon = []));
      canon.push({ provider, model: modelId });
    }
    const rate = rateFromPrice(entry?.cost ?? entry?.Price ?? entry?.price, { modelId, provider, legacyFallback: true });
    if (rate && rateTotal(rate) > 0) {
      addGlobalEntry(state.byModel, entry?.id ?? modelId, provider, rate, 2);
      addProviderMapEntry(state.byProvider, provider, modelId, rate);
    }
  }

  const fx = readJson(path.join(dirs.magpieCacheDir, "fxrate.json"));
  state.fxRate = positive(fx?.rate) ? fx.rate : null;
  return state;
}

function lookupProviderEntries(state, provider, target) {
  const providerKey = String(provider ?? "").trim().toLowerCase();
  if (!providerKey) return null;
  const rawLower = String(target ?? "").trim().toLowerCase();
  const names = candidateModelNames(target);
  const entries = state.byProvider.get(providerKey) || [];
  if (rawLower) {
    for (const entry of entries) if (entry.lower === rawLower) return entry.rate;
  }
  for (const name of names) {
    for (const entry of entries) if (entry.norm === name) return entry.rate;
  }
  for (const name of names) {
    for (const entry of entries) {
      if (entry.norm && name.startsWith(entry.norm + "-")) return entry.rate;
    }
  }
  return null;
}

function lookupProviderState(state, provider, target, allowPeak) {
  const providerKey = String(provider ?? "").trim().toLowerCase();
  const models = state.providersState.get(providerKey);
  if (!models) return null;
  const rawLower = String(target ?? "").trim().toLowerCase();
  const names = candidateModelNames(target);
  let chosen = null;
  if (rawLower) chosen = models.get(rawLower) || null;
  if (!chosen) {
    for (const name of names) {
      for (const model of models.values()) {
        if (!model.list) continue;
        const id = String(model.id ?? model.ID ?? "");
        if (normalizeModelName(id) === name) {
          chosen = model;
          break;
        }
      }
      if (chosen) break;
    }
  }
  if (!chosen || !chosen.list) return null;
  const rate = rateFromPrice(chosen.list, { modelId: chosen.id ?? target, provider: providerKey, legacyFallback: true });
  if (!rate) return null;
  if (allowPeak) {
    const peak = peakFromStateModel(chosen);
    if (peak) rate.peak = peak;
  }
  return rate;
}

function lookupProviderMd(state, provider, target) {
  const providerKey = String(provider ?? "").trim().toLowerCase();
  const pd = state.md1[providerKey];
  if (!pd || typeof pd !== "object" || !pd.models) return null;
  const models = pd.models;
  const rawLower = String(target ?? "").trim().toLowerCase();
  const names = candidateModelNames(target);
  const keys = Object.keys(models);
  let hit = keys.find((key) => key.trim().toLowerCase() === rawLower);
  if (!hit) hit = keys.find((key) => names.includes(normalizeModelName(key)));
  if (hit) {
    const rate = rateFromPrice(models[hit]?.cost, { modelId: hit, provider: providerKey, legacyFallback: false });
    if (rate) return rate;
  }
  for (const key of keys) {
    const canon = models[key]?.canonical_model_id;
    if (typeof canon !== "string" || !canon.includes("/")) continue;
    const cm = canon.slice(canon.indexOf("/") + 1);
    if (names.includes(normalizeModelName(cm))) {
      const rate = rateFromPrice(models[key]?.cost, { modelId: key, provider: providerKey, legacyFallback: false });
      if (rate) return rate;
    }
  }
  return null;
}

function lookupProviderV2(state, provider, target) {
  const providerKey = String(provider ?? "").trim().toLowerCase();
  const pd = state.v2[providerKey];
  if (!pd || typeof pd !== "object" || !pd.models) return null;
  const models = pd.models;
  const rawLower = String(target ?? "").trim().toLowerCase();
  const names = candidateModelNames(target);
  const keys = Object.keys(models);
  let hit = keys.find((key) => key.trim().toLowerCase() === rawLower);
  if (!hit) hit = keys.find((key) => names.includes(normalizeModelName(key)));
  if (hit) {
    const rate = rateFromV2Cost(models[hit]?.cost, { modelId: hit, provider: providerKey });
    if (rate) return rate;
  }
  for (const key of keys) {
    const canon = models[key]?.canonical_id;
    if (typeof canon !== "string" || !canon.includes("/")) continue;
    const cm = canon.slice(canon.indexOf("/") + 1);
    if (names.includes(normalizeModelName(cm))) {
      const rate = rateFromV2Cost(models[key]?.cost, { modelId: key, provider: providerKey });
      if (rate) return rate;
    }
  }
  return null;
}

function lookupProvider(state, provider, target, allowPeak) {
  const stateRate = lookupProviderState(state, provider, target, allowPeak);
  if (stateRate) return allowPeak ? stateRate : stripPeak(stateRate);
  const entries = lookupProviderEntries(state, provider, target);
  if (entries) return allowPeak ? entries : stripPeak(entries);
  const mdRate = lookupProviderMd(state, provider, target);
  if (mdRate) return mdRate;
  const v2Rate = lookupProviderV2(state, provider, target);
  if (v2Rate) return v2Rate;
  return null;
}

function userRate(state, provider, target) {
  const providerKey = String(provider ?? "").trim();
  const raw = String(target ?? "").trim();
  if (!raw) return null;
  const keys = [`${providerKey}/${raw}`, `*/${raw}`, raw];
  for (const key of keys) {
    const entry = state.userPrices[key];
    if (!entry) continue;
    const rate = rateFromPrice(entry, { modelId: raw, provider: providerKey, legacyFallback: true });
    if (rate) return rate;
  }
  return null;
}

function globalRate(state, target) {
  const names = candidateModelNames(target);
  for (const name of names) {
    const entry = state.byModel.get(name);
    if (entry) return entry.rate;
  }
  for (const name of names) {
    const entry = longestPrefixRate(state.byModel, name);
    if (entry) return entry;
  }
  return null;
}

function makerRate(state, target) {
  const names = candidateModelNames(target);
  for (const name of names) {
    for (const entry of state.labsIndex.get(name) || []) {
      const hit = lookupProvider(state, entry.provider, entry.model, false) || lookupProvider(state, entry.provider, name, false);
      if (hit) return hit;
    }
  }
  for (const name of names) {
    for (const entry of state.canonicalIndex.get(name) || []) {
      const hit = lookupProvider(state, entry.provider, entry.model, false) || lookupProvider(state, entry.provider, name, false);
      if (hit) return hit;
    }
  }
  return globalRate(state, target);
}

function resolveRate(state, provider, model, served) {
  const cacheKey = `${provider ?? ""}\u0000${model ?? ""}\u0000${served ?? ""}`;
  if (state.resolveCache.has(cacheKey)) return state.resolveCache.get(cacheKey);
  const targets = [];
  if (model) targets.push(model);
  if (served && served !== model) targets.push(served);
  let result = null;
  for (const target of targets) {
    result = userRate(state, provider, target);
    if (result) break;
    result = lookupProvider(state, provider, target, true);
    if (result) break;
  }
  if (!result) {
    for (const target of targets) {
      result = makerRate(state, target);
      if (result) break;
    }
  }
  state.resolveCache.set(cacheKey, result);
  return result;
}

function fileSignature(file) {
  try {
    const stat = fs.statSync(file);
    return `${file}|${stat.mtimeMs}|${stat.size}`;
  } catch {
    return `${file}|missing`;
  }
}

function catalogSignature(dirs) {
  const parts = modelFiles(dirs).map(fileSignature);
  for (const file of [
    path.join(dirs.magpieCacheDir, "models.json"),
    path.join(dirs.magpieCacheDir, "v2.json"),
    path.join(dirs.magpieCacheDir, "labs.json"),
    path.join(dirs.magpieCacheDir, "providers-state.json"),
    path.join(dirs.magpieCacheDir, "fxrate.json"),
    path.join(dirs.configDir, "settings.json"),
    path.join(dirs.opencodeCacheDir, "models.json"),
  ]) {
    parts.push(fileSignature(file));
  }
  return parts.join("\n");
}

export function createCatalogLoader(options = {}) {
  const dirs = {
    magpieCacheDir: resolveMagpieCacheDir(options),
    configDir: resolveMagpieConfigDir(options),
    opencodeCacheDir: resolveOpencodeCacheDir(options),
  };
  let state = null;

  function current() {
    const signature = catalogSignature(dirs);
    if (state && state.signature === signature) return state;
    state = { signature, ...buildIndex(dirs) };
    return state;
  }

  return {
    dirs,
    rate(model, row) {
      const active = current();
      return row && typeof row === "object"
        ? resolveRate(active, row.provider, row.model, row.servedModel)
        : globalRate(active, model);
    },
    rateFor(row) {
      const active = current();
      return row && typeof row === "object"
        ? resolveRate(active, row.provider, row.model, row.servedModel)
        : null;
    },
    fx() {
      const rate = current().fxRate;
      return rate === null
        ? { rate: FALLBACK_USD_CNY, source: "fallback" }
        : { rate, source: "magpie-fxrate" };
    },
    snapshot() {
      const active = current();
      return {
        dirs,
        rate(model, row) {
          return row && typeof row === "object"
            ? resolveRate(active, row.provider, row.model, row.servedModel)
            : globalRate(active, model);
        },
        rateFor(row) {
          return row && typeof row === "object"
            ? resolveRate(active, row.provider, row.model, row.servedModel)
            : null;
        },
        fx() {
          return active.fxRate === null
            ? { rate: FALLBACK_USD_CNY, source: "fallback" }
            : { rate: active.fxRate, source: "magpie-fxrate" };
        },
      };
    },
  };
}

let sharedLoader = null;
let sharedLoaderKey = "";

export function defaultCatalogLoader() {
  const key = `${resolveMagpieCacheDir()}|${resolveMagpieConfigDir()}|${resolveOpencodeCacheDir()}`;
  if (!sharedLoader || sharedLoaderKey !== key) {
    sharedLoader = createCatalogLoader();
    sharedLoaderKey = key;
  }
  return sharedLoader;
}

export function resolveUsdCny(explicitUsdCny, fx) {
  if (positive(explicitUsdCny)) return { rate: explicitUsdCny, source: "option" };
  if (fx?.source === "magpie-fxrate" && positive(fx.rate)) {
    return { rate: fx.rate, source: "magpie-fxrate" };
  }
  return { rate: FALLBACK_USD_CNY, source: "fallback" };
}
