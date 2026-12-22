import { test, expect } from "bun:test";
import {
  COLUMNS,
  MODEL_COLUMNS,
  MODEL_METRICS,
  apiPath,
  computePreset,
  diagnosticsForKey,
  escapeHtml,
  filterRows,
  formatCost,
  formatCostPerCall,
  formatPercent,
  formatTokens,
  heatColumns,
  heatRows,
  isoWeekKey,
  metaRange,
  metricValue,
  modelMetricId,
  modelMetricText,
  modelMetricValue,
  modelRows,
  modelTotals,
  nextModelSort,
  nextSort,
  sortModelRows,
  sortRows,
  totals,
} from "../ui/state.mjs";

test("five presets resolve inclusive date ranges", () => {
  const now = Date.UTC(2026, 11, 11, 9, 30);
  expect(computePreset("today", { now, timeZone: "UTC" })).toEqual({ from: "2026-12-11", to: "2026-12-11" });
  expect(computePreset("7d", { now, timeZone: "UTC" })).toEqual({ from: "2026-12-05", to: "2026-12-11" });
  expect(computePreset("30d", { now, timeZone: "UTC" })).toEqual({ from: "2026-11-12", to: "2026-12-11" });
  expect(computePreset("month", { now, timeZone: "UTC" })).toEqual({ from: "2026-12-01", to: "2026-12-11" });
  expect(computePreset("all", { now, timeZone: "UTC" })).toEqual({ from: "", to: "" });
});

test("presets follow the requested IANA time zone at a day boundary", () => {
  const now = Date.UTC(2026, 0, 1, 2, 0);
  expect(computePreset("today", { now, timeZone: "Asia/Shanghai" })).toEqual({ from: "2026-01-01", to: "2026-01-01" });
  expect(computePreset("today", { now, timeZone: "America/Los_Angeles" })).toEqual({ from: "2025-12-31", to: "2025-12-31" });
});

test("heat columns stay daily at 31 days and switch to natural weeks above 31", () => {
  const days = ["2025-01-01", "2025-01-05", "2025-01-20"];
  const daily = heatColumns(days, { from: "2025-01-01", to: "2025-01-31" });
  expect(daily).toHaveLength(3);
  expect(daily.every((column) => column.kind === "day")).toBe(true);
  expect(daily.map((column) => column.key)).toEqual(days);

  const weekly = heatColumns(days, { from: "2025-01-01", to: "2025-02-28" });
  expect(weekly.every((column) => column.kind === "week")).toBe(true);
  expect(weekly.map((column) => column.key)).toEqual(["2025-W01", "2025-W04"]);
  expect(weekly[1]).toMatchObject({ start: "2025-01-20", end: "2025-01-20", label: "2025-W04" });
});

test("ISO week keys cross month and year boundaries", () => {
  expect(isoWeekKey("2025-12-29")).toBe("2026-W01");
  expect(isoWeekKey("2025-01-01")).toBe("2025-W01");
  expect(isoWeekKey("2026-02-02")).toBe("2026-W06");
});

test("weekly heat rows aggregate every cell into its natural week", () => {
  const columns = heatColumns(["2025-01-01", "2025-01-03", "2025-02-10"], {
    from: "2025-01-01",
    to: "2025-02-28",
  });
  const rows = heatRows(
    [
      {
        key: "k1",
        keyName: "Alpha",
        cells: [
          { date: "2025-01-01", calls: 1, totalTokens: 100, cost: 1 },
          { date: "2025-01-03", calls: 2, totalTokens: 200, cost: 2 },
          { date: "2025-02-10", calls: 3, totalTokens: 300, cost: 3 },
        ],
      },
      { key: "k2", keyName: "Beta", cells: [{ date: "2025-02-10", calls: 1, totalTokens: 50, cost: 0.5 }] },
    ],
    columns,
    null,
  );
  expect(rows[0].name).toBe("Alpha");
  expect(rows[0].cells[0]).toEqual({ calls: 3, totalTokens: 300, cost: 3 });
  expect(rows[0].cells[1]).toEqual({ calls: 3, totalTokens: 300, cost: 3 });
  expect(rows[1].cells[1]).toEqual({ calls: 1, totalTokens: 50, cost: 0.5 });
});

