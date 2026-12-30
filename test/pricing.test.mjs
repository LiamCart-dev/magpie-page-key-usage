import { test, expect } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CATALOG_RATES,
  catalogRate,
  createCatalogLoader,
  normalizeModelName,
  resolveUsdCny,
} from "../lib/catalog-rates.mjs";
import { createPricer } from "../lib/pricing.mjs";
import { normalizeOptions } from "../lib/config.mjs";

function rate(input, output = 0, cacheRead = 0, cacheWrite = 0, cacheWrite1h = 0) {
  return {
    inputPer1M: input,
    outputPer1M: output,
    cacheReadPer1M: cacheRead,
    cacheWrite5mPer1M: cacheWrite,
    cacheWrite1hPer1M: cacheWrite1h,
  };
}

function options(overrides = {}) {
  return normalizeOptions({
    currency: "usd",
    usdCny: 0,
    pricing: { source: "magpie-catalog", zeroCostProviders: [], providerMultipliers: {}, customRates: {} },
    ...overrides,
  });
}

function row(overrides = {}) {
  return {
    provider: "anonymous",
    model: "unknown-model",
    calls: 1,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    ...overrides,
  };
}

async function cacheDir(files = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "key-usage-pricing-"));
  for (const [relative, value] of Object.entries(files)) {
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
  }
  return root;
}

function loaderFor(root) {
  return createCatalogLoader({
    magpieCacheDir: root,
    configDir: path.join(root, "config"),
    opencodeCacheDir: path.join(root, "opencode-home"),
  });
}

test("model names normalize across provider prefixes, separators, dates and release suffixes", () => {
  for (const input of [
    "deepseek-v4.1-flash",
    "deepseek-v4-1-flash-261017",
    "deepseek/deepseek-v4.1-flash",
    "DeepSeek V4.1 Flash 1017",
    "deepseek-v4.1-flash-fast",
    " deepseek-v4.1-flash ",
  ]) {
    expect(normalizeModelName(input), input).toBe("deepseek-v4-1-flash");
  }
  expect(normalizeModelName("deepseek-v4-flash-ga-260731")).toBe("deepseek-v4-flash");
  expect(normalizeModelName("gemini-3-pro-preview")).toBe("gemini-3-pro");
  expect(normalizeModelName("openrouter/some-model")).toBe("some-model");
  expect(normalizeModelName("")).toBeNull();
  expect(normalizeModelName(null)).toBeNull();
  expect(catalogRate("claude-sonnet-4-5-20250929")).toEqual(CATALOG_RATES["claude-sonnet-4-5"]);
  expect(catalogRate("gpt-5")).toEqual(CATALOG_RATES["gpt-5"]);
  expect(catalogRate("not-a-model")).toBeNull();
});

