/**
 * dsh-plugin-settings-ui — host half.
 *
 * Persists the tweak settings (settings namespace `dsh-settings-ui`) and serves
 * them to the browser half over a tiny webServer route (GET status / PUT
 * settings). The actual CSS injection lives entirely in the client half — the
 * host never touches the frontend.
 *
 * dsh 0.1.7 settings 模型（对齐 dsh-webdav-server / dsh-git-server 的适配）：
 * settings 服务不再支持 ctx.settings.register，改为发现模块顶层导出的
 * Config schema（字段标 .volatile() 才可被设置 UI 投影与在线写回），值持久化
 * 在 profile patch 里（重启不丢）。写入走 ctx.settings.update(ns, patch)，
 * 变更经 'settings/document-updated' 事件回流。settings 服务缺席时退回
 * 进程内兜底（本次运行有效，重启还原）。
 *
 * ESM + 动态 import（issue #2）：schemastery 是 ESM 包（type:module），其 CJS
 * 入口第一行又 require ESM-only 的 @deepseek-ai/cosmokit——CJS 插件顶层同步
 * require schemastery 撞上宿主冷启动并发 import() 的 in-flight ESM 图时，Node
 * 抛 ERR_REQUIRE_ESM_RACE_CONDITION → Config undefined。宿主 registry.plugin
 * 在注册时就把 Config 快照进 fiber runtime（事后异步回填实测无效），所以
 * Config 必须在模块求值完成时同步就绪。插件转 ESM 后走 import()：与宿主共享
 * 同一份 in-flight 模块记录（在飞就等、不重入），从根上消除竞态；依赖在
 * package.json 显式声明，不再靠别的包 hoist 顺带。schemastery 加载失败时
 * Config 仍归一成 undefined（宿主 schema() 只排除 undefined），插件退回
 * 进程内兜底继续运行——静态 import 会让整个插件（含悬浮球 UI）加载失败，
 * 与本插件的降级哲学相悖。
 */

import { join } from 'node:path'
import { homedir } from 'node:os'
import { readFileSync } from 'node:fs'

const NS = 'dsh-settings-ui'

const DEFAULTS = {
  size: 'default',        // default | large | xlarge | full | custom
  customWidth: 1280,
  customHeight: 960,
  opacity: 100,           // 30..100
  bgMode: 'default',      // default | color
  bgColorLight: '#eef1f5',  // 亮色主题下的纯色背景
  bgColorDark: '#1e2a38',   // 暗色主题下的纯色背景
}

// settings 服务要求 schemastery schema。必须在模块顶层同步构建并导出 Config：
// loader 通过 entry.fiber.runtime.Config 自动发现 schema，apply 里再建就晚了。
// 依赖 @deepseek-ai/schemastery 已在 package.json 声明（npm/pnpm 安装本插件时
// 落进插件自己的 node_modules，不再依赖宿主副本探测）。
let Schema = null
try {
  Schema = (await import('@deepseek-ai/schemastery')).default
} catch (e) {
  console.error(`dsh-settings-ui: schemastery 加载失败，设置退回进程内兜底（本次运行生效）: ${e && e.message || e}`)
}

/** volatile 字段：0.1.7 settings 服务只投影/写回这些字段。 */
function settingsSchema(S) {
  if (!S || typeof S.object !== 'function') return null
  return S.object({
    size: S.union(['default', 'large', 'xlarge', 'full', 'custom']).default(DEFAULTS.size).volatile(),
    customWidth: S.number().min(480).default(DEFAULTS.customWidth).volatile(),
    customHeight: S.number().min(360).default(DEFAULTS.customHeight).volatile(),
    opacity: S.number().min(30).max(100).default(DEFAULTS.opacity).volatile(),
    bgMode: S.union(['default', 'color']).default(DEFAULTS.bgMode).volatile(),
    bgColorLight: S.string().default(DEFAULTS.bgColorLight).volatile(),
    bgColorDark: S.string().default(DEFAULTS.bgColorDark).volatile(),
  })
}
// settingsSchema 在 schemastery 不可用时返回 null；导出必须归一成 undefined——
// 宿主 schema() 只排除 undefined，"toJSON" in null 会炸 settings.describe()（同 dsh-continue#4）
const Config = settingsSchema(Schema) ?? undefined