test("eleven columns sort ascending and descending with a stable key tie-break", () => {
  expect(COLUMNS).toHaveLength(11);
  const rows = [
    { key: "a", keyName: "Alpha", calls: 3, input: 30, output: 2, cacheRead: 9, cacheWrite5m: 1, cacheWrite1h: 1, totalTokens: 42, hitRate: 0.2, cost: 1.5, errors: 0 },
    { key: "b", keyName: "Beta", calls: 2, input: 20, output: 4, cacheRead: 6, cacheWrite5m: 0, cacheWrite1h: 0, totalTokens: 30, hitRate: 0.1, cost: 3.5, errors: 1 },
    { key: "c", keyName: "Gamma", calls: 5, input: 10, output: 1, cacheRead: 3, cacheWrite5m: 2, cacheWrite1h: 0, totalTokens: 16, hitRate: 0.05, cost: 0.5, errors: 0 },
  ];
  const costDesc = sortRows(rows, { column: "cost", direction: "desc" });
  expect(costDesc.map((row) => row.key)).toEqual(["b", "a", "c"]);
  const costAsc = sortRows(rows, nextSort({ column: "cost", direction: "desc" }, "cost"));
  expect(costAsc.map((row) => row.key)).toEqual(["c", "a", "b"]);
  const nameAsc = sortRows(rows, { column: "keyName", direction: "asc" });
  expect(nameAsc.map((row) => row.keyName)).toEqual(["Alpha", "Beta", "Gamma"]);
  for (const column of COLUMNS) {
    expect(sortRows(rows, { column: column.id, direction: "desc" })).toHaveLength(3);
  }
});

test("selection filters only the selected key and clears back to all", () => {
  const rows = [
    { key: "a", keyName: "Alpha" },
    { key: "b", keyName: "Beta" },
    { key: "a", keyName: "Alpha duplicate" },
  ];
  expect(filterRows(rows, "a")).toHaveLength(2);
  expect(filterRows(rows, "b").map((row) => row.keyName)).toEqual(["Beta"]);
  expect(filterRows(rows, null)).toHaveLength(3);
});

test("key diagnostics trigger on low hit rate, high context, errors and daily spikes", () => {
  const key = {
    input: 1000,
    cacheRead: 4000,
    cacheWrite5m: 1000,
    cacheWrite1h: 0,
    calls: 10,
    errorRate: 0.05,
    contextAvg: 300000,
  };
  const items = diagnosticsForKey(key, [
    { date: "2025-01-01", calls: 1, totalTokens: 100 },
    { date: "2025-01-02", calls: 1, totalTokens: 100 },
    { date: "2025-01-03", calls: 1, totalTokens: 100 },
    { date: "2025-01-04", calls: 1, totalTokens: 900 },
  ]);
  const byId = Object.fromEntries(items.map((item) => [item.id, item]));
  expect(byId.low_cache_hit.triggered).toBe(true);
  expect(byId.high_context.triggered).toBe(true);
  expect(byId.high_error_rate.triggered).toBe(true);
  expect(byId.daily_spike.triggered).toBe(true);
  expect(diagnosticsForKey({ ...key, errorRate: 0 }, []).find((item) => item.id === "daily_spike").triggered).toBe(false);
});

test("key names are escaped for HTML and attribute contexts", () => {
  const raw = `<img src=x onerror="window.__xss=1">&'`;
  const escaped = escapeHtml(raw);
  expect(escaped).toBe("&lt;img src=x onerror=&quot;window.__xss=1&quot;&gt;&amp;&#39;");
  expect(escaped.includes("<")).toBe(false);
  expect(escaped.includes('"')).toBe(false);
});