test("models.json loads dynamically, prices normalized names and matches provider entries exactly", async () => {
  const root = await cacheDir({
    "models.json": {
      relay: {
        models: {
          "deepseek-v4.1-flash": { cost: rate(9, 9) },
          "glm-5.3-flash": { cost: rate(9, 9) },
        },
      },
      deepseek: {
        models: {
          "deepseek-v4.1-flash": { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } },
          "deepseek-v4-pro": { cost: { input: 0.66, output: 1.98, cache_read: 0.022 } },
        },
      },
      byteplus: {
        models: {
          "deepseek-v4-1-flash-261017": { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } },
        },
      },
      zhipuai: { models: { "glm-5.3-flash": { cost: { input: 0.12, output: 0.42, cache_read: 0.03 } } } },
      moonshotai: { models: { "kimi-k3.1-pro": { cost: { input: 2, output: 10, cache_read: 0.2, cache_write: 2 } } } },
      anthropic: { models: { "claude-sonnet-4-6": { cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } } } },
      openai: { models: { "gpt-6.2-astra": { cost: { input: 8, output: 40, cache_read: 0.4 } } } },
      openrouter: {
        models: {
          "deepseek/deepseek-v4.1-flash": { cost: rate(0.5, 0.5) },
          "moonshotai/kimi-k3.1-pro": { cost: rate(0.253, 8.1) },
        },
      },
    },
    "fxrate.json": { rate: 6.688, at: "2026-12-11T12:04:15.012895+08:00" },
  });
  const catalog = loaderFor(root);
  const pricer = createPricer(options({ currency: "cny" }), catalog);

  const cases = [
    ["deepseek", "deepseek-v4.1-flash", 0.15],
    ["byteplus", "deepseek-v4-1-flash-261017", 0.15],
    ["deepseek", "deepseek/deepseek-v4.1-flash", 0.15],
    ["deepseek", "DeepSeek V4.1 Flash 1017", 0.15],
    ["deepseek", "deepseek/deepseek-v4-pro", 0.66],
    ["zhipuai", "glm-5.3-flash", 0.12],
    ["moonshotai", "kimi-k3.1-pro", 2],
    ["anthropic", "claude-sonnet-4-6", 3],
    ["openai", "gpt-6.2-astra", 8],
    ["relay", "deepseek-v4.1-flash", 9],
    ["openrouter", "deepseek/deepseek-v4.1-flash", 0.5],
  ];
  for (const [provider, model, inputPer1M] of cases) {
    const priced = pricer.price(row({ provider, model, input: 1e6 }));
    expect(priced.unpricedCalls, `${provider}/${model}`).toBe(0);
    expect(priced.cost, `${provider}/${model}`).toBeCloseTo(inputPer1M * 6.688, 10);
  }

  expect(catalog.rate("DeepSeek V4.1 Flash 1017").inputPer1M).toBe(0.15);
  expect(catalog.fx()).toEqual({ rate: 6.688, source: "magpie-fxrate" });
});

test("dynamic catalog prefix fallback unwraps the rate object for derived model names", async () => {
  const root = await cacheDir({
    "models.json": {
      google: { models: { "gemini-4-argon": { cost: rate(1.25, 10) } } },
    },
  });
  const catalog = loaderFor(root);
  const model = "gemini-4-argon-high";
  const expected = rate(1.25, 10);

  const loaderRate = catalog.rate(model);
  expect(loaderRate).toEqual(expected);
  expect(Number.isFinite(loaderRate.inputPer1M)).toBe(true);

  const snapshotRate = catalog.snapshot().rate(model);
  expect(snapshotRate).toEqual(expected);
  expect(Number.isFinite(snapshotRate.inputPer1M)).toBe(true);

  const pricer = createPricer(options(), catalog);
  const result = pricer.price(row({ provider: "google", model, input: 1e6 }));
  expect(Number.isFinite(result.cost)).toBe(true);
  expect(result.cost).toBeGreaterThan(0);
  expect(result.cost).toBeCloseTo(1.25, 10);
  expect(result.unpricedCalls).toBe(0);
});

test("models/*.json and labs.json fill rates missing from models.json", async () => {
  const root = await cacheDir({
    "models/relay-only.json": {
      models: [{ ID: "relay-only-model", Price: { input: 2, output: 4, cache_read: 1 } }],
    },
    "labs.json": {
      "labhome/lab-only-model": { id: "lab-only-model", cost: { input: 0.5, output: 1 } },
    },
  });
  const catalog = loaderFor(root);

  expect(catalog.rate("relay-only-model")).toEqual(rate(2, 4, 1, 2, 2));
  expect(catalog.rate("lab-only-model")).toEqual(rate(0.5, 1, 0.5, 0.5, 0.5));

  const pricer = createPricer(options(), catalog);
  expect(pricer.price(row({ provider: "relay", model: "relay-only-model", input: 1e6 })).cost).toBeCloseTo(2, 10);
  expect(pricer.price(row({ provider: "labhome", model: "lab-only-model", input: 1e6 })).cost).toBeCloseTo(0.5, 10);
});

