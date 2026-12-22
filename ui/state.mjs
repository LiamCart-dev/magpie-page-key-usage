export const PRESETS = Object.freeze([
  { id: "today", label: "今日" },
  { id: "7d", label: "近7天" },
  { id: "30d", label: "近30天" },
  { id: "month", label: "本月" },
  { id: "all", label: "全部有效日志" },
]);

export const METRICS = Object.freeze([
  { id: "totalTokens", label: "总 Token" },
  { id: "cost", label: "估算花费" },
  { id: "input", label: "未命中新输入" },
  { id: "output", label: "输出 Token" },
  { id: "calls", label: "调用次数" },
  { id: "hitRate", label: "缓存命中率" },
]);

export const COLUMNS = Object.freeze([
  { id: "keyName", label: "Key", kind: "text" },
  { id: "calls", label: "调用次数", kind: "number" },
  { id: "input", label: "新输入 Token", kind: "number" },
  { id: "output", label: "输出 Token", kind: "number" },
  { id: "cacheRead", label: "缓存读 Token", kind: "number" },
  { id: "cacheWrite5m", label: "缓存写 5m", kind: "number" },
  { id: "cacheWrite1h", label: "缓存写 1h", kind: "number" },
  { id: "totalTokens", label: "总 Token", kind: "number" },
  { id: "hitRate", label: "缓存命中率", kind: "percent" },
  { id: "cost", label: "估算花费", kind: "cost" },
  { id: "errors", label: "错误数", kind: "number" },
]);

export const MODEL_METRICS = Object.freeze([
  { id: "cost", label: "估算花费" },
  { id: "totalTokens", label: "总 Token" },
  { id: "calls", label: "调用次数" },
  { id: "avgCostPerCall", label: "平均单次成本" },
  { id: "costShare", label: "费用占比" },
  { id: "hitRate", label: "缓存命中率" },
]);

export const MODEL_COLUMNS = Object.freeze([
  { id: "model", label: "模型", kind: "text" },
  { id: "calls", label: "调用次数", kind: "number" },
  { id: "cost", label: "估算花费", kind: "cost" },
  { id: "costShare", label: "费用占比", kind: "percent" },
  { id: "avgCostPerCall", label: "平均单次成本", kind: "perCall" },
  { id: "totalTokens", label: "总 Token", kind: "number" },
  { id: "hitRate", label: "缓存命中率", kind: "percent" },
  { id: "input", label: "新输入 Token", kind: "number" },
  { id: "output", label: "输出 Token", kind: "number" },
  { id: "cacheRead", label: "缓存读 Token", kind: "number" },
  { id: "cacheWrite5m", label: "缓存写 5m", kind: "number" },
  { id: "cacheWrite1h", label: "缓存写 1h", kind: "number" },
  { id: "errors", label: "错误数", kind: "number" },
]);

const DAY_MS = 24 * 60 * 60 * 1000;
const numberFormat = new Intl.NumberFormat("zh-CN");

function pad2(value) {
  return String(value).padStart(2, "0");
}

