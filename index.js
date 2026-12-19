/**
 * dsh-plugin-health-inspector — Host half.
 *
 * After DSH commits a successful startup, read the live plugin inventory and
 * turn load-time failures into a readable report:
 *
 *   - a bundle refused before loading
 *     (pluginManager.listBundles() -> BundleInfo.error, e.g. incompatible-version)
 *   - an enabled entry whose root Fiber is failed or never became ready
 *     (pluginManager.listPlugins() -> PluginInfo.fiberPhase / diagnostic)
 *
 * The report is published as a system prompt section while a watched item is
 * unhealthy, through the /plugin-health command (which always triggers a fresh
 * check), and at $DSH_HOME/plugin-data/plugin-health-check/last-report.json.
 *
 * Compatibility stance: this file imports only Node built-ins. It declares no
 * hard Cordis dependency: every DSH service is read through optional ctx.get()
 * feature detection, every call is guarded, and a missing or renamed service
 * degrades to another source or a diagnostic — never to a crash. That is what
 * lets the checker keep working after a DSH update.
 */

import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

export const name = 'plugin-health-check'

export const DEFAULT_CONFIG = Object.freeze({
  /** Names to watch: bundle package name, module name, rowId or entryId. Empty = every enabled item. */
  watch: Object.freeze([]),
  /** Include a one-line "all checked items are healthy" prompt when nothing is wrong. */
  showHealthy: false,
  /** Run the first check after DSH commits a successful startup. */
  checkOnStartup: true,
  /** Re-check after the plugin manager or the profile composition changes. */
  checkOnChange: true,
  /** Put an unhealthy report into the system prompt. */
  prompt: true,
})

const MAX_MESSAGE_CHARS = 600
const MAX_PROMPT_ISSUES = 30
const FIBER_PHASES = ['pending', 'loading', 'active', 'failed', null, 'unloading']

function isRecord(value) {
  return value !== null && typeof value === 'object'
}

function errorText(error) {
  try {
    if (error instanceof Error && typeof error.message === 'string') return error.message
    return String(error)
  } catch {
    return 'unknown error'
  }
}

function shorten(text) {
  const value = typeof text === 'string' ? text : String(text)
  return value.length <= MAX_MESSAGE_CHARS ? value : `${value.slice(0, MAX_MESSAGE_CHARS - 1)}…`
}

/**
 * Read one optional Host service without letting a missing/renamed surface
 * throw out of the checker.
 * @param {unknown} ctx - Host plugin context.
 * @param {string} serviceName - Cordis service (or provided Context value) name.
 * @returns {any} the service, or undefined.
 */
function getService(ctx, serviceName) {
  try {
    return ctx !== null && ctx !== undefined && typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined
  } catch {
    return undefined
  }
}

/**
 * Normalize the row's raw config. Unknown fields and malformed values are
 * ignored rather than thrown on: a stale config from an older release must
 * not stop the checker from loading.
 * @param {unknown} input - whatever was written under the row's `config:`.
 * @returns {{watch: string[], showHealthy: boolean, checkOnStartup: boolean, checkOnChange: boolean, prompt: boolean}}
 */
export function normalizeConfig(input) {
  const raw = isRecord(input) ? input : {}
  const watch = Array.isArray(raw.watch)
    ? [...new Set(raw.watch
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item !== ''))]
    : []
  return {
    watch,
    showHealthy: raw.showHealthy === true,
    checkOnStartup: raw.checkOnStartup !== false,
    checkOnChange: raw.checkOnChange !== false,
    prompt: raw.prompt !== false,
  }
}

/**
 * Read the running DSH version from the installation manifest, never by
 * importing a DSH package. Returns null when no manifest is reachable.
 * @param {unknown} ctx - Host plugin context.
 * @returns {string | null}
 */
export function readDshVersion(ctx) {
  try {
    const profile = getService(ctx, 'profileContext')
    const anchor = isRecord(profile) && typeof profile.installAnchor === 'string' ? profile.installAnchor : undefined
    const candidates = []
    if (anchor !== undefined) candidates.push(anchor, path.join(anchor, 'package.json'))
    if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR !== '') {
      candidates.push(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
    }
    for (const candidate of candidates) {
      try {
        const manifest = JSON.parse(readFileSync(candidate, 'utf8'))
        if (isRecord(manifest) && typeof manifest.version === 'string' && manifest.version !== '') return manifest.version
      } catch {
        // try the next candidate
      }
    }
  } catch {
    // version is optional reporting context only
  }
  return null
}