test("-free models cost zero until customRates sets a price", async () => {
  const catalog = loaderFor(await cacheDir());

  const freePricer = createPricer(options(), catalog);
  for (const model of ["hy4flash-free", "workbuddy/hy4flash-free", "some-model:free"]) {
    const priced = freePricer.price(row({ provider: "workbuddy", model, input: 1e6, output: 1e6 }));
    expect(priced).toEqual({ cost: 0, unpricedCalls: 0 });
  }

  const customPricer = createPricer(
    options({
      pricing: {
        source: "magpie-catalog",
        zeroCostProviders: [],
        providerMultipliers: {},
        customRates: { "hy4flash-free": rate(1) },
      },
    }),
    catalog,
  );
  expect(customPricer.price(row({ provider: "workbuddy", model: "hy4flash-free", input: 1e6 })).cost).toBeCloseTo(1, 10);
});

test("customRates prefer provider/model, then raw model, then normalized keys", async () => {
  const catalog = loaderFor(await cacheDir());
  const pricer = createPricer(
    options({
      pricing: {
        source: "magpie-catalog",
        zeroCostProviders: [],
        providerMultipliers: {},
        customRates: {
          "relay/my-model": rate(2),
          "my-model": rate(1),
          "Fancy Model 1017": rate(3),
        },
      },
    }),
    catalog,
  );

  expect(pricer.price(row({ provider: "relay", model: "my-model", input: 1e6 })).cost).toBeCloseTo(2, 10);
  expect(pricer.price(row({ provider: "other", model: "my-model", input: 1e6 })).cost).toBeCloseTo(1, 10);
  expect(pricer.price(row({ provider: "other", model: "fancy-model", input: 1e6 })).cost).toBeCloseTo(3, 10);
  expect(pricer.price(row({ provider: "other", model: "Fancy Model 1017", input: 1e6 })).cost).toBeCloseTo(3, 10);
});

test("damaged cache files degrade to the built-in catalog and 7.3 fallback rate", async () => {
  const root = await cacheDir({
    "models.json": "{ broken",
    "labs.json": "[]",
    "models/broken.json": "not json",
    "fxrate.json": "{ broken",
  });
  const catalog = loaderFor(root);

  expect(catalog.rate("gpt-5")).toBeNull();
  expect(catalog.fx()).toEqual({ rate: 7.3, source: "fallback" });
  const pricer = createPricer(options({ currency: "cny" }), catalog);
  expect(pricer.price(row({ provider: "openai", model: "gpt-5", input: 1e6 })).cost).toBeCloseTo(1.25 * 7.3, 10);
  const unknown = pricer.price(row({ provider: "openai", model: "no-such-model", input: 1e6 }));
  expect(unknown.cost).toBe(0);
  expect(unknown.unpricedCalls).toBe(1);
});

test("catalog and fxrate reload when file mtime changes", async () => {
  const root = await cacheDir({
    "models.json": { deepseek: { models: { "hot-model": { cost: { input: 1, output: 0 } } } } },
    "fxrate.json": { rate: 6.688 },
  });
  const catalog = loaderFor(root);

  expect(catalog.rate("hot-model").inputPer1M).toBe(1);
  expect(catalog.fx().rate).toBe(6.688);

  const modelsFile = path.join(root, "models.json");
  const fxFile = path.join(root, "fxrate.json");
  await fs.writeFile(
    modelsFile,
    JSON.stringify({
      deepseek: {
        models: {
          "hot-model": { cost: { input: 2, output: 0 } },
          "new-model": { cost: { input: 3, output: 0 } },
        },
      },
    }),
  );
  await fs.writeFile(fxFile, JSON.stringify({ rate: 7.1 }));
  const future = new Date(Date.now() + 5000);
  await fs.utimes(modelsFile, future, future);
  await fs.utimes(fxFile, future, future);

  expect(catalog.rate("hot-model").inputPer1M).toBe(2);
  expect(catalog.rate("new-model").inputPer1M).toBe(3);
  expect(catalog.fx()).toEqual({ rate: 7.1, source: "magpie-fxrate" });
});