/** 老版本残留的 bgMode='image' 统一回落到主题默认（图片背景已下线）。 */
function normalizeBgMode(mode) {
  return mode === 'color' ? 'color' : 'default'
}

/** settings 写回前的回退校验（对齐 dsh-webdav-server 的 sanitizePatch）。 */
function sanitizeSettingsPatch(patch) {
  if (patch === null || typeof patch !== 'object') return {}
  const out = {}
  if (typeof patch.size === 'string' && ['default', 'large', 'xlarge', 'full', 'custom'].includes(patch.size)) out.size = patch.size
  const num = (key, min) => {
    const v = patch[key]
    if (typeof v === 'number' && Number.isFinite(v) && v >= min) out[key] = v
  }
  num('customWidth', 480)
  num('customHeight', 360)
  if (typeof patch.opacity === 'number' && Number.isFinite(patch.opacity)) {
    out.opacity = Math.min(100, Math.max(30, Math.round(patch.opacity)))
  }
  if (typeof patch.bgMode === 'string' && ['default', 'color', 'image'].includes(patch.bgMode)) out.bgMode = normalizeBgMode(patch.bgMode)
  if (typeof patch.bgColorLight === 'string') out.bgColorLight = patch.bgColorLight
  if (typeof patch.bgColorDark === 'string') out.bgColorDark = patch.bgColorDark
  return out
}

/** 所有已知字段都还是默认值（迁移旧值只在这种“全新”状态下进行）。 */
function isPristine(values) {
  const v = values || {}
  return Object.keys(DEFAULTS).every((key) => v[key] === undefined || v[key] === DEFAULTS[key])
}

/**
 * 从 dsh 0.1.7 迁移残留的 settings.yaml.imported 里读出 settings-ui 节。
 * 只需支持平铺的 key: value（字符串/数字/布尔），解析失败返回 null。
 */
function parseLegacySettingsYaml(text) {
  try {
    const lines = String(text || '').split(/\r?\n/)
    const start = lines.findIndex((line) => /^settings-ui:/.test(line))
    if (start === -1) return null
    const out = {}
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i]
      if (!line.trim()) continue
      if (!/^\s/.test(line)) break // 下一节开始
      const m = line.match(/^\s+([A-Za-z0-9_]+):\s*(.*)$/)
      if (!m) continue
      let raw = m[2].trim()
      if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) raw = raw.slice(1, -1)
      else if (raw === 'true') raw = true
      else if (raw === 'false') raw = false
      else if (/^-?\d+(\.\d+)?$/.test(raw)) raw = Number(raw)
      out[m[1]] = raw
    }
    return out
  } catch {
    return null
  }
}


// 0.1.7 宿主 resolveConfig 会把 apply-config 里的 volatile 字段物化成 {}（实测）：
// {} 会盖掉 DEFAULTS，导致 describe 就绪前/降级路径下拿到毒化值。这里只保留
// 类型与默认值一致的标量/数组；真实持久化值走 describe 投影（liveSettings）。
function saneConfigValues(config, defaults) {
  const out = {}
  for (const key of Object.keys(defaults)) {
    const v = (config || {})[key]
    if (v === undefined || v === null) continue
    if (Array.isArray(defaults[key])) { if (Array.isArray(v)) out[key] = v; continue }
    if (typeof v === typeof defaults[key]) out[key] = v
  }
  return out
}

