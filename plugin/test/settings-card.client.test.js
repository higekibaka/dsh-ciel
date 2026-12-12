import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClientFactory, flush } from './advisor-ui.harness.js'

const DEFAULTS = { provider: 'kimi-coding', model: 'kimi-for-coding', maxTokens: 4096, maxCallsPerTurn: 3, requireExploration: true, enforceFollowupGap: true, planReminderEnabled: true, reasoningEffort: 'provider', guidanceEnabled: true, enabled: true, advisorDecisionEnabled: false, advisorTimeoutSeconds: 180, decisionApiKey: '', decisionEndpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions', decisionModel: 'gemini-decision-1', explorationScope: 'session', decisionCheckDepth: 'standard', decisionTimeoutSeconds: 10, decisionReminderEnabled: false, decisionEffortRoutingEnabled: false }

function settingsCard(overrides = {}, api) {
  const effects = []
  const unmount = () => { for (const effect of effects.splice(0)) effect?.cleanup?.() }
  let state = []
  let cursor = 0
  let revision = 0
  let loseResponse = false, refuse = false, legacy = false, writable = true
  const mutations = []
  const registrations = []
  const h = (type, props, ...children) => ({ type, props: { ...props, children } })
  const React = {
    Fragment: 'fragment', createElement: h,
    cloneElement: (node, props) => ({ ...node, props: { ...node.props, ...props } }),
    useState(initial) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], (value) => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
    },
    useEffect(fn, deps) {
      const i = cursor++
      if (!api || effects[i]?.deps?.every((v, j) => Object.is(v, deps[j]))) return
      effects[i]?.cleanup?.()
      effects[i] = { deps, run: fn }
    },
  }
  const plugin = loadClientFactory().factory(React)
  const value = { ...DEFAULTS, ...overrides }
  const user = { ...overrides }
  const writes = []
  const cleanups = []
  const remote = { $mount: async () => () => {} }
  plugin.apply({
    settingsScope: { bind: () => ({
      getSnapshot: () => ({ status: 'ready', writable, value: Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'decisionApiKey')), user: Object.fromEntries(Object.entries(user).filter(([key]) => key !== 'decisionApiKey')), revision,
        ...(legacy ? {} : { secrets: [{ path: ['decisionApiKey'], set: Boolean(value.decisionApiKey) }] }) }),
      subscribe: () => () => {},
      async mutate(ops, expectedRevision) {
        assert.equal(expectedRevision, revision)
        if (refuse) return false
        mutations.push(ops)
        for (const op of ops) {
          const key = op.path[0]
          if (op.op === 'set') { writes.push(['set', key, op.value]); value[key] = op.value; user[key] = op.value }
          else { writes.push(['unset', key]); value[key] = DEFAULTS[key]; delete user[key] }
        }
        revision++
        if (loseResponse) { loseResponse = false; throw new Error('synthetic lost response') }
      },
    }) },
    on: () => () => {}, get: name => name === 'remote' ? remote : name === 'remote.cielAdvisor' ? api : undefined,
    slots: { inject(name, register) { if (name === 'plugins.bundle.config' || name === 'settings.plugin.item') register() }, register(def) { registrations.push(def); return () => {} } },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
  })
  return {
    api: plugin.__test, writes, value, mutations, registrations,
    loseNextSaveResponse() { loseResponse = true },
    refuseWrites() { refuse = true },
    legacyHost() { legacy = true },
    readOnly() { writable = false },
    externalEdit(key, next) { value[key] = next; revision++ },
    remount() { unmount(); state = []; cursor = 0 },
    render() {
      cursor = 0
      const tree = plugin.__test.CielSettingsSection()
      for (const effect of effects) if (effect?.run) { effect.cleanup = effect.run(); delete effect.run }
      return tree
    },
    dispose() { unmount(); cleanups.forEach((fn) => fn()) },
  }
}

