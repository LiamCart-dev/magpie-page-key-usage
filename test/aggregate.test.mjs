import { test, expect } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UsageIndex } from "../lib/indexer.mjs";
import { aggregateUsage, parseRange } from "../lib/aggregate.mjs";
import { normalizeOptions } from "../lib/config.mjs";
import { catalogRate, createCatalogLoader } from "../lib/catalog-rates.mjs";
import { startServer } from "../lib/server.mjs";
import { histBin, quantileFromHist } from "../lib/diagnostics.mjs";

function record(overrides = {}) {
  return {
    t: "2025-01-01T00:10:00Z",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    in: 0,
    out: 0,
    cache_read: 0,
    cache_write: 0,
    status: 200,
    session: "session-1",
    ...overrides,
  };
}

async function runQuery(records, optionPatch = {}, { from = "2025-01-01", to = "2025-01-31", callerKeys = new Map(), catalog } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "key-usage-aggregate-"));
  const configDir = path.join(root, "config");
  const cacheDir = path.join(root, "cache");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, "usage.jsonl"),
    records.map((item) => `${JSON.stringify(item)}\n`).join(""),
  );

  const index = new UsageIndex({ configDir, cacheDir });
  await index.scan();
  const range = parseRange({ from, to, tz: "UTC" });
  const options = normalizeOptions(optionPatch);
  const result = aggregateUsage({
    buckets: index.bucketsInRange(range.fromMs, range.toMs),
    range,
    options,
    callerKeys,
    catalog: catalog || isolatedCatalog(root),
  });
  return { result, index, range, options };
}

function isolatedCatalog(root) {
  return createCatalogLoader({
    magpieCacheDir: path.join(root, "magpie-cache"),
    opencodeCacheDir: path.join(root, "opencode-cache"),
  });
}

async function magpieCache({ models, fx } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "key-usage-magpie-"));
  if (models !== undefined) await fs.writeFile(path.join(root, "models.json"), JSON.stringify(models));
  if (fx !== undefined) await fs.writeFile(path.join(root, "fxrate.json"), JSON.stringify(fx));
  return createCatalogLoader({
    magpieCacheDir: root,
    opencodeCacheDir: path.join(root, "opencode-cache"),
  });
}

function item(result, id) {
  return result.diagnostics.items.find((entry) => entry.id === id);
}

test("token arithmetic splits cache writes and excludes cache_unknown from hit rate", async () => {
  const { result } = await runQuery([
    record({
      t: "2025-01-01T00:10:00Z",
      callerKeyId: "k1",
      callerKeyName: "Key A",
      in: 100,
      out: 20,
      cache_read: 900,
      cache_write: 1000,
      cache_write_1h: 400,
    }),
    record({
      t: "2025-01-02T00:10:00Z",
      callerKeyId: "k1",
      callerKeyName: "Key A",
      in: 1000,
      out: 0,
      cache_unknown: true,
    }),
  ]);

  expect(result.kpis.totalTokens).toBe(1120);
  expect(result.kpis.totalTokensWithCache).toBe(3020);
  expect(result.keys[0].totalTokens).toBe(1120);
  expect(result.keys[0].totalTokensWithCache).toBe(3020);
  expect(result.kpis.cacheWrite).toBe(1000);
  expect(result.kpis.cacheWrite5m).toBe(600);
  expect(result.kpis.cacheWrite1h).toBe(400);
  expect(result.kpis.hitRate).toBeCloseTo(900 / 2000, 10);
  expect(result.kpis.cacheUnknownCalls).toBe(1);
  expect(result.kpis.cacheUnknownInput).toBe(1000);
  expect(result.keys).toHaveLength(1);
  expect(result.keys[0].hitRate).toBeCloseTo(0.45, 10);
});

