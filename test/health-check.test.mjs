import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  analyzePlugins,
  apply,
  collectHealth,
  createHealthCheck,
  fiberPhaseOf,
  normalizeConfig,
  readLoaderEntries,
  renderCommandText,
  renderPromptText,
} from '../index.js'

const incompatibleBundle = {
  name: 'dsh-plugin-no-workspace',
  official: false,
  availability: 'profile',
  version: '1.5.8',
  enabled: true,
  installed: true,
  rows: [],
  error: {
    code: 'incompatible-version',
    incompatible: [{
      name: 'dsh-plugin-no-workspace',
      version: '1.5.8',
      runtimeVersion: '0.3.0-rc.4',
      requirements: { 'engines.dsh': '>=0.2.0-rc.2 <0.3.0-0 || 0.3.0-rc.1' },
    }],
  },
}

const healthyBundle = {
  name: 'dsh-global-composer-history',
  official: false,
  availability: 'profile',
  version: '1.2.0',
  enabled: true,
  installed: true,
  rows: [{ rowId: 'composer-history', moduleName: 'dsh-global-composer-history', entryId: 'include:composer-history' }],
}

const healthyEntry = {
  entryId: 'include:composer-history',
  moduleName: 'dsh-global-composer-history',
  enabled: true,
  fiberPhase: 'active',
}

const failedEntry = {
  entryId: 'include:broken-plugin',
  moduleName: 'broken-plugin',
  enabled: true,
  fiberPhase: 'failed',
  diagnostic: 'Cannot find module broken-plugin',
}

test('normalizeConfig keeps valid watch names and tolerates junk', () => {
  assert.deepEqual(normalizeConfig(undefined), {
    watch: [], showHealthy: false, checkOnStartup: true, checkOnChange: true, prompt: true,
  })
  assert.deepEqual(normalizeConfig({
    watch: [' a ', 'a', '', 7, null, 'b'],
    showHealthy: true,
    checkOnStartup: false,
    checkOnChange: 0,
    prompt: 'no',
  }), { watch: ['a', 'b'], showHealthy: true, checkOnStartup: false, checkOnChange: true, prompt: true })
})

test('analyzePlugins reports an incompatible bundle with its requirements', () => {
  const report = analyzePlugins({
    bundles: [incompatibleBundle, healthyBundle],
    entries: [healthyEntry],
    dshVersion: '0.3.0-rc.4',
  })
  assert.equal(report.issueCount, 1)
  const issue = report.issues[0]
  assert.equal(issue.kind, 'incompatible-version')
  assert.equal(issue.target, 'dsh-plugin-no-workspace')
  assert.match(issue.message, /dsh-plugin-no-workspace@1\.5\.8/)
  assert.match(issue.message, /0\.3\.0-rc\.4/)
  assert.match(issue.message, /engines\.dsh/)
  assert.equal(issue.detail.requirements['engines.dsh'], '>=0.2.0-rc.2 <0.3.0-0 || 0.3.0-rc.1')
  assert.equal(report.healthyCount, 2)
})

test('analyzePlugins reports a failed entry and keeps a healthy entry quiet', () => {
  const report = analyzePlugins({ bundles: [healthyBundle], entries: [healthyEntry, failedEntry] })
  assert.equal(report.issueCount, 1)
  assert.equal(report.issues[0].kind, 'entry-failed')
  assert.equal(report.issues[0].target, 'broken-plugin')
  assert.match(report.issues[0].message, /Cannot find module broken-plugin/)
  assert.equal(report.healthyCount, 2)
})

test('analyzePlugins classifies enabled-but-not-ready entries and ignores disabled ones', () => {
  const report = analyzePlugins({
    bundles: [],
    entries: [
      { entryId: 'a', moduleName: 'a', enabled: true, fiberPhase: null },
      { entryId: 'b', moduleName: 'b', enabled: true, fiberPhase: 'pending' },
      { entryId: 'c', moduleName: 'c', enabled: true, fiberPhase: 'unloading' },
      { entryId: 'd', moduleName: 'd', enabled: false, fiberPhase: null },
    ],
  })
  assert.deepEqual(report.issues.map((issue) => issue.kind), ['entry-not-running', 'entry-not-ready', 'entry-not-ready'])
  assert.equal(report.disabledCount, 1)
  assert.equal(report.healthyCount, 0)
})