function nodes(tree) {
  if (tree == null || typeof tree !== 'object') return []
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  if (typeof tree.type === 'function') return nodes(tree.type(tree.props))
  return [tree, ...nodes(tree.props.children)]
}
function text(tree) {
  if (tree == null || typeof tree === 'boolean') return ''
  if (typeof tree !== 'object') return String(tree)
  if (Array.isArray(tree)) return tree.map(text).join('')
  if (typeof tree.type === 'function') return text(tree.type(tree.props))
  return text(tree.props.children)
}
const button = (tree, label) => nodes(tree).find((n) => n.type === 'button' && text(n) === label)
const input = (tree, label) => {
  let el = nodes(tree).find(node => node.props['aria-label'] === label && (['input', 'select', 'textarea'].includes(node.type) || node.props.role === 'switch'))
  if (el) return el
  const labelEl = nodes(tree).find(node => node.type === 'label' && text(node) === label)
  if (labelEl && labelEl.props.htmlFor) {
    return nodes(tree).find(node => node.props.id === labelEl.props.htmlFor)
  }
  return undefined
}
function open(rt) { return rt.render() }

test('reset, retry and secret-clear buttons share focus styling and contextual labels', t => {
  const rt = settingsCard({ maxCallsPerTurn: 8, decisionApiKey: 'fixture-secret' }); t.after(() => rt.dispose())
  const editor = rt.api.getSettingsEditor()
  editor.set('groupClosed', {})
  editor.set('catalog', { status: 'unavailable', groups: [] })
  const tree = rt.render()
  for (const label of ['重置', '重试', '清除密钥覆盖']) {
    const matches = nodes(tree).filter(n => n.type === 'button' && text(n) === label)
    assert.ok(matches.length > 0, label)
    for (const node of matches) {
      assert.equal(node.props.className, 'ciel-reset-button')
      assert.ok(node.props['aria-label'].length > label.length)
      assert.equal(node.props.title, node.props['aria-label'])
      assert.equal(node.props.style, undefined)
    }
  }
})

test('footer titles prioritize saving, then read-only, then invalid or clean drafts', t => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  const editor = rt.api.getSettingsEditor()
  assert.equal(button(rt.render(), '保存').props.title, '没有需要保存的修改')
  assert.equal(button(rt.render(), '放弃').props.title, '没有需要放弃的修改')
  editor.set('saving', true)
  assert.equal(button(rt.render(), '放弃').props.title, '正在保存中')
  editor.set('saving', false)
  input(rt.render(), '启用 Ciel').props.onClick()
  assert.equal(button(rt.render(), '保存').props.title, undefined)
  editor.set('saving', true)
  for (const label of ['保存中…', '放弃']) {
    assert.equal(button(rt.render(), label).props.title, '正在保存中')
    assert.equal(button(rt.render(), label).props.disabled, true)
  }
  rt.readOnly()
  assert.equal(button(rt.render(), '保存中…').props.title, '正在保存中')
  editor.set('saving', false)
  assert.equal(button(rt.render(), '保存').props.title, '当前设置为只读')
  button(rt.render(), '放弃').props.onClick()
  assert.equal(button(rt.render(), '保存').props.title, '当前设置为只读')
})

test('invalid draft footer explains validation unless read-only takes precedence', t => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  input(rt.render(), 'Decision 模型 ID').props.onChange({ target: { value: 'bad model' } })
  assert.equal(button(rt.render(), '保存').props.title, '请先修正无效设置')
  assert.equal(button(rt.render(), '保存').props.disabled, true)
  assert.equal(button(rt.render(), '放弃').props.title, undefined)
  rt.readOnly()
  assert.equal(button(rt.render(), '保存').props.title, '当前设置为只读')
})

test('Gemini Decision API edits preserve a redacted key, replace explicitly and clear only by intent', async t => {
  const rt = settingsCard({ decisionApiKey: 'fixture-secret' }); t.after(() => rt.dispose())
  let tree = open(rt)
  assert.equal(input(tree, 'Gemini API Key').props.type, 'password')
  assert.equal(input(tree, 'Gemini API Key').props.value, '')
  assert.match(text(tree), /已配置密钥/)
  assert.doesNotMatch(JSON.stringify(tree), /fixture-secret/)
  input(tree, 'Decision 模型 ID').props.onChange({ target: { value: 'decision-next' } })
  await button(rt.render(), '保存').props.onClick()
  assert.deepEqual(rt.writes, [['set', 'decisionModel', 'decision-next']])
  assert.equal(rt.value.decisionApiKey, 'fixture-secret')
  input(rt.render(), 'Gemini API Key').props.onChange({ target: { value: 'replacement-fixture' } })
  rt.remount()
  assert.equal(input(rt.render(), 'Gemini API Key').props.value, 'replacement-fixture')
  await button(rt.render(), '保存').props.onClick()
  assert.equal(rt.value.decisionApiKey, 'replacement-fixture')
  assert.equal(input(rt.render(), 'Gemini API Key').props.value, '')
  button(rt.render(), '清除密钥覆盖').props.onClick()
  assert.match(text(rt.render()), /待保存：清除密钥覆盖/)
  button(rt.render(), '放弃').props.onClick()
  assert.equal(rt.value.decisionApiKey, 'replacement-fixture')
  button(rt.render(), '清除密钥覆盖').props.onClick()
  await button(rt.render(), '保存').props.onClick()
  assert.deepEqual(rt.writes.at(-1), ['unset', 'decisionApiKey'])
  assert.match(text(rt.render()), /未在设置中配置/)
})

