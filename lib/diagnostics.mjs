export const HIST_MAX_BIN = 48;
export const LOW_CACHE_HIT = 0.93;
export const HIGH_CONTEXT_TOKENS = 250000;
export const HIGH_ERROR_RATE = 0.02;
export const HIGH_REASONING_RATIO = 0.5;
export const MISSING_SESSION_RATIO = 0.8;
export const DAILY_SPIKE_FACTOR = 2.2;
export const MIN_ACTIVE_DAYS_FOR_SPIKE = 3;

export function histBin(value) {
  if (!(value > 0)) return 0;
  return Math.min(HIST_MAX_BIN, Math.floor(Math.log2(value)) + 1);
}

export function mergeHist(target, source) {
  for (const [bin, count] of Object.entries(source)) {
    target[bin] = (target[bin] || 0) + count;
  }
  return target;
}

export function quantileFromHist(hist, quantile) {
  let total = 0;
  for (const count of Object.values(hist)) total += count;
  if (total === 0) return 0;
  const rank = Math.ceil(total * quantile);
  let cumulative = 0;
  for (let bin = 0; bin <= HIST_MAX_BIN; bin += 1) {
    cumulative += hist[bin] || 0;
    if (cumulative >= rank) return bin === 0 ? 0 : 2 ** (bin - 1);
  }
  return 2 ** (HIST_MAX_BIN - 1);
}

function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : 0;
}

export function evaluateDiagnostics(metrics, days) {
  const hitRate = ratio(metrics.hitNum, metrics.hitDen);
  const contextAvg = ratio(metrics.contextSum, metrics.contextCount);
  const contextP90 = quantileFromHist(metrics.hist, 0.9);
  const errorRate = ratio(metrics.errors, metrics.calls);
  const reasoningRatio = ratio(metrics.reasoningCalls, metrics.calls);
  const missingSessionRatio = ratio(metrics.sessionMissing, metrics.calls);

  const activeDays = days.filter((day) => day.calls > 0);
  const activeDayTokens = activeDays.reduce((sum, day) => sum + day.totalTokens, 0);
  const activeDayAverage = ratio(activeDayTokens, activeDays.length);
  const peakDayTokens = activeDays.reduce((peak, day) => Math.max(peak, day.totalTokens), 0);
  const spikeRatio = ratio(peakDayTokens, activeDayAverage);

  const items = [
    {
      id: "low_cache_hit",
      label: "缓存命中率偏低",
      triggered: metrics.hitDen > 0 && hitRate < LOW_CACHE_HIT,
      value: hitRate,
      threshold: LOW_CACHE_HIT,
      detail: `加权缓存命中率 ${(hitRate * 100).toFixed(1)}%，阈值 93%。`,
    },
    {
      id: "high_context",
      label: "上下文过长",
      triggered: metrics.contextCount > 0 && contextAvg > HIGH_CONTEXT_TOKENS,
      value: contextAvg,
      threshold: HIGH_CONTEXT_TOKENS,
      p90: contextP90,
      detail: `平均上下文 ${Math.round(contextAvg)} Token，P90 ${contextP90} Token，阈值 25 万。`,
    },
    {
      id: "high_error_rate",
      label: "错误率偏高",
      triggered: metrics.calls > 0 && errorRate > HIGH_ERROR_RATE,
      value: errorRate,
      threshold: HIGH_ERROR_RATE,
      detail: `非 2xx 占比 ${(errorRate * 100).toFixed(1)}%，阈值 2%。`,
    },
    {
      id: "high_reasoning",
      label: "推理请求占比高",
      triggered: metrics.calls > 0 && reasoningRatio > HIGH_REASONING_RATIO,
      value: reasoningRatio,
      threshold: HIGH_REASONING_RATIO,
      detail: `推理请求占比 ${(reasoningRatio * 100).toFixed(1)}%，阈值 50%。`,
    },
    {
      id: "missing_session",
      label: "会话标识缺失",
      triggered: metrics.calls > 0 && missingSessionRatio > MISSING_SESSION_RATIO,
      value: missingSessionRatio,
      threshold: MISSING_SESSION_RATIO,
      detail: `缺失 session 的请求占比 ${(missingSessionRatio * 100).toFixed(1)}%，阈值 80%。`,
    },
    {
      id: "daily_spike",
      label: "单日用量尖峰",
      triggered:
        activeDays.length >= MIN_ACTIVE_DAYS_FOR_SPIKE && spikeRatio > DAILY_SPIKE_FACTOR,
      value: spikeRatio,
      threshold: DAILY_SPIKE_FACTOR,
      detail: `峰值日 Token ${peakDayTokens}，活跃日均 ${Math.round(activeDayAverage)}，倍数 ${spikeRatio.toFixed(2)}。`,
    },
  ];

  const status = items.some((item) => item.triggered) ? "warning" : "normal";
  return { status, items };
}
