import {
  COLUMNS,
  METRICS,
  MODEL_COLUMNS,
  MODEL_METRICS,
  apiPath,
  computePreset,
  diagnosticsForKey,
  filterRows,
  formatCost,
  formatCostPerCall,
  formatNumber,
  formatPercent,
  formatTokens,
  heatColumns,
  heatRows,
  metaRange,
  metricValue,
  modelMetricText,
  modelMetricValue,
  modelRows,
  modelTotals,
  nextModelSort,
  nextSort,
  sortModelRows,
  sortRows,
  totals,
} from "./state.mjs";

const TOKEN = document.querySelector('meta[name="magpie-key-usage-token"]')?.content || "";
const META_THEME = document.querySelector('meta[name="magpie-key-usage-theme"]')?.content || "light";
const META_LANG = document.querySelector('meta[name="magpie-key-usage-lang"]')?.content || "zh";

const state = {
  preset: "all",
  from: "",
  to: "",
  currency: "cny",
  usdCny: 0,
  effectiveUsdCny: 0,
  usdCnySource: "",
  includeAnonymous: true,
  metric: "totalTokens",
  sort: { column: "totalTokens", direction: "desc" },
  modelMetric: "cost",
  modelSort: { column: "cost", direction: "desc" },
  selectedKey: null,
  selectedName: "",
  data: null,
  initialized: false,
  loading: false,
};

let requestSeq = 0;
let controller = null;
let toastTimer = null;

const byId = (id) => document.getElementById(id);
const qsa = (selector) => Array.from(document.querySelectorAll(selector));

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function clear(element) {
  while (element.firstChild) element.removeChild(element.firstChild);
}

function setTip(element, text) {
  if (text) element.dataset.tip = text;
}

function applyTheme(theme) {
  const root = document.documentElement;
  const dark = theme?.dark ?? META_THEME === "dark";
  root.dataset.theme = dark ? "dark" : "light";
  root.style.colorScheme = dark ? "dark" : "light only";
  root.toggleAttribute("data-magpie-wall", !!theme?.wall);
  if (theme?.tokens) {
    for (const [name, value] of Object.entries(theme.tokens)) {
      if (typeof value === "string") root.style.setProperty(`--magpie-${name}`, value);
    }
  }
}

function followLanguage(value) {
  const zh = String(value || META_LANG).toLowerCase().startsWith("zh");
  document.documentElement.lang = zh ? "zh-CN" : "en";
  document.title = zh ? "Key 用量分析" : "Key Usage";
}

function setBusy(busy) {
  state.loading = busy;
  for (const element of qsa(".controls button, .controls input, #rank-metrics button, #model-rank-metrics button")) {
    element.disabled = busy;
  }
  document.body.setAttribute("aria-busy", busy ? "true" : "false");
}

function showToast(message) {
  const toast = byId("toast");
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 4200);
}

