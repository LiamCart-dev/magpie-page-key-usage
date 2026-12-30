# magpie-page-key-usage

Magpie 标准插件「Key 用量分析 / Key Usage」。插件由 Magpie Bun plugin-host 托管运行，在宿主机本地只读消费 Magpie 配置目录下的 `usage.jsonl`、`usage-archive/*.jsonl.gz` 与 `caller-keys.json`，维护增量索引缓存，并通过仅绑定 `127.0.0.1` 的本地 HTTP 服务提供按 Caller Key 的 Token 用量、可配置估算花费与规则诊断结果。Token 与花费口径对齐 Magpie 网关统计，默认包含无 Key 请求。

前端页面由 `page/` 的沙盒启动页与 `ui/` 的看板组成，由本地服务在同一个端口提供，不引入任何外部 CDN 或前端构建依赖。

## 运行

```sh
bun run start                    # 手动启动，默认 127.0.0.1:3496
bun test                         # 单元、构建与 E2E 测试
bun test test/ui-state.test.mjs  # 纯函数单测
bun test test/ui-server-port.test.mjs  # 端口重试、复用与接管
bun test test/e2e.test.mjs       # 真实浏览器 E2E（需要本机 Chrome）
npm pack --dry-run               # 校验打包内容
```

Magpie 宿主加载 `index.mjs` 并调用 `server(input, options)`，服务监听成功后该调用返回 `{ ok: true, port }`。模块导入本身无副作用，不监听端口、不写文件。

### 端口竞争与接管

`startUiServer` 先启动内部 `backend`（随机本地端口），再在目标端口监听前端服务，目标端口默认 3496：

- 端口被旧宿主短暂占用时，每 100ms 重试绑定，最多 16 次（1.6 秒）。旧宿主释放端口后重试绑定成功。
- 重试期间探测占用端口的 `GET /health`。响应为 `{ ok: true, plugin: "magpie-page-key-usage" }` 时判定为同插件实例，关闭本次启动的临时 `backend`，返回 `reused: true` 与占用端口，不再创建第二个前端监听。
- 复用后每 1 秒尝试接管端口。持有端口的旧宿主退出后，本次实例重新监听该端口、启动新的 `backend`，并继续提供 `/health` 与 `/api/*`。接管定时器调用 `unref()`，`close()` 清除定时器并关闭接管的前后端。
- 端口被其他 HTTP 服务占用时拒绝复用，关闭临时 `backend`，抛出 `code = "EADDRINUSE"` 的错误，消息包含端口号；不改绑随机端口。

## 数据源

| 项 | 规则 |
|---|---|
| 配置目录 | `input.directory` → `MAGPIE_CONFIG_DIR` → `~/.config/magpie` |
| 活跃调用记录 | `<配置目录>/usage.jsonl`，每行一个 Magpie `Record` |
| 归档调用记录 | `<配置目录>/usage-archive/*.jsonl.gz`，按文件名升序流式读取并与活跃记录合并 |
| Key 名称 | `<配置目录>/caller-keys.json`，数组元素 `{ id, name }` |
| 索引缓存 | `MAGPIE_KEY_USAGE_CACHE_DIR` → `~/.cache/magpie/key-usage/` |
| 计费设置 | `<缓存目录>/options.json`（带 `version`），由旧版迁移或 `POST /api/options` 写入 |
| Magpie 缓存目录 | `MAGPIE_CACHE_DIR` → `~/.cache/magpie`，只读解析目录价表、峰值时段与汇率 |
| 目录价表 | `<Magpie 缓存目录>/providers-state.json`、`models/*.json`、`models.json`、`v2.json`、`labs.json`、`<配置目录>/settings.json` 的 `modelPrices`，以及 `~/.cache/opencode/models.json` |
| 默认汇率 | `<Magpie 缓存目录>/fxrate.json`，结构 `{ rate, at }` |

`usage.jsonl` 与 `caller-keys.json` 只读，服务不写入配置目录。目录价表文件同样只读；任一文件缺失或 JSON 损坏时跳过该文件，继续使用其余来源与内置价表。

### 目录价表加载

计费时按 Magpie 相同顺序解析价格：