test('watch filters to named items and unknown targets become visible', () => {
  const report = analyzePlugins({
    bundles: [incompatibleBundle, healthyBundle],
    entries: [healthyEntry],
    watch: ['dsh-global-composer-history', 'does-not-exist'],
  })
  assert.deepEqual(report.issues.map((issue) => issue.kind), ['unknown-target'])
  assert.equal(report.issues[0].target, 'does-not-exist')
  assert.equal(report.checkedCount, 2)
  assert.equal(report.healthyCount, 2)
})

test('watch can name a rowId, module name or entryId', () => {
  for (const name of ['composer-history', 'dsh-global-composer-history', 'include:composer-history']) {
    const report = analyzePlugins({ bundles: [healthyBundle], entries: [healthyEntry], watch: [name] })
    assert.equal(report.issueCount, 0, name)
    assert.ok(report.checkedCount >= 1, name)
  }
})

test('collectHealth uses pluginManager and returns a healthy report', async () => {
  const calls = []
  const ctx = {
    get(name) {
      if (name === 'pluginManager') {
        return {
          async listBundles() { calls.push('bundles'); return [healthyBundle] },
          async listPlugins() { calls.push('plugins'); return [healthyEntry] },
        }
      }
      if (name === 'profileContext') return { installAnchor: '/nonexistent/package.json', home: '/nonexistent' }
      return undefined
    },
  }
  const report = await collectHealth(ctx, {})
  assert.equal(report.status, 'healthy')
  assert.equal(report.ok, true)
  assert.equal(report.issueCount, 0)
  assert.deepEqual(calls, ['bundles', 'plugins'])
  assert.deepEqual(report.sources, ['pluginManager.listBundles', 'pluginManager.listPlugins'])
})

test('collectHealth catches a throwing pluginManager method and falls back to Loader entries', async () => {
  const loader = {
    entries() {
      return [{ id: 'include:broken', options: { name: 'broken-plugin' }, disabled: false, fiber: { state: 3, await: () => Promise.reject(new Error('boom from fiber')) } }]
    },
  }
  const ctx = {
    get(name) {
      if (name === 'pluginManager') return { async listPlugins() { throw new Error('service gone') }, listBundles: undefined }
      if (name === 'loader') return loader
      return undefined
    },
  }
  const report = await collectHealth(ctx, {})
  assert.equal(report.status, 'issues')
  assert.equal(report.issues[0].kind, 'entry-failed')
  assert.match(report.issues[0].message, /boom from fiber/)
  assert.ok(report.notes.some((line) => line.includes('service gone')))
  assert.ok(report.sources.includes('loader.entries'))
})

test('collectHealth never throws for a hostile context and says unavailable', async () => {
  const ctx = { get() { throw new Error('no services at all') } }
  const report = await collectHealth(ctx, {})
  assert.equal(report.status, 'unavailable')
  assert.equal(report.ok, false)
  assert.match(renderPromptText(report), /未能完成/)
  assert.match(renderCommandText(report), /检查未能完成/)
  assert.doesNotMatch(renderCommandText(report), /未发现失效/)
})

test('a partial source failure is degraded and never rendered as healthy', async () => {
  const ctx = {
    get(name) {
      if (name === 'pluginManager') {
        return {
          async listBundles() { return [healthyBundle] },
          async listPlugins() { throw new Error('listPlugins changed') },
        }
      }
      if (name === 'loader') return undefined
      return undefined
    },
  }
  const report = await collectHealth(ctx, {})
  assert.equal(report.status, 'degraded')
  assert.equal(report.ok, false)
  assert.match(renderPromptText(report), /部分完成/)
  assert.match(renderCommandText(report), /检查部分失败/)
  assert.doesNotMatch(renderCommandText(report), /未发现失效/)
})