async function request(path, options = {}) {
  const headers = { "X-Magpie-Plugin-Token": TOKEN, ...(options.headers || {}) };
  if (options.body) headers["Content-Type"] = "application/json";
  const response = await fetch(apiPath(path, ""), {
    method: options.method || "GET",
    headers,
    body: options.body,
    signal: options.signal,
    cache: "no-store",
  });
  if (!response.ok) {
    let message = "";
    try {
      message = (await response.json()).error || "";
    } catch {
      message = "";
    }
    const error = new Error(message || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response;
}

function effectiveOptions(options) {
  if (!options) return;
  if (Number.isFinite(options.usdCny) && options.usdCny >= 0) state.usdCny = options.usdCny;
  if (Number.isFinite(options.effectiveUsdCny) && options.effectiveUsdCny > 0) {
    state.effectiveUsdCny = options.effectiveUsdCny;
  }
  if (typeof options.usdCnySource === "string" && options.usdCnySource) {
    state.usdCnySource = options.usdCnySource;
  }
  if (options.includeAnonymous === true || options.includeAnonymous === false) {
    state.includeAnonymous = options.includeAnonymous;
  }
  if (options.currency === "cny" || options.currency === "usd") state.currency = options.currency;
  syncCurrencyUi();
  syncAnonymousUi();
  syncFxHint();
}

function syncAnonymousUi() {
  for (const button of qsa("#anon-switch button")) {
    const selected = button.dataset.anon === (state.includeAnonymous ? "show" : "hide");
    button.setAttribute("aria-pressed", selected ? "true" : "false");
  }
  const select = byId("opt-anon");
  if (select) select.value = state.includeAnonymous ? "show" : "hide";
}

function fxSourceLabel(source) {
  if (source === "option") return "手动配置";
  if (source === "magpie-fxrate") return "跟随 Magpie 实时汇率";
  if (source === "fallback") return "默认兜底汇率";
  return "跟随 Magpie 实时汇率";
}

function syncFxHint() {
  const hint = byId("opt-fx-hint");
  if (!hint) return;
  if (Number.isFinite(state.effectiveUsdCny) && state.effectiveUsdCny > 0) {
    hint.textContent = `当前生效汇率 ${state.effectiveUsdCny}（${fxSourceLabel(state.usdCnySource)}）`;
  } else {
    hint.textContent = "";
  }
}

function syncCurrencyUi() {
  for (const button of qsa("#currency-switch button")) {
    button.setAttribute("aria-pressed", button.dataset.currency === state.currency ? "true" : "false");
  }
}

function syncPresetUi() {
  for (const button of qsa("#range-presets button")) {
    button.setAttribute("aria-pressed", button.dataset.preset === state.preset ? "true" : "false");
  }
  byId("date-from").value = state.from;
  byId("date-to").value = state.to;
}

function queryString() {
  const params = new URLSearchParams();
  if (state.from) params.set("from", state.from);
  if (state.to) params.set("to", state.to);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (zone) params.set("tz", zone);
  if (state.initialized) {
    params.set("currency", state.currency);
    params.set("usdCny", String(state.usdCny));
    params.set("includeAnonymous", state.includeAnonymous ? "1" : "0");
  }
  return params.toString();
}

async function refresh({ silent = false } = {}) {
  const seq = ++requestSeq;
  if (controller) controller.abort();
  controller = new AbortController();
  setBusy(true);
  if (!silent) renderLoading();
  try {
    const response = await request(`api/usage?${queryString()}`, { signal: controller.signal });
    const data = await response.json();
    if (seq !== requestSeq) return;
    state.data = data;
    effectiveOptions(data.options);
    state.initialized = true;
    if (state.selectedKey && !data.keys.some((item) => item.key === state.selectedKey)) {
      state.selectedKey = null;
      state.selectedName = "";
    }
    setBusy(false);
    if (!data.keys || data.keys.length === 0) renderEmpty();
    else renderReady();
  } catch (error) {
    if (error?.name === "AbortError" || seq !== requestSeq) return;
    setBusy(false);
    renderError(error.status || 0, error.message);
  }
}

function renderLoading() {
  document.body.dataset.state = "loading";
  byId("state-panel").hidden = true;
  byId("kpi-grid").hidden = false;
  for (const section of qsa(".section")) section.hidden = false;
  const kpis = byId("kpi-grid");
  clear(kpis);
  for (const label of ["活跃 Key 数", "区间总 Token", "估算总花费", "加权命中率"]) {
    const card = node("div", "kpi skeleton");
    card.append(node("div", "kpi-label", label), node("div", "kpi-value", "—"), node("div", "kpi-sub", "正在加载区间用量数据…"));
    kpis.append(card);
  }
  const bars = byId("rank-bars");
  clear(bars);
  bars.append(node("div", "placeholder", "正在加载区间用量数据…"));
  const body = byId("detail-body");
  clear(body);
  const row = node("tr");
  const cell = node("td", "placeholder", "正在加载区间用量数据…");
  cell.colSpan = 11;
  row.append(cell);
  body.append(row);
  clear(byId("detail-foot"));
  const modelBars = byId("model-rank-bars");
  clear(modelBars);
  modelBars.append(node("div", "placeholder", "正在加载区间用量数据…"));
  const modelBody = byId("model-detail-body");
  clear(modelBody);
  const modelRow = node("tr");
  const modelCell = node("td", "placeholder", "正在加载区间用量数据…");
  modelCell.colSpan = 13;
  modelRow.append(modelCell);
  modelBody.append(modelRow);
  clear(byId("model-detail-foot"));
  const heat = byId("heat-table");
  clear(heat);
  const heatRow = node("tr");
  const heatCell = node("td", "placeholder", "正在加载区间用量数据…");
  heatCell.colSpan = 2;
  heatRow.append(heatCell);
  heat.append(heatRow);
  const diagnostics = byId("diag-list");
  clear(diagnostics);
  diagnostics.append(node("div", "placeholder", "正在加载区间用量数据…"));
  byId("meta-line").textContent = "正在读取区间元信息…";
  clear(byId("active-chips"));
  byId("index-status").textContent = "本地增量索引：读取中…";
}

function renderMeta(data) {
  const meta = byId("meta-line");
  clear(meta);
  const range = metaRange(data, state.preset);
  const span = node("span");
  span.append("统计区间 ", node("b", "", `${range.from || "—"} 至 ${range.to || "—"}`));
  const activeDays = node("span");
  activeDays.append("活跃 ", node("b", "", `${data.kpis.activeDays || 0} 天`));
  const source = node("span");
  source.append("数据源 ", node("b", "", data.source?.path || "usage.jsonl"));
  const index = node("span");
  const fileSize = Number(data.source?.meta?.fileSize || 0);
  const byteOffset = Number(data.source?.meta?.byteOffset || 0);
  const archives = data.source?.archives || {};
  const archiveFiles = Number(archives.files || 0);
  const archiveBytes = Number(archives.bytes || 0);
  index.append(
    "索引 ",
    node(
      "b",
      "",
      `已解析 ${formatNumber(byteOffset)} / ${formatNumber(fileSize)} 字节 · 归档 ${formatNumber(archiveFiles)} 个（${formatNumber(archiveBytes)} 字节） · ${data.source?.rebuilt ? "全量重建" : "增量读取"}`,
    ),
  );
  meta.append(span, activeDays, source, index);
}

function renderSubbar(data) {
  const chips = byId("active-chips");
  clear(chips);
  if (state.selectedKey) {
    const chip = node("span", "chip");
    chip.append("已筛选 Key：", node("b", "chip-name", state.selectedName));
    const remove = node("button", "chip-remove", "×");
    remove.type = "button";
    remove.setAttribute("aria-label", `清除 ${state.selectedName} 筛选`);
    remove.addEventListener("click", () => {
      state.selectedKey = null;
      state.selectedName = "";
      renderReady();
    });
    chip.append(remove);
    chips.append(chip);
  } else {
    const summary = node("span");
    summary.append("区间内全部 ", node("b", "", `${data.keys.length} 个活跃 Key`));
    chips.append(summary);
  }
  const status = byId("index-status");
  const skipped = Number(data.source?.skipped || 0) + Number(data.source?.archives?.skipped || 0);
  const archiveFiles = Number(data.source?.archives?.files || 0);
  const archiveRecords = Number(data.source?.archives?.records || 0);
  const fileSize = Number(data.source?.meta?.fileSize || 0);
  const byteOffset = Number(data.source?.meta?.byteOffset || 0);
  status.textContent = `本地增量索引：已解析 ${formatNumber(byteOffset)} / ${formatNumber(fileSize)} 字节 · 归档 ${formatNumber(archiveFiles)} 个（${formatNumber(archiveRecords)} 条） · 本次读取 ${formatNumber(data.source?.records || 0)} 条${skipped ? ` · 跳过 ${skipped} 行` : ""}`;
}

function kpiCard(label, value, unit, sub) {
  const card = node("div", "kpi");
  const valueLine = node("div", "kpi-value");
  valueLine.append(value);
  if (unit) valueLine.append(node("small", "", unit));
  card.append(node("div", "kpi-label", label), valueLine, node("div", "kpi-sub", sub));
  return card;
}

function renderKpis(data) {
  const kpis = byId("kpi-grid");
  clear(kpis);
  const k = data.kpis;
  const tokenParts = formatTokens(k.totalTokens).split(" ");
  const costText = formatCost(k.cost, state.currency).replace(/^[¥$]/, "");
  kpis.append(
    kpiCard("活跃 Key 数", formatNumber(k.activeKeys), "个", `覆盖 ${k.activeDays || 0} 个有记录日期`),
    kpiCard(
      "区间总 Token",
      tokenParts[0],
      tokenParts[1] || "",
      `输入 ${formatTokens(k.input)} · 输出 ${formatTokens(k.output)} · 含缓存总计 ${formatTokens(k.totalTokensWithCache)}`,
    ),
    kpiCard(`估算总花费（${state.currency === "usd" ? "USD" : "CNY"}）`, costText, state.currency === "usd" ? "USD" : "元", k.unpricedCalls ? `未定价调用 ${formatNumber(k.unpricedCalls)} 次` : "按 Magpie 目录价估算"),
    kpiCard("加权命中率", formatPercent(k.hitRate), "", `调用 ${formatNumber(k.calls)} 次 · 错误 ${formatNumber(k.errors)} 次`),
  );
  byId("scope-tag").textContent = state.currency === "usd" ? "USD 口径" : "CNY 口径";
}

function metricText(metric, value) {
  if (metric === "cost") return formatCost(value, state.currency);
  if (metric === "calls") return `${formatNumber(value)} 次`;
  if (metric === "hitRate") return formatPercent(value);
  return formatTokens(value);
}

function renderRanking(data) {
  for (const button of qsa("#rank-metrics button")) {
    button.setAttribute("aria-pressed", button.dataset.metric === state.metric ? "true" : "false");
  }
  const bars = byId("rank-bars");
  clear(bars);
  const rows = [...data.keys].sort((left, right) => metricValue(right, state.metric) - metricValue(left, state.metric));
  if (!rows.length) {
    bars.append(node("div", "placeholder", "暂无排行数据"));
    return;
  }
  const max = rows.reduce((peak, row) => Math.max(peak, metricValue(row, state.metric)), 0);
  const sum = rows.reduce((total, row) => total + metricValue(row, state.metric), 0);
  rows.forEach((row, index) => {
    const value = metricValue(row, state.metric);
    const selected = state.selectedKey === row.key;
    const bar = node("div", `bar-row${selected ? " selected" : ""}`);
    bar.setAttribute("role", "button");
    bar.tabIndex = 0;
    bar.dataset.key = row.key;
    const name = node("div", "bar-name");
    name.append(node("span", `rank-badge${index < 3 ? " top" : ""}`, String(index + 1)), node("span", "bar-name-text", row.keyName));
    const track = node("div", "track");
    const width = state.metric === "hitRate" ? Math.max(2, Math.min(100, value * 100)) : max > 0 ? Math.max(2, (value / max) * 100) : 2;
    const fill = node("div", `fill${state.metric === "cost" ? " alt" : state.metric === "hitRate" ? " good" : ""}`);
    fill.style.width = `${width.toFixed(1)}%`;
    track.append(fill);
    const valueLine = node("div", "bar-value");
    valueLine.append(metricText(state.metric, value));
    if (sum > 0 && state.metric !== "hitRate") {
      valueLine.append(node("small", "", ` · ${((value / sum) * 100).toFixed(1)}%`));
    }
    bar.append(name, track, valueLine);
    setTip(bar, `${row.keyName} · ${METRICS.find((item) => item.id === state.metric)?.label || ""} ${metricText(state.metric, value)} · 命中率 ${formatPercent(row.hitRate)}`);
    const toggle = () => {
      if (state.selectedKey === row.key) {
        state.selectedKey = null;
        state.selectedName = "";
      } else {
        state.selectedKey = row.key;
        state.selectedName = row.keyName;
      }
      renderReady();
    };
    bar.addEventListener("click", toggle);
    bar.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggle();
      }
    });
    bars.append(bar);
  });
}