test("pricing follows zero-cost, custom, catalog and multiplier priority", async () => {
  const { result } = await runQuery(
    [
      record({ callerKeyId: "k-free", callerKeyName: "Free", provider: "freechan", in: 1000000, out: 0 }),
      record({ callerKeyId: "k-mult", callerKeyName: "Multiplier", provider: "relay", in: 1000000, out: 0 }),
      record({
        callerKeyId: "k-custom",
        callerKeyName: "Custom",
        provider: "relay",
        model: "my-model",
        in: 1000000,
        out: 0,
      }),
      record({
        callerKeyId: "k-custom",
        callerKeyName: "Custom",
        provider: "relay",
        model: "claude-sonnet-4-5",
        in: 1000000,
        out: 0,
      }),
      record({ callerKeyId: "k-unknown", callerKeyName: "Unknown", provider: "other", model: "no-such-model", in: 1000000 }),
      record({ callerKeyId: "k-direct", callerKeyName: "Direct", provider: "direct", model: "gpt-5", in: 1000000, out: 0 }),
    ],
    {
      currency: "usd",
      pricing: {
        source: "magpie-catalog",
        zeroCostProviders: ["freechan"],
        providerMultipliers: { relay: 2 },
        customRates: {
          "my-model": {
            inputPer1M: 1,
            outputPer1M: 0,
            cacheReadPer1M: 0,
            cacheWrite5mPer1M: 0,
            cacheWrite1hPer1M: 0,
          },
          "claude-sonnet-4-5": {
            inputPer1M: 1,
            outputPer1M: 0,
            cacheReadPer1M: 0,
            cacheWrite5mPer1M: 0,
            cacheWrite1hPer1M: 0,
          },
        },
      },
    },
  );

  const byName = new Map(result.keys.map((key) => [key.keyName, key]));
  expect(byName.get("Free").cost).toBe(0);
  expect(byName.get("Free").input).toBe(1000000);
  expect(byName.get("Multiplier").cost).toBeCloseTo(2, 10);
  expect(byName.get("Custom").cost).toBeCloseTo(4, 10);
  expect(byName.get("Unknown").cost).toBe(0);
  expect(byName.get("Unknown").unpricedCalls).toBe(1);
  expect(byName.get("Direct").cost).toBeCloseTo(catalogRate("gpt-5").inputPer1M, 10);
  expect(result.kpis.unpricedCalls).toBe(1);
  expect(Number.isFinite(result.kpis.cost)).toBe(true);
});

test("currency conversion applies the configured CNY rate", async () => {
  const { result } = await runQuery(
    [record({ callerKeyId: "k1", callerKeyName: "Key A", in: 1000000, out: 0 })],
    { currency: "cny", usdCny: 7.3, pricing: { source: "magpie-catalog" } },
  );
  expect(result.kpis.cost).toBeCloseTo(3 * 7.3, 10);
});

test("dynamic catalog prefix fallback keeps aggregated costs finite without unpriced calls", async () => {
  const catalog = await magpieCache({
    models: { google: { models: { "gemini-4-argon": { cost: { input: 1.25, output: 10 } } } } },
  });
  const records = [
    record({
      callerKeyId: "k-prefix",
      callerKeyName: "Prefix",
      provider: "google",
      model: "gemini-4-argon-high",
      in: 1000000,
    }),
    record({
      callerKeyId: "k-known",
      callerKeyName: "Known",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      in: 1000000,
    }),
  ];
  const { result } = await runQuery(records, { currency: "usd" }, { catalog });

  expect(Number.isFinite(result.kpis.cost)).toBe(true);
  expect(result.kpis.cost).toBeGreaterThan(0);
  expect(result.kpis.unpricedCalls).toBe(0);

  const dimensionCases = [
    { dimension: "keys", list: result.keys, field: "keyName", label: "Prefix", hasUnpriced: true },
    { dimension: "models", list: result.models, field: "model", label: "gemini-4-argon-high", hasUnpriced: true },
    { dimension: "providers", list: result.providers, field: "provider", label: "google", hasUnpriced: true },
    { dimension: "days", list: result.days, field: "date", label: "2025-01-01", hasUnpriced: false },
  ];
  for (const { dimension, list, field, label, hasUnpriced } of dimensionCases) {
    const entry = list.find((item) => item[field] === label);
    expect(entry, dimension).toBeDefined();
    expect(Number.isFinite(entry.cost), dimension).toBe(true);
    expect(entry.cost, dimension).toBeGreaterThan(0);
    if (hasUnpriced) expect(entry.unpricedCalls, dimension).toBe(0);
  }

  const known = result.keys.find((key) => key.keyName === "Known");
  expect(known.cost).toBeCloseTo(catalogRate("claude-sonnet-4-5").inputPer1M, 10);
  expect(known.unpricedCalls).toBe(0);
  expect(result.kpis.cost).toBeCloseTo(1.25 + catalogRate("claude-sonnet-4-5").inputPer1M, 10);
  expect(JSON.parse(JSON.stringify(result.kpis.cost))).toBe(result.kpis.cost);
});

