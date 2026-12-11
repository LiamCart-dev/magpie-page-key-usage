import { catalogRate } from "./catalog-rates.mjs";

export function createPricer(options) {
  const factor = options.currency === "cny" ? options.usdCny : 1;
  const zeroCost = new Set(
    (options.pricing.zeroCostProviders || []).map((provider) => provider.trim().toLowerCase()),
  );
  const multipliers = options.pricing.providerMultipliers || {};
  const customRates = options.pricing.customRates || {};

  return {
    price(row) {
      if (zeroCost.has(String(row.provider).trim().toLowerCase())) {
        return { cost: 0, unpricedCalls: 0 };
      }
      const rate = customRates[row.model] || catalogRate(row.model);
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