function costTooltip(row) {
  return [
    `输入 ${formatNumber(row.input)} Token`,
    `输出 ${formatNumber(row.output)} Token`,
    `缓存读 ${formatNumber(row.cacheRead)} Token`,
    `缓存写 5m ${formatNumber(row.cacheWrite5m)} Token`,
    `缓存写 1h ${formatNumber(row.cacheWrite1h)} Token`,
    `总 ${formatNumber(row.totalTokens)} Token`,
    `含缓存总计 ${formatNumber(row.totalTokensWithCache ?? row.totalTokens + row.cacheRead + row.cacheWrite)} Token`,
    `未定价调用 ${formatNumber(row.unpricedCalls)} 次`,
  ].join(" · ");
}

function renderTable(data) {
  const headers = qsa("#detail-table thead th");
  for (const header of headers) {
    const column = COLUMNS.find((item) => item.id === header.dataset.column);
    const active = state.sort.column === header.dataset.column;
    header.textContent = `${column?.label || header.dataset.column}${active ? (state.sort.direction === "desc" ? " ↓" : " ↑") : ""}`;
    header.classList.toggle("on", active);
    header.setAttribute("aria-sort", active ? (state.sort.direction === "desc" ? "descending" : "ascending") : "none");
  }
  const rows = sortRows(filterRows(data.keys, state.selectedKey), state.sort);
  const body = byId("detail-body");
  clear(body);
  if (!rows.length) {
    const row = node("tr");
    const cell = node("td", "placeholder", "所选筛选条件下暂无 Key 记录");
    cell.colSpan = 11;
    row.append(cell);
    body.append(row);
  }
  for (const item of rows) {
    const row = node("tr", state.selectedKey === item.key ? "selected" : "");
    row.dataset.key = item.key;
    const keyCell = node("td", "key-cell");
    const keyName = node("span", "key-name", item.keyName);
    setTip(keyName, item.keyName);
    keyCell.append(keyName);
    const tokenCell = node("td", "n strong", formatNumber(item.totalTokens));
    setTip(
      tokenCell,
      `总 Token ${formatNumber(item.totalTokens)}（含缓存总计 ${formatNumber(item.totalTokensWithCache ?? item.totalTokens + item.cacheRead + item.cacheWrite)}）`,
    );
    row.append(
      keyCell,
      node("td", "n", formatNumber(item.calls)),
      node("td", "n", formatNumber(item.input)),
      node("td", "n", formatNumber(item.output)),
      node("td", "n", formatNumber(item.cacheRead)),
      node("td", "n", formatNumber(item.cacheWrite5m)),
      node("td", "n", formatNumber(item.cacheWrite1h)),
      tokenCell,
      node("td", "n", formatPercent(item.hitRate)),
      node("td", "n strong", formatCost(item.cost, state.currency)),
      node("td", "n", formatNumber(item.errors)),
    );
    const costCell = row.children[9];
    setTip(costCell, costTooltip(item));
    const toggle = () => {
      if (state.selectedKey === item.key) {
        state.selectedKey = null;
        state.selectedName = "";
      } else {
        state.selectedKey = item.key;
        state.selectedName = item.keyName;
      }
      renderReady();
    };
    row.addEventListener("click", toggle);
    body.append(row);
  }
  const sums = totals(rows);
  const foot = byId("detail-foot");
  clear(foot);
  const footRow = node("tr");
  footRow.append(
    node("td", "", `合计（${sums.keys} 个 Key）`),
    node("td", "n", formatNumber(sums.calls)),
    node("td", "n", formatNumber(sums.input)),
    node("td", "n", formatNumber(sums.output)),
    node("td", "n", formatNumber(sums.cacheRead)),
    node("td", "n", formatNumber(sums.cacheWrite5m)),
    node("td", "n", formatNumber(sums.cacheWrite1h)),
    node("td", "n", formatNumber(sums.totalTokens)),
    node("td", "n", formatPercent(sums.hitRate)),
    node("td", "n", formatCost(sums.cost, state.currency)),
    node("td", "n", formatNumber(sums.errors)),
  );
  foot.append(footRow);
}