/**
 * Map the numeric Cordis FiberState to the same vocabulary plugin inventory
 * uses. This is the fallback path only; listPlugins() returns strings itself.
 * @param {unknown} state - entry.fiber.state
 * @returns {string | null}
 */
export function fiberPhaseOf(state) {
  if (typeof state !== 'number' || !Number.isInteger(state) || state < 0 || state >= FIBER_PHASES.length) return null
  return FIBER_PHASES[state]
}

/**
 * Fallback entry reader for when the pluginManager service is gone or changed:
 * read the Cordis Loader directly (the Loader is the core plugin registry).
 * It cannot see a bundle that was skipped before its rows existed.
 * @param {unknown} ctx - Host plugin context.
 * @returns {Promise<Array<object> | undefined>}
 */
export async function readLoaderEntries(ctx) {
  const loader = getService(ctx, 'loader')
  if (loader === undefined || loader === null || typeof loader.entries !== 'function') return undefined
  let iterator
  try {
    iterator = loader.entries()
  } catch {
    return undefined
  }
  if (iterator === null || iterator === undefined || typeof iterator[Symbol.iterator] !== 'function') return undefined
  const entries = []
  for (const entry of iterator) {
    try {
      const options = isRecord(entry) && isRecord(entry.options) ? entry.options : {}
      if (options.group === true) continue
      const phase = fiberPhaseOf(entry?.fiber?.state)
      let diagnostic
      if (phase === 'failed' && entry.fiber && typeof entry.fiber.await === 'function') {
        try {
          await entry.fiber.await()
        } catch (error) {
          diagnostic = errorText(error)
        }
      }
      entries.push({
        entryId: typeof entry.id === 'string' ? entry.id : undefined,
        moduleName: typeof options.name === 'string' ? options.name : undefined,
        enabled: entry.disabled !== true,
        fiberPhase: phase,
        ...(diagnostic === undefined ? {} : { diagnostic }),
      })
    } catch {
      // one unreadable entry must not end the scan
    }
  }
  return entries
}

/**
 * Last-resort bundle list from the profile manifest plus the launcher's
 * startedBundles snapshot. It can only say "declared but not loaded", not why.
 * @param {unknown} ctx - Host plugin context.
 * @returns {Array<object> | undefined}
 */
function readProfileBundleFallback(ctx) {
  try {
    const profile = getService(ctx, 'profileContext')
    if (!isRecord(profile) || typeof profile.dir !== 'string') return undefined
    const manifest = JSON.parse(readFileSync(path.join(profile.dir, 'package.json'), 'utf8'))
    const names = manifest?.dsh?.profile?.bundles
    if (!Array.isArray(names)) return undefined
    const started = new Set(Array.isArray(profile.startedBundles) ? profile.startedBundles : [])
    return names.filter((item) => typeof item === 'string').map((bundleName) => started.has(bundleName)
      ? { name: bundleName, enabled: true, availability: 'profile', rows: [] }
      : {
          name: bundleName,
          enabled: true,
          availability: 'profile',
          rows: [],
          error: { code: 'not-loaded', diagnostic: '该 bundle 没有出现在启动时实际加载的 bundle 层中' },
        })
  } catch {
    return undefined
  }
}

function bundleLabel(bundle) {
  const name = typeof bundle.name === 'string' && bundle.name !== '' ? bundle.name : '(unknown bundle)'
  return typeof bundle.version === 'string' && bundle.version !== '' ? `${name}@${bundle.version}` : name
}

function issueFromBundleError(bundle, dshVersion) {
  const error = isRecord(bundle.error) ? bundle.error : {}
  const code = typeof error.code === 'string' && error.code !== '' ? error.code : 'bundle-error'
  const incompatible = Array.isArray(error.incompatible) ? error.incompatible.find(isRecord) : undefined
  if (code === 'incompatible-version' && incompatible !== undefined) {
    const runtimeVersion = typeof incompatible.runtimeVersion === 'string' ? incompatible.runtimeVersion : (dshVersion ?? '?')
    const requirements = isRecord(incompatible.requirements) ? incompatible.requirements : {}
    const requirementsText = Object.entries(requirements).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join('，')
    return {
      kind: 'incompatible-version',
      scope: 'bundle',
      target: typeof bundle.name === 'string' ? bundle.name : '',
      version: typeof bundle.version === 'string' ? bundle.version : null,
      message: shorten(`${bundleLabel(bundle)} 与当前 DSH ${runtimeVersion} 不兼容${requirementsText === '' ? '' : `（${requirementsText}）`}`),
      detail: { code, runtimeVersion, requirements: requirements },
    }
  }
  const diagnostic = typeof error.diagnostic === 'string' && error.diagnostic !== '' ? error.diagnostic : ''
  return {
    kind: 'bundle-error',
    scope: 'bundle',
    target: typeof bundle.name === 'string' ? bundle.name : '',
    version: typeof bundle.version === 'string' ? bundle.version : null,
    message: shorten(`${bundleLabel(bundle)} 无法加载（${code}）${diagnostic === '' ? '' : `：${diagnostic}`}`),
    detail: { code, ...(diagnostic === '' ? {} : { diagnostic }) },
  }
}