1. `<配置目录>/settings.json` 的 `modelPrices`：先匹配 `provider/model`，再匹配 `*/model` 与裸模型名。
2. 供应商目录：`providers-state.json` 中该供应商的模型 `list`（含 `tiers`、`peak` 与 `peakHours`）、`models/*.json` 的 `Price`、`models.json` 的供应商条目、`v2.json` 的供应商条目。
3. Maker 目录：由 `labs.json` 与 `models.json`/`v2.json` 的 `canonical_model_id`/`canonical_id` 定位官方 maker 供应商后查询；`labs.json` 条目自带 `cost` 时也作为兜底。
4. 插件内置 `lib/catalog-rates.mjs` 静态快照。

同一供应商内先精确匹配模型 ID，再按规范化模型名匹配；`servedModel` 在 `model` 未命中后回退。模型名规范化依次执行：转小写；去除最后一个 `provider/` 前缀；空白、`.`、`_` 转 `-` 并合并连续 `-`；剥离发布后缀 `-ga-\d{6,8}`、`-preview`、`-fast`、`-\d{4,8}`；匹配时额外尝试剥离 `-minimal`/`-low`/`-medium`/`-high`/`-xhigh` 与 `sn-` 前缀。因此 `deepseek-v4.1-flash`、`deepseek-v4-1-flash-261017`、`deepseek/deepseek-v4.1-flash`、`DeepSeek V4.1 Flash 1017` 与 `sn-deepseek-v4-1-flash-1017` 可归一到同一价目。

`providers-state.json` 模型条目可带长上下文阶梯 `tiers: [{ above, input, output, cache_read, cache_write, cache_write_1h }]`（`models.json` 使用 `cost.tiers[].tier.size` 或 `context_over_200k`）；请求 prompt（`input + cache_read + cache_write`）严格大于 `above` 时，整条请求按该阶梯单价计费。`tier_served`/`tier_sent` 归并为计费档位：`served` 为空或 `auto` 时取 `sent`，`default`/`standard`/`auto` 视为标准档；`priority` 按 2 倍计价，`fast` 在目录未提供单独阶梯价时保持标准价。`providers-state.json` 中带 `peak` 的模型在 UTC 工作日 `peakHours.hours` 区间内按 2 倍计价；该峰值窗口只属于该供应商，maker 回退价格不继承。

每个文件记录 `mtimeMs` 与 `size`，文件变化后下一次查询自动重建索引；单次请求内复用已解析的索引，不重复解析数 MB JSON。

### 增量索引

索引文件 `usage-index.json` 当前为 `version: 3`，结构包含活跃日志与归档日志两部分：

```ts
type CacheMeta = {
  version: 3;
  sourcePath: string;
  inode: number;
  fileSize: number;
  byteOffset: number;
  updatedAt: string;
};

type ArchiveEntry = {
  inode: number;
  size: number;
  mtimeMs: number;
  skippedLines: number;
  buckets: Record<string, Record<string, BucketRow>>;
};

type UsageIndexCache = {
  version: 3;
  meta: CacheMeta;
  archives: Record<string, ArchiveEntry>;
  skippedLines: number;
  buckets: Record<string, Record<string, BucketRow>>;
};
```