function modelCellText(column, row) {
  if (column.kind === "text") return row.model;
  if (column.kind === "cost") return formatCost(row.cost, state.currency);
  if (column.kind === "perCall") return formatCostPerCall(row.avgCostPerCall, state.currency);
  if (column.kind === "percent") return formatPercent(metricValue(row, column.id));
  return formatNumber(metricValue(row, column.id));
}

function renderModelBars(rows) {
  const bars = byId("model-rank-bars");
  clear(bars);
  if (!rows.length) {
    bars.append(node("div", "placeholder", "所选筛选条件下暂无有用量的模型"));
    return;
  }
  const metric = state.modelMetric;
  const metricLabel = MODEL_METRICS.find((item) => item.id === metric)?.label || "";
  const percentMetric = metric === "hitRate" || metric === "costShare";
  const ranked = [...rows].sort(
    (left, right) =>
      modelMetricValue(right, metric) - modelMetricValue(left, metric) ||
      String(left.model).localeCompare(String(right.model), "zh-CN"),
  );
  const max = ranked.reduce((peak, row) => Math.max(peak, modelMetricValue(row, metric)), 0);
  const sum = ranked.reduce((total, row) => total + modelMetricValue(row, metric), 0);
  ranked.forEach((row, index) => {
    const value = modelMetricValue(row, metric);
    const bar = node("div", "bar-row static");
    const name = node("div", "bar-name");
    name.append(node("span", `rank-badge${index < 3 ? " top" : ""}`, String(index + 1)), node("span", "bar-name-text", row.model));
    const track = node("div", "track");
    const width = percentMetric
      ? Math.max(2, Math.min(100, value * 100))
      : max > 0
        ? Math.max(2, (value / max) * 100)
        : 2;
    const fill = node("div", `fill${metric === "cost" ? " alt" : metric === "hitRate" ? " good" : ""}`);
    fill.style.width = `${width.toFixed(1)}%`;
    track.append(fill);
    const valueLine = node("div", "bar-value");
    valueLine.append(modelMetricText(metric, value, state.currency));
    if (sum > 0 && !percentMetric) {
      valueLine.append(node("small", "", ` · ${((value / sum) * 100).toFixed(1)}%`));
    }
    bar.append(name, track, valueLine);
    setTip(
      bar,
      `${row.model} · ${metricLabel} ${modelMetricText(metric, value, state.currency)} · 调用 ${formatNumber(row.calls)} 次 · 命中率 ${formatPercent(row.hitRate)}`,
    );
    bars.append(bar);
  });
}

