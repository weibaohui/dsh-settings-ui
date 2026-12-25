/**
 * Offline test suite for the host half: the connection trust fence
 * (Host/Origin + browser auth barrier) guards every route, the 0.1.7 settings
 * wiring persists PUTs via ctx.settings.update (memory fallback on failure),
 * and the one-time legacy settings.yaml.imported migration behaves.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

// 插件 0.2.11 起转 ESM（issue #2：CJS 同步 require schemastery 撞宿主 in-flight
// ESM 图抛 ERR_REQUIRE_ESM_RACE_CONDITION）——单测同样走 import()，且模块带
// top-level await（schemastery 动态 import），require() 会抛 ERR_REQUIRE_ASYNC_MODULE。
const plugin = (await import('../src/index.mjs')).default
const { __internals } = plugin

// 默认屏蔽真实宿主残留（本机 ~/.dsh/settings.yaml.imported 可能存在），
// 迁移用例里再显式注入固定的 legacy 文本，保证测试与环境无关。
__internals.__seedLegacyYaml(null)

/**
 * 0.1.7-style settings 服务桩：describe() 投影 volatile 值，update() 落到
 * store（可注入故障），document-updated 事件手动触发。
 */
function makeSettingsService({ failUpdate, initial } = {}) {
  const writes = []
  const store = { ...(initial || {}) }
  const listeners = []
  return {
    writes,
    listeners,
    store,
    describe: () => [{ ns: 'dsh-settings-ui', value: { ...store }, user: { ...store } }],
    update: async (ns, patch) => {
      if (ns !== 'dsh-settings-ui') throw new Error(`No configurable plugin entry "${ns}"`)
      if (failUpdate) throw new Error(failUpdate)
      writes.push({ ...patch })
      Object.assign(store, patch)
    },
    emitDocumentUpdated: (ns) => listeners.forEach((fn) => fn(ns)),
  }
}

function makeHarness(options = {}) {
  const { rejection, settings, mode = 'legacy' } = options
  const routes = []
  const warnings = []
  const infos = []
  const authCalls = { requestRejection: 0, admit: 0 }
  let connection
  if (Object.prototype.hasOwnProperty.call(options, 'connection')) {
    connection = options.connection
  } else if (mode === 'new') {
    // 新宿主 fixture 显式挂上两个旧 API 探针：新宿主路径绝不能调用它们。
    connection = {
      requestRejection: () => { authCalls.requestRejection += 1; return 403 },
      admit: () => { authCalls.admit += 1; return { rejection: 403 } },
    }
  } else {
    connection = {
      requestRejection: () => {
        authCalls.requestRejection += 1
        return rejection
      },
    }
  }
  const ctx = {
    logger: {
      warn: (m) => warnings.push(String(m)),
      info: (m) => infos.push(String(m)),
    },
    settings,
    effect: (factory) => factory(),
    on: (event, fn) => { settings && settings.listeners.push(fn) },
    webServer: { register: (route) => routes.push(route) },
  }
  if (connection !== undefined) ctx.connection = connection
  plugin.apply(ctx, {})
  assert.equal(routes.length, 1, 'the API route must be registered')
  return {
    routes,
    warnings,
    infos,
    ctx,
    authCalls,
    getAuthCalls: () => ({ ...authCalls }),
  }
}

const fakeReq = (method, url) => ({ method, url, headers: {} })
const fakeRes = () => {
  const res = { statusCode: null, headers: {}, body: '' }
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers || {} }
  res.end = (payload) => { res.body = payload === undefined || payload === null ? '' : String(payload) }
  return res
}
// 测试直接调用插件 handler，只覆盖「进入 handler 后」的鉴权拒绝（非空 JSON）。
// DSH 0.3 宿主在进入 handler 前会把无凭据 / 错 Origin / 已中止 peer 直接拒为
// 纯文本 401/403，该路径由宿主负责，不在下列 JSON 断言范围内。
const call = async (route, method, url, body, options = {}) => {
  const req = fakeReq(method, url)
  if (body !== undefined) {
    req.on = (event, fn) => {
      if (event === 'data') fn(Buffer.from(JSON.stringify(body)))
      if (event === 'end') fn()
    }
  } else {
    req.on = (event, fn) => { if (event === 'end') fn() }
  }
  const res = fakeRes()
  // 新宿主固定传 (req, res, peer)；旧宿主只传 (req, res)。显式传 undefined
  // 也要按新宿主路径处理（无 peer → fail-closed），不能靠 peer 是否存在判别。
  if (options.mode === 'new') await route.handler(req, res, options.peer)
  else await route.handler(req, res)
  let json = null
  if (res.body) {
    try { json = JSON.parse(res.body) } catch { /* 非 JSON 响应由原始体断言负责 */ }
  }
  return { status: res.statusCode, headers: res.headers, rawBody: res.body, json }
}

