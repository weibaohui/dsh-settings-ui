// 保存路径写锁超时重试回归测试（批次 7）：FileLockError 有界重试 + 退避，
// 首次锁超时后成功；持续失败仍 503；总时长受控；非锁错误不重试。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

const plugin = (await import('../src/index.mjs')).default
const { __internals } = plugin
__internals.__seedLegacyYaml(null)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function fileLockError() {
  return Object.assign(
    new Error('atomic-write: timed out waiting for the writer lock at /tmp/profile/package.json.lock'),
    { name: 'FileLockError', code: 'FILE_LOCK_TIMEOUT' },
  )
}

function makeSettings({ handler } = {}) {
  const calls = []
  const store = {}
  return {
    calls,
    store,
    describe: () => [{ ns: 'dsh-settings-ui', value: { ...store }, user: { ...store } }],
    update: async (ns, patch) => {
      calls.push({ ns, patch })
      if (handler) return handler({ ns, patch, call: calls.length })
      Object.assign(store, patch)
    },
  }
}

function makeHarness(settings) {
  const routes = []
  const warnings = []
  const infos = []
  const cleanups = []
  const ctx = {
    logger: { warn: (m) => warnings.push(String(m)), info: (m) => infos.push(String(m)) },
    settings,
    connection: { requestRejection: () => undefined },
    effect: (fn) => { const c = fn && fn(); if (typeof c === 'function') cleanups.push(c) },
    on: () => () => {},
    webServer: { register: (route) => routes.push(route) },
  }
  plugin.apply(ctx, {})
  return {
    routes,
    warnings,
    infos,
    dispose() { for (const c of cleanups.splice(0)) { try { c() } catch {} } },
  }
}

function putSettings(route, body) {
  return new Promise(async (resolve) => {
    const req = {
      method: 'PUT',
      url: '/dsh-settings-ui/api/settings',
      headers: {},
      on: (event, fn) => {
        if (event === 'data') fn(Buffer.from(JSON.stringify(body)))
        if (event === 'end') fn()
      },
    }
    const res = {
      statusCode: 0,
      headers: {},
      body: '',
      writeHead(status, headers) { this.statusCode = status; this.headers = headers || {} },
      end(payload) { this.body = payload === undefined || payload === null ? '' : String(payload) },
    }
    await route.handler(req, res)
    let json = null
    try { json = JSON.parse(res.body) } catch {}
    resolve({ status: res.statusCode, json, rawBody: res.body })
  })
}

test('首次 FileLockError 后重试成功：返回 200 且落盘一次', async () => {
  const settings = makeSettings({
    handler: ({ patch, call }) => {
      if (call === 1) throw fileLockError()
      Object.assign(settings.store, patch)
    },
  })
  const env = makeHarness(settings)
  try {
    const res = await putSettings(env.routes[0], { size: 'xlarge' })
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.settings.size, 'xlarge')
    assert.equal(settings.calls.length, 2, '应在锁超时后重试一次')
    assert.deepEqual(settings.store, { size: 'xlarge' })
    assert.equal(env.warnings.some((w) => w.includes('仅本次运行生效')), false)
  } finally {
    env.dispose()
  }
})

test('第二次仍锁超时、第三次成功：最多重试 2 次', async () => {
  const settings = makeSettings({
    handler: ({ patch, call }) => {
      if (call <= 2) throw fileLockError()
      Object.assign(settings.store, patch)
    },
  })
  const env = makeHarness(settings)
  try {
    const res = await putSettings(env.routes[0], { opacity: 66 })
    assert.equal(res.status, 200)
    assert.equal(settings.calls.length, 3)
    assert.equal(settings.store.opacity, 66)
  } finally {
    env.dispose()
  }
})

test('持续 FileLockError：有界重试后仍 503，返回清晰的锁冲突错误', async () => {
  const settings = makeSettings({ handler: () => { throw fileLockError() } })
  const env = makeHarness(settings)
  try {
    const res = await putSettings(env.routes[0], { size: 'full' })
    assert.equal(res.status, 503)
    assert.equal(res.json.ok, false)
    assert.match(res.json.error, /写入锁/)
    assert.match(res.json.error, /超时/)
    assert.match(res.json.error, /仅本次运行生效/)
    assert.equal(res.json.settings.size, 'full', '内存兜底仍生效')
    assert.equal(settings.calls.length, 3, '默认策略：首次 + 2 次重试 = 3 次尝试')
    assert.ok(env.warnings.some((w) => w.includes('重试耗尽')))
    assert.deepEqual({ ...__internals.DEFAULT_PERSIST_RETRY }, { maxRetries: 2, baseDelayMs: 250, budgetMs: 5500 })
  } finally {
    env.dispose()
  }
})

test('锁超时重试总时长有界（默认退避 250ms + 500ms）', async () => {
  const settings = makeSettings({ handler: () => { throw fileLockError() } })
  const env = makeHarness(settings)
  try {
    const startedAt = Date.now()
    const res = await putSettings(env.routes[0], { size: 'large' })
    const elapsed = Date.now() - startedAt
    assert.equal(res.status, 503)
    assert.equal(settings.calls.length, 3, '快速失败时用满 2 次重试')
    assert.ok(elapsed >= 700, `应等待退避后重试（实际 ${elapsed}ms）`)
    assert.ok(elapsed < 2500, `总时长必须有界（实际 ${elapsed}ms）`)
  } finally {
    env.dispose()
  }
})