function ymdToUtc(ymd) {
  if (typeof ymd !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;
  const [year, month, day] = ymd.split("-").map(Number);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return ms;
}

export function dayInZone(ms, timeZone) {
  const zone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const values = {};
  for (const part of parts) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  return `${values.year}-${pad2(values.month)}-${pad2(values.day)}`;
}

export function addDays(ymd, days) {
  const ms = ymdToUtc(ymd);
  if (ms === null) return "";
  const next = new Date(ms + days * DAY_MS);
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`;
}

export function computePreset(preset, { now = Date.now(), timeZone } = {}) {
  const today = dayInZone(now, timeZone);
  if (preset === "today") return { from: today, to: today };
  if (preset === "7d") return { from: addDays(today, -6), to: today };
  if (preset === "30d") return { from: addDays(today, -29), to: today };
  if (preset === "month") return { from: `${today.slice(0, 7)}-01`, to: today };
  return { from: "", to: "" };
}

export function isoWeekKey(ymd) {
  const ms = ymdToUtc(ymd);
  if (ms === null) return "";
  const date = new Date(ms);
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((date.getTime() - yearStart) / DAY_MS + 1) / 7);
  return `${date.getUTCFullYear()}-W${pad2(week)}`;
}

function columnDates(days) {
  return (days || [])
    .map((day) => (typeof day === "string" ? day : day?.date))
    .filter((date) => ymdToUtc(date) !== null)
    .sort();
}

function rangeSpanDays(from, to, dates) {
  const start = from || dates[0];
  const end = to || dates[dates.length - 1];
  const startMs = ymdToUtc(start);
  const endMs = ymdToUtc(end);
  if (startMs === null || endMs === null || endMs < startMs) return 0;
  return Math.round((endMs - startMs) / DAY_MS) + 1;
}

export function heatColumns(days, { from, to } = {}) {
  const dates = columnDates(days);
  const span = rangeSpanDays(from, to, dates);
  const weekly = span > 31;
  if (!weekly) {
    return dates.map((date) => ({ key: date, label: date.slice(5), kind: "day", start: date, end: date }));
  }
  const buckets = new Map();
  for (const date of dates) {
    const key = isoWeekKey(date);
    const column = buckets.get(key);
    if (column) {
      if (date < column.start) column.start = date;
      if (date > column.end) column.end = date;
    } else {
      buckets.set(key, { key, label: key, kind: "week", start: date, end: date });
    }
  }
  return [...buckets.values()].sort((left, right) => left.key.localeCompare(right.key));
}

export function heatRows(heat, columns, selectedKey) {
  const indexByKey = new Map(columns.map((column, index) => [column.key, index]));
  const weekly = columns[0]?.kind === "week";
  const rows = [];
  for (const entry of heat || []) {
    if (selectedKey && entry.key !== selectedKey) continue;
    const cells = columns.map(() => ({ calls: 0, totalTokens: 0, cost: 0 }));
    for (const cell of entry.cells || []) {
      const key = weekly ? isoWeekKey(cell.date) : cell.date;
      const index = indexByKey.get(key);
      if (index === undefined) continue;
      cells[index].calls += cell.calls || 0;
      cells[index].totalTokens += cell.totalTokens || 0;
      cells[index].cost += cell.cost || 0;
    }
    rows.push({ id: entry.key, name: entry.keyName, cells });
  }
  return rows.sort(
    (left, right) =>
      right.cells.reduce((sum, cell) => sum + cell.totalTokens, 0) -
        left.cells.reduce((sum, cell) => sum + cell.totalTokens, 0) ||
      String(left.name).localeCompare(String(right.name), "zh-CN"),
  );
}

export function filterRows(rows, selectedKey) {
  if (!selectedKey) return [...(rows || [])];
  return (rows || []).filter((row) => row.key === selectedKey);
}

export function metricValue(row, metricId) {
  const value = row?.[metricId];
  return Number.isFinite(value) ? value : 0;
}

export function sortRows(rows, sort) {
  const column = COLUMNS.find((item) => item.id === sort.column) || COLUMNS[0];
  const direction = sort.direction === "asc" ? 1 : -1;
  return [...(rows || [])].sort((left, right) => {
    if (column.kind === "text") {
      return String(left[column.id] ?? "").localeCompare(String(right[column.id] ?? ""), "zh-CN") * direction;
    }
    const delta = metricValue(left, column.id) - metricValue(right, column.id);
    if (delta !== 0) return delta * direction;
    return String(left.keyName ?? "").localeCompare(String(right.keyName ?? ""), "zh-CN");
  });
}

export function nextSort(sort, columnId) {
  if (sort.column === columnId) {
    return { column: columnId, direction: sort.direction === "desc" ? "asc" : "desc" };
  }
  const column = COLUMNS.find((item) => item.id === columnId) || COLUMNS[0];
  return { column: columnId, direction: column.kind === "text" ? "asc" : "desc" };
}

export function totals(rows) {
  const sum = {
    calls: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    totalTokens: 0,
    totalTokensWithCache: 0,
    errors: 0,
    cost: 0,
  };
  for (const row of rows || []) {
    for (const key of Object.keys(sum)) sum[key] += metricValue(row, key);
  }
  const denominator = sum.input + sum.cacheRead + sum.cacheWrite5m + sum.cacheWrite1h;
  return { ...sum, hitRate: denominator > 0 ? sum.cacheRead / denominator : 0, keys: (rows || []).length };
}

export function modelMetricId(metricId) {
  return MODEL_METRICS.some((item) => item.id === metricId) ? metricId : "cost";
}

export function modelMetricValue(row, metricId) {
  const value = row?.[modelMetricId(metricId)];
  return Number.isFinite(value) ? value : 0;
}

function hasPositiveTokens(row) {
  const value = row?.totalTokens;
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function modelRows(data, selectedKey) {
  const rows = selectedKey ? data?.keyModels?.[selectedKey] : data?.models;
  return Array.isArray(rows) ? rows.filter((row) => hasPositiveTokens(row)) : [];
}

export function sortModelRows(rows, sort) {
  const column = MODEL_COLUMNS.find((item) => item.id === sort?.column) || MODEL_COLUMNS[0];
  const direction = sort?.direction === "asc" ? 1 : -1;
  return [...(rows || [])].sort((left, right) => {
    if (column.kind === "text") {
      return String(left.model ?? "").localeCompare(String(right.model ?? ""), "zh-CN") * direction;
    }
    const delta = modelMetricValue(left, column.id) - modelMetricValue(right, column.id);
    if (delta !== 0) return delta * direction;
    return String(left.model ?? "").localeCompare(String(right.model ?? ""), "zh-CN");
  });
}

export function nextModelSort(sort, columnId) {
  if (sort.column === columnId) {
    return { column: columnId, direction: sort.direction === "desc" ? "asc" : "desc" };
  }
  const column = MODEL_COLUMNS.find((item) => item.id === columnId) || MODEL_COLUMNS[0];
  return { column: columnId, direction: column.kind === "text" ? "asc" : "desc" };
}

export function modelTotals(rows) {
  const retained = (rows || []).filter((row) => hasPositiveTokens(row));
  const sum = {
    calls: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    totalTokens: 0,
    totalTokensWithCache: 0,
    errors: 0,
    cost: 0,
    costShare: 0,
  };
  for (const row of retained) {
    for (const key of Object.keys(sum)) {
      const value = row?.[key];
      sum[key] += Number.isFinite(value) ? value : 0;
    }
  }
  const denominator = sum.input + sum.cacheRead + sum.cacheWrite5m + sum.cacheWrite1h;
  return {
    ...sum,
    hitRate: denominator > 0 ? sum.cacheRead / denominator : 0,
    avgCostPerCall: sum.calls > 0 ? sum.cost / sum.calls : 0,
    models: retained.length,
  };
}

export function modelMetricText(metricId, value, currency) {
  const id = modelMetricId(metricId);
  if (id === "cost") return formatCost(value, currency);
  if (id === "calls") return `${formatNumber(value)} 次`;
  if (id === "avgCostPerCall") return formatCostPerCall(value, currency);
  if (id === "costShare" || id === "hitRate") return formatPercent(value);
  return formatTokens(value);
}

export function diagnosticsForKey(key, cells) {
  const active = (cells || []).filter((cell) => cell.calls > 0);
  const tokens = active.map((cell) => cell.totalTokens);
  const peak = tokens.length ? Math.max(...tokens) : 0;
  const average = tokens.length ? tokens.reduce((sum, value) => sum + value, 0) / tokens.length : 0;
  const spike = average > 0 ? peak / average : 0;
  const hitDenominator = metricValue(key, "input") + metricValue(key, "cacheRead") + metricValue(key, "cacheWrite5m") + metricValue(key, "cacheWrite1h");
  const hitRate = hitDenominator > 0 ? metricValue(key, "cacheRead") / hitDenominator : 0;
  return [
    {
      id: "low_cache_hit",
      label: "缓存命中率偏低",
      triggered: hitDenominator > 0 && hitRate < 0.93,
      detail: `加权缓存命中率 ${formatPercent(hitRate)}，阈值 93%。`,
    },
    {
      id: "high_context",
      label: "上下文过长",
      triggered: metricValue(key, "calls") > 0 && metricValue(key, "contextAvg") > 250000,
      detail: `平均上下文 ${numberFormat.format(Math.round(metricValue(key, "contextAvg")))} Token，阈值 25 万。`,
    },
    {
      id: "high_error_rate",
      label: "错误率偏高",
      triggered: metricValue(key, "calls") > 0 && metricValue(key, "errorRate") > 0.02,
      detail: `非 2xx 占比 ${formatPercent(metricValue(key, "errorRate"))}，阈值 2%。`,
    },
    {
      id: "daily_spike",
      label: "单日用量尖峰",
      triggered: active.length >= 3 && spike > 2.2,
      detail: `峰值日 ${numberFormat.format(peak)} Token，活跃日均 ${numberFormat.format(Math.round(average))}，倍数 ${spike.toFixed(2)}。`,
    },
  ];
}

export function metaRange(data, preset) {
  const days = data?.days || [];
  if (preset === "all" && days.length) {
    return { from: days[0].date, to: days[days.length - 1].date };
  }
  return { from: data?.range?.from || "", to: data?.range?.to || "" };
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => {
    if (character === "&") return "&amp;";
    if (character === "<") return "&lt;";
    if (character === ">") return "&gt;";
    if (character === '"') return "&quot;";
    return "&#39;";
  });
}

export function formatNumber(value) {
  return numberFormat.format(Math.round(Number.isFinite(value) ? value : 0));
}

export function formatTokens(value) {
  const number = Number.isFinite(value) ? value : 0;
  const absolute = Math.abs(number);
  if (absolute >= 1e8) return `${(number / 1e8).toFixed(2)} 亿`;
  if (absolute >= 1e4) return `${(number / 1e4).toFixed(2)} 万`;
  return formatNumber(number);
}

export function formatCost(value, currency) {
  const symbol = currency === "usd" ? "$" : "¥";
  const number = Number.isFinite(value) ? value : 0;
  return `${symbol}${number.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatCostPerCall(value, currency) {
  const symbol = currency === "usd" ? "$" : "¥";
  const number = Number.isFinite(value) ? value : 0;
  return `${symbol}${number.toFixed(4)}`;
}

export function formatPercent(value) {
  const number = Number.isFinite(value) ? value : 0;
  return `${(number * 100).toFixed(1)}%`;
}

export function apiPath(path, base) {
  const prefix = base ? (base.endsWith("/") ? base : `${base}/`) : "./";
  return `${prefix}${path}`;
}
