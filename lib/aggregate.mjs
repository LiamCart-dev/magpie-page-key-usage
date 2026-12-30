import { createPricer } from "./pricing.mjs";
import { evaluateDiagnostics, mergeHist, quantileFromHist } from "./diagnostics.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const UNKNOWN_MODEL = "(未知模型)";
const formatters = new Map();
const dayCache = new Map();

function formatterFor(tz) {
  let formatter = formatters.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, formatter);
  }
  return formatter;
}

function partsAt(ms, tz) {
  const out = {};
  for (const part of formatterFor(tz).formatToParts(new Date(ms))) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  return out;
}

function offsetMs(ms, tz) {
  const parts = partsAt(ms, tz);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function pad(value) {
  return String(value).padStart(2, "0");
}

export function isValidTimeZone(tz) {
  if (typeof tz !== "string" || !tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function defaultTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function parseYmd(text) {
  if (typeof text !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const [year, month, day] = text.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

export function formatDay(ms, tz) {
  const cacheKey = `${tz}|${ms}`;
  const cached = dayCache.get(cacheKey);
  if (cached) return cached;
  const parts = partsAt(ms, tz);
  const day = `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
  if (dayCache.size > 200000) dayCache.clear();
  dayCache.set(cacheKey, day);
  return day;
}

export function dayStartMs(ymd, tz) {
  const parsed = parseYmd(ymd);
  if (!parsed) throw new RangeError(`invalid date: ${ymd}`);
  const guess = Date.UTC(parsed.year, parsed.month - 1, parsed.day);
  const first = guess - offsetMs(guess, tz);
  const second = guess - offsetMs(first, tz);
  return second;
}

function addDays(ymd, days) {
  const parsed = parseYmd(ymd);
  const date = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day) + days * DAY_MS);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export function parseRange({ from, to, tz }) {
  const zone = tz === undefined || tz === null || tz === "" ? defaultTimeZone() : tz;
  if (!isValidTimeZone(zone)) throw new RangeError(`invalid time zone: ${tz}`);

  const today = formatDay(Date.now(), zone);
  const fromDay = from === undefined || from === null || from === "" ? "1970-01-01" : from;
  const toDay = to === undefined || to === null || to === "" ? today : to;

  if (!parseYmd(fromDay) || !parseYmd(toDay)) throw new RangeError("from and to must be YYYY-MM-DD dates");
  if (fromDay > toDay) throw new RangeError("from must be on or before to");

  return {
    from: fromDay,
    to: toDay,
    tz: zone,
    fromMs: dayStartMs(fromDay, zone),
    toMs: dayStartMs(addDays(toDay, 1), zone),
  };
}

export function emptyMetrics() {
  return {
    calls: 0,
    errors: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    cacheUnknownInput: 0,
    cacheUnknownCalls: 0,
    hitNum: 0,
    hitDen: 0,
    reasoningCalls: 0,
    sessionMissing: 0,
    contextCount: 0,
    contextSum: 0,
    hist: {},
  };
}

function addRow(metrics, row) {
  metrics.calls += row.calls;
  metrics.errors += row.errors;
  metrics.input += row.input;
  metrics.output += row.output;
  metrics.cacheRead += row.cacheRead;
  metrics.cacheWrite += row.cacheWrite;
  metrics.cacheWrite1h += row.cacheWrite1h;
  metrics.cacheUnknownInput += row.cacheUnknownInput;
  metrics.cacheUnknownCalls += row.cacheUnknownCalls;
  metrics.hitNum += row.hitNum;
  metrics.hitDen += row.hitDen;
  metrics.reasoningCalls += row.reasoningCalls;
  metrics.sessionMissing += row.sessionMissing;
  metrics.contextCount += row.contextCount;
  metrics.contextSum += row.contextSum;
  mergeHist(metrics.hist, row.hist);
}

function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : 0;
}

const ANONYMOUS_IDENTITY = "__anonymous__";

function rowIdentity(row) {
  if (row.keyId) return row.keyId;
  if (row.keyName) return `name:${row.keyName}`;
  return ANONYMOUS_IDENTITY;
}

function isAnonymous(row) {
  return !row.keyId && !row.keyName;
}

function displayKeyName(accumulator, callerKeys) {
  if (accumulator.keyName) return accumulator.keyName;
  if (accumulator.keyId) return callerKeys.get(accumulator.keyId) || accumulator.keyId;
  return "(无 Key)";
}

function emptyAccumulator() {
  return { metrics: emptyMetrics(), cost: 0, unpricedCalls: 0 };
}

function modelLabel(model) {
  return typeof model === "string" && model.trim() ? model : UNKNOWN_MODEL;
}

function compareModels(left, right) {
  return right.cost - left.cost || left.model.localeCompare(right.model);
}

function summarizeMetrics(metrics, cost, unpricedCalls) {
  return {
    calls: metrics.calls,
    errors: metrics.errors,
    errorRate: ratio(metrics.errors, metrics.calls),
    input: metrics.input,
    output: metrics.output,
    cacheRead: metrics.cacheRead,
    cacheWrite: metrics.cacheWrite,
    cacheWrite5m: Math.max(0, metrics.cacheWrite - metrics.cacheWrite1h),
    cacheWrite1h: metrics.cacheWrite1h,
    totalTokens: metrics.input + metrics.output,
    totalTokensWithCache: metrics.input + metrics.output + metrics.cacheRead + metrics.cacheWrite,
    hitRate: ratio(metrics.hitNum, metrics.hitDen),
    cost,
    unpricedCalls,
    contextAvg: ratio(metrics.contextSum, metrics.contextCount),
    contextP90: quantileFromHist(metrics.hist, 0.9),
  };
}

function summarizeModel(accumulator, scopeCost) {
  const summary = summarizeMetrics(accumulator.metrics, accumulator.cost, accumulator.unpricedCalls);
  return {
    model: accumulator.model,
    ...summary,
    costShare: scopeCost > 0 ? accumulator.cost / scopeCost : 0,
    avgCostPerCall: summary.calls > 0 ? accumulator.cost / summary.calls : 0,
  };
}

export function aggregateUsage({ buckets, range, options, callerKeys, catalog }) {
  const pricer = createPricer(options, catalog);
  const global = emptyMetrics();
  const keys = new Map();
  const models = new Map();
  const keyModels = new Map();
  const providers = new Map();
  const days = new Map();
  const heat = new Map();
  let totalCost = 0;
  let totalUnpricedCalls = 0;
  let anonymousCalls = 0;

  for (const [bucketStart, rows] of buckets) {
    const day = formatDay(bucketStart, range.tz);
    for (const row of Object.values(rows)) {
      const anonymous = isAnonymous(row);
      if (anonymous) anonymousCalls += row.calls;
      if (anonymous && !options.includeAnonymous) continue;

      const identity = rowIdentity(row);
      const priced = pricer.price(row, bucketStart);
      const tokens = row.input + row.output;
      const tokensWithCache = row.input + row.output + row.cacheRead + row.cacheWrite;

      addRow(global, row);
      totalCost += priced.cost;
      totalUnpricedCalls += priced.unpricedCalls;

      let key = keys.get(identity);
      if (!key) {
        key = { ...emptyAccumulator(), keyId: row.keyId, keyName: row.keyName, firstSeen: bucketStart, lastSeen: bucketStart };
        keys.set(identity, key);
      }
      addMetricsToAccumulator(key, row, priced);
      key.firstSeen = Math.min(key.firstSeen, bucketStart);
      key.lastSeen = Math.max(key.lastSeen, bucketStart);
      if (!key.keyName && row.keyName) key.keyName = row.keyName;

      const modelName = modelLabel(row.model);
      let model = models.get(modelName);
      if (!model) {
        model = { ...emptyAccumulator(), model: modelName };
        models.set(modelName, model);
      }
      addMetricsToAccumulator(model, row, priced);

      let keyModelMap = keyModels.get(identity);
      if (!keyModelMap) {
        keyModelMap = new Map();
        keyModels.set(identity, keyModelMap);
      }
      let keyModel = keyModelMap.get(modelName);
      if (!keyModel) {
        keyModel = { ...emptyAccumulator(), model: modelName };
        keyModelMap.set(modelName, keyModel);
      }
      addMetricsToAccumulator(keyModel, row, priced);

      const providerKey = row.provider;
      let provider = providers.get(providerKey);
      if (!provider) {
        provider = { ...emptyAccumulator(), provider: row.provider };
        providers.set(providerKey, provider);
      }
      addMetricsToAccumulator(provider, row, priced);

      let dayBucket = days.get(day);
      if (!dayBucket) {
        dayBucket = { date: day, ...emptyAccumulator() };
        days.set(day, dayBucket);
      }
      addMetricsToAccumulator(dayBucket, row, priced);

      let keyHeat = heat.get(identity);
      if (!keyHeat) {
        keyHeat = new Map();
        heat.set(identity, keyHeat);
      }
      const cell =
        keyHeat.get(day) || { date: day, calls: 0, totalTokens: 0, totalTokensWithCache: 0, cost: 0 };
      cell.calls += row.calls;
      cell.totalTokens += tokens;
      cell.totalTokensWithCache += tokensWithCache;
      cell.cost += priced.cost;
      keyHeat.set(day, cell);
    }
  }

  const dayList = [...days.values()]
    .map((day) => ({
      date: day.date,
      calls: day.metrics.calls,
      errors: day.metrics.errors,
      input: day.metrics.input,
      output: day.metrics.output,
      cacheRead: day.metrics.cacheRead,
      cacheWrite5m: Math.max(0, day.metrics.cacheWrite - day.metrics.cacheWrite1h),
      cacheWrite1h: day.metrics.cacheWrite1h,
      totalTokens: day.metrics.input + day.metrics.output,
      totalTokensWithCache:
        day.metrics.input + day.metrics.output + day.metrics.cacheRead + day.metrics.cacheWrite,
      cost: day.cost,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const keyList = [...keys.entries()]
    .map(([identity, key]) => ({
      key: identity,
      keyId: key.keyId,
      keyName: displayKeyName(key, callerKeys),
      ...summarizeMetrics(key.metrics, key.cost, key.unpricedCalls),
      firstSeen: new Date(key.firstSeen).toISOString(),
      lastSeen: new Date(key.lastSeen).toISOString(),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.keyName.localeCompare(b.keyName));

  const modelList = [...models.values()]
    .map((model) => summarizeModel(model, totalCost))
    .sort(compareModels);

  const keyModelsByKey = {};
  for (const [identity, modelMap] of keyModels) {
    const key = keys.get(identity);
    keyModelsByKey[identity] = [...modelMap.values()]
      .map((model) => summarizeModel(model, key.cost))
      .sort(compareModels);
  }

  const providerList = [...providers.values()]
    .map((provider) => ({
      provider: provider.provider,
      ...summarizeMetrics(provider.metrics, provider.cost, provider.unpricedCalls),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.provider.localeCompare(b.provider));

  const heatList = [...heat.entries()]
    .map(([identity, cells]) => {
      const key = keys.get(identity);
      return {
        key: identity,
        keyId: key.keyId,
        keyName: displayKeyName(key, callerKeys),
        cells: [...cells.values()].sort((a, b) => a.date.localeCompare(b.date)),
      };
    })
    .sort((a, b) => a.keyName.localeCompare(b.keyName));

  const diagnostics = evaluateDiagnostics(global, dayList);

  return {
    range: { from: range.from, to: range.to, tz: range.tz, fromMs: range.fromMs, toMs: range.toMs },
    options: {
      currency: options.currency,
      usdCny: options.usdCny,
      effectiveUsdCny: pricer.fx.effectiveUsdCny,
      usdCnySource: pricer.fx.usdCnySource,
      includeAnonymous: options.includeAnonymous,
    },
    kpis: {
      activeKeys: keyList.filter((key) => key.calls > 0).length,
      activeDays: dayList.filter((day) => day.calls > 0).length,
      anonymousCalls,
      ...summarizeMetrics(global, totalCost, totalUnpricedCalls),
      cacheUnknownInput: global.cacheUnknownInput,
      cacheUnknownCalls: global.cacheUnknownCalls,
    },
    keys: keyList,
    models: modelList,
    keyModels: keyModelsByKey,
    providers: providerList,
    days: dayList,
    heat: heatList,
    diagnostics,
  };
}

function addMetricsToAccumulator(accumulator, row, priced) {
  addRow(accumulator.metrics, row);
  accumulator.cost += priced.cost;
  accumulator.unpricedCalls += priced.unpricedCalls;
}
