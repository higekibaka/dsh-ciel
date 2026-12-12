import { resolvedConfig } from './config-fixture.js'
import { test } from 'node:test'
import { stripRenderedDecisionHeader, childErrorDetail } from '../advisor-content.js'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { apply, Config, parseAdvisorItems, migrateLegacyAdvisorSettings, settingsUserSection } from '../index.js'

test('Config resolves schema defaults', () => {
  const value = resolvedConfig({})
  assert.equal(value.provider, 'kimi-coding')
  assert.equal(value.model, 'kimi-for-coding')
  assert.equal(value.maxTokens, 4096)
  assert.equal(value.maxCallsPerTurn, 3)
  assert.equal(value.requireExploration, true)
  assert.equal(value.reasoningEffort, 'provider')
})

test('planning reminder discloses the original user text and its bound', () => {
  assert.match(Config.dict.decisionReminderEnabled.meta.description,
    /将最新用户消息原文（最多 6,000 字符）发送至所配置的 Decision 接口/)
})

test('step 1 profiles the latest real request message without waiting for the log or the network', async t => {
  const ctx = new Context()
  const config = resolvedConfig({ decisionReminderEnabled: true, decisionApiKey: 'fixture' })
  const owner = ctx.plugin({ name: 'profile-fallback', apply: c => apply(c, config) })
  await owner.await()
  t.after(() => owner.dispose())
  const tasks = []
  t.mock.method(globalThis, 'fetch', (_, init) => {
    tasks.push(JSON.parse(JSON.parse(init.body).input[0].text).text)
    return new Promise(() => {}) // A pending profile must not delay the caller.
  })
  const events = [{ type: 'turn/start', data: { turn: 1 } }]
  const agent = { id: 'step-one', session: { snapshotEvents: () => events } }
  const tick = () => new Promise(resolve => setImmediate(resolve))
  const request = async messages => {
    const pending = ctx.waterfall(ctx, 'agent/request', { agent, step: 1, messages }, async () => 'continued')
    assert.equal(await Promise.race([pending, tick()]), 'continued')
    await tick()
  }
  const user = content => ({ role: 'user', content })
  const text = value => ({ type: 'text', text: value })
  const injected = [user('<system-reminder>private instructions</system-reminder>'),
    user('Current runtime context (replaces previous):\nprivate path'),
    { ...user('Do not forward this plugin message'), source: { kind: 'plugin' } },
    { ...user('Host-only session information'), source: { kind: 'runtime-context' } },
    { role: 'assistant', content: 'Not a user message' }]
  await request(injected)
  assert.deepEqual(tasks, [])
  const task = 'Compare two approaches to storage migration.'
  await request([user('Earlier request to ignore'), user([text(task + '<system-reminder>hidden</system-reminder>'),
    text('Current runtime context:\nprivate path')]), ...injected])
  assert.deepEqual(tasks, [task])
  const logged = { type: 'user/message', data: user('Choose an API versioning strategy.') }
  events.push(logged)
  await request([user('Do not request a second profile.')])
  assert.deepEqual(tasks, [task])
  events.push({ type: 'turn/start', data: { turn: 2 } }, logged)
  await request([user('The event log must take precedence.')])
  assert.deepEqual(tasks, [task, logged.data.content])
  events.push({ type: 'turn/start', data: { turn: 3 } })
  await request([user('Previous ordinary user message'), user('Bearer ' + 'A'.repeat(32))])
  assert.deepEqual(tasks, [task, logged.data.content])
  events.push({ type: 'turn/start', data: { turn: 4 } })
  const last = 'Evaluate two approaches to API compatibility.'
  await request([user('<system-reminder>\nCurrent runtime context:\nprivate\n</system-reminder>\n' + last)])
  assert.deepEqual(tasks, [task, logged.data.content, last])
})