test("usdCny resolution prefers explicit positive values, then fxrate, then 7.3", async () => {
  expect(resolveUsdCny(7.5, { rate: 6.688, source: "magpie-fxrate" })).toEqual({ rate: 7.5, source: "option" });
  expect(resolveUsdCny(0, { rate: 6.688, source: "magpie-fxrate" })).toEqual({ rate: 6.688, source: "magpie-fxrate" });
  expect(resolveUsdCny(0, { rate: 7.3, source: "fallback" })).toEqual({ rate: 7.3, source: "fallback" });
  expect(resolveUsdCny(undefined, null)).toEqual({ rate: 7.3, source: "fallback" });

  const staticCatalog = loaderFor(await cacheDir());
  const fxCatalog = loaderFor(await cacheDir({ "fxrate.json": { rate: 6.688 } }));
  const configured = createPricer(options({ currency: "cny", usdCny: 7.5 }), fxCatalog);
  const automatic = createPricer(options({ currency: "cny" }), fxCatalog);
  const missing = createPricer(options({ currency: "cny" }), staticCatalog);
  const input = 1e6;
  expect(configured.price(row({ model: "claude-sonnet-4-5", input })).cost).toBeCloseTo(3 * 7.5, 10);
  expect(automatic.price(row({ model: "claude-sonnet-4-5", input })).cost).toBeCloseTo(3 * 6.688, 10);
  expect(missing.price(row({ model: "claude-sonnet-4-5", input })).cost).toBeCloseTo(3 * 7.3, 10);
});

test("provider exact index and servedModel take precedence over other providers' catalog entries", async () => {
  const root = await cacheDir({
    "models/224.json": {
      models: [
        {
          ID: "deepseek-v4.1-flash-1214",
          Provider: "",
          Price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: 0 },
        },
      ],
    },
    "models.json": {
      alibaba: {
        models: {
          "deepseek-v4.1-flash-1214": { cost: { input: 0.3, output: 1.2, cache_read: 0.006 } },
        },
      },
    },
  });
  const catalog = loaderFor(root);
  const pricer = createPricer(options(), catalog);
  const servedRow = row({
    provider: "224",
    model: "auto/deepseek-v4.1-flash",
    servedModel: "deepseek-v4.1-flash-1214",
    input: 1e6,
  });
  expect(pricer.price(servedRow).unpricedCalls).toBe(0);
  expect(pricer.price(servedRow).cost).toBeCloseTo(0.15, 10);
  expect(catalog.rateFor(servedRow).inputPer1M).toBe(0.15);
  expect(pricer.price(row({ provider: "224", model: "deepseek-v4.1-flash-1214", input: 1e6 })).cost).toBeCloseTo(0.15, 10);
  expect(pricer.price(row({ provider: "alibaba", model: "deepseek-v4.1-flash-1214", input: 1e6 })).cost).toBeCloseTo(0.3, 10);
  expect(pricer.price(row({ provider: "unknown", model: "auto/deepseek-v4.1-flash", servedModel: "deepseek-v4.1-flash-1214", input: 1e6 })).cost).toBeCloseTo(0.15, 10);
});


test("providers-state listings price models with long-context tiers, 1-hour cache writes and weekday peak hours", async () => {
  const root = await cacheDir({
    "providers-state.json": {
      providers: {
        providers: [
          {
            id: "opencode-go",
            models: [
              {
                id: "deepseek-v4.1-flash",
                list: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: 0, peak: "weekdays" },
                peakHours: { hours: [[1, 4], [6, 10]] },
              },
              {
                id: "claude-haiku-5-5",
                list: {
                  input: 0.1,
                  output: 0.5,
                  cache_read: 0.01,
                  cache_write: 0.125,
                  cache_write_1h: 0.2,
                  tiers: [
                    {
                      above: 100000,
                      input: 0.5,
                      output: 2.5,
                      cache_read: 0.05,
                      cache_write: 0.625,
                      cache_write_1h: 1,
                    },
                  ],
                },
                peakHours: null,
              },
            ],
          },
        ],
      },
    },
  });
  const pricer = createPricer(options(), loaderFor(root));
  const peak = Date.parse("2026-12-28T02:00:00Z");
  const offPeak = Date.parse("2026-12-28T05:00:00Z");
  const weekend = Date.parse("2026-12-26T02:00:00Z");
  const deepseek = row({ provider: "opencode-go", model: "deepseek-v4.1-flash", input: 1e6 });
  expect(pricer.price(deepseek, peak).cost).toBeCloseTo(0.3, 10);
  expect(pricer.price(deepseek, offPeak).cost).toBeCloseTo(0.15, 10);
  expect(pricer.price(deepseek, weekend).cost).toBeCloseTo(0.15, 10);

  const small = row({ provider: "opencode-go", model: "claude-haiku-5-5", input: 100000 });
  expect(pricer.price(small).cost).toBeCloseTo(0.01, 10);
  const large = row({ provider: "opencode-go", model: "claude-haiku-5-5", input: 100001 });
  expect(pricer.price(large).cost).toBeCloseTo(0.0500005, 10);
  const cacheWrite = row({
    provider: "opencode-go",
    model: "claude-haiku-5-5",
    cacheWrite: 1e6,
    cacheWrite1h: 1e6,
  });
  expect(pricer.price(cacheWrite).cost).toBeCloseTo(1, 10);
});

