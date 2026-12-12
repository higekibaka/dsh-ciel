// Ciel sidebar client tests: the pure-ESM sidebar module against a mock React
// renderer and a mock Cordis context. No network, no real DSH, no DOM library:
// the point is the WIRING (addresses -> providers -> native registrations ->
// bodies) and the two behaviors that must not regress — a failed resource never
// shows the last success, and historical evidence never reads the current file
// by itself.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  CIEL_ADVICE,
  adviceAddress,
  createCielSidebar,
  parseCielAddress,
} from '../src/sidebar.js'
import { adviceDecisionBlock, adviceSignalTags, advisorDecisionSummary } from '../src/advisor-decision.js'
import { isAdvisorDecision } from '../advisor-protocol.js'

// ── a tiny React renderer ────────────────────────────────────────────────

/**
 * A hook-owning renderer for one root component. State survives re-renders;
 * refs are attached to fake DOM nodes before effects run, mirroring React's
 * render -> refs -> effects order.
 */
function createRenderer() {
  const Fragment = Symbol('Fragment')
  let instance = null
  const sameDeps = (left, right) => {
    if (left === right) return true
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => Object.is(value, right[index]))
  }
  const React = {
    Fragment,
    createElement(type, props, ...children) {
      const kids = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
      return { __element: true, type, props: { ...(props || {}), children: kids } }
    },
    useState(initial) {
      const index = instance.cursor++
      if (instance.state[index] === undefined) instance.state[index] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = instance.state[index]
      return [slot.value, (next) => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
    },
    useRef(initial) {
      const index = instance.cursor++
      if (instance.refs[index] === undefined) instance.refs[index] = { current: initial }
      return instance.refs[index]
    },
    useEffect(effect, deps) {
      const index = instance.cursor++
      instance.effects.push({ index, effect, deps })
    },
  }
  const runEffects = () => {
    for (const entry of instance.effects) {
      const previous = instance.effectSlots[entry.index]
      const run = entry.deps === undefined || previous === undefined || !sameDeps(previous.deps, entry.deps)
      if (!run) continue
      if (previous !== undefined && typeof previous.cleanup === 'function') previous.cleanup()
      const cleanup = entry.effect()
      instance.effectSlots[entry.index] = {
        deps: entry.deps === undefined ? undefined : [...entry.deps],
        cleanup: typeof cleanup === 'function' ? cleanup : undefined,
      }
    }
  }
  const build = (raw) => {
    const elements = []
    const convert = (node) => {
      if (node === null || node === undefined || node === false || node === true) return null
      if (typeof node === 'string' || typeof node === 'number') return { text: String(node) }
      if (Array.isArray(node)) return { children: node.map(convert).filter((child) => child !== null) }
      if (node.__element !== true) return null
      if (node.type === Fragment) return convert(node.props.children)
      if (typeof node.type === 'function') return convert(node.type(node.props))
      const dom = { scrollCalls: [], focusCalls: 0 }
      dom.scrollIntoView = (options) => { dom.scrollCalls.push(options) }
      dom.focus = () => { dom.focusCalls += 1 }
      const element = { type: node.type, props: node.props, dom, children: [] }
      elements.push(element)
      const ref = node.props.ref
      if (ref !== null && ref !== undefined && typeof ref === 'object') ref.current = dom
      const child = convert(node.props.children)
      if (child !== null) element.children.push(child)
      return element
    }
    const root = convert(raw)
    const textOf = (node) => {
      if (node === null || node === undefined) return ''
      if (node.text !== undefined) return node.text
      return (node.children || []).map(textOf).join('')
    }
    return {
      root,
      elements,
      text: textOf(root),
      all: (predicate) => elements.filter(predicate),
      find: (predicate) => elements.find(predicate),
      textOf,
      click: (element) => (typeof element.props.onClick === 'function' ? element.props.onClick({}) : undefined),
      change: (element, value) => (typeof element.props.onChange === 'function' ? element.props.onChange({ target: { checked: value, value } }) : undefined),
    }
  }
  const render = () => {
    instance.cursor = 0
    instance.effects = []
    const raw = instance.component(instance.props)
    const tree = build(raw)
    runEffects()
    return tree
  }
  return {
    React,
    mount(component, props) {
      instance = { component, props, cursor: 0, state: [], refs: [], effects: [], effectSlots: [] }
      return render()
    },
    rerender: () => render(),
    unmount() {
      for (const slot of instance.effectSlots) if (slot !== undefined && typeof slot.cleanup === 'function') slot.cleanup()
      instance = null
    },
  }
}

/** The native Tag fixture: a hook-free span, like the real platform Tag. */
function createTag(harness) {
  return function FixtureTag(props) {
    return harness.React.createElement('span', { 'data-ciel-tag': props.tone || 'neutral' }, props.children)
  }
}

// ── a tiny Cordis context ────────────────────────────────────────────────

