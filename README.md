# magpie-free-pool

把 **免注册、免 key、免实名、免绑卡** 的四个 OpenAI 兼容端点合并成 **一张卡** 塞进 magpie 模型池，并带一个**每小时自动健康检测**：失效模型自动剔除，新上架的免费模型自动接入。

> **0.6.0 起：一张卡、一个 provider。** magpie 的 GUI 是「一张卡 = 一个 provider」，所以 v0.5 那种「每个端点一个 provider」会让面板挂四张卡、四份模型表。现在插件只声明 **一个** provider `free-pool`，四个上游藏在它的 loader 里按模型名第一段分流——卡是一张，模型是一张表，源是表里的前缀。

架构参考 [chengaopan/AutoMergePublicNodes](https://github.com/chengaopan/AutoMergePublicNodes) 的「多源抓取 → 归一化 → 去重 → 校验 → 定时产物 → CI 提交」流水线；区别在于判活标准是**真发一次 chat 看能不能回话**，而不是只看 TCP 通不通——`airforce`、`inference.net`、`chutes` 都是 `/models` 200 但 chat 401/402 的反例。

## 一张卡里装着四个源

模型 id 形如 `free-pool/<源>/<模型>`，**第一段就是源名**，既是给人看的标签也是 loader 的路由键：

| 源（模型 id 前缀） | base URL | 模型规模 | 匿名限制 |
| --- | --- | --- | --- |
| `kilo-free/` | `https://api.kilo.ai/api/gateway` | ~460 个，19 个标 `isFree` | ~200 请求/小时/IP |
| `llm7-free/` | `https://api.llm7.io/v1` | ~74 个，`tier=turbo` 匿名可用 | 未公布 |
| `pollinations-free/` | `https://text.pollinations.ai/openai` | 1 个（gpt-oss-20b） | 同 IP 1 并发、间隔 ≥45s、100 次/天 |
| `ovh-free/`（默认关） | `https://oai.endpoints.kepler.ai.cloud.ovh.net/v1` | ~26 个 | ~2 请求/分钟/IP/模型 |

四个端点都不校验 `Authorization`，插件用占位 key `anonymous`。一个 provider 一个登录方式，一次 `plugin login free-pool` 就够。

调用链：

```
宿主 → free-pool/kilo-free/openrouter/free          → api.kilo.ai/api/gateway/chat/completions   (model=openrouter/free)
       free-pool/llm7-free/codestral-latest         → api.llm7.io/v1/chat/completions            (model=codestral-latest)
       free-pool/pollinations-free/openai-fast      → text.pollinations.ai/openai/chat/completions (model=openai-fast)
```

裸模型名（不带源前缀）按老习惯落到 `kilo-free`，原样透传。


## 防限流（0.5.0，移植自 magpie-marvis 0.8 的风控体系）

四个端点都是**匿名、按出口 IP 计费/限流**（kilo ~200/hr、pollinations ≥45s+≤100/day、OVH ~2 RPM）。旧 loader 是裸 `fetch`，一连串请求直接把 IP 干进冷却 → 界面刷出一片 429/402。本插件现在每个端点两层防线（`risk.mjs`）：

| 层 | 机制 | 端点节奏 |
|---|---|---|
| **节奏闸**（`createPacing`） | 出网前按端点拉开最小间隔 + 随机抖动，尊重各端点的硬性 per-IP 规则 | `kilo` 3000+1000ms、`llm7` 1500+500ms、`pollinations` **45000+5000ms**（≥45s 硬规则）、`ovh` 30000+5000ms（~2 RPM） |
| **端点级熔断**（`createBreaker`） | 端点连续非预期失败（默认 3 次）→ 本地 **fail-fast**（合成 429 带 retry-after，不再让 magpie 宿主连试 7 次），指数退避（1min→8h，+10% jitter），半开探测，状态落盘 `<稳定目录>/breaker-state.json` | 默认开 |
| **跨端点共因闸** | 窗口内（10min）多个不同端点先后被拦 → 判定拦的是出口 IP → 整个池短暂暂停 | 默认开 |

稳定目录：环境变量 `FREEPOOL_RISK_DIR`（默认 `~/.magpie-free-pool`）。熔断/节奏参数全部可用环境变量覆盖：

```text
FREEPOOL_PACE_MIN_MS        全局默认最小间隔（800）
FREEPOOL_PACE_JITTER_MS     全局默认抖动（400；0 = 关）
FREEPOOL_RISK_THRESHOLD     连续失败阈值（默认 3）
FREEPOOL_RISK_COOLDOWN_MS   退避基准（默认 60000 = 1min；0 = 禁用熔断）
FREEPOOL_RISK_CONSENSUS     共因判定需几个不同端点被拦（默认 2；0 = 关）
FREEPOOL_RISK_WINDOW_MS     共因判定窗口（默认 600000 = 10min）
```

诊断：
```js
import { breakerBuckets, riskEvents, resetAllBreakers } from "./risk.mjs"
breakerBuckets()   // 每个端点桶的 failures / 冷却剩余
riskEvents()       // 近 50 条熔断事件
resetAllBreakers() // 手动解除所有冷却
```


### OVH 默认关闭

`ovh-free/` 从 2026-11-27 起匿名调用返回 **403 authentication failed**，要求自备 OAuth token（`https://kepler.ai.cloud.ovh.net/v1/oauth/ovh/authorize`）。纯匿名已不可用，所以默认**不进模型表**，避免在 magpie 里点到就报错。

需要时打开（模型表里随即出现 `ovh-free/…` 前缀的模型，仍走同一张卡）：

```sh
magpie plugin options github:cat-clash/magpie-free-pool '{"enableOvh":true}'
```

## 安装 / 从 0.5.x 升级

```sh
magpie plugin add github:cat-clash/magpie-free-pool
echo anonymous | magpie plugin login free-pool
magpie plugin list          # 只应看到一行 free-pool
```

从 0.5.x 升上来的机器，`providers.json` 里还留着四张旧卡，删掉它们才是真的「合卡」：

```sh
magpie provider rm kilo-free
magpie provider rm llm7-free
magpie provider rm pollinations-free
magpie provider rm ovh-free
magpie provider on free-pool    # 动过 plugin/provider 之后都要补这一条
```

模型 id 从 `kilo-free/kilo-auto/free` 变成 `free-pool/kilo-free/kilo-auto/free`（宿主里存过的旧模型名要按新 id 重选一次）。


## 自动刷新可用模型（0.6.4 起）

magpie 对插件 provider 的模型表是「拉一次、缓存住」——以前快照只能在外面手动 `node polling.mjs --once`，GUI 里不点「Fetch models」就永远是旧列表。现在自动刷新，全程不用手点：

| 层 | 谁在做 | 频率 | 作用 |
|---|---|---|---|
| ① **钩子刷新（主）** | `provider.models` 被调时顺手判快照年龄 | magpie 每 10–20 秒调一次钩子 | 超龄就后台补一轮探测，本轮先返回旧表，下一轮 magpie 再问时就是新表 |
| ② 定时器（兜底） | 插件自带定时器（宿主进程内） | 启动时检查一次（快照 >30 分钟才探测），之后每小时 | 宿主长期不调钩子时也保鲜 |

**为什么不是 `refresh-every`**：0.6.3 曾建议跑 `magpie provider refresh-every free-pool 1h`，实测被 magpie 明确拒绝——

```
magpie: Free Pool · 匿名免费池's list is fetched for it by magpie (or by its plugin):
a schedule and rules are for a provider of your own
```

同理 `provider auto-include` 也被拒。插件 provider **没有**这两项，刷新只能由插件自己触发。

**为什么是钩子**：实测 magpie 会**每 10–20 秒**重调一次 `provider.models`（用探针日志数出来的），但它**不会**因为你改了快照就主动更新模型表——往快照塞新模型后，只靠后台定时器 240 秒内模型表纹丝不动。把刷新点挂在钩子上，就把"宿主问表"这件事变成了刷新时机。

端到端验证（`api-registrar/e2e_hook_refresh.py`）：把快照 `checkedAt` 改成 8 小时前，然后**什么都不做**——60 秒后快照被自己写新（`age=8h → 55s`）。

可选环境变量：`FREEPOOL_REFRESH_MS`（层②的间隔毫秒数，默认 3600000，最小 60000）。插件选项：

| 选项 | 默认 | 作用 |
|---|---|---|
| `autoRefresh` | `true` | 传 `false` 关掉**全部**自动刷新（层①和层②） |
| `hookMinGapMs` | 60000 | 两次探测之间最短间隔，别把上游打疼 |
| `hookStaleMs` | 1800000 | 快照超过这个年龄才触发钩子刷新 |

自动刷新在测试进程（`node --test`）里**绝不启动**，不会打外网；诊断（`diagnostics.snapshot().hookRefresh` / `.refresh`）能看到是否在跑、探测了几轮、最后一次错误。

## 每小时自动体检

`polling.mjs` 抓 `/models` → 对候选发 `max_tokens=8` 的真实 chat → 写 `free_pool_snapshot.json`；`index.mjs` 的 `config` hook 只读这份快照，所以 magpie 里**永远只出现当前可用的模型**。

判定规则：
- `alive`：200 且有回复 → 进池
- `suspect`：429 / 超时 / 5xx → 先留池，失败次数 +1（抗抖动）
- `dead`：401 / 402 / 403，或连续失败达阈值（默认 2 次）→ 出池
- 复活：上轮 dead 本轮 200 → 立刻回 alive，计数清零

探测优先级：**新模型最优先** → 已知存活模型按游标轮转 → 付费模型最后。快照里存游标，每小时覆盖不同的一批，几百个模型逐轮走完。

### 本机手动跑

```powershell
$env:HTTPS_PROXY='http://127.0.0.1:7897'   # 有代理就设，无则删掉
node polling.mjs --once --max-probes 24    # 跑一次
node polling.mjs --loop                    # 常驻，每小时
node polling.mjs --serve                   # GET /health, POST /refresh
```

### 代理坑（重要）

Node 原生 `fetch` 和 bun **都不读** `HTTPS_PROXY`。中国大陆直连这些海外端点会 `ECONNRESET`（约 5 秒断开），看起来像"全部端点挂了"。`health.mjs` 自带 `createProxyFetch()`：CONNECT 隧道 + TLS，自动读环境变量，也支持 `--proxy http://127.0.0.1:7897`。GitHub Actions 的 runner 在海外，直连无需代理。

## 质量感知与容错

每小时探测不只看"能不能连"，还记录三样东西，写进快照供排序使用：

| 字段 | 含义 |
| --- | --- |
| `quality` | 0–1 分。真回了话是及格线，`1000ms` 内接近 1，`10s` 接近 0，空回复固定 0.4 |
| `category` | 失败归类：`ok` / `rate_limit`(429) / `auth`(401,403) / `payment`(402) / `server`(5xx) / `network`(连不上) / `http` |
| `health.latencyMs` | 本轮实测延迟，用于观察端点是否在变慢 |

**候选排序**（`selectCandidates`）：新出现的免费模型 → 上轮质量高的模型按分数从高到低复检 → 付费模型。每小时额度先花在"没试过的"和"上轮最好的"上，而不是每次按字母序打同一批。

**代理回退**：`makeFetch` 会先探一下代理端口（`proxyAlive`，1.5s 超时）。代理挂了就自动退回直连，并在日志里打 `WARNING 代理端口不可达，已回退直连`——避免把"代理挂了"误判成"所有端点都死了"（这是本地实测踩过的坑）。

## 图标

卡上的图标是 **kilo 官网 favicon 的单品牌标**（`https://kilo.ai/favicon/android-chrome-512x512.png`），不再是 `cdn.simpleicons.org` 的通用 OpenAI 图。

为什么只取一个品牌：这一张卡里 kilo 是**主源**——暴露的 16 个模型里绝大多数来自它，llm7 / pollinations 各 1 个，ovh 默认还关着。0.6.1 试过把四个源的 logo 拼成 2×2，但在列表里 24px 的行高下只是四色碎块，不如一个清晰的品牌标；四个源的归属在模型名前缀上已经写得很明白（`kilo-free/…`、`llm7-free/…`）。

素材处理：官方图是「深色描边 + 半透明字形」，脚本裁掉外圈描边、把 alpha 拉满成实心 `#231F20` 字形，铺在白底圆角板上。

生成（可复现）：

```sh
curl.exe -sSL -o assets/kilo-512.png "https://kilo.ai/favicon/android-chrome-512x512.png?v=3"
python tools/build_icon.py     # 出 assets/free-pool.png(512) + 128 + 48，并重写 icon.mjs 与 package.json 的 magpie.icon
```

`icon.mjs` 里的 `ICON` 是 128px 的 `data:image/png;base64,…`（约 8 KB，magpie 图标上限 1 MB），`auth.icon` 与 `package.json` 的 `magpie.icon` 用的是同一串，测试里有断言盯着它俩一致。图标内联而不走外链，是因为 magpie 宿主常跑在 `proxy=direct` 下，外网图标会加载不出来。

## 测试

```sh
node --test    # 56 个用例，全程 mock fetch，不访问外网
```

其中 12 个专门盯「合卡」这件事：只注册一个 provider、模型表 key 带源前缀、按模型名分流改写 URL/body、`GET /models` 本地合成、OVH 默认不进表、熔断 fail-fast 不出网。

## 与 AutoMergePublicNodes 的对应

| 参考项目 | 本项目 |
| --- | --- |
| `sources.list` 多源 | `SPECS` 四个匿名端点 |
| 并发抓取 + 单源超时 | `poolRun` + `AbortController` |
| `Node.__hash__` 去重 | `dedupeModels` 按 provider-qualified id |
| 多格式归一化 | `normalizeCatalog` 三套 mapper |
| `fetch.yml` 每 3 小时 | `health.yml` 每小时 |
| 产物 `list.txt` | `free_pool_snapshot.json` |
| CI 自动 commit + jsDelivr purge | 同样 |

## 已知问题

装好后模型全部超时、`provider test` 报 `no answer in 10s`？先看 [docs/known-issues.md](./docs/known-issues.md) 的**陷阱 #7**（`settings.json` 的 `proxy` 字段）。其余端点状态与运维坑也记在那份文件里。

## 授权

MIT。端点由各自运营方提供，配额与条款随时可能变；本项目只做探测与汇总，不绕过任何鉴权。