test('readLoaderEntries maps numeric FiberState and gets failed diagnostics', async () => {
  assert.equal(fiberPhaseOf(0), 'pending')
  assert.equal(fiberPhaseOf(2), 'active')
  assert.equal(fiberPhaseOf(3), 'failed')
  assert.equal(fiberPhaseOf(4), null)
  assert.equal(fiberPhaseOf(99), null)

  const entries = await readLoaderEntries({
    get(name) {
      if (name !== 'loader') return undefined
      return { entries: () => [
        { id: 'x', options: { name: 'x', group: false }, disabled: false, fiber: { state: 3, await: async () => { throw new Error('fiber err') } } },
        { id: 'g', options: { name: 'g', group: true }, disabled: false, fiber: { state: 2 } },
      ] }
    },
  })
  assert.equal(entries.length, 1)
  assert.equal(entries[0].fiberPhase, 'failed')
  assert.equal(entries[0].diagnostic, 'fiber err')
})

test('renderPromptText stays silent when healthy, reports when not', () => {
  const healthy = analyzePlugins({ bundles: [healthyBundle], entries: [healthyEntry], dshVersion: '0.3.0-rc.4' })
  assert.equal(renderPromptText(healthy), '')
  assert.match(renderPromptText(healthy, { showHealthy: true }), /未发现失效/)
  const bad = analyzePlugins({ bundles: [incompatibleBundle], entries: [], dshVersion: '0.3.0-rc.4' })
  const text = renderPromptText(bad)
  assert.match(text, /^\[plugin-health-check\]/)
  assert.match(text, /dsh-plugin-no-workspace@1\.5\.8/)
  assert.match(text, /\/plugin-health/)
})

test('renderCommandText includes counts, issue kind and sources', () => {
  const report = analyzePlugins({ bundles: [incompatibleBundle], entries: [], sources: ['pluginManager.listBundles'] })
  report.status = 'issues'
  const text = renderCommandText(report)
  assert.match(text, /插件失效检查/)
  assert.match(text, /\[incompatible-version\]/)
  assert.match(text, /已检查 1 项/)
  assert.match(text, /数据来源/)
})

test('createHealthCheck listens to appReady, stores a prompt and answers /plugin-health', async () => {
  let readyListener
  let sectionDefinition
  let commandDefinition
  const tmp = await mkdtemp(path.join(tmpdir(), 'plugin-health-check-'))
  try {
    const ctx = {
      get(name) {
        if (name === 'pluginManager') {
          return {
            async listBundles() { return [incompatibleBundle] },
            async listPlugins() { return [] },
          }
        }
        if (name === 'appReady') return { onReady(fn) { readyListener = fn; return () => {} } }
        if (name === 'systemPrompt') return { section(def) { sectionDefinition = def; return () => {} } }
        if (name === 'commands') return { register(def) { commandDefinition = def; return () => {} } }
        if (name === 'profileContext') return { home: tmp, installAnchor: '/nonexistent/package.json' }
        return undefined
      },
      effect(fn) { const d = fn(); if (typeof d === 'function') return d; return () => {} },
      on() { return () => {} },
    }
    const check = createHealthCheck(ctx, {})
    check.start()
    assert.equal(check.getState().status, 'pending')
    assert.equal(typeof readyListener, 'function')
    readyListener()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(check.getState().status, 'issues')
    assert.match(check.getState().promptText, /dsh-plugin-no-workspace/)
    assert.match(sectionDefinition.text(), /dsh-plugin-no-workspace/)
    assert.equal(sectionDefinition.name, 'plugin-health-check:report')
    assert.equal(commandDefinition.name, 'plugin-health')
    const result = await commandDefinition.handler({})
    assert.equal(result.kind, 'success')
    assert.match(result.text, /插件失效检查/)
    const saved = JSON.parse(await readFile(path.join(tmp, 'plugin-data', 'plugin-health-check', 'last-report.json'), 'utf8'))
    assert.equal(saved.issueCount, 1)
    assert.equal(saved.issues[0].kind, 'incompatible-version')
    check.dispose()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('apply survives a context with no services and can be disposed', () => {
  const originalSetTimeout = globalThis.setTimeout
  const ctx = { get() { return undefined }, effect(fn) { fn(); return () => {} }, on() { return () => {} } }
  const check = apply(ctx, {})
  assert.equal(check.getState().status, 'pending')
  check.dispose()
  assert.equal(originalSetTimeout, globalThis.setTimeout)
})
