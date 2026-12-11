// USD per 1M tokens. The snapshot is a static fallback for models whose
// provider is not covered by a caller's customRates.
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

export function normalizeModelName(model) {
  const text = String(model || "").trim().toLowerCase();
  const slash = text.lastIndexOf("/");
  return slash >= 0 ? text.slice(slash + 1) : text;
}

export function catalogRate(model) {
  const name = normalizeModelName(model);
  if (!name) return null;
  if (CATALOG_RATES[name]) return CATALOG_RATES[name];
  const prefixMatch = Object.keys(CATALOG_RATES)
    .filter((key) => name.startsWith(`${key}-`) || name.startsWith(`${key}:`))
    .sort((a, b) => b.length - a.length)[0];
  return prefixMatch ? CATALOG_RATES[prefixMatch] : null;
}