function createMockContext(options = {}) {
  const providers = new Map()
  const tabs = new Map()
  const slots = new Map()
  const effectCleanups = []
  const sidebarCalls = []
  const sidebar = options.sidebar === undefined
    ? { openResource(address, openOptions) { sidebarCalls.push({ address, options: openOptions }) } }
    : options.sidebar
  const ctx = {
    effect(setup, label) {
      const cleanup = setup()
      let active = true
      const record = { label, runs: 0 }
      const dispose = () => {
        if (!active) return
        active = false
        record.runs += 1
        if (typeof cleanup === 'function') cleanup()
      }
      effectCleanups.push(record)
      return dispose
    },
    resources: {
      register(provider) {
        if (providers.has(provider.protocol)) throw new Error('duplicate provider ' + provider.protocol)
        providers.set(provider.protocol, provider)
        return () => { providers.delete(provider.protocol) }
      },
    },
    sidebarRightTabs: {
      register(definition) {
        if (tabs.has(definition.kind)) throw new Error('duplicate kind ' + definition.kind)
        tabs.set(definition.kind, definition)
        return () => { tabs.delete(definition.kind) }
      },
    },
    slots: {
      inject(key, callback) {
        const cleanup = callback()
        return () => { if (typeof cleanup === 'function') cleanup() }
      },
      register(registration, component) {
        if (slots.has(registration.key)) throw new Error('duplicate slot key ' + registration.key)
        slots.set(registration.key, { registration, component })
        return () => { slots.delete(registration.key) }
      },
    },
    get(key) {
      return key === 'sidebarRight' ? sidebar : undefined
    },
  }
  return { ctx, providers, tabs, slots, effectCleanups, sidebarCalls, sidebar }
}