test("totals and formatting handle zero, thousands and token units", () => {
  const sums = totals([
    { calls: 2, input: 100, output: 20, cacheRead: 60, cacheWrite5m: 10, cacheWrite1h: 5, totalTokens: 120, totalTokensWithCache: 195, errors: 1, cost: 1.25 },
    { calls: 3, input: 50, output: 5, cacheRead: 30, cacheWrite5m: 0, cacheWrite1h: 0, totalTokens: 55, totalTokensWithCache: 85, errors: 0, cost: 0.75 },
  ]);
  expect(sums.calls).toBe(5);
  expect(sums.totalTokens).toBe(175);
  expect(sums.totalTokensWithCache).toBe(280);
  expect(sums.cost).toBe(2);
  expect(sums.hitRate).toBeCloseTo(90 / 255, 10);
  expect(formatTokens(150000000)).toBe("1.50 亿");
  expect(formatTokens(23000)).toBe("2.30 万");
  expect(formatTokens(999)).toBe("999");
  expect(formatCost(2.5, "usd")).toBe("$2.50");
  expect(formatPercent(0.9378)).toBe("93.8%");
  expect(metricValue({ hitRate: 0.5 }, "hitRate")).toBe(0.5);
  expect(metricValue({}, "missing")).toBe(0);
});

test("six model metrics read every dimension and fall back to cost", () => {
  expect(MODEL_METRICS.map((metric) => metric.id)).toEqual([
    "cost",
    "totalTokens",
    "calls",
    "avgCostPerCall",
    "costShare",
    "hitRate",
  ]);
  const row = { model: "m", cost: 12, totalTokens: 100, calls: 3, avgCostPerCall: 4, costShare: 0.5, hitRate: 0.25 };
  expect(modelMetricValue(row, "cost")).toBe(12);
  expect(modelMetricValue(row, "totalTokens")).toBe(100);
  expect(modelMetricValue(row, "calls")).toBe(3);
  expect(modelMetricValue(row, "avgCostPerCall")).toBe(4);
  expect(modelMetricValue(row, "costShare")).toBe(0.5);
  expect(modelMetricValue(row, "hitRate")).toBe(0.25);
  expect(modelMetricId("bogus")).toBe("cost");
  expect(modelMetricValue(row, "bogus")).toBe(12);
  expect(modelMetricValue({}, "avgCostPerCall")).toBe(0);
  expect(modelMetricValue({ hitRate: Number.NaN }, "hitRate")).toBe(0);
});

test("thirteen model columns sort both directions with a model tie-break", () => {
  expect(MODEL_COLUMNS).toHaveLength(13);
  expect(MODEL_COLUMNS.map((column) => column.id)).toEqual([
    "model",
    "calls",
    "cost",
    "costShare",
    "avgCostPerCall",
    "totalTokens",
    "hitRate",
    "input",
    "output",
    "cacheRead",
    "cacheWrite5m",
    "cacheWrite1h",
    "errors",
  ]);
  const rows = [
    { model: "alpha", calls: 2, cost: 4, costShare: 0.4, avgCostPerCall: 2, totalTokens: 20, hitRate: 0.2, input: 5, output: 4, cacheRead: 6, cacheWrite5m: 3, cacheWrite1h: 2, errors: 0 },
    { model: "beta", calls: 4, cost: 4, costShare: 0.4, avgCostPerCall: 1, totalTokens: 40, hitRate: 0.1, input: 10, output: 8, cacheRead: 12, cacheWrite5m: 6, cacheWrite1h: 4, errors: 1 },
    { model: "gamma", calls: 1, cost: 2, costShare: 0.2, avgCostPerCall: 2, totalTokens: 10, hitRate: 0.05, input: 2, output: 2, cacheRead: 3, cacheWrite5m: 2, cacheWrite1h: 1, errors: 0 },
  ];
  expect(sortModelRows(rows, { column: "cost", direction: "desc" }).map((row) => row.model)).toEqual(["alpha", "beta", "gamma"]);
  expect(sortModelRows(rows, { column: "cost", direction: "asc" }).map((row) => row.model)).toEqual(["gamma", "alpha", "beta"]);
  expect(sortModelRows(rows, { column: "model", direction: "asc" }).map((row) => row.model)).toEqual(["alpha", "beta", "gamma"]);
  expect(sortModelRows(rows, { column: "model", direction: "desc" }).map((row) => row.model)).toEqual(["gamma", "beta", "alpha"]);
  expect(nextModelSort({ column: "cost", direction: "desc" }, "model")).toEqual({ column: "model", direction: "asc" });
  expect(nextModelSort({ column: "model", direction: "asc" }, "model")).toEqual({ column: "model", direction: "desc" });
  expect(nextModelSort({ column: "model", direction: "asc" }, "calls")).toEqual({ column: "calls", direction: "desc" });
  expect(nextModelSort({ column: "calls", direction: "desc" }, "cost")).toEqual({ column: "cost", direction: "desc" });
  for (const column of MODEL_COLUMNS) {
    expect(sortModelRows(rows, { column: column.id, direction: "desc" })).toHaveLength(3);
    expect(sortModelRows(rows, { column: column.id, direction: "asc" })).toHaveLength(3);
  }
});

