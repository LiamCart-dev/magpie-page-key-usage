import {
  catalogRate,
  defaultCatalogLoader,
  isFreeModelName,
  normalizeModelName,
  resolveUsdCny,
} from "./catalog-rates.mjs";

const MEDIA_FLAG = 1;

function customRatesIndex(customRates) {
  const exact = new Map();
  const normalized = new Map();
  for (const [key, rate] of Object.entries(customRates)) {
    if (!rate) continue;
    exact.set(key, rate);
    const lower = key.trim().toLowerCase();
    if (!exact.has(lower)) exact.set(lower, rate);
    if (key.includes("/")) continue;
    const name = normalizeModelName(key);
    if (name && !normalized.has(name)) normalized.set(name, rate);
  }
  return { exact, normalized };
}

function findCustomRate(customRates, row) {
  const provider = String(row.provider ?? "");
  const served = String(row.servedModel ?? "");
  const model = String(row.model ?? "");
  for (const target of [model, served]) {
    if (!target) continue;
    const qualified = `${provider}/${target}`;
    const hit =
      customRates.exact.get(qualified) ||
      customRates.exact.get(qualified.trim().toLowerCase()) ||
      customRates.exact.get(target) ||
      customRates.exact.get(target.trim().toLowerCase());
    if (hit) return hit;
  }
  for (const target of [model, served]) {
    const name = normalizeModelName(target);
    const hit = name && customRates.normalized.get(name);
    if (hit) return hit;
  }
  return null;
}

function pickRate(rate, prompt) {
  let chosen = rate;
  if (Array.isArray(rate.tiers)) {
    for (const tier of rate.tiers) {
      if (prompt > tier.above) chosen = tier;
    }
  }
  return chosen;
}

function inPeak(rate, whenMs) {
  if (!rate?.peak || !Number.isFinite(whenMs)) return false;
  const date = new Date(whenMs);
  const day = date.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = date.getUTCHours();
  for (const pair of rate.peak.hours || []) {
    if (hour >= pair[0] && hour < pair[1]) return true;
  }
  return false;
}

function costAt(rate, tier, whenMs, input, output, cacheRead, cacheWrite, cacheWrite1h) {
  const prompt = input + cacheRead + cacheWrite;
  const chosen = pickRate(rate, prompt);
  const cacheWrite5m = Math.max(0, cacheWrite - cacheWrite1h);
  let usd =
    (input * chosen.inputPer1M +
      output * chosen.outputPer1M +
      cacheRead * chosen.cacheReadPer1M +
      cacheWrite5m * chosen.cacheWrite5mPer1M +
      cacheWrite1h * chosen.cacheWrite1hPer1M) /
    1e6;
  if (tier === "priority") usd *= 2;
  if (inPeak(rate, whenMs)) usd *= 2;
  return usd;
}

export function createPricer(options, catalog = defaultCatalogLoader()) {
  const catalogView = typeof catalog.snapshot === "function" ? catalog.snapshot() : catalog;
  const fx = resolveUsdCny(options.usdCny, catalogView.fx());
  const factor = options.currency === "cny" ? fx.rate : 1;
  const zeroCost = new Set(
    (options.pricing.zeroCostProviders || []).map((provider) => provider.trim().toLowerCase()),
  );
  const multipliers = options.pricing.providerMultipliers || {};
  const customRates = customRatesIndex(options.pricing.customRates || {});

  function catalogRateFor(row) {
    if (typeof catalogView.rateFor === "function") return catalogView.rateFor(row);
    if (typeof catalogView.rate === "function") {
      const contextual = catalogView.rate(row.model, row);
      if (contextual) return contextual;
    }
    return null;
  }

  return {
    fx: { effectiveUsdCny: fx.rate, usdCnySource: fx.source },
    price(row, whenMs) {
      if (zeroCost.has(String(row.provider).trim().toLowerCase())) {
        return { cost: 0, unpricedCalls: 0 };
      }
      const customRate = findCustomRate(customRates, row);
      if (!customRate && (isFreeModelName(row.model) || isFreeModelName(row.servedModel))) {
        return { cost: 0, unpricedCalls: 0 };
      }
      const rate =
        customRate ||
        catalogRateFor(row) ||
        catalogRate(row.servedModel) ||
        catalogRate(row.model);
      const multiplier = Number.isFinite(multipliers[row.provider]) ? multipliers[row.provider] : 1;
      if (Array.isArray(row.records)) {
        let cost = 0;
        let unpricedCalls = 0;
        for (const entry of row.records) {
          const input = entry[0] || 0;
          const output = entry[1] || 0;
          const cacheRead = entry[2] || 0;
          const cacheWrite = entry[3] || 0;
          const cacheWrite1h = entry[4] || 0;
          const media = ((entry[5] || 0) & MEDIA_FLAG) !== 0;
          const billable = input + output > 0 || media;
          if (!billable) continue;
          if (!rate || input + output <= 0) {
            unpricedCalls += 1;
            continue;
          }
          cost += costAt(rate, row.tier, whenMs, input, output, cacheRead, cacheWrite, cacheWrite1h) * multiplier * factor;
        }
        return { cost, unpricedCalls };
      }
      if (!rate) return { cost: 0, unpricedCalls: row.calls ?? 1 };
      const usd = costAt(
        rate,
        row.tier,
        whenMs,
        row.input,
        row.output,
        row.cacheRead,
        row.cacheWrite,
        row.cacheWrite1h,
      );
      return { cost: usd * multiplier * factor, unpricedCalls: 0 };
    },
  };
}
