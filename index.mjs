// magpie-free-pool v0.6.0 — 一张卡、一个 provider、四个匿名源
//
// 为什么要合并（与姊妹插件 magpie-teleai 同一个理由）：
//   magpie 的 GUI **一张卡 = 一个 provider**，`provider set` 没有任何「合卡」键。
//   v0.5.x 把四个匿名端点各声明成一个 provider（kilo-free / llm7-free /
//   pollinations-free / ovh-free），于是模型面板里四张卡、四份模型表，用户要自己记
//   「哪个模型属于哪张卡」。v0.6.0 只声明 **一个** provider（`free-pool`），把四个上游
//   藏在它的 loader 里按模型名前缀分流：
//
//     free-pool/kilo-free/openrouter/free            → api.kilo.ai/api/gateway
//     free-pool/llm7-free/codestral-latest           → api.llm7.io/v1
//     free-pool/pollinations-free/openai-fast        → text.pollinations.ai/openai
//     free-pool/ovh-free/nemotron3-nano-30b          → oai.endpoints.kepler.ai.cloud.ovh.net/v1
//
//   模型 id 的**第一段就是源名**：既是给人看的标签，也是 loader 的路由键（无需额外映射表）。
//   源名（SPECS.id）保持不变，因此 free_pool_snapshot.json / health.mjs / polling.mjs
//   的格式完全兼容——这次只改「插件层如何暴露」，不改探测流水线。
//
// 四个公共匿名端点（都不校验 Authorization，插件只发占位 key）：
//   kilo-free         -> https://api.kilo.ai/api/gateway       （主动态源，19 免费模型）
//   llm7-free         -> https://api.llm7.io/v1                （86 模型，tier=turbo 匿名可用）
//   pollinations-free -> https://text.pollinations.ai/openai   （匿名，gpt-oss-20b，daily 限流）
//   ovh-free          -> https://oai.endpoints.kepler.ai.cloud.ovh.net/v1 （匿名已 403，需 OAuth，默认关）

import { aliveModelIds, readSnapshot, DEFAULT_SNAPSHOT, healthCheck, writeSnapshot } from './health.mjs'
import { bucketOf, createPacing, getBreaker, shouldGate } from './risk.mjs'

// 图标 = kilo（主源）官网 favicon 的单品牌标（tools/build_icon.py 生成）。
// 之前用的是 cdn.simpleicons.org 的通用 OpenAI 图标——那是第三方图库，不是这些端点的官网；
// 0.6.1 试过四源 2×2 拼图，但小尺寸下只是四色碎块，0.6.3 起改成单品牌。
import { ICON } from './icon.mjs'
const SDK = '@ai-sdk/openai-compatible'

/** 合并后唯一的 provider id（= 卡片 id = auth.provider = 模型 id 的第一段）。 */
export const PROVIDER_ID = 'free-pool'
/** 卡片标题。 */
export const UNIFIED_NAME = 'Free Pool · 匿名免费池'
/** v0.5.x 遗留的 provider id：升级后要 `magpie provider rm` 掉，否则旧卡还挂在面板上。 */
export const LEGACY_PROVIDER_IDS = ['kilo-free', 'llm7-free', 'pollinations-free', 'ovh-free']
/** 没有源前缀的模型请求（宿主直呼裸模型名）默认丢给哪个源。 */
export const DEFAULT_SOURCE_ID = 'kilo-free'
/** 插件版本（合并层：卡片与模型一起收成一个 provider 的那一版）。 */
export const VERSION = '0.6.4'

// 出网节奏：匿名端点按出口 IP 计费/限流，硬性 per-IP 规则（pollinations ≥45s、OVH ~2RPM）
// 必须尊重，否则一连串请求把 IP 干进冷却 → "总是限流"。minMs/jitterMs 可被 FREEPOOL_PACE_*
// 环境变量或 SPECS.pace 覆盖。
function paceConfig(spec) {
  return {
    minMs: spec.pace?.minMs,
    jitterMs: spec.pace?.jitterMs,
  }
}