function issueFromEntry(entry) {
  const target = typeof entry.moduleName === 'string' && entry.moduleName !== ''
    ? entry.moduleName
    : (typeof entry.entryId === 'string' ? entry.entryId : '(unknown entry)')
  const where = typeof entry.entryId === 'string' && entry.entryId !== '' ? `（${entry.entryId}）` : ''
  const phase = typeof entry.fiberPhase === 'string' ? entry.fiberPhase : null
  const diagnostic = typeof entry.diagnostic === 'string' && entry.diagnostic !== '' ? entry.diagnostic : ''
  if (phase === 'failed') {
    return {
      kind: 'entry-failed',
      scope: 'entry',
      target,
      version: null,
      message: shorten(`${target}${where} 加载失败${diagnostic === '' ? '' : `：${diagnostic}`}`),
      detail: { entryId: entry.entryId ?? null, fiberPhase: phase, ...(diagnostic === '' ? {} : { diagnostic }) },
    }
  }
  if (phase === 'pending' || phase === 'loading' || phase === 'unloading') {
    return {
      kind: 'entry-not-ready',
      scope: 'entry',
      target,
      version: null,
      message: shorten(`${target}${where} 已启用但尚未就绪（fiberPhase: ${phase}）`),
      detail: { entryId: entry.entryId ?? null, fiberPhase: phase },
    }
  }
  return {
    kind: 'entry-not-running',
    scope: 'entry',
    target,
    version: null,
    message: shorten(`${target}${where} 已启用但没有运行中的 Fiber（fiberPhase: null）`),
    detail: { entryId: entry.entryId ?? null, fiberPhase: null },
  }
}

/**
 * Pure classifier: turn the two plugin-manager lists into a report. A watch
 * entry matches a bundle package name, a row id/module/entry id, a plugin
 * module name, or an entryId. An empty watch means "every enabled item".
 * @param {{bundles?: any[], entries?: any[], watch?: string[], dshVersion?: string | null, checkedAt?: string}} input
 * @returns {object} report
 */
export function analyzePlugins(input = {}) {
  const bundles = Array.isArray(input.bundles) ? input.bundles : []
  const entries = Array.isArray(input.entries) ? input.entries : []
  const watch = Array.isArray(input.watch) ? input.watch.filter((item) => typeof item === 'string') : []
  const watchSet = new Set(watch)
  const dshVersion = typeof input.dshVersion === 'string' ? input.dshVersion : null
  const issues = []
  const matched = new Set()
  let checkedCount = 0
  let healthyCount = 0
  let disabledCount = 0

  const markMatches = (names) => {
    if (watchSet.size === 0) return true
    let hit = false
    for (const value of names) {
      if (typeof value === 'string' && watchSet.has(value)) {
        matched.add(value)
        hit = true
      }
    }
    return hit
  }

  for (const bundle of bundles) {
    if (!isRecord(bundle)) continue
    const names = [bundle.name]
    if (Array.isArray(bundle.rows)) {
      for (const row of bundle.rows) {
        if (isRecord(row)) names.push(row.rowId, row.moduleName, row.entryId)
      }
    }
    if (!markMatches(names)) continue
    if (bundle.enabled === false) {
      disabledCount += 1
      continue
    }
    checkedCount += 1
    if (bundle.error !== undefined && bundle.error !== null) {
      issues.push(issueFromBundleError(bundle, dshVersion))
      continue
    }
    if (bundle.availability === 'missing') {
      issues.push({
        kind: 'bundle-missing',
        scope: 'bundle',
        target: typeof bundle.name === 'string' ? bundle.name : '',
        version: typeof bundle.version === 'string' ? bundle.version : null,
        message: shorten(`${bundleLabel(bundle)} 的插件包文件缺失，无法加载`),
        detail: { code: 'missing' },
      })
      continue
    }
    healthyCount += 1
  }

  for (const entry of entries) {
    if (!isRecord(entry)) continue
    if (!markMatches([entry.entryId, entry.moduleName])) continue
    if (entry.enabled !== true) {
      disabledCount += 1
      continue
    }
    checkedCount += 1
    const phase = typeof entry.fiberPhase === 'string' ? entry.fiberPhase : null
    if (phase === 'active') healthyCount += 1
    else issues.push(issueFromEntry(entry))
  }

  for (const target of watchSet) {
    if (!matched.has(target)) {
      issues.push({
        kind: 'unknown-target',
        scope: 'watch',
        target,
        version: null,
        message: shorten(`监视名单中的 “${target}” 没有匹配到任何已安装插件或插件包`),
        detail: {},
      })
    }
  }

  return {
    checkedAt: typeof input.checkedAt === 'string' ? input.checkedAt : new Date().toISOString(),
    dshVersion,
    watch,
    checkedCount,
    healthyCount,
    disabledCount,
    issueCount: issues.length,
    issues,
    sources: Array.isArray(input.sources) ? input.sources : [],
    notes: Array.isArray(input.notes) ? input.notes : [],
    status: issues.length > 0 ? 'issues' : 'healthy',
    ok: issues.length === 0,
  }
}