- 归档：扫描 `usage-archive/*.jsonl.gz` 并按文件名升序流式解压；每个文件按 `inode/size/mtimeMs` 缓存解析分桶，未变化时直接复用，目录缺失或单个文件损坏时跳过该文件，不影响其余归档与活跃日志。`bucketsInRange` 会合并归档与活跃分桶，活跃日志轮转后历史归档仍保留。
- 活跃日志：首次查询全量解析；后续只读取 `byteOffset` 之后的新字节。文件 `inode` 变化或当前 `fileSize < byteOffset` 时重建活跃分桶，不重置归档分桶。未换行结尾的残行不消费，待下次扫描读取完整行。
- 版本迁移：旧版 `usage-index.json`（`version < 3`）在首次查询时自动忽略并重建为 `version: 3`，无需手工清理缓存。
- 记录过滤：`source ∈ {probe, mcp, search}`、`kind ∈ {model_list, provider_test, mcp}`、`rejected === true` 或空 `provider` 且 `status >= 400` 的记录在入库时忽略。`handed_on === true` 的记录不计入 `calls` 与 `errors`，但其 Token 计入分项与总计；`status === 499` 保留为调用，其中 `err_type === "agent_canceled"` 或 `err === "the agent canceled the request"` 视为取消不计错误，其余 499（如 magpie 自身停止等待）计错误。错误条件为 `(status >= 400 || err !== "") && !canceled`，包括 `status = 200` 但带 `err` 的失败调用。非法 JSON、非对象或 `t` 无效的行跳过并累计 `skippedLines`。
- 分桶：解析结果按 15 分钟对齐的 UTC 时间桶保存，查询时按请求的 IANA 时区归并为自然日；15 分钟对齐覆盖现代时区的全部 15 分钟整数倍偏移，日界与桶界一致。分桶行按 `tier` 拆分，并保存仅含计费相关字段的逐记录明细 `records: [input, output, cacheRead, cacheWrite, cacheWrite1h, flags]`，使长上下文阶梯、峰值时段、`priority` 档位与 `unpricedCalls` 能按单条调用精确计算。

## 服务安全

- 只监听 `127.0.0.1:<port>`。
- `Host` 闭集：`127.0.0.1:<port>`、`localhost:<port>`、`[::1]:<port>`，其余返回 `403`。
- `/api/*` 要求每次启动生成的随机口令，接受 Header `X-Magpie-Plugin-Token` 与查询参数 `token`；缺失或错误返回 `401`。
- 所有响应带 `Cache-Control: no-store` 与 `X-Content-Type-Options: nosniff`。
- 沙盒页面来源为 `Origin: null`，`OPTIONS /api/*` 预检返回 `204` 并放行该来源；口令仍由实际请求校验。

## HTTP API

| 方法与路径 | 返回 |
|---|---|
| `GET /health` | `{ "ok": true, "plugin": "magpie-page-key-usage" }` |
| `GET /api/usage` | 区间聚合 JSON |
| `GET /api/export.csv` | UTF-8 BOM + 11 列 CSV |
| `GET /api/options` | `PluginOptions` |
| `POST /api/options` | 校验并持久化 `PluginOptions`，返回新值 |

`/api/usage` 与 `/api/export.csv` 查询参数：

```
from=YYYY-MM-DD&to=YYYY-MM-DD&tz=<IANA>&currency=cny|usd&usdCny=<num>&includeAnonymous=0|1
```

缺省 `from` 为 `1970-01-01`，缺省 `to` 为请求时区当天，缺省 `tz` 为宿主机时区。`usdCny=0` 表示跟随 Magpie `fxrate.json`；`includeAnonymous` 未指定时使用 `PluginOptions.includeAnonymous`（默认 `true`）。非法日期、`from > to`、非法时区、非法货币或汇率返回 `400` JSON。`/api/usage` 无命中记录时返回 `200`，`keys` 为空、KPI 全为 `0`。

`PluginOptions`：

```ts
type PluginOptions = {
  port: number;
  currency: "cny" | "usd";
  usdCny: number; // 0 表示读取 <Magpie 缓存目录>/fxrate.json
  includeAnonymous: boolean;
  pricing: {
    source: "magpie-catalog";
    zeroCostProviders: string[];
    providerMultipliers: Record<string, number>;
    customRates: Record<string, {
      inputPer1M: number;
      outputPer1M: number;
      cacheReadPer1M: number;
      cacheWrite5mPer1M: number;
      cacheWrite1hPer1M: number;
    }>;
  };
};
```

`/api/usage` 响应字段：

```json
{
  "ok": true,
  "plugin": "magpie-page-key-usage",
  "range": { "from": "...", "to": "...", "tz": "...", "fromMs": 0, "toMs": 0 },
  "options": {
    "currency": "cny",
    "usdCny": 0,
    "effectiveUsdCny": 6.71205,
    "usdCnySource": "magpie-fxrate",
    "includeAnonymous": true
  },
  "kpis": {},
  "keys": [],
  "models": [],
  "keyModels": {},
  "providers": [],
  "days": [],
  "heat": [],
  "diagnostics": { "status": "normal", "items": [] },
  "source": {}
}
```