// 源定义（health.mjs / polling.mjs 用）。seedModels 是快照缺失时的兜底。
// 注意：这里的 id 是**源**名，不再是 provider 名；合并后它们只出现在模型 id 的第一段。
export const SPECS = [
  {
    id: 'kilo-free',
    name: 'Kilo Free',
    api: 'https://api.kilo.ai/api/gateway',
    baseUrl: 'https://api.kilo.ai/api/gateway',
    modelsUrl: 'https://api.kilo.ai/api/gateway/v1/models',
    modelFormat: 'openrouter',
    note: 'Kilo Code 公共网关；19 个免费模型，含 openrouter/free 路由。公平使用 ~200 req/hr/IP。',
    seedModels: {
      'kilo-auto/free': { name: 'Kilo Auto (free)', limit: { context: 128000, output: 8192 }, tool_call: true },
      'nvidia/nemotron-3.5-lightning:free': { name: 'Nemotron 3.5 Lightning (free)', limit: { context: 128000, output: 8192 }, tool_call: true },
      'openrouter/free': { name: 'OpenRouter Free Router', limit: { context: 200000, output: 8192 }, tool_call: true },
    },
    windows: [{ name: 'fair-use', limit: 200, unit: 'requests', span: 3600, display: 'Public fair use: ~200 requests/hour/IP.' }],
    pace: { minMs: 3000, jitterMs: 1000 },
  },
  {
    id: 'llm7-free',
    name: 'LLM7 Free',
    api: 'https://api.llm7.io/v1',
    baseUrl: 'https://api.llm7.io/v1',
    modelsUrl: 'https://api.llm7.io/v1/models',
    modelFormat: 'llm7',
    note: 'LLM7.io OpenAI-compatible；匿名可用，按 pricing=0 过滤免费模型。',
    seedModels: {
      turbo: { name: 'LLM7 Turbo', limit: { context: 32768, output: 8192 }, tool_call: true },
    },
    windows: [{ name: 'fair-use', display: 'Anonymous; no published quota.' }],
    pace: { minMs: 1500, jitterMs: 500 },
  },
  {
    id: 'pollinations-free',
    name: 'Pollinations Free',
    api: 'https://text.pollinations.ai/openai',
    baseUrl: 'https://text.pollinations.ai/openai',
    modelsUrl: 'https://text.pollinations.ai/openai/models',
    modelFormat: 'openrouter',
    note: 'Pollinations 匿名端点；每 IP 间隔≥45s、≤100 回复/天（UTC 重置），超限 402+Retry-After。',
    seedModels: {
      'openai-fast': { name: 'OpenAI Fast (gpt-oss-20b)', limit: { context: 16000, output: 800 }, tool_call: true, reasoning: true },
    },
    windows: [{ name: 'daily', limit: 100, unit: 'replies', span: 86400, display: 'Anonymous: ≤100 replies/day, ≥45s interval per IP (UTC reset).' }],
    pace: { minMs: 45000, jitterMs: 5000 }, // 尊重硬性 ≥45s/每 IP 规则，避免 402
  },
  {
    id: 'ovh-free',
    name: 'OVH Free',
    // 2026-11-27 起匿名调用返回 403 "authentication failed, generate a new token at
    // https://kepler.ai.cloud.ovh.net/v1/oauth/ovh/authorize"——纯匿名已不可用。
    // 默认不进模型表，避免用户在 magpie 里点到就报错；需要时把 options.enableOvh 设为 true。
    defaultDisabled: true,
    api: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
    baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
    modelsUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/models',
    modelFormat: 'openrouter',
    note: 'OVHcloud Kepler 匿名端点；~2 RPM/IP/model，年度匿名额度易耗尽。额度耗尽返回 429，需 OAuth token 的模型返回 403。',
    // 限流按"每请求递增"计（实测第 1 个 200、第 2 个起 429）。但配额太小会让僵尸记录
    // 永远轮不到探测（旧快照里的 dead/suspect 会被永久保留），所以每轮要能覆盖全部种子。
    maxProbesPerRound: 4,
    // 种子必须写实测能过的模型：gpt-oss-120b / Qwen3.8-27B 在 2026-11-27 已是 429 额度耗尽，
    // 写它们会导致快照缺失时 magpie 里全是"点了就报错"的模型。以下是实测 200 的。
    seedModels: {
      'Olala-v1.0-mini-7A1B': { name: 'Olala Mini 7A1B', limit: { context: 32768, output: 8192 }, tool_call: true },
      'Olala-v1.0-summarise': { name: 'Olala Summarise', limit: { context: 32768, output: 4096 }, tool_call: false },
      'nemotron3-nano-30b': { name: 'Nemotron 3 Nano 30B', limit: { context: 131072, output: 8192 }, tool_call: true, reasoning: true },
      'gemma-4-26b-a4b': { name: 'Gemma 4 26B A4B', limit: { context: 131072, output: 8192 }, tool_call: true },
    },
    windows: [{ name: 'fair-use', limit: 2, unit: 'requests/model', span: 60, display: 'Anonymous: ~2 RPM/IP/model.' }],
    pace: { minMs: 30000, jitterMs: 5000 }, // 尊重 ~2 RPM/IP 硬性规则
  },
]