/**
 * Read both live inventories defensively and return a report. This function
 * is total: it never rejects for a missing service, a throwing method or a
 * malformed reply.
 * @param {unknown} ctx - Host plugin context.
 * @param {unknown} rawConfig - row config.
 */
export async function collectHealth(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const notes = []
  const sources = []
  let bundles
  let entries

  const manager = getService(ctx, 'pluginManager')
  if (manager !== undefined && manager !== null && typeof manager === 'object') {
    if (typeof manager.listBundles === 'function') {
      try {
        const value = await manager.listBundles()
        if (Array.isArray(value)) {
          bundles = value
          sources.push('pluginManager.listBundles')
        } else {
          notes.push('pluginManager.listBundles 返回了非数组结果，已忽略')
        }
      } catch (error) {
        notes.push(`pluginManager.listBundles 读取失败：${errorText(error)}`)
      }
    } else {
      notes.push('pluginManager.listBundles 不可用')
    }
    if (typeof manager.listPlugins === 'function') {
      try {
        const value = await manager.listPlugins()
        if (Array.isArray(value)) {
          entries = value
          sources.push('pluginManager.listPlugins')
        } else {
          notes.push('pluginManager.listPlugins 返回了非数组结果，已忽略')
        }
      } catch (error) {
        notes.push(`pluginManager.listPlugins 读取失败：${errorText(error)}`)
      }
    } else {
      notes.push('pluginManager.listPlugins 不可用')
    }
  } else {
    notes.push('pluginManager 服务不可用，使用 Loader 回退读取')
  }

  if (!Array.isArray(entries)) {
    const fallback = await readLoaderEntries(ctx)
    if (Array.isArray(fallback)) {
      entries = fallback
      sources.push('loader.entries')
    } else {
      notes.push('loader.entries 也不可用')
    }
  }
  if (!Array.isArray(bundles)) {
    const fallback = readProfileBundleFallback(ctx)
    if (Array.isArray(fallback)) {
      bundles = fallback
      sources.push('profile.bundles')
    }
  }

  const report = analyzePlugins({
    bundles: Array.isArray(bundles) ? bundles : [],
    entries: Array.isArray(entries) ? entries : [],
    watch: config.watch,
    dshVersion: readDshVersion(ctx),
    checkedAt: new Date().toISOString(),
    sources,
    notes,
  })
  const unavailable = !Array.isArray(entries) && !Array.isArray(bundles)
  report.status = report.issueCount > 0 ? 'issues' : unavailable ? 'unavailable' : notes.length > 0 ? 'degraded' : 'healthy'
  report.ok = report.status === 'healthy'
  return report
}

/**
 * Text inserted into the system prompt while something is wrong (or while
 * showHealthy is on). Empty text means "say nothing".
 * @param {object} report
 * @param {{showHealthy?: boolean}} [options]
 * @returns {string}
 */
