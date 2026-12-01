import test from 'node:test'
import assert from 'node:assert/strict'

import {
  FreePoolPlugin,
  PROVIDER_ID,
  UNIFIED_NAME,
  LEGACY_PROVIDER_IDS,
  VERSION,
  SPECS,
  _internal,
} from './index.mjs'

// magpie 的宿主会把入口里**每个函数导出**都当成插件工厂调一遍，所以路由/模型表这类
// 辅助函数只能挂在 _internal 上（这不是风格问题：export 出去的 helper 会被当成工厂执行）。
const {
  modelTable,
  mergedModels,
  seedModels,
  resolveModel,
  retargetUrl,
  tailOf,
  modelOf,
  modelsResponse,
  resetSourceStates,
} = _internal
import {
  healthCheck,
  normalizeCatalog,
  fetchModels,
  probeModel,
  dedupeModels,
  selectCandidates,
  qualityScore,
  makeFetch,
  aliveModelIds,
  writeSnapshot,
  readSnapshot,
  DEFAULT_SNAPSHOT,
} from './health.mjs'
import { _resetRiskForTests } from './risk.mjs'
import { runOnce } from './polling.mjs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 一张卡 = 一个 provider：v0.6.0 起插件只声明 free-pool 这一个 provider，
// 源名（kilo-free / llm7-free / pollinations-free / ovh-free）退化成模型 id 的第一段。

// 固定夹具快照：测试**不能**依赖实时 free_pool_snapshot.json 的健康状况——
// 上游随时可能把某个源全判 dead（那时 modelTable 会整源隐藏，测试就假失败）。
// 夹具让每个源都有一个新鲜的 alive 模型，测的是"合并逻辑"而不是"今天上游活着吗"。
function fixtureSnapshot(extra = {}) {
  const now = new Date().toISOString()
  const mk = (provider, name) => ({
    provider,
    status: 'alive',
    name,
    limit: { context: 128000, output: 8192 },
    tool_call: true,
    health: { checkedAt: now, latencyMs: 10 },
  })
  return {
    checkedAt: now,
    summary: { sources: 4, pool: 4, alive: 4 },
    models: {
      'kilo-free/fixture-kilo': mk('kilo-free', 'Fixture Kilo'),
      'llm7-free/fixture-llm7': mk('llm7-free', 'Fixture LLM7'),
      'pollinations-free/fixture-poll': mk('pollinations-free', 'Fixture Pollinations'),
      'ovh-free/fixture-ovh': mk('ovh-free', 'Fixture OVH'),
      ...extra,
    },
  }
}

const FIXTURE = { snapshot: fixtureSnapshot() }

// ------------------------------------------------------------------ index ----

test('config 只注册一个 provider（一张卡），四个源都收在它的模型表里', async () => {
  const plugin = await FreePoolPlugin({}, FIXTURE)
  assert.equal(typeof plugin.config, 'function')
  const cfg = {}
  await plugin.config(cfg)
  assert.deepEqual(Object.keys(cfg.provider), [PROVIDER_ID], '插件层不再注册四个 provider')
  const slot = cfg.provider[PROVIDER_ID]
  assert.equal(slot.name, UNIFIED_NAME)
  assert.equal(slot.npm, '@ai-sdk/openai-compatible')
  assert.equal(typeof slot.api, 'string')
  const ids = Object.keys(slot.models)
  assert.ok(ids.length > 0, '需要 seed 兜底模型')
  for (const src of ['kilo-free', 'llm7-free', 'pollinations-free']) {
    assert.ok(ids.some((id) => id.startsWith(`${src}/`)), `${src} 的模型应带源前缀进同一张表`)
  }
})

test('旧的四张卡不再被注册（kilo-free / llm7-free / pollinations-free / ovh-free）', async () => {
  const cfg = {}
  await (await FreePoolPlugin()).config(cfg)
  for (const legacy of LEGACY_PROVIDER_IDS) {
    assert.equal(cfg.provider[legacy], undefined, `${legacy} 不该再作为 provider 注册`)
  }
})

test('config 复用已存在的 free-pool 槽位，并且用户手改的字段不被覆盖', async () => {
  const custom = { name: 'Mine', npm: '@ai-sdk/openai-compatible', api: 'http://localhost:1/v1', models: { 'mine/one': { name: 'Mine' } } }
  const cfg = { provider: { [PROVIDER_ID]: custom } }
  await (await FreePoolPlugin()).config(cfg)
  assert.equal(cfg.provider[PROVIDER_ID].name, 'Mine')
  assert.equal(cfg.provider[PROVIDER_ID].api, 'http://localhost:1/v1')
  assert.ok(cfg.provider[PROVIDER_ID].models['mine/one'], '用户模型保留')
  assert.ok(Object.keys(cfg.provider[PROVIDER_ID].models).length > 1, '动态模型合并进来')
})