function specById(id) {
  return SPECS.find((s) => s.id === id)
}

/** 当前启用的源（OVH 默认关）。 */
function enabledSources(options = {}) {
  return SPECS.filter((spec) => !spec.defaultDisabled || options.enableOvh === true)
}

// 快照里超过这么久没被复检的模型不再暴露。免费端点的可用性按小时变，
// 一条 8 小时前的 alive 记录很可能已经 429/403——与其让用户点了报错，不如先藏起来。
export const STALE_MS = 6 * 60 * 60 * 1000

/**
 * 从快照构造**合并后**的模型表：key = `<源名>/<模型名>`（= magpie 模型 id 的第二段），
 * 这样模型 id 自带路由信息，loader 不需要任何额外映射。
 */
function mergedModels(snapshot, { now = Date.now(), staleMs = STALE_MS, sources = SPECS } = {}) {
  const out = {}
  if (!snapshot) return out
  const byId = new Map(sources.map((s) => [s.id, s]))
  for (const [fullId, m] of aliveModelIds(snapshot)) {
    const spec = byId.get(m.provider)
    if (!spec) continue // 未启用的源（如默认关掉的 OVH）不进表
    // 陈旧记录不暴露：checkedAt 太老的模型不再进模型表
    const checked = Date.parse(m.health?.checkedAt ?? '')
    if (Number.isFinite(checked) && now - checked > staleMs) continue
    out[fullId] = {
      name: m.name,
      limit: m.limit,
      ...(m.tool_call ? { tool_call: true } : {}),
      ...(m.reasoning ? { reasoning: true } : {}),
      ...(m.modalities ? { modalities: m.modalities } : {}),
    }
  }
  return out
}

// 该源在快照里被探过、但全部判死 → 说明现在真的不能用，不要再用 seed 顶替
function hasOnlyDead(snapshot, spec) {
  const entries = Object.entries(snapshot?.models ?? {}).filter(([, m]) => m.provider === spec.id)
  if (entries.length === 0) return false // 从没探过：允许 seed 兜底
  return entries.every(([, m]) => m.status === 'dead')
}

/** 某个源的 seed 模型，key 补上源前缀（`kilo-free/kilo-auto/free`）。 */
function seedModels(sources = SPECS) {
  const out = {}
  for (const spec of sources) {
    for (const [id, def] of Object.entries(spec.seedModels ?? {})) {
      out[`${spec.id}/${id}`] = { ...def }
    }
  }
  return out
}