test('Gemini Decision API validation prevents writes and discard removes new secret drafts', async t => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  for (const [label, bad] of [['Decision 接口地址', 'http://proxy.invalid'], ['Decision 接口地址', 'https://u:p@proxy.invalid/v1'], ['Decision 模型 ID', 'bad model'], ['Gemini API Key', 'key with spaces']]) {
    input(rt.render(), label).props.onChange({ target: { value: bad } })
    assert.equal(input(rt.render(), label).props['aria-invalid'], true)
    assert.equal(button(rt.render(), '保存').props.disabled, true)
    await button(rt.render(), '保存').props.onClick()
    assert.deepEqual(rt.writes, [])
    button(rt.render(), '放弃').props.onClick()
  }
  input(rt.render(), 'Gemini API Key').props.onChange({ target: { value: 'draft-fixture' } })
  button(rt.render(), '放弃').props.onClick()
  assert.equal(input(rt.render(), 'Gemini API Key').props.value, '')
})

test('refused atomic save retains the secret draft and old hosts cannot accept secrets', async t => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  input(rt.render(), 'Gemini API Key').props.onChange({ target: { value: 'draft-fixture' } })
  rt.refuseWrites()
  await button(rt.render(), '保存').props.onClick()
  assert.match(text(rt.render()), /保存未确认/)
  assert.equal(input(rt.render(), 'Gemini API Key').props.value, 'draft-fixture')
  button(rt.render(), '放弃').props.onClick()
  rt.legacyHost()
  assert.equal(input(rt.render(), 'Gemini API Key').props.disabled, true)
  assert.match(text(rt.render()), /重启 DSH/)
})

test('Ciel registers one inline bundle-detail config panel', t => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  assert.equal(rt.registrations.length, 1)
  assert.equal(rt.registrations[0].name, 'plugins.bundle.config')
  assert.equal(rt.registrations[0].key, 'dsh-ciel')
  assert.equal(rt.registrations[0].id, undefined)
})

test('unsaved Switch state survives navigation while status distinguishes persisted and staged values', t => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  let tree = open(rt)
  input(tree, '启用 Ciel').props.onClick()
  tree = rt.render()
  assert.match(text(tree), /当前已启用/)
  assert.match(text(tree), /待保存 · 已关闭/)
  rt.remount()
  tree = rt.render()
  assert.equal(input(tree, '启用 Ciel').props['aria-checked'], false)
  assert.deepEqual(rt.writes, [])
  button(tree, '放弃').props.onClick()
  assert.equal(input(rt.render(), '启用 Ciel').props['aria-checked'], true)
})

test('a changed namespace revision refuses stale save without discarding the draft', async t => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  input(open(rt), '启用 Ciel').props.onClick()
  rt.externalEdit('maxCallsPerTurn', 7)
  await button(rt.render(), '保存').props.onClick()
  assert.deepEqual(rt.writes, [])
  assert.match(text(rt.render()), /保存未确认，草稿已保留/)
  assert.equal(input(rt.render(), '启用 Ciel').props['aria-checked'], false)
  button(rt.render(), '放弃').props.onClick()
  assert.equal(input(rt.render(), '每个代理回合最多咨询几次').props.value, '7')
})

test('a lost save response can be acknowledged without sending a duplicate write', async t => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  input(open(rt), '启用 Ciel').props.onClick()
  rt.loseNextSaveResponse()
  await button(rt.render(), '保存').props.onClick()
  const tree = rt.render()
  assert.equal(rt.value.enabled, false)
  assert.match(text(tree), /保存未确认/)
  assert.equal(button(tree, '保存').props.disabled, true)
  assert.equal(button(tree, '放弃').props.disabled, false)
  button(tree, '放弃').props.onClick()
  assert.doesNotMatch(text(rt.render()), /保存未确认/)
  assert.equal(rt.mutations.length, 1)
})