test("models.dev tiers and context_over_200k charge the whole request at the crossed rate", async () => {
  const root = await cacheDir({
    "models.json": {
      openai: {
        models: {
          "gpt-6.1-sol": {
            cost: {
              input: 2,
              output: 10,
              cache_read: 0.1,
              cache_write: 2.5,
              tiers: [{ input: 4, output: 15, cache_read: 0.2, cache_write: 5, tier: { type: "context", size: 272000 } }],
            },
          },
          "grok-4.6": {
            cost: {
              input: 2,
              output: 6,
              cache_read: 0.5,
              context_over_200k: { input: 4, output: 12, cache_read: 1 },
            },
          },
        },
      },
    },
  });
  const pricer = createPricer(options(), loaderFor(root));
  const under = row({ provider: "codex", model: "gpt-6.1-sol", input: 272000 });
  expect(pricer.price(under).cost).toBeCloseTo(272000 * 2 / 1e6, 10);
  const over = row({ provider: "codex", model: "gpt-6.1-sol", input: 272000, cacheRead: 1 });
  expect(pricer.price(over).cost).toBeCloseTo((272000 * 4 + 1 * 0.2) / 1e6, 10);
  const grok = row({ provider: "grok", model: "grok-4.6", input: 100000, cacheRead: 100001 });
  expect(pricer.price(grok).cost).toBeCloseTo((100000 * 4 + 100001 * 1) / 1e6, 10);
});

test("v2 catalog, user model prices and maker canonical matching resolve special providers", async () => {
  const root = await cacheDir({
    "v2.json": {
      typesafe: {
        models: {
          "jev-latest": {
            canonical_id: "typesafe/jev-latest",
            cost: { text: { input: { price: 0.042 }, output: { price: 0 } } },
          },
        },
      },
    },
    "labs.json": {
      "deepseek/deepseek-v4.1-flash": { id: "deepseek/deepseek-v4.1-flash" },
    },
    "models.json": {
      deepseek: {
        models: {
          "deepseek-v4-flash": {
            canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
            cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
          },
        },
      },
    },
    "config/settings.json": {
      modelPrices: {
        "moma/deepseek-v4.1-flash-1017": {
          input: 0.1192,
          output: 0.4768,
          cache_read: 0.002384,
          cache_write: 0.1192,
        },
      },
    },
  });
  const pricer = createPricer(options(), loaderFor(root));
  const typesafe = row({ provider: "typesafe", model: "jev-latest", servedModel: "jev-1.14.0", input: 1e6 });
  expect(pricer.price(typesafe)).toEqual({ cost: 0.042, unpricedCalls: 0 });
  const moma = row({ provider: "moma", model: "deepseek-v4.1-flash-1017", input: 1e6 });
  expect(pricer.price(moma).cost).toBeCloseTo(0.1192, 10);
  const raccoon = row({
    provider: "raccoon",
    model: "sn-deepseek-v4-1-flash-1017",
    servedModel: "sn-deepseek-v4-1-flash-1017",
    input: 1e6,
  });
  expect(pricer.price(raccoon)).toEqual({ cost: 0.15, unpricedCalls: 0 });
});