// ── DSH 0.3 宿主鉴权契约（issue #3）──────────────────────────────────────
// 0.3.x 已移除 connection.requestRejection：webServer 按路由 auth:'required'
// 在进入 handler 前完成 Host/Origin + 凭据准入，并把准入的 Peer 作为末尾参数
// 传入。旧宿主（<= 0.2.2）只传 (req, res)，继续用 requestRejection 兜底。
// 进入插件 handler 后的鉴权拒绝都返回非空 JSON；访问/调用抛错一律 fail-closed
// 403。注意：0.3.x 宿主在进入 handler 前的准入拒绝（无 cookie / 错 Origin /
// 已中止 peer）由宿主直接返回纯文本 401/403，插件 sendAuthError 不覆盖这些响应。

function normalizeAuthStatus(status) {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 403
}

function authErrorMessage(status) {
  if (status === 401) return 'unauthorized: connection trust check rejected the request'
  if (status === 503) return 'authentication unavailable: connection trust check failed'
  return 'forbidden: connection trust check rejected the request'
}

function sendAuthError(res, status, error) {
  const safe = normalizeAuthStatus(status)
  const message = typeof error === 'string' && error !== '' ? error : authErrorMessage(safe)
  try {
    res.writeHead(safe, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error: message }))
  } catch { /* 客户端早断：响应写不回去就算了 */ }
}

function resolvePermissionRejection(ctx, req, hasPeerArg, peer, logger) {
  if (hasPeerArg) {
    if (peer === null || typeof peer !== 'object') {
      return { status: 403, error: 'forbidden: authenticated peer required' }
    }
    const principal = peer.principal
    if (principal === null || typeof principal !== 'object' || principal.kind !== 'owner') {
      return { status: 403, error: 'forbidden: owner access required' }
    }
    if (peer.signal !== undefined && peer.signal !== null && peer.signal.aborted === true) {
      return { status: 401, error: 'unauthorized: peer is no longer active' }
    }
    return undefined
  }
  let connection
  try {
    connection = ctx.connection
  } catch (error) {
    try { logger.warn(`connection 服务访问失败，按未认证拒绝: ${error && error.message || error}`) } catch {}
    return { status: 403, error: 'forbidden: connection trust check failed' }
  }
  if (connection === undefined || connection === null) return undefined
  if (typeof connection.requestRejection !== 'function') {
    // 只有 admit() 的过渡宿主本应经 webServer 传入 peer；没有 peer 就 fail-closed。
    // 两者都没有的更早宿主没有鉴权栅栏，保持放行。
    if (typeof connection.admit === 'function') {
      return { status: 403, error: 'forbidden: authenticated peer required' }
    }
    return undefined
  }
  let rejection
  try {
    rejection = connection.requestRejection(req)
  } catch (error) {
    try { logger.warn(`connection trust check 抛错: ${error && error.message || error}`) } catch {}
    return { status: 403, error: 'forbidden: connection trust check failed' }
  }
  if (rejection === undefined || rejection === null) return undefined
  const status = normalizeAuthStatus(rejection)
  return { status, error: authErrorMessage(status) }
}

function legacySettingsPath() {
  const home = process.env.DSH_HOME ? join(process.env.DSH_HOME) : homedir() + '/.dsh'
  return join(home, 'settings.yaml.imported')
}

// ── 保存路径的写锁超时重试（批次 7）──────────────────────────────────────
// 宿主 @deepseek-ai/dsh-atomic-write 的 withFileLock 默认等锁 2s，超时抛
// FileLockError(FILE_LOCK_TIMEOUT)。并发写 profile（宿主/其它插件/用户点保存
// 撞车）时立即回 503 太脆；这里做有界短重试 + 指数退避：最多 2 次重试，且总
// 重试窗口受 budgetMs 约束（重试判定计入上次尝试耗时，预算不足即停，避免请求
// 长时间阻塞）。快速失败时可用满 2 次重试（3 次尝试）；真实宿主一次锁超时
// 约 2.0–2.3s，5500ms 预算保证还能再试一次（2 次尝试、约 4.8s 封顶）。
const DEFAULT_PERSIST_RETRY = Object.freeze({ maxRetries: 2, baseDelayMs: 250, budgetMs: 5500 })
let persistRetryPolicy = { ...DEFAULT_PERSIST_RETRY }

