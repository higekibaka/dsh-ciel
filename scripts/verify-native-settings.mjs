#!/usr/bin/env node
// Real DSH primitives + real advisor-only Ciel client, in JSDOM.
// The panel renders the way the plugin detail page mounts it ({ view: 'page' });
// the host shell itself is no longer part of the contract. Only settings/RPC
// data are fixtures; CSS Modules are compiled from the real stylesheets.
// Run from DSH checkout:
// DSH_CHECKOUT=$PWD TSX_TSCONFIG_PATH=$PWD/tsconfig.base.client.json node --import tsx/esm /path/to/dsh-ciel/scripts/verify-native-settings.mjs
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { loadClientFactory } from '../plugin/test/advisor-ui.harness.js'
const checkout = process.env.DSH_CHECKOUT
if (!checkout) throw new Error('DSH_CHECKOUT is required')
const rootRequire = createRequire(join(checkout, 'package.json'))
const webRequire = createRequire(join(checkout, 'apps/web/package.json'))
const { JSDOM } = rootRequire('jsdom')
const { transform } = rootRequire('lightningcss')
const dom = new JSDOM('<!doctype html><html><head></head><body><main id="settings-fixture"></main></body></html>', { pretendToBeVisual: true })
const doc = dom.window.document
const saved = new Map()
for (const key of ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'DocumentFragment', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'DOMParser', 'Text', 'Event', 'KeyboardEvent', 'InputEvent', 'NodeFilter', 'IS_REACT_ACT_ENVIRONMENT']) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  const value = key === 'IS_REACT_ACT_ENVIRONMENT' ? true : ['getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'].includes(key) ? dom.window[key].bind(dom.window) : dom.window[key]
  Object.defineProperty(globalThis, key, { value, writable: true, configurable: true })
}
const styles = registerHooks({ load(url, context, nextLoad) {
  if (!url.endsWith('.css')) return nextLoad(url, context)
  const result = transform({ filename: fileURLToPath(url), code: readFileSync(new URL(url)), cssModules: url.endsWith('.module.css') })
  const map = Object.fromEntries(Object.entries(result.exports || {}).map(([name, value]) => [name, value.name]))
  return { format: 'module', shortCircuit: true, source: `const style=document.createElement('style');style.textContent=${JSON.stringify(result.code.toString())};document.head.appendChild(style);export default ${JSON.stringify(map)};` }
} })
const originalFetch = globalThis.fetch, originalError = console.error
let network = 0, modelCalls = 0
const warnings = []
const cleanups = [], roots = []
let React, act
try {
  globalThis.fetch = async () => { network++; throw new Error('Network forbidden') }
  console.error = (...args) => { warnings.push(args.map(String).join(' ')); originalError(...args) }
  React = webRequire('react')
  const ReactDOM = webRequire('react-dom')
  const { createRoot } = webRequire('react-dom/client')
  act = React.act || webRequire('react-dom/test-utils').act
  const h = React.createElement
  const load = relative => import(pathToFileURL(join(checkout, relative)).href)
  const [{ Switch }, { Tag }] = await Promise.all([
    load('packages/client/ui-primitives/src/Switch.tsx'),
    load('packages/client/ui-primitives/src/Tag.tsx'),
  ])
  const plugin = loadClientFactory(doc).factory(React, { 'react-dom': ReactDOM, '@deepseek-ai/dsh-client-ui-primitives': { Switch, Tag } })
  let value = { ...plugin.__test.defaults }, user = {}, revision = 0
  const scopeListeners = new Set(), writes = [], registrations = []
  const remote = { $mount: async () => {}, $on: () => () => {} }
  const rpc = {
    readAdvice: async () => ({ ok: false, error: 'fixture missing' }),
    callModelUsage: async () => ({ modelUsage: null }),
    decisionCredentialStatus: async () => ({
      ok: true,
      status: {
        officialEndpoint: value.decisionEndpoint === plugin.__test.defaults.decisionEndpoint,
        endpointValid: true,
        modelValid: true,
        keyFormatValid: true,
        configured: Boolean(value.decisionApiKey),
        source: value.decisionApiKey ? 'settings' : 'none',
      },
    }),
    listSessionAdvice: async () => ({ ok: true, items: [] }),
  }
  const ctx = {
    configForms: { describe: () => ({ getSnapshot: () => ({ view: { namespaces: [{ ns: 'advisor', secrets: [{ path: ['decisionApiKey'], set: Boolean(value.decisionApiKey) }] }] } }) }), get(entryId) { assert.equal(entryId, 'advisor'); return {
      getSnapshot: () => ({ status: 'ready', mode: 'host', writable: true, value: Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'decisionApiKey')), user: Object.fromEntries(Object.entries(user).filter(([key]) => key !== 'decisionApiKey')), revision }),
      subscribe(fn) { scopeListeners.add(fn); return () => scopeListeners.delete(fn) },
      async mutate(ops, expected) {
        assert.equal(expected, revision)
        writes.push(ops)
        value = { ...value }; user = { ...user }
        for (const op of ops) {
          const key = op.path[0]
          if (op.op === 'set') { value[key] = op.value; user[key] = op.value }
          else { value[key] = plugin.__test.defaults[key]; delete user[key] }
        }
        revision++
        for (const fn of scopeListeners) fn()
      },
    } } },
    get(name) {
      if (name === 'remote') return remote
      if (name === 'remote.cielAdvisor') return rpc
      if (name === 'remote.session') return { modelCatalog: async () => ({ ok: true, value: { groups: [] } }) }
    },
    on() { return () => {} },
    effect(fn) { const off = fn(); if (typeof off === 'function') cleanups.push(off); return off },
    slots: {
      inject(_name, fn) { const off = fn(); if (typeof off === 'function') cleanups.push(off); return off },
      register(def, component) { const record = { def, component }; registrations.push(record); return () => { const index = registrations.indexOf(record); if (index >= 0) registrations.splice(index, 1) } },
    },
  }
  await act(async () => { plugin.apply(ctx) })
  // 迁移后宿主在插件详情页以 { view: 'page' } 渲染该面板，左侧设置页外壳不再参与。
  const section = registrations.find(r => r.def.name === 'plugins.bundle.config' && r.def.key === 'dsh-ciel')
  assert.ok(section, 'the panel registers on the bundle detail slot')
  assert.ok(!registrations.some(r => r.def.name === 'settings.section'), 'the settings sidebar entry is gone')
  assert.ok(!registrations.some(r => r.def.name === 'settings.plugin.item'))
  const settle = () => new Promise(resolve => setTimeout(resolve, 0))
  let root = createRoot(doc.getElementById('settings-fixture')); roots.push(root)
  await act(async () => { root.render(h(section.component, { view: 'page' })); await settle() })
  const click = async node => { assert.ok(node, 'control exists'); await act(async () => { node.click(); await settle() }) }
  const button = label => [...doc.querySelectorAll('button')].find(n => n.textContent === label)
  const findInputByLabel = (label) => {
    let input = doc.querySelector(`input[aria-label="${label}"], button[role="switch"][aria-label="${label}"]`)
    if (input) return input
    const labels = [...doc.querySelectorAll('label')]
    const labelEl = labels.find(l => l.textContent === label)
    if (labelEl && labelEl.getAttribute('for')) {
      return doc.getElementById(labelEl.getAttribute('for'))
    }
    return null
  }
  // Element.click() in JSDOM does not reproduce label-driven focus. user-event
  // supplies the interaction sequence; never call focus() on the target editor.
  const { default: userEvent } = await import('@testing-library/user-event')
  const interactions = userEvent.setup({ document: doc })
  const clickLabel = async (caption, key, tagName) => {
    const labels = [...doc.querySelectorAll('[data-ciel-settings] label')].filter(n => n.textContent === caption)
    assert.equal(labels.length, 1, caption + ': explicit label exists')
    const label = labels[0], control = doc.getElementById('ciel-setting-' + key)
    assert.ok(control, caption + ': editor exists')
    assert.equal(control.tagName, tagName)
    assert.ok(label.control === control, caption + ': native for/id association')
    assert.notEqual(dom.window.getComputedStyle(label.closest('[data-ciel-setting-head]')).display, 'none')
    doc.activeElement?.blur()
    assert.ok(doc.activeElement !== control)
    await act(async () => interactions.click(label))
    assert.ok(doc.activeElement === control, caption + ': clicking label focuses its editor')
    return control
  }
  const decisionCaption = '启用顾问建议检查（Gemini Decision）'
  assert.equal((await clickLabel(decisionCaption, 'advisorDecisionEnabled', 'BUTTON')).getAttribute('aria-checked'), 'true')
  assert.equal(value.advisorDecisionEnabled, false, 'label click is staged, not persisted')
  assert.equal(findInputByLabel('启用 Ciel').getAttribute('aria-checked'), 'true', 'label toggles only its own switch')
  assert.equal((await clickLabel(decisionCaption, 'advisorDecisionEnabled', 'BUTTON')).getAttribute('aria-checked'), 'false')
  assert.equal(doc.querySelector('[data-ciel-settings-group="advisor"] [data-ciel-settings-group-head]').getAttribute('aria-expanded'), 'true')
  for (const [caption, key, tag] of [
    ['每个代理回合最多咨询几次', 'maxCallsPerTurn', 'INPUT'],
    ['顾问时限（秒）', 'advisorTimeoutSeconds', 'INPUT'],
    ['Gemini API Key', 'decisionApiKey', 'INPUT'],
    ['Decision 接口地址', 'decisionEndpoint', 'INPUT'],
    ['Decision 模型 ID', 'decisionModel', 'INPUT'],
    ['提供方路由', 'provider', 'INPUT'],
    ['顾问模型', 'model', 'INPUT'],
    ['思考深度', 'reasoningEffort', 'SELECT'],
  ]) await clickLabel(caption, key, tag)
  await act(async () => plugin.__test.getSettingsEditor().set('catalog', {
    status: 'ready', groups: [{ id: 'kimi-coding', models: [{ id: 'kimi-for-coding' }] }],
  }))
  await clickLabel('提供方路由', 'provider', 'SELECT')
  await clickLabel('顾问模型', 'model', 'SELECT')
  assert.deepEqual(value, plugin.__test.defaults, 'label interactions leave saved values untouched')
  assert.equal(writes.length, 0, 'label interactions never auto-save')
  assert.equal(button('保存').disabled, true, 'focus alone does not create dirty settings')

  const sw = () => findInputByLabel('启用 Ciel')
  assert.equal(sw().getAttribute('aria-checked'), 'true')
  const advisorDecisionSwitch = () => findInputByLabel('启用顾问建议检查（Gemini Decision）')
  assert.equal(advisorDecisionSwitch().getAttribute('aria-checked'), 'false')
  await click(sw())
  assert.equal(sw().getAttribute('aria-checked'), 'false')
  assert.equal(value.enabled, true, 'toggle is staged, not persisted')
  assert.match(doc.body.textContent, /当前已启用/)
  assert.match(doc.body.textContent, /待保存 · 已关闭/)
  assert.equal(writes.length, 0)
  await act(async () => root.unmount())
  assert.equal(scopeListeners.size, 0, 'panel subscription released on unmount')
  // The detail page remounts the panel when the user navigates away and back.
  await act(async () => { root = createRoot(doc.getElementById('settings-fixture')); roots.push(root); root.render(h(section.component, { view: 'page' })); await settle() })
  assert.equal(sw().getAttribute('aria-checked'), 'false', 'draft survives panel remount')
  await click(button('放弃'))
  assert.equal(sw().getAttribute('aria-checked'), 'true')
  await click(advisorDecisionSwitch())
  assert.equal(value.advisorDecisionEnabled, false, 'Gemini Decision stays off until Save')
  await click(sw())
  await click(button('保存'))
  assert.equal(value.enabled, false)
  assert.equal(value.advisorDecisionEnabled, true)
  assert.equal(writes.length, 1)
  assert.equal(doc.querySelector('[aria-label="启用 Gemini Decision 证据检查"]'), null)
  assert.equal(doc.querySelector('[aria-label="允许评审时查文件"]'), null)
  assert.match(doc.body.textContent, /当前已停用/)
  await click(advisorDecisionSwitch())
  await click(button('保存'))
  assert.equal(value.advisorDecisionEnabled, false)
  const keyInput = () => findInputByLabel('Gemini API Key')
  assert.equal(keyInput().type, 'password')
  assert.equal(keyInput().disabled, false, 'secret metadata comes from the native describe mirror')
  const change = async (node, next) => { await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(node, next)
    node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  }) }
  await change(keyInput(), 'native-fixture-secret')
  await change(findInputByLabel('Decision 模型 ID'), 'decision-native')
  await click(button('保存'))
  assert.equal(value.decisionApiKey, 'native-fixture-secret')
  assert.equal(value.decisionModel, 'decision-native')
  assert.equal(keyInput().value, '', 'saved key is not reflected back into the input')
  assert.match(doc.body.textContent, /已配置密钥/)
  assert.ok(!doc.body.innerHTML.includes('native-fixture-secret'))
  await change(findInputByLabel('Decision 接口地址'), 'http://invalid.test')
  assert.equal(button('保存').disabled, true)
  await click(button('放弃'))
  await click(button('清除密钥覆盖'))
  await click(button('保存'))
  assert.equal(value.decisionApiKey, '')
  await act(async () => root.unmount())
  assert.equal(scopeListeners.size, 0)

  assert.equal(network, 0)
  assert.equal(modelCalls, 0)
  assert.deepEqual(warnings, [])
  console.log(JSON.stringify({ passed: true, panelSlot: 'plugins.bundle.config', advisorOnly: true, draftSurvivesRemount: true, atomicSave: true, secretRedaction: true, labelClickAndFocus: true, network, modelCalls }))
} finally {
  if (act) await act(async () => { for (const root of roots) root.unmount(); for (const off of cleanups.reverse()) off() })
  globalThis.fetch = originalFetch
  console.error = originalError
  styles.deregister()
  dom.window.close()
  for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key] }
}
