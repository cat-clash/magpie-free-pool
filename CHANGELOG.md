# CHANGELOG

## 0.6.4 — 2026-12-02

**自动刷新真正落地：把刷新挂在 `provider.models` 钩子上，而不是 `refresh-every`。**

0.6.3 的方案有个前提是错的——`magpie provider refresh-every free-pool 1h` 对插件 provider 会被拒绝：

```
magpie: Free Pool · 匿名免费池's list is fetched for it by magpie (or by its plugin):
a schedule and rules are for a provider of your own
```

`provider auto-include` 同样被拒。所以插件 provider 的列表刷新只能由插件自己触发。

**实测出来的两个事实**（`models()` 探针日志 + 快照注入实验）：

| 问题 | 实测结论 |
|---|---|
| magpie 多久调一次 `provider.models`？ | **每 10–20 秒**（日志时间戳几乎连续） |
| 改了快照，magpie 会自己更新模型表吗？ | **不会**。塞入新模型后只靠后台定时器，**240 秒**内模型表条纹不动 |
| 那 `magpie provider free-pool` / `refresh` 呢？ | 手动跑能刷新，但这就是"手点" |

**修法**：新增 `makeHookRefresh` —— `provider.models` 每次被调时看一眼快照年龄，超龄就**不阻塞地**起一轮后台探测（本轮先返回旧表，GUI 不等上游），下一轮 magpie 再问时就是新表。宿主每 10–20 秒问一次，所以模型表自动跟上上游。

- 层①钩子刷新（主）：受 `hookMinGapMs`（默认 60s，别把上游打疼）和 `hookStaleMs`（默认 30min）约束
- 层②定时器（兜底）：0.6.3 的逻辑保留，宿主长期不调钩子时也保鲜
- `diagnostics.snapshot().hookRefresh` 报出 `{inFlight, probeCount, lastError, lastProbeAt}`
- 测试**不再依赖实时快照**：新增固定夹具 `fixtureSnapshot()`。此前两个用例会随上游健康度假失败（llm7/ovh 恰好全 dead 时 `modelTable` 整源隐藏）
- **端到端实测通过**（`api-registrar/e2e_hook_refresh.py`）：把快照 `checkedAt` 改成 8 小时前，之后**零操作**——60 秒后快照被自己写新（`age 8h → 55s`）
- 测试 **63/63**

## 0.6.3 — 2026-12-01

**自动刷新可用 API：模型表在 magpie 里自己更新，不用再出去手点。**

- 插件宿主加载时起一个定时器（`startAutoRefresh`）：启动即检查快照，>30 分钟才真探测，之后每小时跑一轮 `healthCheck` 重写快照（剔除死模型、接入新模型）
- 配合 magpie 自带的 `magpie provider refresh-every free-pool 1h`，定时重调 `provider.models` 钩子 → GUI 的模型列表自动跟着快照走
  - ⚠️ **0.6.4 更正**：这条对插件 provider 会被 magpie 拒绝，实际机制见 0.6.4
- `FREEPOOL_REFRESH_MS` 可调层①间隔；插件选项 `{"autoRefresh":false}` 可关
- 测试进程守卫：`node --test` 下绝不启动定时器（59 个用例里 3 个专测这点，含「快照新鲜就不打上游」的离线验证）
- 测试 **59/59**

## 0.6.2 — 2026-12-01

**图标改成单品牌（kilo 官网标）**：0.6.1 的四源 2×2 拼图在小尺寸下只是四色碎块，按用户意见收成一个清晰的品牌标。

- 素材仍是官网：`https://kilo.ai/favicon/android-chrome-512x512.png`（kilo 是主源——暴露的 16 个模型里绝大多数来自它）
- 素材处理：官方图是「深色描边 + 半透明字形」→ 裁掉外圈描边、alpha 拉满成实心 `#231F20` 字形，铺白底圆角板
- data URI 从 14 KB 降到 8.4 KB；`assets/` 只留 `kilo-512.png` 与三档产物，其余多源素材已清理
- 测试 **56/56**（断言仍盯 `auth.icon` == `package.json` 的 `magpie.icon`）