test("model totals compute weighted hit rate and average cost per call", () => {
  const sums = modelTotals([
    { calls: 2, input: 100, output: 10, cacheRead: 60, cacheWrite5m: 20, cacheWrite1h: 5, totalTokens: 110, totalTokensWithCache: 195, errors: 1, cost: 3, costShare: 0.6 },
    { calls: 1, input: 50, output: 5, cacheRead: 30, cacheWrite5m: 0, cacheWrite1h: 0, totalTokens: 55, totalTokensWithCache: 85, errors: 0, cost: 2, costShare: 0.4 },
  ]);
  expect(sums.calls).toBe(3);
  expect(sums.cost).toBe(5);
  expect(sums.totalTokens).toBe(165);
  expect(sums.totalTokensWithCache).toBe(280);
  expect(sums.costShare).toBeCloseTo(1, 10);
  expect(sums.hitRate).toBeCloseTo(90 / 265, 10);
  expect(sums.avgCostPerCall).toBeCloseTo(5 / 3, 10);
  expect(sums.models).toBe(2);
  expect(modelTotals([]).hitRate).toBe(0);
  expect(modelTotals([]).avgCostPerCall).toBe(0);
  expect(modelTotals([]).models).toBe(0);
});

test("per-call cost formats to four decimals in both currencies", () => {
  expect(formatCostPerCall(0.0123456, "cny")).toBe("¥0.0123");
  expect(formatCostPerCall(0.0123456, "usd")).toBe("$0.0123");
  expect(formatCostPerCall(0, "cny")).toBe("¥0.0000");
  expect(formatCostPerCall(Number.NaN, "usd")).toBe("$0.0000");
  expect(modelMetricText("avgCostPerCall", 0.5, "usd")).toBe("$0.5000");
  expect(modelMetricText("costShare", 0.3333, "cny")).toBe("33.3%");
  expect(modelMetricText("hitRate", 0.9378, "cny")).toBe("93.8%");
  expect(modelMetricText("calls", 12, "cny")).toBe("12 次");
  expect(modelMetricText("totalTokens", 23000, "cny")).toBe("2.30 万");
  expect(modelMetricText("bogus", 2.5, "usd")).toBe("$2.50");
});

test("model rows switch between the global list and the selected key list", () => {
  const data = {
    models: [{ model: "a", totalTokens: 10 }, { model: "b", totalTokens: 20 }],
    keyModels: { k1: [{ model: "b", totalTokens: 20 }] },
  };
  expect(modelRows(data, null).map((row) => row.model)).toEqual(["a", "b"]);
  expect(modelRows(data, "k1").map((row) => row.model)).toEqual(["b"]);
  expect(modelRows(data, "missing")).toEqual([]);
  expect(modelRows({}, null)).toEqual([]);
  expect(modelRows({ keyModels: {} }, "k1")).toEqual([]);
});