- `options`：`currency`、请求/持久化的 `usdCny`、生效汇率 `effectiveUsdCny`、来源 `usdCnySource`（`option` / `magpie-fxrate` / `fallback`）与 `includeAnonymous`。
- `kpis`：`activeKeys`、`activeDays`、`anonymousCalls`、`calls`、`errors`、`errorRate`、`input`、`output`、`cacheRead`、`cacheWrite`、`cacheWrite5m`、`cacheWrite1h`、`totalTokens`、`totalTokensWithCache`、`hitRate`、`cost`、`unpricedCalls`、`contextAvg`、`contextP90`、`cacheUnknownInput`、`cacheUnknownCalls`。
- `keys`：每个 Key 的同类指标，另有 `key`、`keyId`、`keyName`、`firstSeen`、`lastSeen`；匿名请求归入固定键 `key = "__anonymous__"` 与 `keyName = "(无 Key)"`。
- `models`：按模型聚合的同类指标，另含 `costShare`（当前区间总花费 > 0 时为 `cost / 总花费`，否则 `0`）与 `avgCostPerCall`（`calls > 0` 时为 `cost / calls`，否则 `0`）；默认按 `cost` 降序、同值按 `model` 升序。空白模型名归入 `"(未知模型)"`。
- `keyModels`：以 `keys[].key` 为键的逐 Key 模型列表，字段与 `models` 相同，`costShare` 以该 Key 总花费为分母。
- `providers`：按供应商聚合的同类指标。
- `days`：自然日序列，含 `date`、`calls`、`errors`、Token 分项、`totalTokens`、`totalTokensWithCache`、`cost`。
- `heat`：`{ key, keyId, keyName, cells: [{ date, calls, totalTokens, totalTokensWithCache, cost }] }`。
- `source`：索引状态，含 `path`、`rebuilt`、`bytesRead`、`records`、`skippedLines`、`meta` 与 `archives`（归档目录、文件数、失败数、字节数、解析记录数、跳过行数、本次解压数）。

CSV 共 11 列，`total_tokens` 与 `/api/usage` 的 `totalTokens` 一致（`in + out`）：

```
key, calls, input, output, cache_read, cache_write_5m, cache_write_1h, total_tokens, hit_rate, cost, errors
```

## 计费口径

Token 定义：

- `totalTokens = in + out`（不含缓存读写，对齐 Magpie 网关统计）
- `totalTokensWithCache = in + out + cache_read + cache_write`
- `cacheWrite5m = max(0, cache_write - cache_write_1h)`，`cacheWrite1h = cache_write_1h`
- `hitRate` 仅统计 `cache_unknown !== true` 的记录：`cache_read / (in + cache_read + cache_write)`，分母为 `0` 时返回 `0`

费用优先级（命中即停止）：

1. `pricing.zeroCostProviders` 命中供应商：费用 `0`，Token 照常计入。
2. `pricing.customRates` 命中：先按 `provider/model`、`provider/servedModel` 与原始键精确匹配，再按规范化模型名匹配 `model` / `servedModel`。
3. 规范化模型名以 `-free` 或 `:free` 结尾：费用 `0`，未定价调用 `0`。
4. Magpie 本地目录价表：按上文目录价表加载顺序解析；命中价目后按 prompt 选择长上下文阶梯、按计费档位（`priority` 2 倍）与供应商峰值时段（2 倍）调整单价。
5. 插件内置 `lib/catalog-rates.mjs` 静态快照。
6. 命中价目后乘以 `pricing.providerMultipliers[provider]`，默认 `1.0`。

模型未命中价表时费用为 `0`，并对每条可计费记录累计 `unpricedCalls`：`input + output > 0`，或 `operation ∈ {generate_content, transcriptions, translations, speech}` 且 `0 < status < 400` 的媒体调用；仅有缓存读写的记录不计未定价，不产生 `NaN`。价目统一为 USD/1M Token，`currency = "cny"` 时乘以有效汇率（`currency = "usd"` 时乘 `1`）。