export function renderPromptText(report, options = {}) {
  if (!isRecord(report) || typeof report.status !== 'string') return ''
  const issues = Array.isArray(report.issues) ? report.issues : []
  if (issues.length > 0) {
    const lines = issues.slice(0, MAX_PROMPT_ISSUES).map((issue) => `- ${issue.message}`)
    if (issues.length > MAX_PROMPT_ISSUES) lines.push(`……另有 ${issues.length - MAX_PROMPT_ISSUES} 项，运行 /plugin-health 查看完整报告。`)
    if (report.status === 'degraded' && Array.isArray(report.notes) && report.notes.length > 0) {
      lines.push(`注：部分检查数据源不可用：${shorten(report.notes.join('；'))}`)
    }
    return [
      `[plugin-health-check] DSH 启动后的插件失效检查发现 ${issues.length} 个问题：`,
      ...lines,
      '请把以上失效插件和原因告诉用户，并建议在「插件」页更新或停用相应插件。运行 /plugin-health 可随时重新检查。',
    ].join('\n')
  }
  if (report.status === 'unavailable') {
    const why = Array.isArray(report.notes) && report.notes.length > 0 ? report.notes.join('；') : '没有可用的检查数据源'
    return `[plugin-health-check] 插件失效检查未能完成：${shorten(why)}。这不代表插件都正常，请告知用户检查器当前不可用。`
  }
  if (report.status === 'degraded') {
    const why = Array.isArray(report.notes) && report.notes.length > 0 ? report.notes.join('；') : '部分检查数据源不可用'
    return `[plugin-health-check] 插件失效检查部分完成：${shorten(why)}。未发现已确认的失效项，但数据源不完整，这不代表插件都正常。`
  }
  if (options.showHealthy === true && report.status === 'healthy') {
    return `[plugin-health-check] 已检查 ${report.checkedCount ?? 0} 项，未发现失效插件。`
  }
  return ''
}

/**
 * Full text returned by the /plugin-health command.
 * @param {object} report
 * @returns {string}
 */
export function renderCommandText(report) {
  const lines = ['插件失效检查']
  if (isRecord(report)) {
    lines.push(`时间：${report.checkedAt ?? '—'}`)
    if (report.dshVersion) lines.push(`DSH：${report.dshVersion}`)
    const summary = report.issueCount > 0
      ? `发现 ${report.issueCount} 个失效`
      : report.status === 'healthy'
        ? '未发现失效'
        : report.status === 'degraded'
          ? '检查部分失败，结果不完整（不能判定为正常）'
          : report.status === 'unavailable'
            ? '检查未能完成（没有可用的检查数据源）'
            : '尚未完成检查'
    lines.push(`结果：${summary}（已检查 ${report.checkedCount ?? 0} 项，正常 ${report.healthyCount ?? 0}，已停用 ${report.disabledCount ?? 0}）`)
    if (Array.isArray(report.issues) && report.issues.length > 0) {
      lines.push('')
      report.issues.forEach((issue, index) => lines.push(`${index + 1}. [${issue.kind}] ${issue.message}`))
    }
    if (Array.isArray(report.notes) && report.notes.length > 0) {
      lines.push('', `诊断：${report.notes.join('；')}`)
    }
    if (Array.isArray(report.sources) && report.sources.length > 0) {
      lines.push(`数据来源：${report.sources.join('、')}`)
    }
    if (report.reportFile) lines.push(`报告文件：${report.reportFile}`)
  } else {
    lines.push('未取得检查结果')
  }
  return lines.join('\n')
}

/**
 * $DSH_HOME/plugin-data/plugin-health-check
 * @param {unknown} ctx
 * @returns {string}
 */
export function pluginDataDir(ctx) {
  const profile = getService(ctx, 'profileContext')
  const homeFromProfile = isRecord(profile) && typeof profile.home === 'string' && profile.home !== '' ? profile.home : undefined
  const envHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME.trim() : undefined
  const home = homeFromProfile ?? envHome ?? path.join(homedir(), '.dsh')
  return path.join(home, 'plugin-data', 'plugin-health-check')
}

/**
 * Persist the last report so a user or another tool can read it after the
 * process exits. Failure to write is silent (the prompt/command still work).
 * @param {unknown} ctx
 * @param {object} report
 * @returns {Promise<string | null>} the file path, or null.
 */
export async function writeLastReport(ctx, report) {
  try {
    const dir = pluginDataDir(ctx)
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, 'last-report.json')
    await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    return file
  } catch {
    return null
  }
}