test('OVH 默认不进模型表：匿名已 403，enableOvh 之后才出现', async () => {
  const off = {}
  await (await FreePoolPlugin({}, FIXTURE)).config(off)
  assert.equal(Object.keys(off.provider[PROVIDER_ID].models).some((id) => id.startsWith('ovh-free/')), false)

  const on = {}
  await (await FreePoolPlugin({}, { ...FIXTURE, enableOvh: true })).config(on)
  assert.ok(Object.keys(on.provider[PROVIDER_ID].models).some((id) => id.startsWith('ovh-free/')))
})

test('auth：一个 provider、一个匿名登录方式，authorize 不需要真 key', async () => {
  const auth = (await FreePoolPlugin()).auth
  assert.equal(auth.provider, PROVIDER_ID)
  assert.equal(auth.methods.length, 1)
  assert.equal(auth.methods[0].type, 'api')
  assert.equal(typeof auth.loader, 'function')
  assert.equal(typeof auth.usage, 'function')
  const result = await auth.methods[0].authorize()
  assert.equal(result.type, 'success')
  assert.equal(result.key, 'anonymous') // BUG #3：顶层 key 必须有
  assert.equal(result.provider, PROVIDER_ID)
})

test('usage：四个源的额度窗口合进一张卡，带来源 label，不编造 used/remaining', async () => {
  const usage = await (await FreePoolPlugin()).auth.usage()
  assert.ok(Array.isArray(usage.windows) && usage.windows.length >= 3)
  for (const w of usage.windows) {
    assert.equal('used' in w, false)
    assert.equal('remaining' in w, false)
    assert.ok(w.display)
    assert.match(w.label, /Kilo Free|LLM7 Free|Pollinations Free|OVH Free/)
  }
  assert.ok(Array.isArray(usage.note) && usage.note.some((n) => /OVH/.test(n)), 'OVH 默认关要在卡上说明')
})

test('_internal 暴露合并元数据与遗留 provider 清单', () => {
  assert.equal(_internal.PROVIDER_ID, 'free-pool')
  assert.equal(_internal.LEGACY_PROVIDER_IDS.length, 4)
  assert.equal(_internal.SPECS.length, 4)
  // 图标是 kilo 官网 favicon 的单品牌标（data URI，不依赖外网图床）
  assert.ok(_internal.ICON.startsWith('data:image/png;base64,'), '图标应是内联 PNG data URI')
  assert.ok(_internal.ICON.length < 1_000_000, 'magpie 的图标上限 1 MB')
  assert.equal(VERSION, '0.6.4')
})

test('auth.icon 与 magpie.icon 用的是同一张官网标', async () => {
  const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.magpie.icon, _internal.ICON, 'package.json 的 magpie.icon 必须和 auth.icon 一致')
  assert.equal((await FreePoolPlugin()).auth.icon, _internal.ICON)
})

// ------------------------------------------------------------- 模型表/路由 ----

const NOW = Date.parse('2026-12-01T06:00:00.000Z')

function snapshotFixture(extra = {}) {
  const fresh = new Date(NOW - 60_000).toISOString()
  return {
    checkedAt: fresh,
    models: {
      'kilo-free/openrouter/free': { provider: 'kilo-free', status: 'alive', name: 'Kilo Free · OpenRouter', limit: { context: 200000, output: 8192 }, tool_call: true, health: { checkedAt: fresh } },
      'llm7-free/codestral-latest': { provider: 'llm7-free', status: 'alive', name: 'LLM7 Free · codestral-latest', limit: { context: 512000, output: 8192 }, health: { checkedAt: fresh } },
      'pollinations-free/openai-fast': { provider: 'pollinations-free', status: 'suspect', name: 'Pollinations Free · openai-fast', limit: { context: 16000, output: 800 }, health: { checkedAt: fresh } },
      'ovh-free/nemotron3-nano-30b': { provider: 'ovh-free', status: 'alive', name: 'OVH Free · nemotron', limit: { context: 131072 }, health: { checkedAt: fresh } },
      'kilo-free/dead-one': { provider: 'kilo-free', status: 'dead', name: 'dead', health: { checkedAt: fresh } },
      ...extra,
    },
  }
}

test('模型表：key = <源>/<模型>，同一张表容纳四个源，死链与未启用源被过滤', () => {
  const table = modelTable(snapshotFixture(), { now: NOW })
  assert.deepEqual(Object.keys(table).sort(), [
    'kilo-free/openrouter/free',
    'llm7-free/codestral-latest',
    'pollinations-free/openai-fast',
  ])
  assert.equal(table['kilo-free/openrouter/free'].tool_call, true)
})