function setPersistRetryPolicy(patch) {
  const previous = { ...persistRetryPolicy }
  const next = { ...DEFAULT_PERSIST_RETRY }
  if (patch && typeof patch === 'object') {
    if (Number.isFinite(patch.maxRetries)) next.maxRetries = Math.max(0, Math.floor(patch.maxRetries))
    if (Number.isFinite(patch.baseDelayMs)) next.baseDelayMs = Math.max(0, Math.floor(patch.baseDelayMs))
    if (Number.isFinite(patch.budgetMs)) next.budgetMs = Math.max(0, Math.floor(patch.budgetMs))
  }
  persistRetryPolicy = next
  return previous
}

function isLockTimeoutError(error) {
  let current = error
  for (let depth = 0; current !== null && current !== undefined && depth < 5; depth += 1) {
    if (current.code === 'FILE_LOCK_TIMEOUT' || current.name === 'FileLockError') return true
    if (/timed out waiting for the writer lock/i.test(String(current.message || ''))) return true
    current = current.cause
  }
  return false
}

// 不 unref：请求重试期间的等待属于活跃工作；unref 会让没有其它句柄的进程
// （如 node:test 子进程或优雅退出阶段）提前结束事件循环，等待中的 Promise 永不 resolve。
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 测试缝隙：预注入 legacy yaml 文本，单测不依赖本机宿主残留文件。
// undefined = 未注入（读真实文件）；null = 明确无文件；字符串 = 注入内容。
let __legacyYamlOverride
function __seedLegacyYaml(text) { __legacyYamlOverride = text === undefined ? undefined : text === null ? null : String(text) }
function readLegacyYaml() {
  if (__legacyYamlOverride !== undefined) return __legacyYamlOverride
  try { return readFileSync(legacySettingsPath(), 'utf8') } catch { return null }
}