function renderModelTable(rows) {
  for (const header of qsa("#model-detail-table thead th")) {
    const column = MODEL_COLUMNS.find((item) => item.id === header.dataset.column);
    const active = state.modelSort.column === header.dataset.column;
    header.textContent = `${column?.label || header.dataset.column}${active ? (state.modelSort.direction === "desc" ? " ↓" : " ↑") : ""}`;
    header.classList.toggle("on", active);
    header.setAttribute("aria-sort", active ? (state.modelSort.direction === "desc" ? "descending" : "ascending") : "none");
  }
  const sorted = sortModelRows(rows, state.modelSort);
  const body = byId("model-detail-body");
  clear(body);
  if (!sorted.length) {
    const row = node("tr");
    const cell = node("td", "placeholder", "所选筛选条件下暂无有用量的模型");
    cell.colSpan = 13;
    row.append(cell);
    body.append(row);
  }
  for (const item of sorted) {
    const row = node("tr");
    const modelCell = node("td", "model-cell");
    const name = node("span", "key-name", item.model);
    setTip(name, item.model);
    modelCell.append(name);
    row.append(modelCell);
    for (const column of MODEL_COLUMNS.slice(1)) {
      const cell = node("td", column.kind === "text" ? "" : "n", modelCellText(column, item));
      if (column.id === "cost") {
        cell.classList.add("strong");
        setTip(cell, costTooltip(item));
      }
      if (column.id === "totalTokens") {
        setTip(
          cell,
          `总 Token ${formatNumber(item.totalTokens)}（含缓存总计 ${formatNumber(item.totalTokensWithCache ?? item.totalTokens + item.cacheRead + item.cacheWrite)}）`,
        );
      }
      if (column.id === "costShare") setTip(cell, `费用占比 ${formatPercent(item.costShare)}`);
      if (column.id === "avgCostPerCall") setTip(cell, `平均单次成本 ${formatCostPerCall(item.avgCostPerCall, state.currency)} · 调用 ${formatNumber(item.calls)} 次`);
      row.append(cell);
    }
    body.append(row);
  }
  const sums = modelTotals(sorted);
  const foot = byId("model-detail-foot");
  clear(foot);
  const footRow = node("tr");
  footRow.append(
    node("td", "", `合计（${sums.models} 个模型）`),
    node("td", "n", formatNumber(sums.calls)),
    node("td", "n", formatCost(sums.cost, state.currency)),
    node("td", "n", formatPercent(sums.costShare)),
    node("td", "n", formatCostPerCall(sums.avgCostPerCall, state.currency)),
    node("td", "n", formatNumber(sums.totalTokens)),
    node("td", "n", formatPercent(sums.hitRate)),
    node("td", "n", formatNumber(sums.input)),
    node("td", "n", formatNumber(sums.output)),
    node("td", "n", formatNumber(sums.cacheRead)),
    node("td", "n", formatNumber(sums.cacheWrite5m)),
    node("td", "n", formatNumber(sums.cacheWrite1h)),
    node("td", "n", formatNumber(sums.errors)),
  );
  foot.append(footRow);
}

function renderModelComparison(data) {
  for (const button of qsa("#model-rank-metrics button")) {
    button.setAttribute("aria-pressed", button.dataset.metric === state.modelMetric ? "true" : "false");
  }
  const rows = modelRows(data, state.selectedKey);
  const metricLabel = MODEL_METRICS.find((item) => item.id === state.modelMetric)?.label || "";
  byId("model-sub").textContent = state.selectedKey
    ? `已按 Key「${state.selectedName}」过滤 · 按${metricLabel}降序展示排行条`
    : `区间内全部 ${rows.length} 个模型 · 按${metricLabel}降序展示排行条`;
  renderModelBars(rows);
  renderModelTable(rows);
}