/**
 * 合并后的完整模型表：以快照为准；某源完全没有存活记录时用 seed 兜底；
 * 快照里该源全判死则整源隐藏（宁缺毋滥，避免"点了就报错"）。
 */
function modelTable(snapshot, options = {}) {
  const sources = enabledSources(options)
  const dynamic = mergedModels(snapshot, { now: options.now, staleMs: options.staleMs, sources })
  const out = {}
  for (const spec of sources) {
    const own = Object.entries(dynamic).filter(([id]) => id.startsWith(`${spec.id}/`))
    if (own.length) {
      for (const [id, def] of own) out[id] = def
      continue
    }
    if (snapshot && hasOnlyDead(snapshot, spec)) continue
    for (const [id, def] of Object.entries(spec.seedModels ?? {})) out[`${spec.id}/${id}`] = { ...def }
  }
  return out
}

// ---------------------------------------------------------------- 路由 ----

/**
 * 把 magpie 传来的模型 id（`<源名>/<模型名>`）解析成 (源, 上游模型名)。
 * 没有源前缀时：默认源 + 原文透传（兼容宿主直呼裸模型名的老用法）。
 */
function resolveModel(modelId, options = {}) {
  const id = String(modelId ?? '').trim()
  const sources = enabledSources(options)
  for (const spec of sources) {
    const prefix = `${spec.id}/`
    if (id.startsWith(prefix)) return { spec, upstreamId: id.slice(prefix.length) }
  }
  const fallback = sources.find((s) => s.id === DEFAULT_SOURCE_ID) ?? sources[0] ?? SPECS[0]
  return { spec: fallback, upstreamId: id }
}

// OpenAI 兼容端点被 host 追加的尾巴，用来把请求改投到别的源时保留路径。
const API_TAIL = /\/(chat\/completions|completions|models)$/i

function tailOf(url) {
  const m = String(url ?? '').match(API_TAIL)
  return m ? m[0] : '/chat/completions'
}

/** 把 incoming URL 的路径尾巴接到目标源的 baseUrl 上。 */
function retargetUrl(input, spec) {
  const raw = typeof input === 'string' ? input : (input && input.url) || String(input)
  return `${String(spec.baseUrl).replace(/\/+$/, '')}${tailOf(raw)}`
}

function headerObject(headers) {
  const out = {}
  if (!headers) return out
  if (typeof headers.forEach === 'function' && !Array.isArray(headers)) {
    headers.forEach((v, k) => (out[k] = v))
    return out
  }
  for (const [k, v] of Object.entries(headers)) out[k] = Array.isArray(v) ? v.join(', ') : String(v)
  return out
}

function bodyText(init) {
  const b = init?.body
  if (typeof b === 'string') return b
  if (b instanceof Uint8Array) return new TextDecoder().decode(b)
  if (b instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(b))
  return ''
}

/** 从请求体里取 model 字段；取不到返回空串。 */
function modelOf(text) {
  if (!text) return ''
  try {
    const json = JSON.parse(text)
    return typeof json?.model === 'string' ? json.model : ''
  } catch {
    return ''
  }
}