test("includeAnonymous controls whether keyless calls are counted", async () => {
  const records = [
    record({ callerKeyId: "k1", callerKeyName: "Key A", in: 10 }),
    record({ callerKeyId: "", callerKeyName: "", in: 100 }),
  ];

  const excluded = await runQuery(records, { includeAnonymous: false });
  expect(excluded.result.kpis.calls).toBe(1);
  expect(excluded.result.keys.map((key) => key.keyName)).toEqual(["Key A"]);

  expect(excluded.result.kpis.anonymousCalls).toBe(1);

  const included = await runQuery(records, { includeAnonymous: true });
  expect(included.result.kpis.calls).toBe(2);
  const anonymous = included.result.keys.find((key) => key.keyName === "(无 Key)");
  expect(anonymous.input).toBe(100);

  const byDefault = await runQuery(records, {});
  expect(byDefault.options.includeAnonymous).toBe(true);
  expect(byDefault.result.kpis.calls).toBe(2);
  expect(byDefault.result.keys.find((key) => key.keyName === "(无 Key)").input).toBe(100);
});

test("caller-keys.json names resolve keys whose records have no callerKeyName", async () => {
  const callerKeys = new Map([["key-xyz", "Resolved Name"]]);
  const { result } = await runQuery(
    [record({ callerKeyId: "key-xyz", callerKeyName: "", in: 5 })],
    {},
    { callerKeys },
  );
  expect(result.keys[0].keyName).toBe("Resolved Name");
});

test("context P90 merges log histograms across days", async () => {
  const dayOne = [record({ t: "2025-01-01T00:10:00Z", callerKeyId: "k1", callerKeyName: "Key A", in: 1000 })];
  const dayTwo = Array.from({ length: 10 }, (_, i) =>
    record({ t: `2025-01-02T00:${String(i).padStart(2, "0")}:00Z`, callerKeyId: "k1", callerKeyName: "Key A", in: 1000000 }),
  );

  const merged = await runQuery([...dayOne, ...dayTwo]);
  const combinedHist = {};
  for (const value of [1000, ...dayTwo.map(() => 1000000)]) {
    const bin = histBin(value);
    combinedHist[bin] = (combinedHist[bin] || 0) + 1;
  }

  expect(merged.result.keys[0].contextP90).toBe(quantileFromHist(combinedHist, 0.9));
  expect(merged.result.keys[0].contextP90).toBeGreaterThanOrEqual(500000);
  expect(merged.result.keys[0].contextAvg).toBeCloseTo((1000 + 10 * 1000000) / 11, 4);
  expect(merged.result.kpis.contextP90).toBe(merged.result.keys[0].contextP90);

  const dayOneOnly = await runQuery(dayOne);
  expect(dayOneOnly.result.keys[0].contextP90).toBeLessThan(merged.result.keys[0].contextP90);
});

test("six rules plus normal fallback classify quiet data as normal", async () => {
  const records = [];
  for (let day = 1; day <= 3; day += 1) {
    records.push(
      record({
        t: `2025-01-0${day}T00:10:00Z`,
        callerKeyId: "k1",
        callerKeyName: "Key A",
        in: 50,
        cache_read: 950,
        session: "session-1",
      }),
    );
  }

  const { result } = await runQuery(records);

  expect(result.diagnostics.status).toBe("normal");
  expect(result.diagnostics.items).toHaveLength(6);
  expect(result.diagnostics.items.every((entry) => entry.triggered === false)).toBe(true);
});

test("all six diagnostics trigger on a pathological range", async () => {
  const records = [];
  for (let day = 1; day <= 2; day += 1) {
    records.push(
      record({
        t: `2025-01-0${day}T00:10:00Z`,
        callerKeyId: "k1",
        callerKeyName: "Key A",
        in: 300000,
        status: 500,
        reasoning: 10,
        session: "",
      }),
    );
  }
  for (let index = 0; index < 10; index += 1) {
    records.push(
      record({
        t: `2025-01-03T00:${String(index).padStart(2, "0")}:00Z`,
        callerKeyId: "k1",
        callerKeyName: "Key A",
        in: 300000,
        status: 500,
        reasoning: 10,
        session: "",
      }),
    );
  }

  const { result } = await runQuery(records);

  expect(result.diagnostics.status).toBe("warning");
  for (const id of [
    "low_cache_hit",
    "high_context",
    "high_error_rate",
    "high_reasoning",
    "missing_session",
    "daily_spike",
  ]) {
    expect(item(result, id).triggered).toBe(true);
  }
  expect(item(result, "high_context").p90).toBeGreaterThan(0);
});