汇率解析：

- `usdCny > 0`：使用显式值，来源 `option`。
- `usdCny === 0` 或未配置：读取 `<Magpie 缓存目录>/fxrate.json` 的正数 `rate`，来源 `magpie-fxrate`。
- `fxrate.json` 缺失、无法解析或 `rate` 非正数：回退 `7.3`，来源 `fallback`。

`/api/usage` 在 `options.effectiveUsdCny` 与 `options.usdCnySource` 返回生效结果。`options.json` 带 `version: 2`：无版本号旧文件首次加载时幂等迁移为 `includeAnonymous: true`、`usdCny: 0`，并完整保留 `zeroCostProviders`、`providerMultipliers` 与 `customRates`；带新版本号的文件视为用户显式保存，后续启动不覆盖其 `includeAnonymous` 与 `usdCny` 选择。服务启动不再把运行时端口回写到 `options.json`，运行时监听端口与持久化配置解耦。

## 规则诊断

6 条规则均未触发时 `status = "normal"`（指标正常），否则 `status = "warning"`：

| id | 触发条件 |
|---|---|
| `low_cache_hit` | 加权命中率 `< 0.93`，且存在可统计命中率的 Token |
| `high_context` | 平均上下文 `> 250000` Token，附跨日合并的 P90 |
| `high_error_rate` | 非 2xx 占比 `> 0.02` |
| `high_reasoning` | 满足 `reasoning > 0`、`reasoning_hidden` 或 `effort !== ""` 的请求占比 `> 0.5` |
| `missing_session` | 缺失 `session` 的请求占比 `> 0.8` |
| `daily_spike` | 活跃日 `>= 3` 且峰值日 Token `> 2.2 ×` 活跃日均 |

上下文 P90 使用可合并的对数分桶直方图，跨日查询时先合并分桶再取分位。

## 关键归因

- Key 显示名优先取记录的 `callerKeyName`；为空时用 `callerKeyId` 查询 `caller-keys.json`；仍无名称时使用 `callerKeyId`。
- 无 `callerKeyId` 且无 `callerKeyName` 的记录归为匿名；`includeAnonymous = false` 时剔除（`kpis.anonymousCalls` 仍记录区间内匿名调用数），`true` 时归入 `(无 Key)`，聚合键固定为 `__anonymous__`，可将匿名组作为单个分组筛选。
- 早期 Magpie 记录缺失 `cache_write_1h`、`cache_unknown`、`session`、`callerKeyName` 时按 `0` / `false` / 空串兜底，解析不抛异常。

## 前端页面

`package.json` 声明 `magpie.page.file = page/index.html` 与 `magpie.page.service`：

1. `page/index.html` 加载 Magpie 注入的 `_magpie/bridge.js` 与 `page/boot.js`。
2. `page/boot.js` 读取 `magpie.ready`、`magpie.options.get()` 与 `magpie.service`，跟随主题与语言；`magpie.service` 非空时按该基址跳转，桌面直连时回退到 `http://localhost:<port>/`。服务 5 秒未响应时显示错误与「重试连接」。
3. `lib/ui-server.mjs` 在前端端口提供 `ui/index.html`、`ui/app.mjs`、`ui/state.mjs`、`ui/styles.css`、`ui/bridge.js` 与 `page/icon.svg`，并把 `/health` 与 `/api/*` 转发给 `lib/server.mjs` 的本地服务。前端 HTML 注入每次启动生成的口令，页面请求通过 `X-Magpie-Plugin-Token` 携带。`lib/server.mjs` 的接口与安全实现未改动。
4. 页面导航到服务基址后，`ui/bridge.js` 继续承接 `onTheme`、`onVisibility`、`options.get`、`options.set`。未设置 `magpie.service` 时，看板的 API 调用使用当前页面的相对路径，兼容 `_magpie/service/` 反代前缀。

看板交互：