test('plugin injects the connection service for the trust fence', () => {
  assert.ok(plugin.inject.includes('connection'))
})

test('plugin exports Config (0.1.7 settings discovery); volatile fields asserted via stub schema', () => {
  // 本机装了宿主 vendored schemastery 时 Config 是真 schema；CI 上可能是 null。
  if (plugin.Config) assert.equal(typeof plugin.Config, 'function')
  // 无论环境如何，字段构造都必须走 .volatile()（0.1.7 只投影/写回 volatile 字段）
  const calls = []
  const chain = () => {
    const o = {}
    o.default = () => o
    o.volatile = () => { calls.push('volatile'); return o }
    o.min = () => o
    o.max = () => o
    return o
  }
  const stub = {
    object: (fields) => fields,
    union: () => chain(),
    number: () => chain(),
    string: () => chain(),
  }
  const fields = __internals.settingsSchema(stub)
  assert.equal(Object.keys(fields).length, 7)
  assert.equal(calls.length, 7, 'every field must be marked volatile')
  assert.equal(__internals.settingsSchema(null), null)
})

test('every route sits behind the connection trust fence', async () => {
  const { routes } = makeHarness({ rejection: 401 })
  const res = await call(routes[0], 'GET', '/dsh-settings-ui/api/status')
  assert.equal(res.status, 401, 'unauthenticated status read is refused')
  assert.match(res.headers['content-type'], /^application\/json/)
  assert.match(res.headers['cache-control'], /no-store/)
  assert.ok(res.rawBody.length > 0, '插件 handler 内的拒绝 body 不能为空')
  assert.equal(typeof res.json.error, 'string')
})

test('allowed requests reach the status endpoint', async () => {
  const { routes } = makeHarness({ rejection: undefined })
  const { status } = await call(routes[0], 'GET', '/dsh-settings-ui/api/status')
  assert.equal(status, 200)
})

test('GET status reflects live values from the settings document (0.1.7 describe)', async () => {
  const settings = makeSettingsService({ initial: { size: 'full', opacity: 70 } })
  const { routes } = makeHarness({ settings })
  const { json } = await call(routes[0], 'GET', '/dsh-settings-ui/api/status')
  assert.equal(json.settings.size, 'full')
  assert.equal(json.settings.opacity, 70)
})

test('PUT persists through ctx.settings.update and returns the merged settings', async () => {
  const settings = makeSettingsService()
  const { routes } = makeHarness({ settings })
  const { status, json } = await call(routes[0], 'PUT', '/dsh-settings-ui/api/settings', { size: 'xlarge', opacity: 60 })
  assert.equal(status, 200)
  assert.equal(json.settings.size, 'xlarge')
  assert.equal(json.settings.opacity, 60)
  assert.deepEqual(settings.writes, [{ size: 'xlarge', opacity: 60 }], 'the sanitized patch must be persisted')
})

test('PUT clamps / rejects invalid fields before persisting', async () => {
  const settings = makeSettingsService()
  const { routes } = makeHarness({ settings })
  const { json } = await call(routes[0], 'PUT', '/dsh-settings-ui/api/settings', { size: 'giant', opacity: 5, bgMode: 'image' })
  assert.equal(json.settings.opacity, 30)
  assert.equal(json.settings.bgMode, 'default')
  assert.deepEqual(settings.writes, [{ opacity: 30, bgMode: 'default' }])
})

test('PUT survives a failing settings service via the in-memory fallback', async () => {
  const settings = makeSettingsService({ failUpdate: 'No configurable plugin entry' })
  const { routes, warnings } = makeHarness({ settings })
  const { status, json } = await call(routes[0], 'PUT', '/dsh-settings-ui/api/settings', { size: 'full' })
  // issue #2：持久化失败回 503 + ok:false（客户端据此不闪“已保存”），
  // 不再无条件 200——否则用户无法察觉 profile 落盘失败。
  assert.equal(status, 503)
  assert.equal(json.ok, false)
  assert.equal(json.settings.size, 'full', 'the merge still applies for this run')
  assert.ok(warnings.some((w) => w.includes('仅本次运行生效')), 'the fallback is announced')
})

