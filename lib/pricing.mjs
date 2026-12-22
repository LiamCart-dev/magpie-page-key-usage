import {
  catalogRate,
  defaultCatalogLoader,
  isFreeModelName,
  normalizeModelName,
  resolveUsdCny,
} from "./catalog-rates.mjs";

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
    price(row) {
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
      if (!rate) return { cost: 0, unpricedCalls: row.calls };
      const multiplier = Number.isFinite(multipliers[row.provider]) ? multipliers[row.provider] : 1;
      const cacheWrite5m = Math.max(0, row.cacheWrite - row.cacheWrite1h);
      const usd =
        (row.input * rate.inputPer1M +
          row.output * rate.outputPer1M +
          row.cacheRead * rate.cacheReadPer1M +
          cacheWrite5m * rate.cacheWrite5mPer1M +
          row.cacheWrite1h * rate.cacheWrite1hPer1M) /
        1e6;
      return { cost: usd * multiplier * factor, unpricedCalls: 0 };
    },
  };
}