test('Config admits every documented effort level on the advisor pipeline', () => {
  const levels = ['provider', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  for (const level of levels) {
    const value = resolvedConfig({ reasoningEffort: level })
    assert.equal(value.reasoningEffort, level)
    }
})

test('Config rejects an unknown effort level', () => {
  assert.throws(() => resolvedConfig({ reasoningEffort: 'ludicrous' }))
})

// ── parseAdvisorItems ────────────────────────────────────────────────────

const ADVISOR_DOC = [
  '前言：可以忽略。',
  '## [high] 先看锁的粒度',
  'framing: 把状态机而不是回调当成主结构',
  'pitfalls: 双检锁在 TS 里没有意义',
  'verification_target: 并发 100 次写入无丢更新',
  '',
  '## [low] 顺手统一命名',
  'framing: 词汇表先于代码',
].join('\n')

test('parseAdvisorItems parses tiered items with their fields', () => {
  const { items, issues } = parseAdvisorItems(ADVISOR_DOC)
  assert.equal(items.length, 2)
  assert.equal(items[0].tier, 'high')
  assert.equal(items[0].title, '先看锁的粒度')
  assert.equal(items[0].framing, '把状态机而不是回调当成主结构')
  assert.equal(items[0].pitfalls, '双检锁在 TS 里没有意义')
  assert.equal(items[0].verificationTarget, '并发 100 次写入无丢更新')
  assert.equal(items[1].pitfalls, '')
  // item 2 carries no verification_target — exactly the reported issue:
  assert.deepEqual(issues, ['item 2 ("顺手统一命名") lacks verification_target'])
})

test('parseAdvisorItems degrades to zero items on unstructured text', () => {
  const { items, issues } = parseAdvisorItems('just prose, no headings')
  assert.deepEqual(items, [])
  assert.deepEqual(issues, [])
})

test('parseAdvisorItems flags the 6-item cap', () => {
  const many = Array.from({ length: 7 }, (_, i) =>
    `## [mid] item ${i}\nframing: f\nverification_target: v`).join('\n')
  const { items, issues } = parseAdvisorItems(many)
  assert.equal(items.length, 7)
  assert.ok(issues.some((issue) => issue.includes('exceeds the 6-item cap')))
})

test('Decision headers are not preamble; offsets and all sections refer to clean text', () => {
  const docs = Array.from({ length: 7 }, (_, i) => '## [low] 条目' + i + '\r\nframing: 内容\r\nverification_target: 目标\r\n')
  const clean = '缺'.repeat(1300) + '\r\n' + docs.join('')
  for (const head of ['[Ciel Gemini Decision 顾问建议检查：completed]', '[Ciel · 顾问建议背景体检：partial]']) {
    const input = head + '\r\n检查摘要\r\n\r\n' + clean
    assert.equal(stripRenderedDecisionHeader(input), clean)
    const parsed = parseAdvisorItems(input)
    assert.equal(parsed.preamble, '缺'.repeat(1200))
    assert.deepEqual(parsed.sections, docs.map((raw, i) => ({
      id: 'a' + (i + 1), tier: 'low', title: '条目' + i, raw, hasFraming: true,
    })))
    assert.equal(parsed.items.length, 7)
    assert.deepEqual(parsed.issues, ['item count 7 exceeds the 6-item cap'])
  }
  assert.equal(stripRenderedDecisionHeader(ADVISOR_DOC), ADVISOR_DOC)
  assert.deepEqual(parseAdvisorItems('just prose'), { items: [], issues: [], preamble: '', sections: [] })
})

test('both fence kinds hide headings and field delimiters, including an unfinished code block', () => {
  for (const mark of ['\x60', '~']) {
    const fence = mark.repeat(4)
    const code = [fence + 'md', '## [low] 示例', 'pitfalls: 假字段', mark.repeat(3), '### [HIGH] 示例二', fence].join('\n')
    const body = ['## [mid] 正文', 'framing: 说明', code, 'pitfalls: 真实', 'verification_target: 完成'].join('\n')
    const parsed = parseAdvisorItems(body)
    assert.deepEqual(parsed.items, [{ tier: 'mid', title: '正文', framing: '说明\n' + code, pitfalls: '真实', verificationTarget: '完成' }])
    assert.deepEqual(parsed.issues, [])
    assert.equal(parsed.sections[0].raw, body)
    assert.deepEqual(parseAdvisorItems(fence + '\n' + ADVISOR_DOC).items, [])
  }
})

test('recover only supported heading and field variants, preserving inline Markdown', () => {
  const doc = ['未查证', '###   [ Mid ] 优先级', 'framing: **保留加粗**', '**陷阱**：注意', '**verification target:** 核实',
    '## [HIGH] 次项', '**framing:** 方向一', 'pitfalls：细节', '验证目标：通过',
    '## [low] 第三', '思路：方向二', '验证: 完成'].join('\n')
  const { items, issues, sections, preamble } = parseAdvisorItems(doc)
  assert.equal(preamble, '未查证')
  assert.deepEqual(items, [
    { tier: 'mid', title: '优先级', framing: '**保留加粗**', pitfalls: '注意', verificationTarget: '核实' },
    { tier: 'high', title: '次项', framing: '方向一', pitfalls: '细节', verificationTarget: '通过' },
    { tier: 'low', title: '第三', framing: '方向二', pitfalls: '', verificationTarget: '完成' },
  ])
  assert.equal(issues.filter(issue => issue.includes('heading recovered')).length, 2)
  assert.equal(issues.some(issue => issue.includes('lacks')), false)
  assert.equal(sections.map(s => s.raw).join(''), doc.slice(doc.indexOf('###')))
  for (const label of ['方向', '**framing**', '**方向**']) {
    assert.equal(parseAdvisorItems('## [mid] A\n' + label + ': x').items[0].framing, 'x')
  }
  assert.equal(parseAdvisorItems('## [low] A\n验证: x').sections[0].hasFraming, false)
})

test('child failure diagnostics unwrap and mask before clipping', () => {
  const detail = message => childErrorDetail({ localAgent: { session: { events: [
    { type: 'turn/end', data: { reason: { kind: 'error', error: { message: JSON.stringify({ error: { message } }) } } } },
  ] } } })
  assert.equal(detail('upstream failure'), 'upstream failure')
  assert.equal(detail('upstream: Bearer ' + 'A'.repeat(330)), 'upstream: Bearer [REDACTED]')
})

function fakeSettings({ advisor, ciel }) {
  const stored = { advisor, ciel }
  return {
    registrations: new Map(),
    register(ns) {
      if (this.registrations.has(ns)) throw new Error('duplicate')
      this.registrations.set(ns, true)
    },
    describe() {
      return [...this.registrations.keys()].map((ns) => ({
        ns,
        ...(stored[ns] === undefined ? {} : { user: stored[ns] }),
      }))
    },
  }
}

function fakeScope() {
  const writes = []
  return { writes, update: async (patch) => { writes.push(patch) } }
}

test('migration copies legacy overrides into an untouched ciel namespace', async () => {
  const settings = fakeSettings({ advisor: { model: 'x', maxTokens: 8192 }, ciel: undefined })
  settings.register('ciel') // the live registration, as in apply()
  const scope = fakeScope()
  const moved = await migrateLegacyAdvisorSettings(settings, scope)
  assert.equal(moved, true)
  assert.deepEqual(scope.writes, [{ model: 'x', maxTokens: 8192 }])
})

test('migration never overwrites an existing ciel user section', async () => {
  const settings = fakeSettings({ advisor: { model: 'x' }, ciel: { model: 'y' } })
  settings.register('ciel')
  const scope = fakeScope()
  const moved = await migrateLegacyAdvisorSettings(settings, scope)
  assert.equal(moved, false)
  assert.deepEqual(scope.writes, [])
})

test('migration is a no-op without a legacy section or when the name is taken', async () => {
  const empty = fakeSettings({ advisor: undefined, ciel: undefined })
  empty.register('ciel')
  assert.equal(await migrateLegacyAdvisorSettings(empty, fakeScope()), false)

  const taken = fakeSettings({ advisor: { model: 'x' }, ciel: undefined })
  taken.register('ciel')
  taken.register('advisor') // omdsh-dev/dsh-advisor owns the name
  assert.equal(await migrateLegacyAdvisorSettings(taken, fakeScope()), false)
})

test('settingsUserSection tolerates namespaces missing from describe', () => {
  const settings = fakeSettings({ advisor: { a: 1 }, ciel: undefined })
  settings.register('ciel')
  assert.deepEqual(settingsUserSection(settings, 'advisor'), {})
})