test('settings retain all baseline defaults and exactly one editor per configuration key', (t) => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  assert.deepEqual(rt.api.defaults, DEFAULTS)
  assert.deepEqual([...rt.api.fieldKeys].sort(), Object.keys(DEFAULTS).sort())
  assert.equal(new Set(rt.api.fieldKeys).size, Object.keys(DEFAULTS).length)
  assert.deepEqual(rt.writes, [])
})

test('settings labels associate uniquely with every editor in both route modes', t => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  const editor = rt.api.getSettingsEditor()
  editor.set('groupClosed', {})
  for (const catalog of [
    { status: 'unavailable', groups: [] },
    { status: 'ready', groups: [{ id: 'kimi-coding', models: [{ id: 'kimi-for-coding' }] }] },
  ]) {
    editor.set('catalog', catalog)
    const elements = nodes(rt.render())
    const controls = elements.filter(n => ['input', 'select', 'textarea'].includes(n.type) || n.props.role === 'switch')
    assert.equal(controls.length, rt.api.fieldKeys.length)
    for (const key of rt.api.fieldKeys) {
      const id = 'ciel-setting-' + key
      const targets = elements.filter(n => n.props.id === id)
      assert.equal(targets.length, 1, key + ': exactly one target id')
      assert.ok(controls.includes(targets[0]), key + ': label targets an editor, not a wrapper')
      const labels = elements.filter(n => n.type === 'label' && n.props.htmlFor === id)
      assert.equal(labels.length, 1, key + ': exactly one explicit label (no aria-label fallback)')
      assert.ok(text(labels[0]).trim(), key + ': label has text')
    }
    assert.equal(input(rt.render(), '顾问时限（秒）').props.id, 'ciel-setting-advisorTimeoutSeconds')
  }
  assert.deepEqual(rt.writes, [])
})

test('settings keep the global switch first and only advisor controls', t => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  const tree = open(rt), controls = nodes(tree).filter(n => n.type === 'input' || n.type === 'select' || n.props.role === 'switch')
  assert.equal(controls[0].props['aria-label'], '启用 Ciel')
  assert.equal(controls[0].props['aria-checked'], true)
  assert.doesNotMatch(text(tree), /批注评审|批评者|允许评审时查文件/)
  assert.match(text(tree), /以下修改均在点击「保存」后生效/)
  assert.equal(button(tree, '保存').props.disabled, true)
})

test('global toggle and numeric edits stay staged, discard restores, one save writes original keys', async (t) => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  let tree = open(rt)
  input(tree, '启用 Ciel').props.onClick()
  tree = rt.render()
  input(tree, '每个代理回合最多咨询几次').props.onChange({ target: { value: '4' } })
  tree = rt.render()
  assert.deepEqual(rt.writes, [])
  button(tree, '放弃').props.onClick()
  tree = rt.render()
  assert.equal(input(tree, '启用 Ciel').props['aria-checked'], true)
  assert.equal(input(tree, '每个代理回合最多咨询几次').props.value, '3')
  input(tree, '启用 Ciel').props.onClick()
  tree = rt.render()
  input(tree, '每个代理回合最多咨询几次').props.onChange({ target: { value: '4' } })
  tree = rt.render()
  assert.equal(nodes(tree).filter((n) => n.type === 'button' && text(n) === '保存').length, 1)
  await button(tree, '保存').props.onClick()
  assert.deepEqual(rt.writes, [['set', 'enabled', false], ['set', 'maxCallsPerTurn', 4]])
  assert.equal(rt.mutations.length, 1, 'all fields share one atomic Save')
  assert.equal(button(rt.render(), '保存').props.disabled, true)
})

test('advisor Gemini Decision remains opt-in and survives staged remount and reset', async t => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  const label = '启用顾问建议检查（Gemini Decision）'
  assert.equal(input(open(rt), label).props['aria-checked'], false)
  input(rt.render(), label).props.onClick(); rt.remount()
  assert.equal(input(rt.render(), label).props['aria-checked'], true)
  assert.deepEqual(rt.writes, [])
  await button(rt.render(), '保存').props.onClick()
  assert.deepEqual(rt.writes, [['set', 'advisorDecisionEnabled', true]])
  const field = nodes(rt.render()).find(n => n.props['data-ciel-setting'] === 'advisorDecisionEnabled')
  button(field, '重置').props.onClick()
  await button(rt.render(), '保存').props.onClick()
  assert.equal(rt.value.advisorDecisionEnabled, false)
})