test('模型表：enableOvh 后 OVH 的模型才进表', () => {
  const table = modelTable(snapshotFixture(), { now: NOW, enableOvh: true })
  assert.ok(table['ovh-free/nemotron3-nano-30b'])
})

test('模型表：陈旧记录（>6h 未复检）不进表', () => {
  const old = new Date(NOW - 8 * 60 * 60 * 1000).toISOString()
  const snapshot = snapshotFixture({
    'kilo-free/stale-one': { provider: 'kilo-free', status: 'alive', name: 'stale', health: { checkedAt: old } },
  })
  const table = modelTable(snapshot, { now: NOW })
  assert.equal('kilo-free/stale-one' in table, false)
})

test('模型表：快照里某源全判死 → 不用 seed 顶替（宁缺毋滥）', () => {
  const fresh = new Date(NOW - 1000).toISOString()
  const snapshot = {
    models: {
      'llm7-free/x': { provider: 'llm7-free', status: 'dead', failures: 3, health: { checkedAt: fresh } },
    },
  }
  const table = modelTable(snapshot, { now: NOW })
  assert.equal(Object.keys(table).some((id) => id.startsWith('llm7-free/')), false)
  assert.ok(Object.keys(table).some((id) => id.startsWith('kilo-free/')), '没探过的源仍然用 seed')
})

test('seedModels：每个 seed 都补上源前缀', () => {
  const seeds = seedModels()
  assert.ok(Object.keys(seeds).every((id) => /^(kilo|llm7|pollinations|ovh)-free\//.test(id)))
  assert.ok(seeds['kilo-free/openrouter/free'])
})

test('resolveModel：模型名第一段就是源名，剥掉前缀就是上游模型名', () => {
  assert.equal(resolveModel('llm7-free/codestral-latest').spec.id, 'llm7-free')
  assert.equal(resolveModel('llm7-free/codestral-latest').upstreamId, 'codestral-latest')
  assert.equal(resolveModel('kilo-free/openrouter/free').upstreamId, 'openrouter/free')
})

test('resolveModel：裸模型名走默认源并原样透传；OVH 未启用时不路由过去', () => {
  const bare = resolveModel('gpt-oss:20b')
  assert.equal(bare.spec.id, 'kilo-free')
  assert.equal(bare.upstreamId, 'gpt-oss:20b')
  assert.equal(resolveModel('ovh-free/x').spec.id, 'kilo-free', '默认关的源不该被路由命中')
})

test('retargetUrl / tailOf：只换 base，保留 /chat/completions 之类的尾巴', () => {
  assert.equal(tailOf('https://api.kilo.ai/api/gateway/chat/completions'), '/chat/completions')
  assert.equal(tailOf('https://api.kilo.ai/api/gateway/v1/models'), '/models')
  assert.equal(
    retargetUrl('https://api.kilo.ai/api/gateway/chat/completions', SPECS[1]),
    'https://api.llm7.io/v1/chat/completions',
  )
})

test('modelOf：从请求体取模型名，坏 JSON 返回空串', () => {
  assert.equal(modelOf('{"model":"llm7-free/turbo"}'), 'llm7-free/turbo')
  assert.equal(modelOf('not json'), '')
  assert.equal(modelOf(''), '')
})

test('modelsResponse：本地合成的目录里就是带源前缀的 id', () => {
  const res = modelsResponse({ 'kilo-free/openrouter/free': { limit: { context: 200000 } } })
  return res.json().then((json) => {
    assert.equal(json.object, 'list')
    assert.equal(json.data[0].id, 'kilo-free/openrouter/free')
  })
})

// --------------------------------------------------------------- loader ----

// 一次 loader 请求：捕获真实 fetch 收到的 URL/body，验证按模型名分流
async function callLoader(options, { model, url = 'https://api.kilo.ai/api/gateway/chat/completions', method = 'POST', body } = {}) {
  resetSourceStates()
  _resetRiskForTests()
  const captured = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (u, init) => {
    captured.push({ url: String(u), init })
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const loader = await (await FreePoolPlugin({}, { pace: Object.fromEntries(SPECS.map((s) => [s.id, { minMs: 0, jitterMs: 0 }])), ...options })).auth.loader()
    const res = await loader.fetch(url, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'GET' ? {} : { body: body ?? JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }) }),
    })
    return { res, captured, loader }
  } finally {
    globalThis.fetch = originalFetch
  }
}

test('loader：llm7 模型被改写到 llm7 的 baseUrl，body.model 去掉源前缀', async () => {
  const { captured } = await callLoader({}, { model: 'llm7-free/codestral-latest' })
  assert.equal(captured.length, 1)
  assert.equal(captured[0].url, 'https://api.llm7.io/v1/chat/completions')
  assert.equal(JSON.parse(captured[0].init.body).model, 'codestral-latest')
})