export default {
  name: NS,
  inject: ['settings', 'webServer', 'connection'],
  Config,
  __internals: {
    DEFAULTS, NS, settingsSchema, sanitizeSettingsPatch, normalizeBgMode, isPristine,
    parseLegacySettingsYaml, legacySettingsPath, __seedLegacyYaml,
    isLockTimeoutError, setPersistRetryPolicy, DEFAULT_PERSIST_RETRY, sleep,
  },

  apply(ctx, config = {}) {
    // 宿主可能过滤插件 logger 输出；console.error 走 stderr 保底可见（launchd 下进 err.log，同 dsh-webdav-server）
    const hostLogger = ctx.logger && typeof ctx.logger.warn === 'function' ? ctx.logger : null
    const logger = {
      info(m) { try { hostLogger && hostLogger.info && hostLogger.info(m) } catch {} console.error(`dsh-settings-ui: ${m}`) },
      warn(m) { try { hostLogger && hostLogger.warn && hostLogger.warn(m) } catch {} console.error(`dsh-settings-ui: ${m}`) },
    }

    const base = { ...DEFAULTS, ...saneConfigValues(config, DEFAULTS) }
    let liveSettings = {} // settings 文档里的实时 volatile 值（事件驱动刷新）
    let memoryPatch = {} // settings 写回缺席/失败时的进程内兜底

    // 0.1.7：读取本命名空间在 settings 文档里的投影（describe 的 volatile 字段）。
    // user 字段是 profile override——为空表示这个 profile 从未写回过。
    function readDescriptor() {
      try {
        if (!ctx.settings || typeof ctx.settings.describe !== 'function') return null
        return ctx.settings.describe().find((x) => x.ns === NS) || null
      } catch {
        return null
      }
    }
    function readLiveSettings() {
      const d = readDescriptor()
      return d && d.value && typeof d.value === 'object' ? d.value : {}
    }

    const effective = () => {
      const v = { ...base, ...liveSettings, ...memoryPatch }
      // 老版本残留的 image 模式回落到主题默认（图片背景已下线）
      v.bgMode = normalizeBgMode(v.bgMode)
      return v
    }

    /**
     * 持久化写回（0.1.7 settings.update）；写锁超时有界重试，最终失败退回进程内兜底并告警。
     * 返回本次结果对象：并发 PUT 各自读自己的结果，不共享可被覆盖的闭包状态。
     */
    async function persist(patch) {
      memoryPatch = { ...memoryPatch, ...patch }
      if (!ctx.settings || typeof ctx.settings.update !== 'function') {
        return { persisted: false, lockTimeout: false, attempts: 0, elapsedMs: 0, stoppedByBudget: false }
      }
      const { maxRetries, baseDelayMs, budgetMs } = persistRetryPolicy
      const startedAt = Date.now()
      let lastAttemptMs = 0
      for (let attempt = 0; ; attempt += 1) {
        const attemptStartedAt = Date.now()
        try {
          await ctx.settings.update(NS, patch)
          return {
            persisted: true, lockTimeout: false, attempts: attempt + 1,
            elapsedMs: Date.now() - startedAt, stoppedByBudget: false,
          }
        } catch (e) {
          lastAttemptMs = Date.now() - attemptStartedAt
          const lockTimeout = isLockTimeoutError(e)
          let stoppedByBudget = false
          if (lockTimeout && attempt < maxRetries) {
            const wait = baseDelayMs * (2 ** attempt)
            const elapsed = Date.now() - startedAt
            // 预算判定把上一次尝试的实际耗时也估算进去：下一次尝试很可能同样
            // 撞满宿主 2s 锁超时，只算 sleep 会突破 budgetMs。
            if (elapsed + wait + lastAttemptMs <= budgetMs) {
              logger.warn(`settings 写入锁被占用（${e && e.message}），${wait}ms 后重试（第 ${attempt + 1}/${maxRetries} 次）`)
              await sleep(wait)
              continue
            }
            stoppedByBudget = true
          }
          logger.warn(`settings update 失败（仅本次运行生效）: ${e && e.message}`)
          const elapsedMs = Date.now() - startedAt
          if (lockTimeout) {
            logger.warn(
              stoppedByBudget
                ? `settings 写入锁重试停止：预算不足（${elapsedMs}ms / 上限 ${budgetMs}ms），共 ${attempt + 1} 次尝试`
                : `settings 写入锁重试耗尽：共 ${attempt + 1} 次尝试，耗时 ${elapsedMs}ms`,
            )
          }
          return {
            persisted: false, lockTimeout, attempts: attempt + 1,
            elapsedMs, stoppedByBudget,
          }
        }
      }
    }

    /**
     * 一次性迁移：dsh 0.1.7 把全局 settings.yaml 改名为 settings.yaml.imported，
     * settings-ui 节因插件当时尚未导出 Config 而没能迁进 profile。仅在“本
     * profile 从未写回过”（settings 文档 user 段为空）且当前值仍是全新默认时
     * 把旧值搬回 settings 文档；此后值落在 profile patch 里，本函数自然短路。
     * 之后用户“恢复默认”会留下显式的默认 override，同样不会触发迁移复活。
     *
     * apply 时 settings 条目可能尚未注册（loader 未就绪），update 会暂时失败，
     * 因此失败后间隔重试几次；成功或判定无需迁移即停止。
     */
    let migrationSettled = false
    async function migrateLegacyValues(attempt = 0) {
      if (migrationSettled) return
      try {
        const descriptor = readDescriptor()
        if (descriptor && descriptor.user && typeof descriptor.user === 'object' && Object.keys(descriptor.user).length > 0) {
          migrationSettled = true // 本 profile 已有自己的设置，绝不覆盖
          return
        }
        if (!isPristine({ ...base, ...liveSettings })) { migrationSettled = true; return }
        const section = parseLegacySettingsYaml(readLegacyYaml())
        if (!section) { migrationSettled = true; return }
        const values = sanitizeSettingsPatch(section)
        if (Object.keys(values).length === 0 || Object.keys(values).every((key) => values[key] === DEFAULTS[key])) {
          migrationSettled = true
          return
        }
        if ((await persist(values)).persisted) {
          migrationSettled = true
          liveSettings = readLiveSettings()
          logger.info('已从 settings.yaml.imported 迁移旧设置到 profile')
          return
        }
      } catch { /* 迁移失败不影响主流程 */ }
      if (attempt < 15) setTimeout(() => { migrateLegacyValues(attempt + 1) }, 2000).unref?.()
      else logger.warn('settings.yaml.imported 旧设置迁移未完成（settings 服务持续不可用）')
    }

    const sendJson = (res, status, payload) => {
      try {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(payload))
      } catch { /* 客户端早断（如超大 body destroy 后）：响应写不回去就算了 */ }
    }
    const readJsonBody = (req) => new Promise((fulfil, reject) => {
      let size = 0
      const chunks = []
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > 64 * 1024) { reject(new Error('request body too large')); req.destroy(); return }
        chunks.push(chunk)
      })
      req.on('end', () => {
        const bufs = chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c)))
        try { fulfil(bufs.length === 0 ? {} : JSON.parse(Buffer.concat(bufs).toString('utf8'))) }
        catch (error) { reject(new Error(`invalid JSON body: ${error && error.message}`)) }
      })
      req.on('error', reject)
    })

    liveSettings = readLiveSettings()
    migrateLegacyValues()

    // 设置文档变更（含 dsh 自动生成的设置页与本插件的写回）刷新实时值
    try {
      if (ctx.on && typeof ctx.on === 'function') {
        ctx.effect(() => {
          const off = ctx.on('settings/document-updated', (ns) => {
            if (ns !== NS) return
            liveSettings = readLiveSettings()
          })
          return () => { try { off() } catch {} }
        }, 'dsh-settings-ui: settings watch')
      }
    } catch { /* 事件订阅不可用：写回后靠 memoryPatch 维持本次运行 */ }

    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: '/dsh-settings-ui/api',
      // 新宿主（0.3.x）由 webServer 按 auth:'required' 完成准入并传入 owner
      // peer；旧宿主只传 (req, res)，由 resolvePermissionRejection 回退到
      // connection.requestRejection。新宿主路径绝不触碰 connection API。
      auth: 'required',
      handler: async (req, res, ...hostArgs) => {
        const authError = resolvePermissionRejection(
          ctx,
          req,
          hostArgs.length > 0,
          hostArgs[hostArgs.length - 1],
          logger,
        )
        if (authError !== undefined) {
          sendAuthError(res, authError.status, authError.error)
          return
        }
        try {
          const url = new URL(req.url || '/', 'http://dsh.local')
          const apiPath = url.pathname.replace(/\/+$/, '')
          if (req.method === 'GET' && apiPath.endsWith('/dsh-settings-ui/api/status')) {
            sendJson(res, 200, { settings: effective() })
            return
          }
          if (req.method === 'PUT' && apiPath.endsWith('/dsh-settings-ui/api/settings')) {
            const body = await readJsonBody(req)
            if (body === null || typeof body !== 'object') { sendJson(res, 400, { error: 'body must be an object' }); return }
            const patch = sanitizeSettingsPatch(body)
            // 持久化失败回非 200 + ok:false（issue #2）：客户端据此不闪“已保存”，
            // 否则用户无法察觉 profile 落盘失败（设置重启即还原）。
            const result = await persist(patch)
            if (!result.persisted) {
              const error = result.lockTimeout
                ? '保存冲突：profile 写入锁被占用，重试后仍超时（本次修改仅本次运行生效，请稍后重试）'
                : 'settings 服务不可用：设置仅本次运行生效，重启即还原'
              sendJson(res, 503, { ok: false, error, settings: effective() })
              return
            }
            sendJson(res, 200, { ok: true, settings: effective() })
            return
          }
          sendJson(res, 404, { error: 'not found' })
        } catch (error) { sendJson(res, 400, { error: String(error && error.message || error) }) }
      },
    }), 'dsh-settings-ui: client api route')
  },
}