test("model rows keep only finite positive totalTokens and drop every invalid class", () => {
  const data = {
    models: [
      { model: "paid", totalTokens: 1200, cost: 0.5 },
      { model: "free", totalTokens: 800, cost: 0 },
      { model: "zero", calls: 3, errors: 3, totalTokens: 0, cost: 0 },
      { model: "negative", totalTokens: -5 },
      { model: "nan", totalTokens: Number.NaN },
      { model: "infinity", totalTokens: Number.POSITIVE_INFINITY },
      { model: "negative-infinity", totalTokens: Number.NEGATIVE_INFINITY },
      { model: "null", totalTokens: null },
      { model: "undefined", totalTokens: undefined },
      { model: "missing" },
      { model: "string", totalTokens: "100" },
      null,
    ],
    keyModels: {
      k1: [
        { model: "free", totalTokens: 800, cost: 0 },
        { model: "zero", calls: 3, errors: 3, totalTokens: 0, cost: 0 },
      ],
    },
  };
  expect(modelRows(data, null).map((row) => row.model)).toEqual(["paid", "free"]);
  expect(modelRows(data, undefined).map((row) => row.model)).toEqual(["paid", "free"]);
  expect(modelRows(data, "k1").map((row) => row.model)).toEqual(["free"]);
  expect(modelRows(data, "missing")).toEqual([]);
  expect(modelRows(null, null)).toEqual([]);
  expect(modelRows(undefined, "k1")).toEqual([]);
  expect(modelRows(null, "k1")).toEqual([]);
  expect(modelRows({ models: [] }, null)).toEqual([]);
  expect(modelRows({}, null)).toEqual([]);
  expect(modelRows({ keyModels: {} }, "k1")).toEqual([]);
});

test("model totals only aggregate retained positive-token rows", () => {
  const rows = [
    { model: "paid", calls: 2, input: 100, output: 10, cacheRead: 60, cacheWrite5m: 20, cacheWrite1h: 5, totalTokens: 195, errors: 1, cost: 3, costShare: 0.6 },
    { model: "free", calls: 1, input: 50, output: 5, cacheRead: 30, cacheWrite5m: 0, cacheWrite1h: 0, totalTokens: 85, errors: 0, cost: 0, costShare: 0.4 },
    { model: "zero", calls: 3, errors: 3, totalTokens: 0, cost: 0, costShare: 0 },
    { model: "invalid", calls: 2, errors: 2, totalTokens: Number.NaN, cost: 5, costShare: 0 },
  ];
  const filtered = modelTotals(rows.filter((row) => Number.isFinite(row.totalTokens) && row.totalTokens > 0));
  expect(filtered.calls).toBe(3);
  expect(filtered.errors).toBe(1);
  expect(filtered.totalTokens).toBe(280);
  expect(filtered.cost).toBe(3);
  expect(filtered.models).toBe(2);
  expect(filtered.hitRate).toBeCloseTo(90 / 265, 10);
  expect(filtered.avgCostPerCall).toBeCloseTo(1, 10);
  const direct = modelTotals(rows);
  expect(direct.calls).toBe(3);
  expect(direct.errors).toBe(1);
  expect(direct.totalTokens).toBe(280);
  expect(direct.cost).toBe(3);
  expect(direct.models).toBe(2);
  expect(modelTotals([]).models).toBe(0);
});

test("meta range uses actual data span for the all preset", () => {
  const data = {
    range: { from: "1970-01-01", to: "2026-12-11" },
    days: [{ date: "2026-12-01" }, { date: "2026-12-11" }],
  };
  expect(metaRange(data, "all")).toEqual({ from: "2026-12-01", to: "2026-12-11" });
  expect(metaRange(data, "7d")).toEqual({ from: "1970-01-01", to: "2026-12-11" });
});

test("api paths use the service base and fall back to the current page", () => {
  expect(apiPath("api/usage", "https://example.test/_magpie/service/")).toBe("https://example.test/_magpie/service/api/usage");
  expect(apiPath("api/usage", "")).toBe("./api/usage");
  expect(apiPath("api/usage", "sub/")).toBe("sub/api/usage");
});