function renderHeat(data) {
  const range = metaRange(data, state.preset);
  const from = state.from || range.from;
  const to = state.to || range.to;
  const columns = heatColumns(data.days, { from, to });
  const rows = heatRows(data.heat, columns, state.selectedKey);
  const table = byId("heat-table");
  clear(table);
  byId("heat-sub").textContent = columns[0]?.kind === "week"
    ? "区间超过 31 天，按自然周（YYYY-Www）聚合"
    : "区间不超过 31 天，按自然日分列";
  if (!columns.length) {
    const body = node("tbody");
    const row = node("tr");
    const cell = node("td", "placeholder", "所选区间暂无热力数据");
    row.append(cell);
    body.append(row);
    table.append(body);
    return;
  }
  const head = node("thead");
  const headRow = node("tr");
  headRow.append(node("th", "", "Key"));
  for (const column of columns) {
    const th = node("th", column.kind === "week" ? "week" : "day", column.label);
    setTip(th, column.kind === "week" ? `${column.key} · ${column.start} 至 ${column.end}` : column.key);
    headRow.append(th);
  }
  head.append(headRow);
  table.append(head);

  const maximum = rows.reduce(
    (peak, row) => row.cells.reduce((cellPeak, cell) => Math.max(cellPeak, cell.totalTokens), peak),
    0,
  );
  const body = node("tbody");
  for (const row of rows) {
    const tr = node("tr", state.selectedKey === row.id ? "selected" : "");
    const name = node("td", "name");
    name.append(node("span", "key-name", row.name));
    setTip(name, row.name);
    tr.append(name);
    row.cells.forEach((cell, index) => {
      const ratio = maximum > 0 ? cell.totalTokens / maximum : 0;
      const level = cell.totalTokens <= 0 ? 0 : ratio <= 0.25 ? 1 : ratio <= 0.5 ? 2 : ratio <= 0.75 ? 3 : 4;
      const td = node("td", `cell h${level}`, cell.totalTokens > 0 ? compactTokens(cell.totalTokens) : "·");
      const column = columns[index];
      const span = column.kind === "week" ? `${column.start} 至 ${column.end}` : column.key;
      setTip(
        td,
        `${row.name} · ${span}：${formatNumber(cell.calls)} 次调用 · ${formatNumber(cell.totalTokens)} Token（含缓存 ${formatNumber(cell.totalTokensWithCache ?? 0)}） · ${formatCost(cell.cost, state.currency)}`,
      );
      tr.append(td);
    });
    body.append(tr);
  }
  table.append(body);
}

function compactTokens(value) {
  if (value >= 1e8) return `${(value / 1e8).toFixed(1)}亿`;
  if (value >= 1e4) return `${Math.round(value / 1e4)}万`;
  return formatNumber(value);
}

function diagnosticCard(title, item, scope) {
  const card = node("div", "diag-card");
  const top = node("div", "diag-top");
  top.append(node("span", "diag-title", title), node("span", `tag ${item.triggered ? "warn" : "good"}`, item.triggered ? "触发" : "正常"));
  card.append(top, node("div", "diag-label", item.label), node("div", "diag-detail", item.detail));
  if (scope) card.dataset.scope = scope;
  return card;
}

function renderDiagnostics(data) {
  const list = byId("diag-list");
  clear(list);
  const sub = byId("diag-sub");
  if (state.selectedKey) {
    const key = data.keys.find((item) => item.key === state.selectedKey);
    const heat = data.heat.find((item) => item.key === state.selectedKey);
    if (!key) {
      list.append(node("div", "placeholder", "筛选的 Key 不在当前区间内"));
      return;
    }
    const items = diagnosticsForKey(key, heat?.cells || []);
    sub.textContent = `当前筛选：${key.keyName} · 4 项可计算规则`;
    for (const item of items) list.append(diagnosticCard(key.keyName, item, "key"));
    return;
  }
  sub.textContent = `全局判定：${data.diagnostics?.status === "warning" ? "需关注" : "指标正常"}`;
  const items = data.diagnostics?.items || [];
  if (!items.length) {
    list.append(node("div", "placeholder", "暂无诊断结果"));
    return;
  }
  for (const item of items) list.append(diagnosticCard("全局", item, "global"));
}

function renderReady() {
  if (!state.data) return;
  const data = state.data;
  document.body.dataset.state = "ready";
  byId("state-panel").hidden = true;
  for (const section of qsa(".section")) section.hidden = false;
  byId("kpi-grid").hidden = false;
  renderMeta(data);
  renderSubbar(data);
  renderKpis(data);
  renderRanking(data);
  renderTable(data);
  renderModelComparison(data);
  renderHeat(data);
  renderDiagnostics(data);
}

function statePanel(title, detail, actionLabel, onAction) {
  const panel = byId("state-panel");
  clear(panel);
  panel.hidden = false;
  for (const section of qsa(".section")) section.hidden = true;
  const card = node("div", "state-card");
  card.append(node("h2", "", title), node("p", "", detail));
  const button = node("button", "btn primary", actionLabel);
  button.type = "button";
  button.addEventListener("click", onAction);
  card.append(button);
  panel.append(card);
}