test("usdCny 0 follows fxrate.json, falls back to 7.3 and yields to an explicit positive value", async () => {
  const models = {
    deepseek: { models: { "fx-model": { cost: { input: 1, output: 0, cache_read: 0, cache_write: 0 } } } },
  };
  const records = [record({ callerKeyId: "k1", callerKeyName: "Key A", provider: "deepseek", model: "fx-model", in: 1000000 })];

  const withFx = await magpieCache({ models, fx: { rate: 6.688, at: "2026-12-11T12:04:15.012895+08:00" } });
  const automatic = await runQuery(records, { currency: "cny" }, { catalog: withFx });
  expect(automatic.options.usdCny).toBe(0);
  expect(automatic.result.options.usdCny).toBe(0);
  expect(automatic.result.options.effectiveUsdCny).toBe(6.688);
  expect(automatic.result.options.usdCnySource).toBe("magpie-fxrate");
  expect(automatic.result.kpis.cost).toBeCloseTo(6.688, 10);
  expect(automatic.result.kpis.unpricedCalls).toBe(0);

  const withoutFx = await magpieCache({ models });
  const fallback = await runQuery(records, { currency: "cny" }, { catalog: withoutFx });
  expect(fallback.result.options.usdCny).toBe(0);
  expect(fallback.result.options.effectiveUsdCny).toBe(7.3);
  expect(fallback.result.options.usdCnySource).toBe("fallback");
  expect(fallback.result.kpis.cost).toBeCloseTo(7.3, 10);

  const explicit = await runQuery(records, { currency: "cny", usdCny: 7.5 }, { catalog: withFx });
  expect(explicit.result.options.effectiveUsdCny).toBe(7.5);
  expect(explicit.result.options.usdCnySource).toBe("option");
  expect(explicit.result.kpis.cost).toBeCloseTo(7.5, 10);
  expect(explicit.result.options).toEqual({
    currency: "cny",
    usdCny: 7.5,
    effectiveUsdCny: 7.5,
    usdCnySource: "option",
    includeAnonymous: true,
  });
});

test("model comparison reports costShare and avgCostPerCall globally and per key", async () => {
  const customRates = {
    "model-a": { inputPer1M: 1, outputPer1M: 0, cacheReadPer1M: 0, cacheWrite5mPer1M: 0, cacheWrite1hPer1M: 0 },
    "model-b": { inputPer1M: 2, outputPer1M: 0, cacheReadPer1M: 0, cacheWrite5mPer1M: 0, cacheWrite1hPer1M: 0 },
    "model-c": { inputPer1M: 4, outputPer1M: 0, cacheReadPer1M: 0, cacheWrite5mPer1M: 0, cacheWrite1hPer1M: 0 },
  };
  const records = [
    record({ t: "2025-01-01T00:10:00Z", callerKeyId: "kA", callerKeyName: "Key A", provider: "relay", model: "model-a", in: 1000000 }),
    record({ t: "2025-01-01T00:20:00Z", callerKeyId: "kA", callerKeyName: "Key A", provider: "relay", model: "model-b", in: 1000000 }),
    record({ t: "2025-01-02T00:10:00Z", callerKeyId: "kB", callerKeyName: "Key B", provider: "relay", model: "model-b", in: 1000000 }),
    record({ t: "2025-01-02T00:20:00Z", callerKeyId: "kB", callerKeyName: "Key B", provider: "relay", model: "model-c", in: 1000000 }),
  ];
  const { result } = await runQuery(records, {
    currency: "usd",
    pricing: { source: "magpie-catalog", customRates },
  });

  expect(result.models.map((model) => model.model)).toEqual(["model-b", "model-c", "model-a"]);
  const globalShare = result.models.reduce((sum, model) => sum + model.costShare, 0);
  expect(globalShare).toBeCloseTo(1, 10);
  for (const model of result.models) {
    expect(model.avgCostPerCall).toBeCloseTo(model.cost / model.calls, 10);
    expect(Number.isFinite(model.costShare)).toBe(true);
    expect(Number.isFinite(model.avgCostPerCall)).toBe(true);
  }
  const globalB = result.models.find((model) => model.model === "model-b");
  expect(globalB.calls).toBe(2);
  expect(globalB.cost).toBeCloseTo(4, 10);
  expect(globalB.costShare).toBeCloseTo(4 / 9, 10);
  expect(globalB.avgCostPerCall).toBeCloseTo(2, 10);

  expect(Object.keys(result.keyModels).sort()).toEqual(["kA", "kB"]);
  expect(result.keyModels.kA.map((model) => model.model)).toEqual(["model-b", "model-a"]);
  expect(result.keyModels.kA.reduce((sum, model) => sum + model.costShare, 0)).toBeCloseTo(1, 10);
  expect(result.keyModels.kA.map((model) => model.cost)).toEqual([2, 1]);
  expect(result.keyModels.kB.map((model) => model.model)).toEqual(["model-c", "model-b"]);
  expect(result.keyModels.kB.reduce((sum, model) => sum + model.costShare, 0)).toBeCloseTo(1, 10);
  expect(result.keyModels.kB.find((model) => model.model === "model-b").costShare).toBeCloseTo(1 / 3, 10);
  expect(result.keyModels.kA.some((model) => model.model === "model-c")).toBe(false);
});