function createSidebar(harness, options = {}) {
  return createCielSidebar({
    React: harness.React,
    Tag: options.Tag === undefined ? createTag(harness) : options.Tag,
    ...(options.Button === undefined ? {} : { Button: options.Button }),
  })
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

/** Collect every frame of one provider stream. */
async function frames(stream) {
  const out = []
  for await (const frame of stream) out.push(frame)
  return out
}

/** Mount one registered body with fake standard props. */
function mountBody(harness, mock, kind, { params, snapshot, faceExtra } = {}) {
  const definition = mock.tabs.get(kind)
  assert.ok(definition, 'tab type registered for ' + kind)
  const entry = mock.slots.get(definition.id)
  assert.ok(entry, 'body registered for ' + kind)
  const face = typeof entry.registration.inject === 'function' ? entry.registration.inject('s1') : {}
  // A function snapshot lets one mount follow an async loading -> live load.
  const readSnapshot = typeof snapshot === 'function' ? snapshot : () => snapshot
  const first = readSnapshot()
  assert.equal(typeof first.address, 'string', 'mountBody needs the resource address')
  const actionCalls = []
  const actions = {
    calls: actionCalls,
    openResource(address, options) { actionCalls.push({ address, options }) },
    openTab() {},
    close() {},
  }
  const tab = {
    id: 'tab-1',
    kind,
    contentId: first.address,
    navigation: { address: first.address, params, revision: 1 },
    visible: true,
    signal: new AbortController().signal,
    actions,
  }
  const tree = harness.mount(entry.component, {
    ...face,
    ...faceExtra,
    sessionId: 's1',
    useTabInfo: () => ({ sidebar: { expanded: true, fullscreen: false }, panel: { id: 'pane-1' }, tab }),
    useResource: () => readSnapshot(),
  })
  return { tree, tab, face, actions, component: entry.component, registration: entry.registration }
}

const live = (address, value) => ({ address, status: 'live', value, failure: undefined })
const failed = (address, failure) => ({ address, status: 'failed', value: undefined, failure })

test('advice addresses round-trip opaque identities and reject foreign resource types', () => {
  assert.deepEqual(parseCielAddress(adviceAddress('s 1/2', 'tool:a?b')), { protocol: CIEL_ADVICE, sessionId: 's 1/2', recordId: 'tool:a?b' })
  for (const address of ['dsh-resource://ciel-review/session/s/r', 'dsh-resource://ciel-evidence/session/s/r/e', adviceAddress('s','c')+'?q=x', adviceAddress('s','c')+'#fragment', 'dsh-resource://ciel-advice/session/s/%xx', 'dsh-resource://u:p@ciel-advice/session/s/c']) assert.equal(parseCielAddress(address), undefined)
})
test('native advice install and disposal own exactly one provider, kind and body', () => {
  const sidebar = createSidebar(createRenderer()), mock = createMockContext()
  const uninstall = sidebar.install(mock.ctx, { call: async () => ({ ok: true, advice: {} }) })
  assert.equal(mock.providers.size, 1); assert.equal(mock.tabs.size, 1); assert.equal(mock.slots.size, 1)
  assert.equal(sidebar.install(mock.ctx, {}), uninstall)
  assert.deepEqual(sidebar.openAdvice('s','tool:c',{itemIndex:2}), {ok:true,address:adviceAddress('s','tool:c')})
  assert.deepEqual(mock.sidebarCalls[0].options, {kind:CIEL_ADVICE,params:{itemIndex:2}})
  sidebar.dispose(); sidebar.dispose()
  assert.equal(mock.providers.size,0); assert.equal(mock.tabs.size,0); assert.equal(mock.slots.size,0)
  assert.equal(sidebar.openAdvice('s','c').ok,false)
})
// The sidebar catches listing failures, including thrown assertions. Observe
// every method outside the RPC callback after the effect has settled.
async function mountReadOnlySnapshot(options) {
  const harness = createRenderer(), mock = createMockContext()
  const methods = []
  createSidebar(harness).install(mock.ctx, {
    call: async method => {
      methods.push(method)
      return { ok: true, items: [] }
    },
  })
  const mounted = mountBody(harness, mock, CIEL_ADVICE, options)
  await flush()
  assert.deepEqual(methods, ['listSessionAdvice'])
  return mounted
}

test('failed advice resources never render a stale successful payload', async () => {
  const { tree } = await mountReadOnlySnapshot({snapshot:{address:adviceAddress('s','c'),status:'failed',value:{advice:{text:'STALE'}},failure:{code:'fixture',message:'read failed'}}})
  assert.match(tree.text,/read failed/); assert.doesNotMatch(tree.text,/STALE/)
})

test('saved advice renders parsed ideas, raw disclosure, issues, model provenance and focused item', async () => {
  const advice={callId:'tool:c',sessionId:'s',kind:'tool',createdAt:1,text:'Original reply',items:[{tier:'high',title:'Idea',framing:'Frame',pitfalls:'Risk',verificationTarget:'Check locally'}],issues:['Parse warning'],modelUsage:{used:[{provider:'p',model:'m'}]}}
  const { tree } = await mountReadOnlySnapshot({params:{itemIndex:0},snapshot:live(adviceAddress('s','tool:c'),{advice})})
  for(const value of ['Original reply','Idea','Frame','Risk','Check locally','Parse warning','p/m','不是核实过的证据'])assert.ok(tree.text.includes(value),value)
  assert.equal(tree.all(n=>n.props['data-ciel-advice-item']!==undefined).length,1)
  assert.ok(tree.find(n=>n.type==='details'&&n.props['data-ciel-advice-raw']!==undefined))
  assert.equal(tree.find(n=>n.props['data-ciel-focus']!==undefined).dom.scrollCalls.length,1)
})
test('unstructured legacy advice displays original text without a duplicate disclosure', async () => {
  const { tree } = await mountReadOnlySnapshot({snapshot:live(adviceAddress('s','command:c'),{advice:{kind:'command',text:'Legacy original',items:[],issues:[]}})})
  assert.match(tree.text,/Legacy original/)
  assert.equal(tree.all(n=>n.props['data-ciel-advice-text']!==undefined).length,1)
  assert.equal(tree.find(n=>n.type==='details'),undefined)
})
test('saved Gemini Decision advice shows limited context and incomplete checks without rechecking', async () => {
  const decision={mode:'shadow',scope:'provided-context',requestedModel:'decision-fixture',status:'partial',requestCount:1,elapsedMs:5,omittedChecks:1,usage:{inputTokens:30,outputTokens:4},checks:[{id:'a1',status:'completed',relation:'contradicts',confidence:0.8,probabilities:{supports:0.1,contradicts:0.8,insufficient:0.1}},{id:'a2',status:'skipped',reason:'input-too-large'}]}
  const { tree } = await mountReadOnlySnapshot({snapshot:live(adviceAddress('s','tool:c'),{advice:{text:'Original reply',decision}})})
  assert.match(tree.text,/仅对照本次传入的背景/)
  assert.match(tree.text,/建议 1：背景冲突/)
  assert.match(tree.text,/建议 2：未检查.*大小限制/)
  assert.match(tree.text,/另有 1 条建议未检查/)
  assert.ok(tree.text.includes("输入 30 / 输出 4 tokens"))
})
test('legacy jev records render with a historical provenance label and never as Gemini', async () => {
  const jev={mode:'shadow',scope:'provided-context',requestedModel:'jev-fixture',status:'completed',requestCount:1,elapsedMs:5,omittedChecks:0,checks:[{id:'a1',status:'completed',relation:'supports',confidence:0.9,probabilities:{supports:0.9,contradicts:0.05,insufficient:0.05}}]}
  const { tree } = await mountReadOnlySnapshot({snapshot:live(adviceAddress('s','tool:c'),{advice:{text:'Legacy reply',jev}})})
  assert.match(tree.text,/历史 Jev 顾问建议检查/)
  assert.doesNotMatch(tree.text,/Gemini Decision 顾问建议检查/)
  assert.match(tree.text,/建议 1：背景支持/)
})

// ── fixtures: one record per Decision generation, plus Host summary rows ──

/**
 * A v2 multi-axis record that satisfies the shared protocol validator. The
 * probabilities add up exactly, so a rendering assertion can name a number.
 */
function v2Decision(over = {}) {
  return {
    v: 2, mode: 'shadow', scope: 'provided-context', policyVersion: 'ciel-decision-v2.0', depth: 'standard',
    requestedModel: 'gemini-fixture', status: 'completed', requestCount: 1, elapsedMs: 812, omittedChecks: 0,
    usage: { inputTokens: 1200, outputTokens: 340 },
    inputCoaching: { draftApproval: true, weakGrounding: false },
    checks: [
      {
        id: 'a1', status: 'completed', relation: 'contradicts', confidence: 0.82,
        probabilities: { supports: 0.11, contradicts: 0.82, insufficient: 0.07 },
        signals: ['constraint-conflict', 'assumption-unverified'],
        conflictingConstraints: ['不得改动 plugin/*.js'],
        metrics: {
          applicablePremise: { noul: 0.9, confidence: 0.7 },
          premiseSupport: { score: 2, maxScore: 3, confidence: 0.66, probabilities: { 0: 0.05, 1: 0.12, 2: 0.43, 3: 0.4 } },
        },
      },
      { id: 'a2', status: 'skipped', reason: 'input-too-large' },
    ],
    ...over,
  }
}

/** A v1 single-relation record: the v key must stay absent, that is how v1 is read. */
function v1Decision(relation = 'supports') {
  return {
    mode: 'shadow', scope: 'provided-context', requestedModel: 'decision-v1', status: 'completed',
    requestCount: 1, elapsedMs: 41, omittedChecks: 0,
    checks: [{ id: 'a1', status: 'completed', relation, confidence: 0.9, probabilities: { supports: 0.9, contradicts: 0.05, insufficient: 0.05 } }],
  }
}

/** One row exactly as the Host listSessionAdvice returns it. */
const summary = (callId, createdAt, extra = {}) => ({
  callId, kind: 'tool', createdAt, itemCount: 1, titles: ['标题 ' + callId], conflictCount: 0, hasPreamble: false, decisionStatus: 'completed', ...extra,
})

/** Mount one live record with an in-session listing that answers with rows. */
async function mountWithListing(harness, mock, address, advice, rows) {
  const calls = []
  const sidebar = createSidebar(harness)
  sidebar.install(mock.ctx, {
    call: async (method, request) => {
      calls.push({ method, request })
      return method === 'listSessionAdvice' ? { ok: true, items: rows } : { ok: false, error: 'unsupported method' }
    },
  })
  mountBody(harness, mock, CIEL_ADVICE, { snapshot: live(address, { advice }) })
  await flush()
  return { sidebar, calls, tree: harness.rerender() }
}

const pillsOf = tree => tree.all(node => node.props['data-ciel-session-advice-pill'] !== undefined)
const tagsOf = tree => tree.all(node => node.props['data-ciel-tag'] !== undefined)

// ── tier tone, scrolling, switcher, preamble ────────────────────────────

test('idea tiers mark high as success and reserve danger for conflicts', () => {
  const harness = createRenderer(), sidebar = createSidebar(harness), mock = createMockContext()
  sidebar.install(mock.ctx, { call: async () => ({ ok: true, items: [] }) })
  const advice = { items: [{ tier: 'high', title: '高' }, { tier: 'mid', title: '中' }, { tier: 'low', title: '低' }] }
  const { tree } = mountBody(harness, mock, CIEL_ADVICE, { snapshot: live(adviceAddress('s', 'tool:c'), { advice }) })
  const tones = tagsOf(tree).map(node => node.props['data-ciel-tag'])
  assert.ok(tones.includes('success'), 'high renders in the success tone')
  assert.ok(tones.includes('warning'), 'mid renders in the warning tone')
  assert.equal(tones.includes('danger'), false, 'danger is never an idea tier')
  assert.ok(tree.text.includes('高'))
})

test('the focused idea scrolls only once the asynchronous load turns live', () => {
  const harness = createRenderer(), sidebar = createSidebar(harness), mock = createMockContext()
  sidebar.install(mock.ctx, { call: async () => ({ ok: true, items: [] }) })
  const address = adviceAddress('s', 'tool:c')
  let snapshot = { address, status: 'loading', value: undefined, failure: undefined }
  const { tree } = mountBody(harness, mock, CIEL_ADVICE, { params: { itemIndex: 1 }, snapshot: () => snapshot })
  assert.equal(tree.find(node => node.props['data-ciel-focus'] !== undefined), undefined)
  assert.match(tree.text, /正在读取顾问记录/)
  snapshot = live(address, { advice: { items: [{ title: 'A' }, { title: 'B' }] } })
  const loaded = harness.rerender()
  const focused = loaded.find(node => node.props['data-ciel-focus'] !== undefined)
  assert.ok(focused, 'the focused idea exists after the load')
  assert.equal(focused.props['data-ciel-advice-item'], '1')
  assert.deepEqual(focused.dom.scrollCalls, [{ block: 'nearest' }])
})

test('switching to another record in the same tab scrolls to its own focused idea', () => {
  const harness = createRenderer(), sidebar = createSidebar(harness), mock = createMockContext()
  sidebar.install(mock.ctx, { call: async () => ({ ok: true, items: [] }) })
  const first = adviceAddress('s', 'tool:c1'), second = adviceAddress('s', 'tool:c2')
  let snapshot = live(first, { advice: { items: [{ title: 'A' }, { title: 'B' }] } })
  const { tree, tab } = mountBody(harness, mock, CIEL_ADVICE, { params: { itemIndex: 0 }, snapshot: () => snapshot })
  assert.equal(tree.find(node => node.props['data-ciel-focus'] !== undefined).dom.scrollCalls.length, 1)
  tab.contentId = second
  tab.navigation = { address: second, params: { itemIndex: 1 }, revision: 2 }
  snapshot = live(second, { advice: { items: [{ title: 'C' }, { title: 'D' }] } })
  const switched = harness.rerender()
  const focused = switched.find(node => node.props['data-ciel-focus'] !== undefined)
  assert.equal(focused.props['data-ciel-advice-item'], '1')
  assert.equal(focused.dom.scrollCalls.length, 1, 'the second record scrolls exactly once')
})

test('the session switcher lists this session and opens the record it names', async () => {
  const harness = createRenderer(), mock = createMockContext()
  const rows = [
    summary('tool:c2', 2000, { titles: ['第二条'], conflictCount: 1, hasPreamble: true, decisionStatus: 'partial' }),
    summary('tool:c1', 1000),
  ]
  const address = adviceAddress('s', 'tool:c2')
  const { calls, tree } = await mountWithListing(harness, mock, address, { items: [{ title: '当前' }] }, rows)
  assert.deepEqual(calls, [{ method: 'listSessionAdvice', request: { sessionId: 's' } }])
  assert.ok(tree.text.includes('本会话咨询记录（2）'))
  const pills = pillsOf(tree)
  assert.deepEqual(pills.map(pill => pill.props['data-ciel-session-advice-pill']), ['tool:c1', 'tool:c2'], 'oldest first')
  assert.equal(pills[1].props['data-ciel-current'], '', 'the open record is the current pill')
  assert.equal(pills[0].props['data-ciel-current'], undefined)
  assert.equal(pills[1].props['aria-current'], 'true')
  const headAt = tree.elements.indexOf(tree.find(node => node.props['data-ciel-advice-head'] !== undefined))
  const navAt = tree.elements.indexOf(tree.find(node => node.props['data-ciel-session-advice'] !== undefined))
  assert.ok(headAt >= 0 && navAt > headAt, 'the switcher sits below the header')
  tree.click(pills[0])
  assert.deepEqual(mock.sidebarCalls.map(call => call.address), [adviceAddress('s', 'tool:c1')])
  assert.deepEqual(mock.sidebarCalls[0].options, { kind: CIEL_ADVICE })
  tree.click(pills[1])
  assert.equal(mock.sidebarCalls.length, 1, 'clicking the open record navigates nowhere')
})

test('a full history window labels recent consultations and keeps its current record highlighted', async () => {
  const rows = Array.from({ length: 50 }, (_, i) => summary('tool:c' + (50 - i), 50 - i))
  const { tree } = await mountWithListing(createRenderer(), createMockContext(), adviceAddress('s', 'tool:c50'), {}, rows)
  const label = tree.find(n => n.props['data-ciel-session-advice-label'] !== undefined)
  assert.equal(tree.textOf(label), '最近 50 条咨询')
  assert.doesNotMatch(tree.text, /本会话咨询记录（50）/)
  const current = pillsOf(tree).filter(pill => pill.props['aria-current'] === 'true')
  assert.equal(current.length, 1)
  assert.equal(current[0].props['data-ciel-session-advice-pill'], 'tool:c50')
  assert.match(current[0].props['aria-label'], /最近 50 条咨询/)
  assert.equal(pillsOf(tree).length, 5)
})

test('an older open record stays pinned outside the latest 50 without renumbering them', async () => {
  const rows = Array.from({ length: 50 }, (_, i) => summary('tool:c' + (50 - i), 50 - i))
  const harness = createRenderer(), mock = createMockContext()
  const { tree } = await mountWithListing(harness, mock, adviceAddress('s', 'tool:old'), {}, rows)
  const assertPinned = (view, count) => {
    const pills = pillsOf(view)
    assert.equal(pills.length, count + 1)
    assert.equal(pills[0].props['data-ciel-session-advice-pill'], 'tool:old')
    assert.equal(pills[0].props['data-ciel-current'], '')
    assert.equal(pills[0].props['aria-current'], 'true')
    assert.match(view.textOf(pills[0]), /当前记录.*最近 50 条/)
    assert.ok(pills.slice(1).every(pill => !pill.props['aria-current']))
    assert.equal(pills[1].props['data-ciel-session-advice-pill'], 'tool:c1')
    assert.match(pills[1].props['aria-label'], /^最近 50 条咨询中的第 1 条/)
    assert.match(view.textOf(pills[1]), /^近期 #1标题/)
    assert.ok(view.text.includes('最近 50 条咨询'))
    assert.doesNotMatch(view.text, /最近 51 条|本会话咨询记录（5[01]）/)
  }
  assertPinned(tree, 5)
  tree.click(pillsOf(tree)[0])
  assert.deepEqual(mock.sidebarCalls, [])
  tree.click(tree.find(n => n.props['data-ciel-session-advice-toggle'] !== undefined))
  const expanded = harness.rerender()
  assertPinned(expanded, 50)
  assert.match(pillsOf(expanded).at(-1).props['aria-label'], /^最近 50 条咨询中的第 50 条/)
  expanded.click(pillsOf(expanded).at(-1))
  assert.deepEqual(mock.sidebarCalls.map(call => call.address), [adviceAddress('s', 'tool:c50')])
})

test('one consultation or an unavailable listing never renders a switcher', async () => {
  const harness = createRenderer(), mock = createMockContext()
  const address = adviceAddress('s', 'tool:c1')
  const single = await mountWithListing(harness, mock, address, { items: [{ title: 'A' }] }, [summary('tool:c1', 1000)])
  assert.equal(single.tree.find(node => node.props['data-ciel-session-advice'] !== undefined), undefined)

  const failingHarness = createRenderer(), failingMock = createMockContext()
  const sidebar = createSidebar(failingHarness)
  sidebar.install(failingMock.ctx, {
    call: async () => ({ ok: false, error: '顾问历史不可用', code: 'CIEL_ADVICE_LIST_UNAVAILABLE' }),
  })
  mountBody(failingHarness, failingMock, CIEL_ADVICE, { snapshot: live(address, { advice: { items: [{ title: 'A' }] } }) })
  await flush()
  const body = failingHarness.rerender()
  assert.equal(body.find(node => node.props['data-ciel-session-advice'] !== undefined), undefined)
  assert.ok(body.text.includes('A'), 'the record itself still renders')
})

test('the switcher collapses past five rows but never hides the open record', async () => {
  const rows = []
  for (let index = 1; index <= 6; index += 1) rows.push(summary('tool:c' + index, index * 1000))
  const harness = createRenderer(), mock = createMockContext()
  const first = await mountWithListing(harness, mock, adviceAddress('s', 'tool:c1'), { items: [{ title: 'A' }] }, rows)
  assert.equal(pillsOf(first.tree).length, 5)
  const toggle = first.tree.find(node => node.props['data-ciel-session-advice-toggle'] !== undefined)
  assert.ok(toggle)
  assert.equal(toggle.props['aria-expanded'], 'false')
  assert.ok(first.tree.text.includes('展开全部（6）'))
  first.tree.click(toggle)
  const expanded = harness.rerender()
  assert.equal(pillsOf(expanded).length, 6)
  const collapse = expanded.find(node => node.props['data-ciel-session-advice-toggle'] !== undefined)
  assert.equal(collapse.props['aria-expanded'], 'true')
  expanded.click(collapse)
  assert.equal(pillsOf(harness.rerender()).length, 5)

  const lastHarness = createRenderer(), lastMock = createMockContext()
  const last = await mountWithListing(lastHarness, lastMock, adviceAddress('s', 'tool:c6'), { items: [{ title: 'A' }] }, rows)
  assert.equal(pillsOf(last.tree).length, 5)
  assert.equal(pillsOf(last.tree).at(-1).props['aria-current'], 'true')
  last.tree.click(last.tree.find(n => n.props['data-ciel-session-advice-toggle'] !== undefined))
  const all = lastHarness.rerender()
  assert.equal(pillsOf(all).length, 6)
  all.click(all.find(n => n.props['data-ciel-session-advice-toggle'] !== undefined))
  assert.equal(pillsOf(lastHarness.rerender()).length, 5, 'the newest record can also collapse the list')
})

test('a declared knowledge gap becomes its own banner and a redacted record is labelled', () => {
  const harness = createRenderer(), sidebar = createSidebar(harness), mock = createMockContext()
  sidebar.install(mock.ctx, { call: async () => ({ ok: true, items: [] }) })
  const gap = '我没有读到最新实现，请以下方方向为假设。'
  const advice = { recordStatus: 'redacted', preamble: gap, items: [{ tier: 'high', title: 'A' }] }
  const { tree } = mountBody(harness, mock, CIEL_ADVICE, { snapshot: live(adviceAddress('s', 'tool:c'), { advice }) })
  const banner = tree.find(node => node.props['data-ciel-advice-preamble'] !== undefined)
  assert.ok(banner, 'the banner exists')
  assert.equal(banner.props.role, 'note')
  assert.ok(tree.textOf(banner).includes('顾问声明的知识缺口'))
  assert.ok(tree.textOf(banner).includes(gap))
  assert.ok(tree.text.includes('已脱敏保存'))
  const gapAt = tree.elements.indexOf(banner)
  const itemsAt = tree.elements.indexOf(tree.find(node => node.props['data-ciel-advice-items'] !== undefined))
  assert.ok(gapAt >= 0 && itemsAt > gapAt, 'the banner sits above the ideas')

  const plainHarness = createRenderer(), plainSidebar = createSidebar(plainHarness), plainMock = createMockContext()
  plainSidebar.install(plainMock.ctx, { call: async () => ({ ok: true, items: [] }) })
  const plain = mountBody(plainHarness, plainMock, CIEL_ADVICE, { snapshot: live(adviceAddress('s', 'tool:c'), { advice: { items: [] } }) })
  assert.equal(plain.tree.find(node => node.props['data-ciel-advice-preamble'] !== undefined), undefined)
})

// ── Decision generations: v2 measurements, v1 relation, legacy jev ──────

test('a v2 record renders every axis, the input coaching and the per-idea disclosure', () => {
  const decision = v2Decision()
  assert.equal(isAdvisorDecision(decision), true, '记录应满足共享 v2 契约')
  const harness = createRenderer(), sidebar = createSidebar(harness), mock = createMockContext()
  sidebar.install(mock.ctx, { call: async () => ({ ok: true, items: [] }) })
  const advice = { text: 'Original reply', decision, items: [{ tier: 'high', title: '建议一' }, { tier: 'mid', title: '建议二' }] }
  const { tree } = mountBody(harness, mock, CIEL_ADVICE, { snapshot: live(adviceAddress('s', 'tool:c'), { advice }) })
  const panel = tree.find(node => node.props['data-ciel-advisor-decision'] !== undefined)
  assert.ok(panel, 'the panel exists')
  assert.equal(panel.props['data-ciel-decision-version'], '2')
  assert.ok(tree.textOf(panel).includes('违反约束 1 项'), 'the summary counts the hard-constraint conflict')
  assert.ok(tree.textOf(panel).includes('背景冲突 1 项'))
  assert.ok(tree.text.includes('这次提问更像在请顾问认可既定方案'), 'the input coaching is shown')
  assert.equal(tree.text.includes('这次提问附带的已核实事实偏少'), false, 'a false coaching flag stays silent')
  assert.ok(tree.text.includes('标准多维体检'))
  assert.ok(tree.text.includes('策略 ciel-decision-v2.0'))
  assert.ok(tree.text.includes('输入 1200 / 输出 340 tokens'))
  assert.ok(tree.text.includes('建议 2：未检查（问题、背景和建议超过单次检查大小限制）'))
  assert.ok(tree.text.includes('仅对照本次传入的背景'))

  const tones = tagsOf(tree)
  assert.ok(tones.some(node => node.props['data-ciel-tag'] === 'danger' && tree.textOf(node) === '违反约束'))
  assert.ok(tones.some(node => node.props['data-ciel-tag'] === 'danger' && tree.textOf(node) === '背景冲突'))
  assert.ok(tones.some(node => node.props['data-ciel-tag'] === 'warning' && tree.textOf(node) === '前提待核实'))

  const block = tree.find(node => node.props['data-ciel-advice-decision'] !== undefined)
  assert.equal(block.props['data-ciel-advice-decision'], 'a1')
  const constraints = tree.find(node => node.props['data-ciel-advice-constraints'] !== undefined)
  assert.ok(constraints, 'the conflicting constraint list exists')
  assert.ok(tree.textOf(constraints).includes('不得改动 plugin/*.js'))

  const disclosures = tree.all(node => node.type === 'details' && node.props['data-ciel-decision-details'] !== undefined)
  assert.equal(disclosures.length, 1, 'the panel does not duplicate the per-idea disclosure')
  assert.equal(disclosures[0].props['data-ciel-decision-details'], 'a1')
  assert.ok(tree.text.includes('Decision 测量详情'))
  assert.ok(tree.text.includes('判定为「是」的概率 90% · 置信 70%'))
  assert.ok(tree.text.includes('期望 2.18 / 3 · 判定 2 · 置信 66%'))
  assert.equal(tree.all(node => node.props['data-ciel-score-level'] !== undefined).length, 4, 'four score levels')
  assert.ok(tree.text.includes('语义概率只反映与本次传入背景的一致程度，不是外部事实正确率。'))
})

test('a v1 record keeps its single relation line and never fakes a measurement disclosure', () => {
  const decision = v1Decision('supports')
  assert.equal(isAdvisorDecision(decision), true, '记录应满足共享 v1 契约')
  const harness = createRenderer(), sidebar = createSidebar(harness), mock = createMockContext()
  sidebar.install(mock.ctx, { call: async () => ({ ok: true, items: [] }) })
  const advice = { text: 'Original reply', decision, items: [{ tier: 'mid', title: '建议一' }] }
  const { tree } = mountBody(harness, mock, CIEL_ADVICE, { snapshot: live(adviceAddress('s', 'tool:c'), { advice }) })
  assert.ok(tree.text.includes('建议 1：背景支持'))
  assert.equal(tree.all(node => node.props['data-ciel-decision-details'] !== undefined).length, 0)
  assert.equal(tree.all(node => node.props['data-ciel-advice-decision'] !== undefined).length, 0, 'a supported idea needs no signal block')
  const panel = tree.find(node => node.props['data-ciel-advisor-decision'] !== undefined)
  assert.equal(panel.props['data-ciel-decision-version'], '1')
  assert.equal(advisorDecisionSummary(decision), 'Gemini Decision 顾问建议检查 · 已完成')
})

test('a historical jev record still renders its relation signal and keeps the read-only label', () => {
  const jev = v1Decision('contradicts')
  const harness = createRenderer(), sidebar = createSidebar(harness), mock = createMockContext()
  sidebar.install(mock.ctx, { call: async () => ({ ok: true, items: [] }) })
  const advice = { text: 'Legacy reply', jev, items: [{ tier: 'mid', title: '旧建议' }] }
  const { tree } = mountBody(harness, mock, CIEL_ADVICE, { snapshot: live(adviceAddress('s', 'tool:c'), { advice }) })
  assert.ok(tree.text.includes('历史 Jev 顾问建议检查（旧版，仅只读）'))
  assert.equal(tree.text.includes('Gemini Decision 顾问建议检查'), false)
  const tones = tagsOf(tree)
  assert.ok(tones.some(node => node.props['data-ciel-tag'] === 'danger' && tree.textOf(node) === '背景冲突'))
  assert.equal(tree.all(node => node.props['data-ciel-decision-details'] !== undefined).length, 0)
})

test('an unreadable Decision payload reports the failure instead of rendering measurements', () => {
  const harness = createRenderer(), sidebar = createSidebar(harness), mock = createMockContext()
  sidebar.install(mock.ctx, { call: async () => ({ ok: true, items: [] }) })
  const advice = { text: 'Original', items: [{ tier: 'high', title: 'A' }], decision: { v: 2, status: 'completed' } }
  const { tree } = mountBody(harness, mock, CIEL_ADVICE, { snapshot: live(adviceAddress('s', 'tool:c'), { advice }) })
  assert.ok(tree.text.includes('结果无法解析'))
  assert.equal(tree.all(node => node.props['data-ciel-decision-details'] !== undefined).length, 0)
  assert.equal(tree.all(node => node.props['data-ciel-advice-decision'] !== undefined).length, 0)
})

test('adviceSignalTags keeps its exported shape and ranks conflicts ahead of weaker signals', () => {
  const decision = v2Decision()
  const tags = adviceSignalTags(decision, 0, 8)
  assert.deepEqual(tags.map(tag => tag.signal), ['constraint-conflict', 'context-conflict', 'assumption-unverified'])
  assert.deepEqual(tags.map(tag => tag.tone), ['danger', 'danger', 'warning'])
  assert.deepEqual(tags.map(tag => tag.text), ['违反约束', '背景冲突', '前提待核实'])
  assert.deepEqual(adviceSignalTags(decision, 0).map(tag => tag.signal), ['constraint-conflict', 'context-conflict'], '默认上限保留最强两个信号')
  assert.equal(adviceSignalTags(decision, 0, 2).length, 2)
  assert.deepEqual(adviceSignalTags(decision, 1), [], 'a skipped check contributes no signal')
  assert.deepEqual(adviceSignalTags(decision, 9), [], 'an unknown idea contributes no signal')
  assert.deepEqual(adviceSignalTags(decision, -1), [])
  assert.deepEqual(adviceSignalTags(null, 0), [])
})

test('adviceDecisionBlock keeps its exported signature and honours chip and details options', () => {
  const React = createRenderer().React
  const h = React.createElement
  const decision = v2Decision()
  const chips = []
  const block = adviceDecisionBlock(h, decision, 0, {
    chip: (tone, text, key) => { chips.push({ tone, text, key }); return h('span', { key }, text) },
  })
  assert.equal(block.props['data-ciel-advice-decision'], 'a1')
  assert.deepEqual(chips.map(chip => chip.text), ['违反约束', '背景冲突', '前提待核实'])
  assert.equal(chips[0].key, 'constraint-conflict')
  const childrenOf = element => (Array.isArray(element.props.children) ? element.props.children : [element.props.children])
  assert.equal(childrenOf(block).filter(node => node !== null && node.type === 'details').length, 1)
  const without = adviceDecisionBlock(h, decision, 0, { details: false })
  assert.equal(childrenOf(without).filter(node => node !== null && node.type === 'details').length, 0)
  assert.equal(adviceDecisionBlock(h, decision, 9), null)
  assert.equal(adviceDecisionBlock(h, null, 0), null)

  const partial = v2Decision({ checks: [{ id: 'a1', status: 'partial' }] })
  assert.equal(isAdvisorDecision(partial), true, 'a partial check with no axes is a valid v2 record')
  const partialBlock = adviceDecisionBlock(h, partial, 0)
  assert.equal(partialBlock.props['data-ciel-advice-decision'], 'a1')
  assert.equal(partialBlock.props['data-ciel-advice-decision-partial'], '')
  assert.ok(JSON.stringify(childrenOf(partialBlock)).includes('部分维度未完成'))
})

test('loading, missing, malformed and empty resources each keep their own state panel', () => {
  const cases = [
    { snapshot: { address: adviceAddress('s', 'c'), status: 'loading', value: undefined, failure: undefined }, state: 'loading', text: /正在读取顾问记录/ },
    { snapshot: { address: adviceAddress('s', 'c'), status: 'none', value: undefined, failure: undefined }, state: 'none', text: /未注册/ },
    { snapshot: live('dsh-resource://ciel-review/session/s/c', {}), state: 'malformed', text: /无法解析的资源地址/ },
    { snapshot: live(adviceAddress('s', 'c'), { advice: null }), state: 'malformed', text: /顾问记录为空/ },
  ]
  for (const item of cases) {
    const harness = createRenderer(), sidebar = createSidebar(harness), mock = createMockContext()
    sidebar.install(mock.ctx, { call: async () => ({ ok: true, items: [] }) })
    const { tree } = mountBody(harness, mock, CIEL_ADVICE, { snapshot: item.snapshot })
    const panel = tree.find(node => node.props['data-ciel-state'] !== undefined)
    assert.ok(panel, 'a state panel renders for ' + item.state)
    assert.equal(panel.props['data-ciel-state'], item.state)
    assert.match(tree.text, item.text)
    assert.equal(tree.find(node => node.props['data-ciel-advice'] !== undefined), undefined, 'no advice body leaks through')
  }
})