function emptyState(config) {
  return {
    status: 'pending',
    ok: false,
    checkedAt: null,
    dshVersion: null,
    watch: [...config.watch],
    checkedCount: 0,
    healthyCount: 0,
    disabledCount: 0,
    issueCount: 0,
    issues: [],
    sources: [],
    notes: [],
    promptText: '',
  }
}

/**
 * Create the state machine used by apply(). Exported for tests and for a
 * future caller that wants to drive checks directly.
 * @param {unknown} ctx - Host plugin context.
 * @param {unknown} rawConfig - row config.
 */
export function createHealthCheck(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  let state = emptyState(config)
  let timer
  let disposed = false
  let started = false
  let sequence = 0

  const refresh = async (trigger = 'manual') => {
    const ticket = ++sequence
    let report
    try {
      report = await collectHealth(ctx, config)
    } catch (error) {
      report = {
        status: 'unavailable',
        ok: false,
        checkedAt: new Date().toISOString(),
        dshVersion: null,
        watch: [...config.watch],
        checkedCount: 0,
        healthyCount: 0,
        disabledCount: 0,
        issueCount: 0,
        issues: [],
        sources: [],
        notes: [`检查器异常：${errorText(error)}`],
      }
    }
    if (disposed || ticket !== sequence) return state
    report.trigger = trigger
    const file = await writeLastReport(ctx, report)
    if (file !== null) report.reportFile = file
    state = { ...report, promptText: config.prompt ? renderPromptText(report, { showHealthy: config.showHealthy }) : '' }
    return state
  }

  const schedule = (delay = 250, trigger = 'scheduled') => {
    if (disposed) return
    if (timer !== undefined) clearTimeout(timer)
    const wait = typeof delay === 'number' && Number.isFinite(delay) && delay >= 0 ? delay : 250
    timer = setTimeout(() => {
      timer = undefined
      void refresh(trigger)
    }, wait)
    if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
  }

  const start = () => {
    if (started || disposed) return
    started = true

    const systemPrompt = getService(ctx, 'systemPrompt')
    if (systemPrompt !== undefined && systemPrompt !== null && typeof systemPrompt.section === 'function') {
      try {
        const install = () => systemPrompt.section({
          name: 'plugin-health-check:report',
          order: 900,
          text: () => state.promptText ?? '',
        })
        if (typeof ctx.effect === 'function') ctx.effect(install)
        else install()
      } catch {
        // Prompt delivery is optional; the command still works.
      }
    }

    const commands = getService(ctx, 'commands')
    if (commands !== undefined && commands !== null && typeof commands.register === 'function') {
      try {
        const install = () => commands.register({
          name: 'plugin-health',
          description: '重新检查已启用插件是否失效，并列出原因',
          handler: async () => ({ kind: 'success', text: renderCommandText(await refresh('command')) }),
        })
        if (typeof ctx.effect === 'function') ctx.effect(install)
        else install()
      } catch {
        // Command registration is optional.
      }
    }

    if (config.checkOnStartup) {
      const appReady = getService(ctx, 'appReady')
      let subscribed = false
      if (appReady !== undefined && appReady !== null && typeof appReady.onReady === 'function') {
        try {
          const disposeReady = appReady.onReady(() => schedule(0, 'startup'))
          subscribed = true
          if (typeof ctx.effect === 'function' && typeof disposeReady === 'function') ctx.effect(() => disposeReady)
        } catch {
          subscribed = false
        }
      }
      if (!subscribed) schedule(1000, 'startup')
    }

    if (config.checkOnChange && typeof ctx.on === 'function') {
      for (const eventName of ['plugin-manager/changed', 'app-boot/config-reload']) {
        try {
          ctx.on(eventName, () => schedule(250, eventName))
        } catch {
          // An absent event name must not stop the plugin.
        }
      }
    }
  }

  const dispose = () => {
    disposed = true
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  return { getState: () => state, refresh, schedule, start, dispose, config }
}

/**
 * Cordis Host plugin entry.
 * @param {any} ctx - Host plugin context (Cordis).
 * @param {unknown} rawConfig - row config from cordis.patch.yml.
 */
export function apply(ctx, rawConfig = {}) {
  const check = createHealthCheck(ctx, rawConfig)
  check.start()
  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => () => check.dispose())
  } catch {
    // disposal hook is best-effort; the timer is unref'd anyway
  }
  return check
}