test('budgetMs 约束：剩余预算不足时不再开启新的重试等待', async () => {
  const previous = __internals.setPersistRetryPolicy({ maxRetries: 5, baseDelayMs: 1000, budgetMs: 1500 })
  const settings = makeSettings({ handler: () => { throw fileLockError() } })
  const env = makeHarness(settings)
  try {
    const startedAt = Date.now()
    const res = await putSettings(env.routes[0], { size: 'full' })
    const elapsed = Date.now() - startedAt
    assert.equal(res.status, 503)
    assert.equal(settings.calls.length, 2, '只允许在预算内再试一次')
    assert.ok(elapsed >= 900, `应等完允许的退避（实际 ${elapsed}ms）`)
    assert.ok(elapsed < 1700, `不得突破预算（实际 ${elapsed}ms）`)
  } finally {
    __internals.setPersistRetryPolicy(previous)
    env.dispose()
  }
})

test('单次尝试耗时计入预算：接近宿主 2s 锁超时时总时长不突破 budgetMs', async () => {
  const previous = __internals.setPersistRetryPolicy({ maxRetries: 2, baseDelayMs: 250, budgetMs: 2000 })
  const settings = makeSettings({
    handler: async () => {
      await sleep(600)
      throw fileLockError()
    },
  })
  const env = makeHarness(settings)
  try {
    const startedAt = Date.now()
    const res = await putSettings(env.routes[0], { size: 'full' })
    const elapsed = Date.now() - startedAt
    assert.equal(res.status, 503)
    assert.equal(settings.calls.length, 2, '第二次 600ms 尝试后已无预算，不再开启第 3 次')
    assert.ok(elapsed >= 1400, `应完成两次慢尝试（实际 ${elapsed}ms）`)
    assert.ok(elapsed < 2300, `总时长不得大幅突破 budgetMs=2000（实际 ${elapsed}ms）`)
    assert.ok(env.warnings.some((w) => w.includes('预算不足')), '日志需区分预算不足与重试耗尽')
  } finally {
    __internals.setPersistRetryPolicy(previous)
    env.dispose()
  }
})

test('并发 PUT 各自归因：锁超时请求不被并发非锁错误的文案串扰', async () => {
  const previous = __internals.setPersistRetryPolicy({ maxRetries: 0, baseDelayMs: 0, budgetMs: 1000 })
  const settings = makeSettings({
    handler: ({ patch }) => {
      if (patch.size === 'xlarge') throw fileLockError()
      throw new Error('No configurable plugin entry "dsh-settings-ui"')
    },
  })
  const env = makeHarness(settings)
  try {
    const lockReq = putSettings(env.routes[0], { size: 'xlarge' })
    const otherReq = putSettings(env.routes[0], { opacity: 66 })
    const [lockRes, otherRes] = await Promise.all([lockReq, otherReq])
    assert.equal(lockRes.status, 503)
    assert.match(lockRes.json.error, /写入锁/, '锁超时请求必须拿到锁冲突文案')
    assert.equal(otherRes.status, 503)
    assert.match(otherRes.json.error, /settings 服务不可用/, '非锁错误请求保留原提示')
  } finally {
    __internals.setPersistRetryPolicy(previous)
    env.dispose()
  }
})

test('非锁错误不重试：一次失败即 503 并保留原提示', async () => {
  const settings = makeSettings({ handler: () => { throw new Error('No configurable plugin entry "dsh-settings-ui"') } })
  const env = makeHarness(settings)
  try {
    const res = await putSettings(env.routes[0], { size: 'full' })
    assert.equal(res.status, 503)
    assert.equal(res.json.ok, false)
    assert.match(res.json.error, /settings 服务不可用/)
    assert.equal(settings.calls.length, 1)
    assert.ok(env.warnings.some((w) => w.includes('仅本次运行生效')))
  } finally {
    env.dispose()
  }
})

test('isLockTimeoutError 识别 FileLockError 的 code / name / 消息', () => {
  assert.equal(__internals.isLockTimeoutError(fileLockError()), true)
  assert.equal(__internals.isLockTimeoutError(Object.assign(new Error('x'), { code: 'FILE_LOCK_TIMEOUT' })), true)
  assert.equal(__internals.isLockTimeoutError(new Error('atomic-write: timed out waiting for the writer lock at /x')), true)
  assert.equal(__internals.isLockTimeoutError(new Error('boom')), false)
  assert.equal(__internals.isLockTimeoutError(null), false)
  // 宿主若把 FileLockError 包一层 cause，也能识别
  assert.equal(__internals.isLockTimeoutError(new Error('update failed', { cause: fileLockError() })), true)
  assert.equal(__internals.isLockTimeoutError(new Error('wrap', { cause: new Error('boom') })), false)
})

test('重试等待 timer 不 unref：无其它句柄的子进程不会提前退出', () => {
  const entry = new URL('../src/index.mjs', import.meta.url).href
  const script = [
    `import plugin from ${JSON.stringify(entry)}`,
    'const startedAt = Date.now()',
    'await plugin.__internals.sleep(120)',
    "if (Date.now() - startedAt < 100) { console.error('slept too short'); process.exit(2) }",
    "console.log('SLEEP_OK')",
  ].join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  assert.match(child.stdout, /SLEEP_OK/, 'sleep 未 unref 时子进程应等满 120ms 后正常输出')
})