function renderEmpty() {
  document.body.dataset.state = "empty";
  if (state.data) {
    renderMeta(state.data);
    renderKpis(state.data);
  }
  byId("kpi-grid").hidden = false;
  clear(byId("active-chips"));
  byId("index-status").textContent = "本地增量索引：当前区间无记录";
  const anonymousOnly = !state.includeAnonymous && Number(state.data?.kpis?.anonymousCalls || 0) > 0;
  statePanel(
    "所选时间区间暂无 Key 用量记录",
    anonymousOnly
      ? "当前区间仅有无 Key 请求，已按「仅带 Key」过滤；切回全部有效日志并包含无 Key 请求可查看。"
      : "当前日期筛选没有命中任何有效日志，切回全部有效日志可查看完整区间。",
    "切回全部有效日志",
    () => {
      state.preset = "all";
      state.from = "";
      state.to = "";
      if (anonymousOnly) {
        state.includeAnonymous = true;
        syncAnonymousUi();
      }
      syncPresetUi();
      refresh();
    },
  );
}

function renderError(status, message) {
  document.body.dataset.state = "error";
  byId("kpi-grid").hidden = true;
  clear(byId("active-chips"));
  byId("index-status").textContent = "本地增量索引：服务未连接";
  const detail = status
    ? `本地服务返回 HTTP ${status}：${message}`
    : `无法连接本地用量服务：${message}`;
  statePanel(
    "本地服务连接失败",
    `${detail}。请确认插件已启用，然后重试。`,
    "重试连接",
    () => refresh(),
  );
}

function bindPresets() {
  for (const button of qsa("#range-presets button")) {
    button.addEventListener("click", () => {
      const preset = button.dataset.preset;
      const range = computePreset(preset, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
      state.preset = preset;
      state.from = range.from;
      state.to = range.to;
      if (preset !== "all") {
        state.selectedKey = null;
        state.selectedName = "";
      }
      syncPresetUi();
      refresh();
    });
  }
}

function bindDates() {
  const onChange = () => {
    const from = byId("date-from").value;
    const to = byId("date-to").value;
    if (!from && !to) {
      state.preset = "all";
      state.from = "";
      state.to = "";
      syncPresetUi();
      refresh();
      return;
    }
    if (!from || !to) {
      showToast("日期区间需要同时提供开始与结束日期");
      return;
    }
    if (from > to) {
      showToast("日期区间无效：开始日期需早于或等于结束日期");
      return;
    }
    state.preset = "";
    state.from = from;
    state.to = to;
    syncPresetUi();
    refresh();
  };
  byId("date-from").addEventListener("change", onChange);
  byId("date-to").addEventListener("change", onChange);
}

function bindCurrency() {
  for (const button of qsa("#currency-switch button")) {
    button.addEventListener("click", () => {
      if (state.currency === button.dataset.currency) return;
      state.currency = button.dataset.currency;
      syncCurrencyUi();
      refresh();
    });
  }
}

function bindAnonymous() {
  for (const button of qsa("#anon-switch button")) {
    button.addEventListener("click", () => {
      const next = button.dataset.anon === "show";
      if (state.includeAnonymous === next) {
        syncAnonymousUi();
        return;
      }
      state.includeAnonymous = next;
      syncAnonymousUi();
      refresh();
    });
  }
  const select = byId("opt-anon");
  select.addEventListener("change", () => {
    for (const button of qsa("#anon-switch button")) {
      const selected = button.dataset.anon === select.value;
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    }
  });
}

function bindMetrics() {
  for (const button of qsa("#rank-metrics button")) {
    button.addEventListener("click", () => {
      state.metric = button.dataset.metric;
      if (state.data) renderReady();
    });
  }
}

function bindSorting() {
  for (const header of qsa("#detail-table thead th")) {
    header.tabIndex = 0;
    const apply = () => {
      state.sort = nextSort(state.sort, header.dataset.column);
      if (state.data) renderReady();
    };
    header.addEventListener("click", apply);
    header.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        apply();
      }
    });
  }
}

function bindModelMetrics() {
  for (const button of qsa("#model-rank-metrics button")) {
    button.addEventListener("click", () => {
      state.modelMetric = button.dataset.metric;
      if (state.data) renderReady();
    });
  }
}

function bindModelSorting() {
  for (const header of qsa("#model-detail-table thead th")) {
    header.tabIndex = 0;
    const apply = () => {
      state.modelSort = nextModelSort(state.modelSort, header.dataset.column);
      if (state.data) renderReady();
    };
    header.addEventListener("click", apply);
    header.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        apply();
      }
    });
  }
}

function fillDrawer(options) {
  byId("opt-fx").value = Number.isFinite(options.usdCny) && options.usdCny >= 0 ? String(options.usdCny) : "0";
  byId("opt-anon").value = options.includeAnonymous === false ? "hide" : "show";
  byId("opt-zero").value = (options.pricing?.zeroCostProviders || []).join("\n");
  byId("opt-mult").value = JSON.stringify(options.pricing?.providerMultipliers || {}, null, 2);
  byId("opt-rates").value = JSON.stringify(options.pricing?.customRates || {}, null, 2);
}

async function loadOptions() {
  try {
    const response = await request("api/options");
    fillDrawer(await response.json());
    byId("pricing-status").textContent = "";
  } catch (error) {
    byId("pricing-status").textContent = `读取失败：${error.message}`;
  }
}

function parseObject(text, label) {
  if (!text.trim()) return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${label} 需要是合法 JSON 对象`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} 需要是 JSON 对象`);
  }
  return value;
}