test('settings/document-updated refreshes the live projection', async () => {
  const settings = makeSettingsService()
  const { routes } = makeHarness({ settings })
  settings.store.size = 'full'
  settings.emitDocumentUpdated('dsh-settings-ui')
  const { json } = await call(routes[0], 'GET', '/dsh-settings-ui/api/status')
  assert.equal(json.settings.size, 'full')
})

// ── legacy settings.yaml.imported 迁移 ──────────────────────────────────

const legacyYaml = [
  '# dsh legacy settings',
  'ui-onboarding:',
  '  welcomeNoticeVersion: 2026-08-13.1',
  'settings-ui:',
  '  size: xlarge',
  '  customWidth: 1280',
  '  opacity: 70',
  '  bgMode: image',
  '  bgColor: "#e8e8e8"',
  '  bgFile: "bg.png"',
  '  bgColorDark: \'#1e2a38\'',
  'other-section:',
  '  key: value',
].join('\n')

test('parseLegacySettingsYaml: 只取 settings-ui 平铺节，类型归位', () => {
  const parsed = __internals.parseLegacySettingsYaml(legacyYaml)
  assert.deepEqual(parsed, {
    size: 'xlarge', customWidth: 1280, opacity: 70, bgMode: 'image',
    bgColor: '#e8e8e8', bgFile: 'bg.png', bgColorDark: '#1e2a38',
  })
  assert.equal(__internals.parseLegacySettingsYaml('no section here'), null)
  assert.equal(__internals.parseLegacySettingsYaml(''), null)
})

test('isPristine: 全默认（或缺席）为真，任一覆盖即假', () => {
  assert.equal(__internals.isPristine({}), true)
  assert.equal(__internals.isPristine({ size: 'default' }), true)
  assert.equal(__internals.isPristine({ size: 'full' }), false)
  assert.equal(__internals.isPristine({ opacity: 70 }), false)
})

test('migration: 全新状态下把旧值（消毒后）写回 settings 文档', async () => {
  __internals.__seedLegacyYaml(legacyYaml)
  try {
    const settings = makeSettingsService()
    const { infos } = makeHarness({ settings })
    await new Promise((r) => setTimeout(r, 10))
    // image 模式回落 default；bgColor/bgFile 等未知字段被剔除；显式默认值保留
    assert.deepEqual(settings.writes, [{ size: 'xlarge', customWidth: 1280, opacity: 70, bgMode: 'default', bgColorDark: '#1e2a38' }])
    assert.ok(infos.some((m) => m.includes('迁移')), 'the migration is announced')
  } finally {
    __internals.__seedLegacyYaml(null)
  }
})

test('migration: 残留文件缺失/全默认时不写入', async () => {
  __internals.__seedLegacyYaml(null)
  const settings = makeSettingsService()
  const { infos } = makeHarness({ settings })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(settings.writes, [])
  assert.equal(infos.some((m) => m.includes('迁移')), false)
})

test('migration: 已有非默认值时不迁移（isPristine 短路）', async () => {
  __internals.__seedLegacyYaml(legacyYaml)
  try {
    const settings = makeSettingsService({ initial: { size: 'full' } })
    const { routes, infos } = makeHarness({ settings })
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(settings.writes, [])
    assert.equal(infos.some((m) => m.includes('迁移')), false)
    const { json } = await call(routes[0], 'GET', '/dsh-settings-ui/api/status')
    assert.equal(json.settings.size, 'full')
  } finally {
    __internals.__seedLegacyYaml(null)
  }
})

// ── DSH 0.3 宿主鉴权契约（issue #3）──────────────────────────────────────

const ownerPeer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })

function assertJsonError(res, status, pattern) {
  assert.equal(res.status, status)
  assert.match(res.headers['content-type'] || '', /^application\/json/)
  assert.match(res.headers['cache-control'] || '', /no-store/)
  assert.notEqual(res.rawBody, '', '插件 handler 内的鉴权拒绝必须是非空 JSON')
  assert.ok(res.json && typeof res.json === 'object', '插件 handler 内的鉴权拒绝必须是 JSON 对象')
  assert.equal(typeof res.json.error, 'string')
  assert.ok(res.json.error.length > 0)
  if (pattern) assert.match(res.json.error, pattern)
}