test('loader：pollinations 模型改写到 pollinations 的 baseUrl', async () => {
  const { captured } = await callLoader({}, { model: 'pollinations-free/openai-fast' })
  assert.equal(captured[0].url, 'https://text.pollinations.ai/openai/chat/completions')
  assert.equal(JSON.parse(captured[0].init.body).model, 'openai-fast')
})

test('loader：裸模型名走默认源，且不改写 body.model', async () => {
  const { captured } = await callLoader({}, { model: 'kilo-auto/free' })
  assert.equal(captured[0].url, 'https://api.kilo.ai/api/gateway/chat/completions')
  assert.equal(JSON.parse(captured[0].init.body).model, 'kilo-auto/free')
})

test('loader：GET /models 本地合成，不打上游', async () => {
  const { captured, res } = await callLoader({}, { method: 'GET', url: 'https://api.kilo.ai/api/gateway/v1/models' })
  assert.equal(captured.length, 0, '目录查询不该出网')
  const json = await res.json()
  assert.equal(json.object, 'list')
  assert.ok(json.data.length > 0)
  assert.ok(json.data.every((m) => /^(kilo|llm7|pollinations)-free\//.test(m.id)))
})

test('loader：熔断打开时 fail-fast 合成 429 + retry-after，不发上游', async () => {
  resetSourceStates()
  _resetRiskForTests()
  const originalFetch = globalThis.fetch
  let called = 0
  globalThis.fetch = async () => { called++; return new Response('{}', { status: 200 }) }
  try {
    const { getBreaker, bucketOf } = await import('./risk.mjs')
    const br = getBreaker(bucketOf('llm7-free'), 'LLM7 Free')
    br.reset()
    br.trip('test')
    const loader = await (await FreePoolPlugin({}, {
      pace: Object.fromEntries(SPECS.map((s) => [s.id, { minMs: 0, jitterMs: 0 }])),
    })).auth.loader()
    const res = await loader.fetch('https://api.kilo.ai/api/gateway/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'llm7-free/codestral-latest', messages: [] }),
    })
    assert.equal(res.status, 429)
    assert.ok(Number(res.headers.get('retry-after')) >= 1)
    assert.equal(called, 0, '熔断期间不该出网')
    br.reset()
  } finally {
    globalThis.fetch = originalFetch
    _resetRiskForTests()
  }
})

test('provider.models 钩子：有快照给动态表，无快照给 seed', async () => {
  const withSnap = await FreePoolPlugin({}, { snapshot: snapshotFixture(), now: NOW })
  const dyn = await withSnap.provider.models()
  assert.deepEqual(Object.keys(dyn).sort(), [
    'kilo-free/openrouter/free',
    'llm7-free/codestral-latest',
    'pollinations-free/openai-fast',
  ])

  const noSnap = await FreePoolPlugin({}, { snapshot: null })
  const seeds = await noSnap.provider.models()
  assert.ok(Object.keys(seeds).some((id) => id.startsWith('kilo-free/')))
  assert.equal(noSnap.provider.id, PROVIDER_ID)
})

test('diagnostics 报出合并状态与遗留 provider 清单', async () => {
  const diag = (await FreePoolPlugin()).diagnostics.snapshot()
  assert.equal(diag.merged, true)
  assert.equal(diag.provider, PROVIDER_ID)
  assert.deepEqual(diag.disabled, ['ovh-free'])
  assert.deepEqual(diag.legacyProviders, LEGACY_PROVIDER_IDS)
})

// ------------------------------------------------------------- 自动刷新 ----

test('自动刷新：autoRefresh:false 不启动；测试进程里也不启动（不打外网）', async () => {
  const off = _internal.startAutoRefresh({ autoRefresh: false })
  assert.equal(off.started, false)

  const probe = _internal.startAutoRefresh({})
  assert.equal(probe.started, false, '测试进程里绝不能起定时器去打上游')
  assert.equal(_internal.looksLikeTestRun(), true)
})

test('自动刷新：快照比 30 分钟新就不重复探测（离线可测）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mgp-auto-'))
  try {
    const path = join(dir, 'snap.json')
    const fresh = JSON.stringify({
      checkedAt: new Date().toISOString(),
      models: { 'kilo-free/x': { provider: 'kilo-free', status: 'alive' } },
    })
    await writeFile(path, fresh, 'utf8')
    const before = await readFile(path, 'utf8')

    const r = _internal.startAutoRefresh({ snapshotPath: path, refreshMs: 60_000, _forceStart: true })
    assert.equal(r.started, true)
    await new Promise((res) => setTimeout(res, 300)) // 等第一轮跑完
    const after = await readFile(path, 'utf8')
    assert.equal(after, before, '快照新鲜时不该被改写（也就不会打上游）')
    r.stop()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('diagnostics 报出自动刷新状态', async () => {
  const diag = (await FreePoolPlugin({}, { autoRefresh: false })).diagnostics.snapshot()
  assert.equal(diag.refresh.started, false)
  assert.equal(diag.refresh.intervalMs, 0)
})

// 钩子刷新：magpie 每 10–20 秒调一次 provider.models，这才是"不用手点"的杠杆。
// 没有它时实测：往快照塞新模型，只靠宿主后台定时器 4 分钟纹丝不动。
test('钩子刷新：快照新鲜时不动手（不打上游）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mgp-hook-'))
  try {
    const path = join(dir, 'snap.json')
    await writeFile(
      path,
      JSON.stringify({ checkedAt: new Date().toISOString(), models: {} }),
      'utf8',
    )
    const hr = _internal.makeHookRefresh({ snapshotPath: path })
    const fired = hr.maybeRefresh({ checkedAt: new Date().toISOString(), models: {} })
    assert.equal(fired, false, '快照足够新就不该触发探测')
    assert.equal(hr.status().probeCount, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('钩子刷新：快照陈旧时起后台探测，且本轮不阻塞（立刻返回）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mgp-hook2-'))
  try {
    const path = join(dir, 'snap.json')
    const stale = { checkedAt: new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString(), models: {} }
    await writeFile(path, JSON.stringify(stale), 'utf8')
    // _forceStart 绕过测试守卫；真打上游会被下面的 minGap 挡住第二轮
    const hr = _internal.makeHookRefresh({ snapshotPath: path, _forceStart: true, hookMinGapMs: 10 * 60 * 1000 })
    const t0 = Date.now()
    const fired = hr.maybeRefresh(stale)
    const elapsed = Date.now() - t0
    assert.equal(fired, true, '陈旧快照应触发探测')
    assert.ok(elapsed < 200, `maybeRefresh 必须立刻返回，实测 ${elapsed}ms`)
    assert.equal(hr.maybeRefresh(stale), false, '同一次探测还没跑完/minGap 内不重复触发')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('钩子刷新：autoRefresh:false 完全不触发', async () => {
  const hr = _internal.makeHookRefresh({ autoRefresh: false })
  const stale = { checkedAt: new Date(Date.now() - 9 * 60 * 60 * 1000).toISOString(), models: {} }
  assert.equal(hr.maybeRefresh(stale), false)
  assert.equal(hr.status().probeCount, 0)
})

test('钩子刷新：测试进程里不触发（不打外网）', async () => {
  const hr = _internal.makeHookRefresh({})
  const stale = { checkedAt: new Date(Date.now() - 9 * 60 * 60 * 1000).toISOString(), models: {} }
  assert.equal(hr.maybeRefresh(stale), false, 'node --test 下绝不能起探测')
})

// ------------------------------------------------------------- normalize ----

test('normalizeCatalog: openrouter style (kilo)', () => {
  const spec = { id: 'kilo-free', name: 'Kilo Free', modelFormat: 'openrouter' }
  const json = {
    data: [
      {
        id: 'kilo-auto/free',
        name: 'Auto Free',
        architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        pricing: { prompt: '0', completion: '0' },
        supported_parameters: ['tools'],
        top_provider: { context_length: 128000, max_completion_tokens: 8192 },
      },
      {
        id: 'openai/gpt-6-luna',
        name: 'GPT-6 Luna',
        architecture: { output_modalities: ['text'] },
        pricing: { prompt: '0.000002', completion: '0.000008' },
        top_provider: { context_length: 1000000 },
      },
    ],
  }
  const out = normalizeCatalog(spec, json)
  assert.equal(out.length, 2)
  const free = out[0]
  assert.equal(free.id, 'kilo-free/kilo-auto/free')
  assert.equal(free.free, true)
  assert.equal(free.tool_call, true)
  assert.equal(free.provider, 'kilo-free')
  const paid = out[1]
  assert.equal(paid.id, 'kilo-free/openai/gpt-6-luna')
  assert.equal(paid.free, false)
})

test('normalizeCatalog: llm7 style with tier=turbo anonymous', () => {
  const spec = { id: 'llm7-free', name: 'LLM7 Free', modelFormat: 'llm7' }
  const json = {
    data: [
      {
        id: 'codestral-latest',
        context_window: { tokens: 512000 },
        capabilities: { tools: true, reasoning: true },
        modalities: { input: ['text'], output: ['text'] },
        tiers: ['turbo', 'pro'],
        pricing: { input: 0.5, output: 1.2 },
      },
      {
        id: 'gpt-oss:20b',
        context_window: { tokens: 128000 },
        capabilities: { tools: true },
        modalities: { input: ['text'], output: ['text'] },
        tiers: ['turbo'],
        pricing: { input: 0.5, output: 1.2 },
      },
    ],
  }
  const out = normalizeCatalog(spec, json)
  assert.equal(out.length, 2)
  assert.ok(out.every((m) => m.free === true), 'turbo tier should count as free candidate')
  assert.equal(out[0].id, 'llm7-free/codestral-latest')
})

test('normalizeCatalog: pollinations style array with aliases', () => {
  const spec = { id: 'pollinations-free', name: 'Pollinations Free', modelFormat: 'auto' }
  const json = [{ name: 'openai-fast', description: 'GPT-OSS 20B', tier: 'anonymous', tools: true, reasoning: true, aliases: ['openai', 'gpt-oss-20b'] }]
  const out = normalizeCatalog(spec, json)
  assert.equal(out.length, 1)
  assert.equal(out[0].id, 'pollinations-free/openai-fast')
  assert.equal(out[0].free, true)
  assert.deepEqual(out[0].aliases, ['openai', 'gpt-oss-20b'])
})

// -------------------------------------------------------------- probe -------

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

test('probeModel: 200 with content = alive', async () => {
  const health = await probeModel(
    { id: 'kilo-free', baseUrl: 'https://api.kilo.ai/api/gateway' },
    { id: 'kilo-free/nvidia/nemotron-3.5-lightning:free' },
    async (url, init) => {
      assert.equal(String(url), 'https://api.kilo.ai/api/gateway/chat/completions')
      assert.equal(JSON.parse(init.body).model, 'nvidia/nemotron-3.5-lightning:free')
      return jsonResponse({ model: 'nvidia/nemotron-3.5-lightning:free', choices: [{ message: { content: 'hi' } }] })
    },
  )
  assert.equal(health.ok, true)
  assert.equal(health.hasContent, true)
  assert.equal(health.returnedModel, 'nvidia/nemotron-3.5-lightning:free')
})

test('probeModel: 429 is transient rate limit with retry-after', async () => {
  const health = await probeModel(
    { id: 'kilo-free', baseUrl: 'https://api.kilo.ai/api/gateway' },
    { id: 'kilo-free/x' },
    async () => jsonResponse({}, 429, { 'retry-after': '120' }),
  )
  assert.equal(health.ok, false)
  assert.equal(health.transient, true)
  assert.equal(health.status, 429)
  assert.equal(health.retryAfter, '120')
})

test('probeModel: 401 is non-transient auth failure', async () => {
  const health = await probeModel(
    { id: 'llm7-free', baseUrl: 'https://api.llm7.io/v1' },
    { id: 'llm7-free/gpt-oss:20b' },
    async () => jsonResponse({}, 401),
  )
  assert.equal(health.ok, false)
  assert.equal(health.transient, false)
  assert.equal(health.status, 401)
})

// ---------------------------------------------------------- healthCheck ----

const MOCK_SPECS = [
  {
    id: 'alpha',
    name: 'Alpha',
    baseUrl: 'https://alpha.example/v1',
    modelsUrl: 'https://alpha.example/v1/models',
    modelFormat: 'openrouter',
    seedModels: { 'fallback/1': { name: 'Fallback 1', limit: { context: 8000, output: 4096 } } },
  },
  {
    id: 'beta',
    name: 'Beta',
    baseUrl: 'https://beta.example/v1',
    modelsUrl: 'https://beta.example/v1/models',
    modelFormat: 'llm7',
    seedModels: {},
  },
]

function mockFetch(behavior) {
  return async (url, init) => {
    const u = String(url)
    if (u.endsWith('/models')) {
      const b = behavior.models[new URL(u).host]
      return b ? jsonResponse(b) : jsonResponse({}, 404)
    }
    if (u.endsWith('/chat/completions')) {
      const model = JSON.parse(init.body).model // probeModel 已剥掉 provider 前缀
      if (model === 'good') return jsonResponse({ model: 'good', choices: [{ message: { content: 'hi' } }] })
      if (model === 'flaky') return jsonResponse({}, 429)
      if (model === 'authfail') return jsonResponse({}, 401)
      return jsonResponse({ model, choices: [{ message: { content: 'ok' } }] })
    }
    return jsonResponse({}, 404)
  }
}

test('healthCheck: discovers, probes, classifies alive/dead/suspect, removes after threshold', async () => {
  const doFetch = mockFetch({
    models: {
      'alpha.example': { data: [
        { id: 'good', name: 'Good', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' }, top_provider: { context_length: 8000 } },
        { id: 'flaky', name: 'Flaky', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' }, top_provider: { context_length: 8000 } },
      ] },
      'beta.example': { data: [] },
    },
  })
  const prev = {
    models: {
      'alpha/seed': { status: 'alive', provider: 'alpha' },
      'alpha/authfail': { status: 'alive', failures: 1, provider: 'alpha' },
    },
  }
  const report = await healthCheck(MOCK_SPECS, { prev, doFetch, maxProbes: 20, deadThreshold: 2 })
  assert.equal(report.summary.sources, 2)
  assert.equal(report.summary.discovered >= 3, true) // alpha catalog 2 (good+flaky) + alpha seed 1; beta 空
  assert.equal(report.models['alpha/good'].status, 'alive')
  // seed fallback model appears
  assert.equal(report.models['alpha/fallback/1'].status, 'alive')
  // flaky: first transient failure -> suspect
  assert.equal(report.models['alpha/flaky'].status, 'suspect')
  assert.equal(report.models['alpha/flaky'].failures, 1)
})

test('healthCheck: a model that stayed dead past threshold is removed (failures>=2)', async () => {
  const doFetch = mockFetch({
    models: {
      'alpha.example': { data: [{ id: 'authfail', name: 'AuthFail', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' }, top_provider: { context_length: 8000 } }] },
      'beta.example': { data: [] },
    },
  })
  const prev = { models: { 'alpha/authfail': { status: 'suspect', failures: 1, provider: 'alpha' } } }
  const report = await healthCheck(MOCK_SPECS, { prev, doFetch, maxProbes: 20, deadThreshold: 2 })
  assert.equal(report.models['alpha/authfail'].status, 'dead')
  assert.equal(report.models['alpha/authfail'].failures, 2)
  assert.equal(report.summary.removed, 1)
})

// ------------------------------------------------------------ persistence ----

test('writeSnapshot / readSnapshot round-trip, and aliveModelIds filters', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mgp-health-'))
  try {
    const path = join(dir, 'snap.json')
    const report = {
      checkedAt: '2026-11-26T00:00:00.000Z',
      models: {
        'a/ok': { status: 'alive', provider: 'a' },
        'a/sus': { status: 'suspect', provider: 'a' },
        'a/dead': { status: 'dead', provider: 'a' },
      },
    }
    await writeSnapshot(report, path)
    const read = await readSnapshot(path)
    assert.equal(read.checkedAt, report.checkedAt)
    assert.deepEqual(aliveModelIds(read).map(([id]) => id), ['a/ok', 'a/sus'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------------ polling ----

test('runOnce with mocked fetch writes a snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mgp-poll-'))
  try {
    const path = join(dir, 'snap.json')
    const doFetch = mockFetch({
      models: {
        'alpha.example': {
          data: [
            { id: 'good', name: 'Good', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' }, top_provider: { context_length: 8000 } },
            { id: 'flaky', name: 'Flaky', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' }, top_provider: { context_length: 8000 } },
          ],
        },
        'beta.example': { data: [] },
      },
    })
    const report = await runOnce({ snapshotPath: path, doFetch, maxProbes: 20, logger: () => {} })
    assert.equal(report.summary.alive >= 1, true)
    const snap = await readSnapshot(path)
    assert.equal(snap.summary.alive >= 1, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DEFAULT_SNAPSHOT points inside the plugin dir', () => {
  assert.ok(DEFAULT_SNAPSHOT.endsWith('free_pool_snapshot.json'))
})
// ------------------------------------------------ 质量分与错误分类 ----

test('qualityScore: faster answers score higher, capped to 0..1', () => {
  assert.equal(qualityScore(0) > qualityScore(500), true)
  assert.equal(qualityScore(500) > qualityScore(3000), true)
  assert.equal(qualityScore(3000) > qualityScore(20000), true)
  assert.equal(qualityScore(0) <= 1, true)
  assert.equal(qualityScore(20000) >= 0, true)
})

test('probeModel: classifies error categories for the four failure families', async () => {
  const spec = { id: 'k', baseUrl: 'https://k.example' }
  const model = { id: 'k/m' }

  const rate = await probeModel(spec, model, async () => jsonResponse({}, 429))
  assert.equal(rate.category, 'rate_limit')
  assert.equal(rate.transient, true)

  const auth = await probeModel(spec, model, async () => jsonResponse({}, 401))
  assert.equal(auth.category, 'auth')
  assert.equal(auth.transient, false)

  const pay = await probeModel(spec, model, async () => jsonResponse({}, 402))
  assert.equal(pay.category, 'payment')
  assert.equal(pay.transient, false)

  const net = await probeModel(spec, model, async () => { throw new Error('ECONNRESET') })
  assert.equal(net.category, 'network')
  assert.equal(net.transient, true)
})

test('probeModel: ok result carries a quality score', async () => {
  const h = await probeModel({ id: 'k', baseUrl: 'https://k.example' }, { id: 'k/m' }, async () =>
    jsonResponse({ model: 'm', choices: [{ message: { content: 'hello' } }] }),
  )
  assert.equal(h.category, 'ok')
  assert.equal(typeof h.quality, 'number')
  assert.ok(h.quality > 0.4, '正常回复应当高于空回复的 0.4')
})

test('probeModel: empty content is kept as alive but scored lower', async () => {
  const h = await probeModel({ id: 'k', baseUrl: 'https://k.example' }, { id: 'k/m' }, async () =>
    jsonResponse({ model: 'm', choices: [{ message: { content: '   ' } }] }),
  )
  assert.equal(h.ok, true)
  assert.equal(h.quality, 0.4)
})

// ------------------------------------------------ 候选排序 ----

test('selectCandidates: new free models first, then recently checked, paid last', () => {
  const now = Date.now()
  const recent = new Date(now - 60_000).toISOString() // 1 分钟前刚探过
  const prev = {
    models: {
      'a/known-fast': { quality: 0.95, health: { checkedAt: recent } },
      'a/known-slow': { quality: 0.3, health: { checkedAt: recent } },
    },
  }
  const unique = [
    { id: 'a/paid', free: false },
    { id: 'a/known-slow' },
    { id: 'a/known-fast' },
    { id: 'a/new-one' },
  ]
  const picked = selectCandidates(unique, prev, 10, { now })
  assert.deepEqual(picked.map((m) => m.id), ['a/new-one', 'a/known-fast', 'a/known-slow', 'a/paid'])
})

test('selectCandidates: stale records jump the queue so old state gets refreshed', () => {
  const now = Date.now()
  const old = new Date(now - 8 * 60 * 60 * 1000).toISOString() // 8 小时前
  const recent = new Date(now - 60_000).toISOString()
  const prev = {
    models: {
      'a/stale': { quality: 0.9, health: { checkedAt: old } },
      'a/fresh': { quality: 0.1, health: { checkedAt: recent } },
    },
  }
  const unique = [{ id: 'a/stale' }, { id: 'a/fresh' }, { id: 'a/new-one' }]
  const picked = selectCandidates(unique, prev, 3, { now })
  assert.equal(picked[0].id, 'a/stale', '陈旧记录必须最先复探')
})

test('selectCandidates: respects maxProbes', () => {
  const unique = Array.from({ length: 20 }, (_, i) => ({ id: `a/m${String(i).padStart(2, '0')}` }))
  assert.equal(selectCandidates(unique, null, 5).length, 5)
})

test('healthCheck stores quality and category on each probed model', async () => {
  const doFetch = mockFetch({
    models: {
      'alpha.example': {
        data: [
          { id: 'good', name: 'Good', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' }, top_provider: { context_length: 8000 } },
        ],
      },
      'beta.example': { data: [] },
    },
  })
  const report = await healthCheck(MOCK_SPECS, { prev: null, doFetch, maxProbes: 10 })
  const entry = report.models['alpha/good']
  assert.equal(entry.status, 'alive')
  assert.equal(entry.category, 'ok')
  assert.equal(typeof entry.quality, 'number')
  assert.equal(typeof entry.health.latencyMs, 'number')
})

// ------------------------------------------------ 代理回退 ----

test('makeFetch: falls back to direct when the proxy port is dead', async () => {
  const r = await makeFetch('http://127.0.0.1:1') // 1 号端口必然不可连
  assert.equal(r.proxyDown, true)
  assert.equal(r.doFetch, globalThis.fetch)
  assert.match(r.transport, /unreachable/)
})

test('makeFetch: no proxy configured stays direct', async () => {
  const env = { ...process.env }
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) delete process.env[k]
  try {
    const r = await makeFetch()
    assert.equal(r.transport, 'direct')
    assert.equal(r.proxyDown, false)
  } finally {
    Object.assign(process.env, env)
  }
})

// ------------------------------------------------ 源级探测配额 ----

test('healthCheck honours maxProbesPerRound per source', async () => {
  const capped = [
    {
      id: 'alpha', name: 'Alpha', baseUrl: 'https://alpha.example/v1',
      modelsUrl: 'https://alpha.example/v1/models', modelFormat: 'openrouter',
      maxProbesPerRound: 2, seedModels: {},
    },
  ]
  const catalog = { data: ['a', 'b', 'c', 'd', 'e'].map((id) => ({
    id, name: id, architecture: { output_modalities: ['text'] },
    pricing: { prompt: '0', completion: '0' }, top_provider: { context_length: 8000 },
  })) }
  let probedIds = []
  const doFetch = async (url, init) => {
    if (String(url).endsWith('/models')) return jsonResponse(catalog)
    if (String(url).endsWith('/chat/completions')) {
      const model = JSON.parse(init.body).model
      probedIds.push(model)
      return jsonResponse({ model, choices: [{ message: { content: 'ok' } }] })
    }
    return jsonResponse({}, 404)
  }
  const report = await healthCheck(capped, { prev: null, doFetch, maxProbes: 10 })
  assert.equal(report.summary.probed, 2, '每轮只应探 2 个')
  assert.equal(probedIds.length, 2)
})