function validateMultipliers(value) {
  for (const [key, number] of Object.entries(value)) {
    if (!Number.isFinite(number) || number < 0) throw new Error(`通道倍率 ${key} 需要是非负数值`);
  }
  return value;
}

const RATE_FIELDS = ["inputPer1M", "outputPer1M", "cacheReadPer1M", "cacheWrite5mPer1M", "cacheWrite1hPer1M"];

function validateRates(value) {
  for (const [model, rate] of Object.entries(value)) {
    if (!rate || typeof rate !== "object" || Array.isArray(rate)) throw new Error(`费率 ${model} 需要是 JSON 对象`);
    for (const field of RATE_FIELDS) {
      if (!Number.isFinite(rate[field]) || rate[field] < 0) throw new Error(`费率 ${model}.${field} 需要是非负数值`);
    }
  }
  return value;
}

async function saveOptions() {
  const button = byId("btn-save-options");
  const status = byId("pricing-status");
  button.disabled = true;
  status.textContent = "正在保存…";
  status.dataset.kind = "";
  try {
    const usdCny = Number(byId("opt-fx").value);
    if (!Number.isFinite(usdCny) || usdCny < 0) {
      throw new Error("汇率需要是非负数值（0 表示跟随 Magpie 实时汇率）");
    }
    const zeroCostProviders = byId("opt-zero").value.split(/[\n,]+/).map((item) => item.trim()).filter(Boolean);
    const providerMultipliers = validateMultipliers(parseObject(byId("opt-mult").value, "通道倍率"));
    const customRates = validateRates(parseObject(byId("opt-rates").value, "自定义费率"));
    const includeAnonymous = byId("opt-anon").value === "show";
    const patch = {
      currency: state.currency,
      usdCny,
      includeAnonymous,
      pricing: { source: "magpie-catalog", zeroCostProviders, providerMultipliers, customRates },
    };
    const response = await request("api/options", { method: "POST", body: JSON.stringify(patch) });
    let saved = patch;
    try {
      saved = await response.json();
    } catch {
      saved = patch;
    }
    try {
      await window.magpie?.options?.set?.(patch);
    } catch {
      // the bridge may be absent when the page is opened directly
    }
    state.usdCny = Number.isFinite(saved.usdCny) ? saved.usdCny : usdCny;
    state.includeAnonymous = typeof saved.includeAnonymous === "boolean" ? saved.includeAnonymous : includeAnonymous;
    syncAnonymousUi();
    syncFxHint();
    status.textContent = "已保存";
    status.dataset.kind = "ok";
    refresh({ silent: true });
  } catch (error) {
    status.textContent = `保存失败：${error.message}`;
    status.dataset.kind = "error";
  } finally {
    button.disabled = false;
  }
}

function bindDrawer() {
  const drawer = byId("pricing-drawer");
  const toggle = byId("btn-pricing");
  toggle.addEventListener("click", () => {
    const open = drawer.hidden;
    drawer.hidden = !open;
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    toggle.classList.toggle("active", open);
    if (open) loadOptions();
  });
  byId("btn-save-options").addEventListener("click", saveOptions);
}

async function exportCsv() {
  const button = byId("btn-csv");
  button.disabled = true;
  try {
    const response = await request(`api/export.csv?${queryString()}`);
    const blob = await response.blob();
    const from = state.from || state.data?.range?.from || "all";
    const to = state.to || state.data?.range?.to || "today";
    const anchor = document.createElement("a");
    const url = URL.createObjectURL(blob);
    anchor.href = url;
    anchor.download = `key-usage-${from}_${to}.csv`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    showToast("CSV 已导出");
  } catch (error) {
    showToast(`CSV 导出失败：${error.message}`);
  } finally {
    button.disabled = state.loading;
  }
}

function bindCsv() {
  byId("btn-csv").addEventListener("click", exportCsv);
}

function bindTooltip() {
  const tip = byId("tip");
  document.addEventListener("pointermove", (event) => {
    const target = event.target?.closest?.("[data-tip]");
    if (!target) {
      tip.style.opacity = "0";
      return;
    }
    tip.textContent = target.dataset.tip;
    const x = Math.min(window.innerWidth - 160, Math.max(160, event.clientX));
    tip.style.left = `${x}px`;
    tip.style.top = `${event.clientY}px`;
    tip.style.opacity = "1";
  });
  document.addEventListener("pointerleave", () => {
    tip.style.opacity = "0";
  });
  window.addEventListener("scroll", () => {
    tip.style.opacity = "0";
  }, true);
}

function bindBridge() {
  const bridge = window.magpie;
  if (!bridge) return;
  try {
    bridge.onTheme?.((theme) => applyTheme(theme));
    if (bridge.theme) applyTheme(bridge.theme);
    bridge.onVisibility?.((visible) => {
      if (visible && state.data && !state.loading) refresh({ silent: true });
    });
    followLanguage(bridge.theme?.lang || META_LANG);
  } catch {
    // the page works without the bridge
  }
}

function init() {
  applyTheme(null);
  followLanguage(META_LANG);
  bindPresets();
  bindDates();
  bindCurrency();
  bindAnonymous();
  bindMetrics();
  bindSorting();
  bindModelMetrics();
  bindModelSorting();
  bindDrawer();
  bindCsv();
  bindTooltip();
  bindBridge();
  syncCurrencyUi();
  syncAnonymousUi();
  syncFxHint();
  syncPresetUi();
  refresh();
}

init();