test("blank model names fall back to (未知模型) and zero-cost scopes stay finite", async () => {
  const records = [
    record({ t: "2025-01-01T00:10:00Z", callerKeyId: "k1", callerKeyName: "Key A", provider: "freechan", model: "", in: 1000 }),
    record({ t: "2025-01-01T00:20:00Z", callerKeyId: "k1", callerKeyName: "Key A", provider: "freechan", model: "   ", in: 2000 }),
    record({ t: "2025-01-01T00:30:00Z", callerKeyId: "k1", callerKeyName: "Key A", provider: "other", model: "no-such-model-xyz", in: 3000 }),
  ];
  const { result } = await runQuery(records, {
    currency: "usd",
    pricing: { source: "magpie-catalog", zeroCostProviders: ["freechan"] },
  });

  expect(result.models.map((model) => model.model).sort()).toEqual(["(未知模型)", "no-such-model-xyz"]);
  const unknown = result.models.find((model) => model.model === "(未知模型)");
  expect(unknown.calls).toBe(2);
  expect(unknown.cost).toBe(0);
  expect(unknown.costShare).toBe(0);
  expect(unknown.avgCostPerCall).toBe(0);
  expect(result.kpis.cost).toBe(0);
  for (const model of result.models) {
    expect(Number.isFinite(model.costShare)).toBe(true);
    expect(Number.isFinite(model.avgCostPerCall)).toBe(true);
    expect(model.costShare).toBe(0);
    expect(model.avgCostPerCall).toBe(0);
  }
  expect(result.keyModels.k1.map((model) => model.model).sort()).toEqual(["(未知模型)", "no-such-model-xyz"]);
  expect(result.keyModels.k1.every((model) => model.costShare === 0 && model.avgCostPerCall === 0)).toBe(true);
});

test("GET /api/usage prices Magpie catalog models and reports zero unpriced calls", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "key-usage-api-"));
  const configDir = path.join(root, "config");
  await fs.mkdir(configDir, { recursive: true });
  const usageRecord = record({
    callerKeyId: "k1",
    callerKeyName: "Key A",
    provider: "deepseek",
    model: "deepseek-v4.1-flash",
    in: 1000000,
  });
  await fs.writeFile(path.join(configDir, "usage.jsonl"), `${JSON.stringify(usageRecord)}\n`);

  const catalog = await magpieCache({
    models: {
      deepseek: {
        models: {
          "deepseek-v4.1-flash": { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } },
        },
      },
    },
    fx: { rate: 6.688 },
  });
  const service = await startServer({
    port: 0,
    input: { directory: configDir },
    cacheDir: path.join(root, "plugin-cache"),
    catalog,
  });

  try {
    const response = await fetch(
      `http://127.0.0.1:${service.port}/api/usage?from=2025-01-01&to=2025-01-02&tz=UTC`,
      { headers: { "X-Magpie-Plugin-Token": service.token } },
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.kpis.cost).toBeCloseTo(0.15 * 6.688, 10);
    expect(body.kpis.unpricedCalls).toBe(0);
    expect(body.keys[0].cost).toBeCloseTo(0.15 * 6.688, 10);
    expect(body.keys[0].unpricedCalls).toBe(0);
    expect(body.models[0].model).toBe("deepseek-v4.1-flash");
    expect(body.models[0].cost).toBeCloseTo(0.15 * 6.688, 10);
  } finally {
    await service.close();
  }
});