test('numeric reset stages a renderable default, can discard, and only unsets on save', async (t) => {
  const rt = settingsCard({ maxCallsPerTurn: 8 }); t.after(() => rt.dispose())
  let tree = open(rt)
  button(tree, '重置').props.onClick()
  tree = rt.render()
  assert.equal(input(tree, '每个代理回合最多咨询几次').props.value, '3')
  assert.deepEqual(rt.writes, [])
  button(tree, '放弃').props.onClick()
  tree = rt.render()
  assert.equal(input(tree, '每个代理回合最多咨询几次').props.value, '8')
  button(tree, '重置').props.onClick()
  await button(rt.render(), '保存').props.onClick()
  assert.deepEqual(rt.writes, [['unset', 'maxCallsPerTurn']])
})

test('model route groups preserve their labels, defaults, catalog choices, and custom effort', (t) => {
  const rt = settingsCard(); t.after(() => rt.dispose())
  let tree = open(rt)
  const advisor = nodes(tree).find((n) => n.type === 'button' && text(n).includes('顾问模型管道'))
  assert.equal(advisor.props['aria-expanded'], true)
  tree = rt.render()
  assert.equal(input(tree, '提供方路由').props.value, 'kimi-coding')
  assert.equal(input(tree, '顾问模型').props.value, 'kimi-for-coding')
  assert.equal(input(tree, '思考深度').props.value, 'provider')
  rt.api.getSettingsEditor().set('catalog', { status: 'ready', groups: [{ id: 'kimi-coding', displayName: 'Kimi', models: [
    { id: 'kimi-for-coding', name: 'Coding', reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' } },
  ] }] })
  tree = rt.render()
  assert.equal(input(tree, '顾问模型').type, 'select')
  assert.match(text(input(tree, '顾问模型')), /Coding（kimi-for-coding）/)
  assert.match(text(input(tree, '思考深度')), /跟随提供方默认.*高（high） · 模型默认/)
  input(tree, '思考深度').props.onChange({ target: { value: 'medium' } })
  assert.match(text(input(rt.render(), '思考深度')), /medium（自定义）/)
  assert.deepEqual(rt.writes, [])
})


test('provider change clears a previously staged model reset and saves the new model atomically',async t=>{
 const rt=settingsCard({model:'custom-old'});t.after(()=>rt.dispose())
 rt.api.getSettingsEditor().set('catalog',{status:'ready',groups:[{id:'kimi-coding',models:[{id:'kimi-for-coding'}]},{id:'google',models:[{id:'gemini-4-hydrogen',name:'Gemini'}]}]})
 let tree=open(rt)
 const modelField=nodes(tree).find(n=>n.props['data-ciel-setting']==='model');button(modelField,'重置').props.onClick()
 tree=rt.render();input(tree,'提供方路由').props.onChange({target:{value:'google'}})
 await button(rt.render(),'保存').props.onClick()
 assert.equal(rt.value.provider,'google');assert.equal(rt.value.model,'gemini-4-hydrogen');assert.equal(rt.mutations.length,1)
 assert.ok(rt.mutations[0].some(op=>op.op==='set'&&op.path[0]==='model'))
})

test('settings groups link aria-controls, repeated actions carry contextual labels, and disabled actions explain why', t => {
  const rt = settingsCard({ maxCallsPerTurn: 8, decisionApiKey: 'fixture-secret' }); t.after(() => rt.dispose())
  let tree = open(rt)
  assert.equal(button(tree, '保存').props.title, '没有需要保存的修改')
  assert.equal(button(tree, '放弃').props.title, '没有需要放弃的修改')
  const maxField = nodes(tree).find(n => n.props['data-ciel-setting'] === 'maxCallsPerTurn')
  const resetBtn = button(maxField, '重置')
  assert.equal(resetBtn.props['aria-label'], '重置每个代理回合最多咨询几次')
  assert.equal(resetBtn.props.title, '重置每个代理回合最多咨询几次')
  assert.equal(input(tree, '每个代理回合最多咨询几次').props.placeholder, '3')
  const groupToggle = nodes(tree).find(n => n.type === 'button' && text(n).startsWith('顾问模型管道'))
  assert.equal(groupToggle.props['aria-controls'], 'ciel-group-advisor')
  groupToggle.props.onClick()
  assert.equal(input(rt.render(), '顾问模型'), undefined)
  nodes(rt.render()).find(n => n.props['aria-controls'] === 'ciel-group-advisor').props.onClick()
  rt.api.getSettingsEditor().set('catalog', { status: 'unavailable', groups: [] })
  tree = rt.render()
  assert.ok(nodes(tree).some(n => n.props.id === 'ciel-group-advisor'))
  const retryBtn = button(tree, '重试')
  assert.equal(retryBtn.props['aria-label'], '重试加载模型目录')
  assert.equal(retryBtn.props.title, '重试加载模型目录')
  const clearSecret = button(tree, '清除密钥覆盖')
  assert.equal(clearSecret.props['aria-label'], '清除Gemini API Key覆盖')
  assert.equal(clearSecret.props.title, '清除Gemini API Key覆盖')
})

const byKey = (tree, key) => nodes(tree).find(n => n.props.id === 'ciel-setting-' + key)
const change = (rt, key, value) => byKey(rt.render(), key).props.onChange({ target: { value } })
const status = (source = 'none', extra = {}) => ({ ok: true, status: {
  source, configured: !['none', 'custom-missing-key'].includes(source), officialEndpoint: source !== 'custom-missing-key',
  endpointValid: true, modelValid: true, keyFormatValid: true, ...extra,
} })

test('four groups, staged select overrides, linked routing and live gate count', async t => {
  const rt = settingsCard({ explorationScope: 'turn' }); t.after(() => rt.dispose())
  const groups = () => nodes(rt.render()).filter(n => n.props['data-ciel-settings-group-head'] === '')
  assert.deepEqual(groups().map(n => n.props['aria-expanded']), [true, true, true, false])
  assert.deepEqual(groups().map(n => n.props['aria-controls']), ['common', 'advisor', 'decisionApi', 'advanced'].map(k => 'ciel-group-' + k))
  assert.match(text(groups()[3]), /上限 4096 tokens · 已开 4[/]4 项门禁/)
  groups()[3].props.onClick()
  change(rt, 'maxTokens', '1000'); byKey(rt.render(), 'requireExploration').props.onClick()
  groups()[3].props.onClick()
  assert.match(text(groups()[3]), /上限 1000 tokens · 已开 3[/]4 项门禁/)
  button(rt.render(), '放弃').props.onClick()
  for (const [key, options] of [['explorationScope', ['session', 'turn']], ['decisionCheckDepth', ['standard', 'quick']]]) {
    const tree = rt.render(), select = byKey(tree, key)
    assert.equal(select.type, 'select')
    assert.deepEqual(nodes(select).filter(n => n.type === 'option').map(n => n.props.value), options)
    const help = nodes(tree).find(n => n.props.id === select.props['aria-describedby'])
    assert.ok(nodes(help).some(n => n.type === 'details'))
  }
  const field = () => nodes(rt.render()).find(n => n.props['data-ciel-setting'] === 'explorationScope')
  assert.match(text(field()), /已覆盖/)
  button(field(), '重置').props.onClick()
  assert.equal(field().props['data-dirty'], true)
  assert.equal(byKey(rt.render(), 'explorationScope').props.value, 'session')
  change(rt, 'decisionCheckDepth', 'quick')
  byKey(rt.render(), 'decisionEffortRoutingEnabled').props.onClick()
  assert.match(text(rt.render()), /需同时开启.*咨询前语义规划提醒/)
  byKey(rt.render(), 'decisionReminderEnabled').props.onClick()
  assert.doesNotMatch(text(rt.render()), /需同时开启/)
  assert.match(text(rt.render()), /独立外发开关.*最新用户消息的原文.*6000.*任务摘要/s)
  for (const bad of ['1', '31', '2.5', '']) {
    change(rt, 'decisionTimeoutSeconds', bad)
    assert.equal(button(rt.render(), '保存').props.disabled, true)
  }
  change(rt, 'decisionTimeoutSeconds', '2'); rt.remount()
  assert.equal(byKey(rt.render(), 'decisionCheckDepth').props.value, 'quick')
  await button(rt.render(), '保存').props.onClick()
  assert.deepEqual(rt.writes, [['unset','explorationScope'], ['set','decisionEffortRoutingEnabled',true], ['set','decisionCheckDepth','quick'], ['set','decisionReminderEnabled',true], ['set','decisionTimeoutSeconds',2]])
  assert.equal(rt.mutations.length, 1)
})

test('credential check only reads saved settings on mount, manual refresh and successful save', async t => {
  let response = status(), reads = []
  const rt = settingsCard({ decisionReminderEnabled: true }, { decisionCredentialStatus: req => { reads.push(req); return response } })
  t.after(() => rt.dispose())
  rt.render(); await flush()
  const warning = () => nodes(rt.render()).find(n => n.props['data-ciel-credential-warning'] === '')
  assert.ok(warning()); assert.match(text(rt.render()), /未检测到 Gemini 密钥/)
  change(rt, 'provider', 'draft-route'); change(rt, 'decisionApiKey', 'fixture-replacement')
  assert.equal(warning(), undefined)
  const header = () => text(nodes(rt.render()).find(n => n.type === 'header'))
  assert.match(header(), /kimi-coding.*kimi-for-coding/)
  assert.doesNotMatch(header(), /draft-route|fixture-replacement/)
  assert.match(text(rt.render()), /保存后重新检测/)
  assert.deepEqual(reads, [{}])
  response = status('settings')
  await button(rt.render(), '保存').props.onClick(); await flush()
  assert.equal(reads.length, 2); assert.match(header(), /draft-route.*密钥就绪 · 设置覆盖/)
  assert.doesNotMatch(JSON.stringify(rt.render()), /fixture-replacement/)
  for (const [source, label, extra] of [
    ['credentials', 'DSH 凭据仓'], ['launchEnvironment', '启动环境'], ['environment', '环境变量'],
    ['custom-missing-key', '自定义接口需填专属密钥'], ['settings', '密钥格式无效', { configured: false, keyFormatValid: false }],
    ['settings', '接口地址无效', { configured: false, endpointValid: false }], ['settings', '模型 ID 无效', { configured: false, modelValid: false }],
  ]) {
    response = status(source, extra)
    button(rt.render(), '刷新检测').props.onClick(); await flush()
    assert.ok(header().includes(label), header())
    assert.equal(Boolean(warning()), !response.status.configured)
  }
  assert.deepEqual(reads, Array.from({ length: 9 }, () => ({})))
  response = { ok: false, error: 'fixture-private-error' }
  button(rt.render(), '刷新检测').props.onClick(); await flush()
  assert.doesNotMatch(text(rt.render()), /fixture-private-error/)
  assert.match(header(), /检测暂不可用/)
  change(rt, 'decisionTimeoutSeconds', '30'); rt.refuseWrites()
  await button(rt.render(), '保存').props.onClick(); await flush()
  assert.equal(reads.length, 10)
})

test('a late mount check cannot overwrite credentials rechecked after save', async t => {
  let release, calls = 0
  const rt = settingsCard({}, { decisionCredentialStatus: () => ++calls === 1
    ? new Promise(resolve => { release = resolve }) : status('credentials') })
  t.after(() => rt.dispose())
  rt.render(); await flush()
  assert.equal(button(rt.render(), '刷新检测').props.disabled, true)
  byKey(rt.render(), 'advisorDecisionEnabled').props.onClick()
  await button(rt.render(), '保存').props.onClick(); await flush()
  release(status()); await flush()
  assert.equal(calls, 2)
  assert.match(text(rt.render()), /密钥就绪 · DSH 凭据仓/)
  assert.doesNotMatch(text(rt.render()), /未检测到 Gemini 密钥/)
  rt.remount(); rt.render(); await flush()
  assert.equal(calls, 3)
})

test('unused pre-consultation requests and pending shutdown are visible before saving', t => {
  const rt = settingsCard({ enabled: true, planReminderEnabled: false, decisionReminderEnabled: true })
  t.after(() => rt.dispose())
  assert.match(text(rt.render()), /不会使用任务画像，但仍可能外发消息/)
  byKey(rt.render(), 'decisionEffortRoutingEnabled').props.onClick()
  assert.doesNotMatch(text(rt.render()), /不会使用任务画像/)
  change(rt, 'reasoningEffort', 'low')
  assert.match(text(rt.render()), /不会使用任务画像/)
  byKey(rt.render(), 'enabled').props.onClick()
  assert.match(text(rt.render()), /保存后将停用 Ciel 并取消正在进行的请求/)
  const master = nodes(rt.render()).find(n => n.props['data-ciel-settings-enabled'] === '')
  assert.ok(button(master, '重置'))
})