/** GET /models 的合并目录（宿主偶尔会问，直接给本地事实，不打上游）。 */
function modelsResponse(table) {
  const data = Object.entries(table).map(([id, m]) => ({
    id,
    object: 'model',
    owned_by: 'magpie-free-pool',
    ...(m.limit ? { context_length: m.limit.context } : {}),
  }))
  return new Response(JSON.stringify({ object: 'list', data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

// ---------------------------------------------------------------- 风控 ----

// 熔断 fail-fast 的合成 429：带 retry-after（剩余冷却，clamp 到 300s），让 magpie 短暂
// rest 该账号后重试，而不是对它连试 7 次。匿名端点无账号池可轮换，fail-fast 的意义是
// "别把出口 IP 继续撞进冷却"。
function riskGateResponse(endpoint, retryAfterMs) {
  const retrySeconds = Math.max(1, Math.min(300, Math.ceil(retryAfterMs / 1000)))
  const body = JSON.stringify({
    error: {
      code: 429,
      message: `Rate limit exceeded: risk-gated (circuit breaker) in magpie-free-pool (${endpoint}).`,
      metadata: { source: 'magpie-free-pool/risk', endpoint },
    },
  })
  const headers = {
    'content-type': 'application/json',
    'retry-after': String(retrySeconds),
  }
  return new Response(body, { status: 429, statusText: 'Too Many Requests', headers })
}

// 每个源一套节奏闸 + 熔断桶（源之间互不拖累：pollinations 慢不该卡住 kilo）
const sourceStates = new Map()
function sourceState(spec, options = {}) {
  let st = sourceStates.get(spec.id)
  if (!st) {
    const override = options.pace?.[spec.id] ?? {}
    st = { bucket: bucketOf(spec.id), pacing: createPacing({ ...paceConfig(spec), ...override }) }
    sourceStates.set(spec.id, st)
  }
  return st
}

/** 测试/诊断用：清掉进程级节奏闸与熔断桶缓存。 */
function resetSourceStates() {
  sourceStates.clear()
}

// ---------------------------------------------------------------- 自动刷新 ----
//
// 为什么需要：magpie 对插件 provider 的模型表是「拉一次、缓存住」，但它会
// **每 10–20 秒**重调 provider.models 钩子（实测）。所以刷新点有两处：
//   · 钩子（主）：provider.models 每次被调时看快照年龄，超龄就后台补一轮探测
//   · 定时器（兜底）：宿主加载插件时立即检查一次，之后每小时一轮
// 早先以为 magpie 侧能配 `magpie provider refresh-every free-pool 1h` —— 实测被拒：
//   "Free Pool · 匿名免费池's list is fetched for it by magpie (or by its plugin):
//    a schedule and rules are for a provider of your own"
// 所以插件 provider **没有** refresh-every / auto-include 可用，只能靠钩子自触发。

const DEFAULT_REFRESH_MS = 60 * 60 * 1000 // 1 小时
const STALE_AFTER_MS = 30 * 60 * 1000 // 快照比这新就不重复探测
// 宿主每 10–20 秒问一次 provider.models（实测 models-calls.log），所以把刷新搭在这上面：
// 每次被问时看一眼快照年龄，超龄就**后台**补一轮探测，本轮先把旧表返回。
// 下一轮（10–20 秒后）magpie 再问，拿到的就是新表 —— 全程不用手点 GUI。
const HOOK_REFRESH_MIN_GAP_MS = 60 * 1000 // 两次探测之间最少隔 1 分钟，别把上游打疼

/** 当前进程是不是在跑测试（node --test / *.test.mjs）。测试里绝不能起定时器去打外网。 */
function looksLikeTestRun() {
  const arg1 = process.argv[1] || ''
  const base = arg1.split(/[\\/]/).pop() || ''
  return (
    process.argv.includes('--test') ||
    /\.test\.(mjs|js|ts)$/i.test(base) ||
    /[\\/]test[\\/]/i.test(arg1)
  )
}

function resolveRefreshMs(options = {}) {
  const candidates = [Number(process.env.FREEPOOL_REFRESH_MS), Number(options.refreshMs)]
  for (const v of candidates) {
    if (Number.isFinite(v) && v >= 60_000) return v
  }
  return DEFAULT_REFRESH_MS
}

/** 快照是否需要重新探测：没有快照、或比 staleMs 旧才打上游。 */
function snapshotNeedsProbe(prev, staleMs = STALE_AFTER_MS) {
  if (!prev?.checkedAt) return true
  const age = Date.now() - Date.parse(prev.checkedAt)
  return !(Number.isFinite(age) && age < staleMs)
}

/**
 * 起自动刷新：立即（快照陈旧时）跑一轮，之后每 intervalMs 一轮。
 * 返回 { stop, started, intervalMs }。autoRefresh:false 或测试进程里不启动
 * （测试要验证陈旧跳过逻辑时，显式传 _forceStart:true 绕过测试守卫——它仍然不打外网）。
 */
function startAutoRefresh(options = {}) {
  if (options.autoRefresh === false) return { stop() {}, started: false, intervalMs: 0 }
  if (!options._forceStart && looksLikeTestRun()) return { stop() {}, started: false, intervalMs: 0, reason: 'test-run' }

  const intervalMs = resolveRefreshMs(options)
  const snapshotPath = options.snapshotPath ?? DEFAULT_SNAPSHOT
  let stopped = false
  let running = false

  const run = async () => {
    if (stopped || running) return
    running = true
    try {
      const prev = await readSnapshot(snapshotPath)
      if (!snapshotNeedsProbe(prev)) return // 刚探过，不重复打上游
      const report = await healthCheck(SPECS, { prev, maxProbes: 12 })
      await writeSnapshot(report, snapshotPath)
      console.log(`[free-pool] auto-refresh: alive=${report.summary.alive} pool=${report.summary.pool}`)
    } catch (err) {
      console.log(`[free-pool] auto-refresh failed: ${err?.message || err}`)
    } finally {
      running = false
    }
  }

  run() // 启动时补一轮（快照新则直接跳过）
  const timer = setInterval(run, intervalMs)
  return {
    stop: () => {
      stopped = true
      clearInterval(timer)
    },
    started: true,
    intervalMs,
  }
}

/**
 * 钩子侧刷新：由 provider.models 每次被调用时顺手触发。
 *
 * 为什么这样：实测 magpie 对插件 provider **不会**自己重取列表——
 *   · 往快照塞新模型后，只靠宿主后台定时器，4 分钟里模型表纹丝不动；
 *   · `magpie provider refresh-every free-pool 1h` 被明确拒绝
 *     （"its list is fetched for it by magpie (or by its plugin)"）；
 *   · 但 magpie 每 10–20 秒就调一次 provider.models（实测日志）。
 * 所以刷新点是「钩子被调」这件事本身：超龄就后台补探测，本轮返回旧表，
 * 10–20 秒后的下一轮自然拿到新表。用户不需要点任何东西。
 */
function makeHookRefresh(options = {}) {
  const staleMs = Number(options.hookStaleMs) >= 0 ? Number(options.hookStaleMs) : STALE_AFTER_MS
  const minGapMs = Number(options.hookMinGapMs) >= 0 ? Number(options.hookMinGapMs) : HOOK_REFRESH_MIN_GAP_MS
  const snapshotPath = options.snapshotPath ?? DEFAULT_SNAPSHOT
  let lastProbeAt = 0
  let inFlight = false
  let lastError = null
  let probeCount = 0

  /** 看一眼快照，合适就**不阻塞地**起一轮后台探测，立刻返回。 */
  function maybeRefresh(prev) {
    if (options.autoRefresh === false) return false
    if (looksLikeTestRun() && !options._forceStart) return false
    if (inFlight) return false
    const now = Date.now()
    if (now - lastProbeAt < minGapMs) return false
    if (!snapshotNeedsProbe(prev, staleMs)) return false

    inFlight = true
    lastProbeAt = now
    // 故意不 await：本轮 models() 立即返回旧表，别让 GUI 等上游
    Promise.resolve()
      .then(async () => {
        const report = await healthCheck(SPECS, { prev, maxProbes: 12 })
        await writeSnapshot(report, snapshotPath)
        probeCount += 1
        lastError = null
        console.log(`[free-pool] hook-refresh: alive=${report.summary.alive} pool=${report.summary.pool}`)
      })
      .catch((err) => {
        lastError = err?.message || String(err)
        console.log(`[free-pool] hook-refresh failed: ${lastError}`)
      })
      .finally(() => {
        inFlight = false
      })
    return true
  }

  return {
    maybeRefresh,
    status: () => ({ inFlight, probeCount, lastError, lastProbeAt: lastProbeAt || null, minGapMs, staleMs }),
  }
}

// ---------------------------------------------------------------- auth ----
function anonymousAuth(options = {}) {
  const key = options.anonymousKey || 'anonymous'

  const loader = async () => ({
    // 名义 baseURL：真正的上游由 fetch 按模型名前缀改写（见 retargetUrl）
    baseURL: (enabledSources(options)[0] ?? SPECS[0]).api,
    apiKey: key,
    async fetch(input, init = {}) {
      const rawUrl = typeof input === 'string' ? input : (input && input.url) || String(input)
      const method = String(init.method || (input && input.method) || 'GET').toUpperCase()
      const text = bodyText(init)
      const modelId = modelOf(text)

      // ① 目录查询：本地合成，不打上游（合并表就是事实）
      if (method === 'GET' && /\/models$/.test(rawUrl.split('?')[0])) {
        const snapshot = options.snapshot ?? (await readSnapshot(options.snapshotPath ?? DEFAULT_SNAPSHOT))
        return modelsResponse(modelTable(snapshot, options))
      }

      // ② 按模型名第一段选源
      const { spec, upstreamId } = resolveModel(modelId, options)
      const st = sourceState(spec, options)

      // ③ 熔断 fail-fast：该源（或跨源共因判定为 IP 被封）在冷却 → 不发上游
      const gate = shouldGate(st.bucket, spec.name)
      if (gate.gate) return riskGateResponse(spec.id, gate.retryAfterMs)

      // ④ 节奏闸：按端点硬性 per-IP 间隔 + 抖动，出网前拉开节奏
      try {
        await st.pacing.paceWait(spec.id)
      } catch {
        /* 节奏闸失败不影响请求 */
      }

      // ⑤ 改写到目标源：URL 换成该源的 baseUrl，body 里的 model 去掉源前缀
      const headers = headerObject(init.headers ?? (input && input.headers))
      delete headers['content-length']
      delete headers['Content-Length']
      let body = init.body
      if (text && modelId && upstreamId !== modelId) {
        try {
          const json = JSON.parse(text)
          json.model = upstreamId
          body = JSON.stringify(json)
          headers['content-type'] = headers['content-type'] || 'application/json'
        } catch {
          body = text
        }
      }
      const res = await fetch(retargetUrl(rawUrl, spec), {
        ...init,
        method,
        headers,
        ...(method === 'GET' || method === 'HEAD' ? {} : { body }),
      })

      // ⑥ 熔断记录：2xx 清零；任何非 2xx（429/402/403/5xx）都是匿名端点的风险信号
      if (res) {
        if (res.status >= 200 && res.status < 300) gate.breaker.record(true)
        else gate.breaker.record(false)
      }
      return res
    },
  })

  return {
    provider: PROVIDER_ID,
    icon: ICON,
    maxConcurrency: 4,
    methods: [
      {
        type: 'api',
        label: 'No key needed (anonymous)',
        placeholder: 'unused',
        async authorize() {
          return {
            type: 'success',
            key,
            provider: PROVIDER_ID,
            metadata: {
              provider: PROVIDER_ID,
              note: enabledSources(options).map((s) => `${s.id}: ${s.note}`).join(' / '),
            },
          }
        },
      },
    ],
    loader,
    // 一张卡里列四个源的额度窗口：label 前缀写明来源，数值仍只填上游公布的事实
    async usage() {
      const sources = enabledSources(options)
      const windows = sources.flatMap((spec) =>
        spec.windows.map((w) => ({ ...w, label: `${spec.name} · ${w.name}` })),
      )
      const note = sources.map((s) => `${s.name}：${s.note}`)
      if (options.enableOvh !== true) {
        note.push('OVH Free 默认关闭（匿名已 403，需自备 OAuth token）：把插件选项 enableOvh 设为 true 才会出现在模型表里。')
      }
      return { plan: 'Anonymous / fair use', windows, note }
    },
  }
}

// ---------------------------------------------------------------- plugin ----

/** 合并插件：一个 provider = 一张卡；四个匿名源藏在 loader 里按模型名前缀分流。 */
export const FreePoolPlugin = async ({ client } = {}, options = {}) => {
  // 自动刷新，两条腿：
  //   ① 定时器：插件加载时补一轮 + 之后每小时一轮（兜底，宿主长期不调钩子时也保鲜）
  //   ② 钩子：provider.models 每次被调时顺手判年龄，超龄就后台补探测
  // ② 才是「不用手点」的关键 —— magpie 每 10–20 秒调用一次钩子。
  const refresher = startAutoRefresh(options)
  const hookRefresh = makeHookRefresh(options)

  const read = async () => options.snapshot ?? (await readSnapshot(options.snapshotPath ?? DEFAULT_SNAPSHOT))

  return {
    config: async (cfg) => {
      if (!cfg || typeof cfg !== 'object') return
      cfg.provider = cfg.provider && typeof cfg.provider === 'object' ? cfg.provider : {}
      const slot = (cfg.provider[PROVIDER_ID] = cfg.provider[PROVIDER_ID] ?? {})
      const snapshot = await read()
      const dynamic = modelTable(snapshot, options)
      slot.name ??= UNIFIED_NAME
      slot.npm ??= SDK
      // 名义 api：真正的 base 由 loader 按模型名改写，这里只是卡片上显示的值
      slot.api ??= (enabledSources(options)[0] ?? SPECS[0]).api
      slot.options ??= {}
      // 快照动态表优先，用户手工加的模型不会被抹掉
      slot.models = { ...dynamic, ...(slot.models || {}) }
    },
    auth: anonymousAuth(options),
    provider: {
      id: PROVIDER_ID,
      async models(current) {
        const snapshot = await read()
        // 顺手刷新：超龄就起后台探测，本轮仍返回旧表（不阻塞 GUI）；下一轮就是新表
        hookRefresh.maybeRefresh(snapshot)
        const dynamic = modelTable(snapshot, options)
        if (!Object.keys(dynamic).length) {
          const base = current?.models && typeof current.models === 'object' ? current.models : {}
          return Object.keys(base).length ? base : seedModels(enabledSources(options))
        }
        return dynamic
      },
    },
    diagnostics: {
      snapshot() {
        const sources = enabledSources(options)
        return {
          provider: PROVIDER_ID,
          version: VERSION,
          merged: true,
          sources: sources.map((s) => ({ id: s.id, name: s.name, api: s.api, enabled: true })),
          disabled: SPECS.filter((s) => !sources.includes(s)).map((s) => s.id),
          legacyProviders: LEGACY_PROVIDER_IDS,
          refresh: { started: refresher.started, intervalMs: refresher.intervalMs, reason: refresher.reason },
          hookRefresh: hookRefresh.status(),
        }
      },
    },
  }
}

export const _internal = {
  SPECS,
  ICON,
  SDK,
  PROVIDER_ID,
  UNIFIED_NAME,
  LEGACY_PROVIDER_IDS,
  DEFAULT_SOURCE_ID,
  VERSION,
  mergedModels,
  modelTable,
  seedModels,
  hasOnlyDead,
  anonymousAuth,
  specById,
  enabledSources,
  paceConfig,
  riskGateResponse,
  resolveModel,
  retargetUrl,
  tailOf,
  modelOf,
  modelsResponse,
  sourceState,
  resetSourceStates,
  startAutoRefresh,
  startAutoRefresh,
  makeHookRefresh,
  looksLikeTestRun,
  snapshotNeedsProbe,
}