test('新宿主：路由声明 auth required，owner peer 放行且不调用旧 connection API', async () => {
  const env = makeHarness({ mode: 'new', settings: makeSettingsService() })
  assert.equal(env.routes[0].auth, 'required')
  assert.equal(env.routes[0].path, '/dsh-settings-ui/api')
  const res = await call(env.routes[0], 'GET', '/dsh-settings-ui/api/status', undefined, {
    mode: 'new',
    peer: ownerPeer(),
  })
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /^application\/json/)
  assert.equal(res.json.settings.size, 'default')
  assert.deepEqual(env.getAuthCalls(), { requestRejection: 0, admit: 0 })
})

test('新宿主（直接调用插件 handler）：无 peer / 非 owner / 已中止 peer 返回非空 JSON 403/401', async () => {
  const env = makeHarness({ mode: 'new', settings: makeSettingsService() })
  const cases = [
    { peer: undefined, status: 403, pattern: /peer/i },
    { peer: null, status: 403, pattern: /peer/i },
    { peer: {}, status: 403, pattern: /owner/i },
    { peer: { principal: { kind: 'user' } }, status: 403, pattern: /owner/i },
    { peer: { principal: { kind: 'owner' }, signal: AbortSignal.abort() }, status: 401, pattern: /unauthorized/i },
  ]
  for (const item of cases) {
    const res = await call(env.routes[0], 'GET', '/dsh-settings-ui/api/status', undefined, {
      mode: 'new',
      peer: item.peer,
    })
    assertJsonError(res, item.status, item.pattern)
  }
  assert.deepEqual(env.getAuthCalls(), { requestRejection: 0, admit: 0 })
})

test('新宿主：connection getter 抛错也不影响 owner peer 放行', async () => {
  const env = makeHarness({ mode: 'new', settings: makeSettingsService() })
  Object.defineProperty(env.ctx, 'connection', {
    configurable: true,
    get() { throw new Error('connection getter exploded') },
  })
  const res = await call(env.routes[0], 'GET', '/dsh-settings-ui/api/status', undefined, {
    mode: 'new',
    peer: ownerPeer(),
  })
  assert.equal(res.status, 200)
  assert.equal(res.json.settings.size, 'default')
})

test('旧宿主（插件 handler 路径）：requestRejection 状态码保留且返回非空 JSON', async () => {
  for (const status of [401, 403, 503]) {
    const env = makeHarness({ rejection: status })
    const res = await call(env.routes[0], 'GET', '/dsh-settings-ui/api/status')
    assertJsonError(
      res,
      status,
      status === 401 ? /unauthorized/i : status === 503 ? /unavailable/i : /forbidden/i,
    )
    assert.deepEqual(env.getAuthCalls(), { requestRejection: 1, admit: 0 })
  }
  const allowed = makeHarness({ rejection: undefined })
  const ok = await call(allowed.routes[0], 'GET', '/dsh-settings-ui/api/status')
  assert.equal(ok.status, 200)
  assert.deepEqual(allowed.getAuthCalls(), { requestRejection: 1, admit: 0 })
})

test('旧宿主：connection 缺失或无鉴权 API 时放行', async () => {
  for (const connection of [undefined, null, {}, { requestRejection: 'not-a-function' }]) {
    const env = makeHarness({ connection })
    const res = await call(env.routes[0], 'GET', '/dsh-settings-ui/api/status')
    assert.equal(res.status, 200)
    assert.match(res.headers['content-type'], /^application\/json/)
    assert.equal(res.json.settings.size, 'default')
  }
})

test('旧宿主：connection 访问抛错或 requestRejection 抛错时 fail-closed 403 JSON', async () => {
  const throwingCall = makeHarness({
    connection: { requestRejection: () => { throw new Error('trust service exploded') } },
  })
  assertJsonError(
    await call(throwingCall.routes[0], 'GET', '/dsh-settings-ui/api/status'),
    403,
    /trust check failed/i,
  )

  const throwingGetter = makeHarness({ settings: makeSettingsService() })
  Object.defineProperty(throwingGetter.ctx, 'connection', {
    configurable: true,
    get() { throw new Error('connection getter exploded') },
  })
  assertJsonError(
    await call(throwingGetter.routes[0], 'GET', '/dsh-settings-ui/api/status'),
    403,
    /trust check failed/i,
  )

  const admitOnly = makeHarness({ connection: { admit: () => ({}) } })
  assertJsonError(
    await call(admitOnly.routes[0], 'GET', '/dsh-settings-ui/api/status'),
    403,
    /peer/i,
  )
})