test("maker prices do not inherit the maker provider's peak window", async () => {
  const root = await cacheDir({
    "providers-state.json": {
      providers: {
        providers: [
          {
            id: "deepseek",
            models: [
              {
                id: "deepseek-flash",
                list: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: 0, peak: "deepseek" },
                peakHours: { hours: [[1, 4], [6, 10]] },
              },
            ],
          },
        ],
      },
    },
    "labs.json": { "deepseek/deepseek-flash": { id: "deepseek/deepseek-flash" } },
  });
  const pricer = createPricer(options(), loaderFor(root));
  const peak = Date.parse("2026-12-28T02:00:00Z");
  const direct = row({ provider: "deepseek", model: "deepseek-flash", input: 1e6 });
  expect(pricer.price(direct, peak).cost).toBeCloseTo(0.3, 10);
  const relay = row({ provider: "linkai-direct-claude", model: "deepseek-flash", input: 1e6 });
  expect(pricer.price(relay, peak).cost).toBeCloseTo(0.15, 10);
});

test("priority service tier doubles the call and per-record detail counts unpriced media calls", async () => {
  const root = await cacheDir({
    "models.json": {
      openai: { models: { "gpt-6.1-sol": { cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 } } } },
    },
  });
  const pricer = createPricer(options(), loaderFor(root));
  const priority = row({ provider: "codex", model: "gpt-6.1-sol", tier: "priority", input: 1000, output: 0 });
  expect(pricer.price(priority).cost).toBeCloseTo(0.004, 10);
  const fast = row({ provider: "codex", model: "gpt-6.1-sol", tier: "fast", input: 1000, output: 0 });
  expect(pricer.price(fast).cost).toBeCloseTo(0.002, 10);
  const media = row({
    provider: "grok",
    model: "grok-imagine-image-quality",
    calls: 0,
    records: [[0, 0, 0, 0, 0, 1]],
  });
  expect(pricer.price(media)).toEqual({ cost: 0, unpricedCalls: 1 });
  const unknown = row({
    provider: "qoder-cn",
    model: "hmodel",
    calls: 0,
    records: [
      [100, 10, 0, 0, 0, 0],
      [0, 0, 5, 0, 0, 0],
    ],
  });
  expect(pricer.price(unknown)).toEqual({ cost: 0, unpricedCalls: 1 });
});

test("corrupt catalog files and malformed entries degrade gracefully without NaN", async () => {
  const root = await cacheDir({
    "providers-state.json": "{ broken json",
    "v2.json": "not json",
    "config/settings.json": JSON.stringify({
      modelPrices: {
        "bad/model": { input: -1, output: "x" },
        "moma/good-model": { input: 1, output: 2, cache_read: 0.1, cache_write: 1 },
      },
    }),
    "models.json": {
      broken: { models: { "bad-model": { cost: { input: "nope", output: 2 } } } },
      relay: { models: { "model-a": { cost: { input: 0.5, output: 1.5, cache_read: 0.05 } } } },
    },
  });
  const pricer = createPricer(options(), loaderFor(root));
  const relay = row({ provider: "relay", model: "model-a", input: 1e6 });
  const relayPrice = pricer.price(relay);
  expect(relayPrice.cost).toBeCloseTo(0.5, 10);
  expect(relayPrice.unpricedCalls).toBe(0);
  const good = row({ provider: "moma", model: "good-model", input: 1e6 });
  expect(pricer.price(good)).toEqual({ cost: 1, unpricedCalls: 0 });
  const bad = row({ provider: "moma", model: "bad-model", calls: 2, input: 10 });
  expect(pricer.price(bad)).toEqual({ cost: 0, unpricedCalls: 2 });
  const brokenProvider = row({ provider: "broken", model: "bad-model", calls: 1, input: 10 });
  expect(pricer.price(brokenProvider)).toEqual({ cost: 0, unpricedCalls: 1 });
  const missingV2 = row({ provider: "typesafe", model: "jev-latest", calls: 1, input: 10 });
  expect(pricer.price(missingV2)).toEqual({ cost: 0, unpricedCalls: 1 });
  expect(Number.isNaN(relayPrice.cost)).toBe(false);
});