- 顶部控制栏包含 5 项时间预设（今日、近7天、近30天、本月、全部有效日志）、`from ~ to` 自定义区间、匿名范围分段开关 `#anon-switch`（默认「含无 Key」，与抽屉 `#opt-anon` 双向同步，点击后更新 `state.includeAnonymous` 并刷新 `/api/usage`）、货币切换、计费抽屉与导出 CSV。
- 4 个 KPI：活跃 Key 数、区间总 Token、估算总花费、加权命中率。区间总 Token 主值为 `in + out`，副文案列出输入、输出与含缓存总计；Key 明细与模型明细的总 Token 列悬浮提示同样展示含缓存总计。
- 6 维度排行条：总 Token、估算花费、未命中新输入、输出 Token、调用次数、缓存命中率；点击排行条或明细行切换 `selectedKey`，联动过滤明细表、热力矩阵与诊断卡，chip「×」或再次点击清除。
- 11 列可排序明细表与合计行，列与 CSV 契约一致：`key`、`calls`、`input`、`output`、`cache_read`、`cache_write_5m`、`cache_write_1h`、`total_tokens`、`hit_rate`、`cost`、`errors`。估算花费列悬浮显示 Token 与未定价调用组成。
- 模型用量对比：位于 Key 用量明细之后、热力矩阵之前；6 维排行条（估算花费、总 Token、调用次数、平均单次成本、费用占比、缓存命中率）与 13 列可排序明细表（`model`、`calls`、`cost`、`costShare`、`avgCostPerCall`、`totalTokens`、`hitRate`、`input`、`output`、`cacheRead`、`cacheWrite5m`、`cacheWrite1h`、`errors`），默认按估算花费降序；选中 Key 时仅展示 `keyModels[key]`，副标题显示过滤范围。模型视图仅保留 `totalTokens` 为有限正数的模型（免费或未定价但有 Token 消耗的模型保留，零 Token、负值、缺失与非数值模型隐藏），`modelTotals` 仅汇总保留模型；过滤后无模型时排行条与明细表显示「所选筛选条件下暂无有用量的模型」，表尾为「合计（0 个模型）」。
- 热力矩阵：区间不超过 31 天按自然日分列，超过 31 天按 `YYYY-Www` 自然周聚合。
- 计费抽屉：汇率、无 Key 请求范围、零费通道、通道倍率 JSON、自定义费率 JSON。汇率输入允许 `min="0"`，保存 `0` 后展示当前 `effectiveUsdCny` 与来源提示并继续跟随 Magpie 实时汇率，切换时间预设、Key 筛选、匿名范围或货币时持续携带 `usdCny=0` 而不回退到 `7.3`。保存同时写入 `POST /api/options` 与 `magpie.options.set`，以静默刷新重算并保留旧数据。
- 状态矩阵：加载占位、空区间空态、服务错误态与对应唯一 CTA；Key 名与所有动态文本使用 DOM 文本节点渲染，不使用 `innerHTML`。
- 视觉验收：`test/e2e.test.mjs` 在真实 Chrome 的 1440×900 视口校验亮/暗双主题截图，并检查整页无横向溢出、文本对比度达到 WCAG AA 阈值（正文 4.5:1、大文本 3:1）。

已知数据边界：`/api/usage` 的 `keys[]` 未提供逐 Key 的推理请求占比与缺失 session 占比，因此选中 Key 时诊断卡展示 4 条可计算规则（缓存命中、上下文、错误率、单日尖峰）；未选中时展示服务端的 6 条全局规则。明细表与热力矩阵的单元格若需按供应商拆分费用，当前响应只提供总费用与 Token 分项。

## 目录

```
index.mjs              Magpie Bun 宿主入口
serve.mjs              手动启动入口
lib/config.mjs         目录、默认选项与校验
lib/indexer.mjs        增量分桶索引
lib/catalog-rates.mjs  内置价目快照
lib/pricing.mjs        计费引擎
lib/aggregate.mjs      时间区间聚合、日序列与热力数据
lib/diagnostics.mjs    对数直方图与 6 条规则
lib/server.mjs         本地安全 HTTP/CSV 服务
lib/ui-server.mjs      前端静态资源与同端口 API 转发
page/                  沙盒启动页、引导脚本与图标
ui/                    看板 HTML、样式、纯函数与页面逻辑
test/                  bun test 单元、构建与 E2E 测试
```