## 0.6.1 — 2026-12-01

**图标换成四个源官网的 favicon**（原来用的是 `cdn.simpleicons.org/openai`，第三方图库的通用 OpenAI 图，跟这四个端点没关系）。

- `tools/build_icon.py` 从 kilo.ai / llm7.io / pollinations.ai / ovhcloud.com 官网取图标，拼成 2×2（白底圆角底板），出 512 / 128 / 48 三档
- 素材落位处理：kilo 官方图是「深色描边 + 半透明字形」→ 取 alpha 拉满成实心深灰字形；pollinations 官方黄在白底偏淡 → 压 15% 亮度；ovh 官方就是不透明蓝底方块 → 原样当 chip
- 新增 `icon.mjs`（128px `data:image/png;base64,…`，约 14 KB），`auth.icon` 与 `package.json` 的 `magpie.icon` 共用同一串，测试断言两者一致
- 图标全部内联（data URI），不依赖外网图床——magpie 宿主常跑在 `proxy=direct` 下，外链图标会加载不出来
- 测试 **56/56**（新增 2 个图标用例）

## 0.6.0 — 2026-12-01

**合卡：一张卡、一个 provider、四个源**（对齐姊妹插件 magpie-teleai 的合并做法）。

- 只声明 **一个** provider `free-pool`（`FreePoolPlugin`），GUI 里不再出现 kilo-free / llm7-free / pollinations-free / ovh-free 四张卡
- 四个匿名上游收进同一张卡的 `auth.loader()`，按模型名第一段（源名）分流：
  - `free-pool/kilo-free/openrouter/free` → `api.kilo.ai/api/gateway`
  - `free-pool/llm7-free/turbo` → `api.llm7.io/v1`
  - `free-pool/pollinations-free/openai-fast` → `text.pollinations.ai/openai`
  - `free-pool/ovh-free/…`（`enableOvh` 时）→ OVH Kepler
- 模型表 key = `<源>/<模型>`，源前缀既是给人看的标签也是 loader 的路由键，无额外映射表
- `GET …/models` 由本地快照合成，不再打上游
- `usage` 一张卡列出四个源的额度窗口（label 带来源）
- 风控不变：每源独立节奏闸 + 熔断桶（源之间互不拖累），跨端点共因闸照旧
- 快照 / `health.mjs` / `polling.mjs` 格式完全兼容 0.5.x，无需迁移
- **宿主兼容坑**：magpie 会把入口里每个函数导出当插件工厂调一遍，辅助函数全部收进 `_internal`（否则 `plugin add` 报 `TypeError: undefined is not an object (evaluating 'spec.baseUrl')`）
- 升级后请清掉旧四张卡：`magpie provider rm kilo-free` / `llm7-free` / `pollinations-free` / `ovh-free`，然后 `magpie provider on free-pool`
- 测试 **55/55**（新增 12 个合卡用例）；magpie 网关实测 4/4（三个源前缀各 200）

## 0.5.0

- 风控层 `risk.mjs`（移植自 magpie-marvis 0.8.x）：出站节奏闸（per-端点 minMs+jitter）、端点级熔断（fail-fast 合成 429 + retry-after，指数退避 1min→8h）、跨端点共因闸
- OVH 匿名端点自 2026-11-27 起返回 403，默认关闭（`enableOvh` 打开）
- seed 模型改为实测可用的（kilo 3 个、llm7 turbo、pollinations openai-fast、ovh 4 个）

## 0.3.0

- 质量感知：`quality` 0–1 分、`category` 错误分类（rate_limit/auth/payment/server/network）、`selectCandidates` 按新模型→高质量→付费排序、`proxyAlive` 代理存活回退
- 26/26 测试

## 0.2.0

- 新增 pollinations 端点；`health.mjs` 动态健康检测（alive/suspect/dead 三态 + 连续失败阈值 + 快照原子写）；GitHub Actions 每小时探测；CONNECT 隧道代理

## 0.1.0

- kilo / llm7 / ovh 三个匿名端点，静态模型表
