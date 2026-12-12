import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { AdvisorService } from '../advisor-service.js'
import { parseAdvisorResult } from '../advisor-protocol.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAdvisorRepository } from '../advisor-repository.js'
import { writeRecord } from '../record-store.js'

const ADVICE = { sessionId: 's1', callId: 'tool:c1', kind: 'tool', createdAt: 1, text: 'Saved advice', items: [], issues: [] }
const CREDENTIAL_SHAPED = 'postgres://appuser:apppass@db.internal:5432/app'

function service(overrides = {}) {
  return new AdvisorService(new Context(), {
    async readRecord() { return null },
    async readCallModelUsage() { return null },
    ...overrides,
  })
}

function corrupt(code) {
  const error = new Error('synthetic failure')
  error.code = code
  return error
}

test('a missing or foreign record reports CIEL_ADVICE_NOT_FOUND', async () => {
  const missing = await service().readAdvice({ sessionId: 's1', callId: 'tool:c1' })
  assert.deepEqual(missing, { ok: false, code: 'CIEL_ADVICE_NOT_FOUND', error: '顾问记录不存在或不属于此会话' })
  const foreign = await service({ async readRecord() { return { ...ADVICE, sessionId: 'other' } } })
    .readAdvice({ sessionId: 's1', callId: 'tool:c1' })
  assert.equal(foreign.ok, false)
  assert.equal(foreign.code, 'CIEL_ADVICE_NOT_FOUND', 'an identity mismatch is a miss, not a leak')
})

test('a credential-shaped record reports CIEL_ADVICE_SENSITIVE without echoing it', async () => {
  const result = await service({ async readRecord() { return { ...ADVICE, text: CREDENTIAL_SHAPED } } })
    .readAdvice({ sessionId: 's1', callId: 'tool:c1' })
  assert.deepEqual(result, { ok: false, code: 'CIEL_ADVICE_SENSITIVE', error: '顾问记录因隐私检查未提供' })
  assert.equal(JSON.stringify(result).includes('apppass'), false)
})

test('an unreadable record store reports CIEL_ADVICE_UNAVAILABLE and keeps the cause code', async () => {
  const result = await service({ async readRecord() { throw corrupt('CIEL_RECORD_CORRUPT') } })
    .readAdvice({ sessionId: 's1', callId: 'tool:c1' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'CIEL_ADVICE_UNAVAILABLE')
  assert.match(result.error, /^顾问记录不可用：CIEL_RECORD_CORRUPT$/)
})

test('a successful read keeps the established shape and adds no code', async () => {
  const result = await service({ async readRecord() { return ADVICE } }).readAdvice({ sessionId: 's1', callId: 'tool:c1' })
  assert.deepEqual(result, { ok: true, advice: ADVICE })
  assert.equal('code' in result, false)
})

test('model usage failures report CIEL_USAGE_UNAVAILABLE while reads keep their own shape', async () => {
  const failed = await service({ async readCallModelUsage() { throw corrupt('CIEL_RECORD_CORRUPT') } })
    .callModelUsage({ sessionId: 's1', kind: 'tool', id: 'c1' })
  assert.deepEqual(failed, { ok: false, code: 'CIEL_USAGE_UNAVAILABLE', error: 'model usage record unavailable' })
  const recorded = { requested: { provider: 'p', model: 'm' }, used: [{ provider: 'p', model: 'm' }] }
  const read = await service({ async readCallModelUsage() { return recorded } })
    .callModelUsage({ sessionId: 's1', kind: 'tool', id: 'c1' })
  assert.deepEqual(read, { modelUsage: recorded })
})

test('every service failure stays acceptable to the published protocol', async () => {
  const results = [
    await service().readAdvice({ sessionId: 's1', callId: 'tool:c1' }),
    await service({ async readRecord() { return { ...ADVICE, text: CREDENTIAL_SHAPED } } }).readAdvice({ sessionId: 's1', callId: 'tool:c1' }),
    await service({ async readRecord() { throw corrupt('CIEL_RECORD_CORRUPT') } }).readAdvice({ sessionId: 's1', callId: 'tool:c1' }),
    await service({ async readCallModelUsage() { throw corrupt('CIEL_RECORD_CORRUPT') } }).callModelUsage({ sessionId: 's1', kind: 'tool', id: 'c1' }),
  ]
  for (const result of results) {
    assert.equal(result.ok, false)
    assert.equal(typeof result.code, 'string')
    parseAdvisorResult('readAdvice', result)
    parseAdvisorResult('callModelUsage', result)
  }
  assert.deepEqual(results.map((result) => result.code), [
    'CIEL_ADVICE_NOT_FOUND',
    'CIEL_ADVICE_SENSITIVE',
    'CIEL_ADVICE_UNAVAILABLE',
    'CIEL_USAGE_UNAVAILABLE',
  ])
})

test('credential RPC rechecks live settings, returns six fields only and never calls fetch', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('凭据检查不应发起网络请求') })
  let config = { decisionApiKey: ['local', 'fixture'].join('-') }
  const api = new AdvisorService(new Context(), {}, () => config)
  const info = await api.decisionCredentialStatus({})
  assert.deepEqual(info, { ok: true, status: { configured: true, officialEndpoint: true, endpointValid: true,
    modelValid: true, keyFormatValid: true, source: 'settings' } })
  parseAdvisorResult('decisionCredentialStatus', info)
  config = { decisionEndpoint: 'https://example.test/decisions' }
  const custom = await api.decisionCredentialStatus({})
  assert.equal(custom.status.source, 'custom-missing-key')
  assert.equal(custom.status.configured, false)
  assert.equal(fetch.mock.callCount(), 0)
})

test('both new RPC failures are body-free and remain transportable', async () => {
  const fail = () => { throw new Error('private detail') }
  const api = new AdvisorService(new Context(), { listSessionAdvice: fail }, fail)
  for (const [method, request, code] of [
    ['decisionCredentialStatus', {}, 'CIEL_DECISION_STATUS_UNAVAILABLE'],
    ['listSessionAdvice', { sessionId: 's' }, 'CIEL_ADVICE_LIST_UNAVAILABLE'],
  ]) {
    const result = await api[method](request)
    assert.equal(result.ok, false)
    assert.equal(result.code, code)
    assert.ok(!JSON.stringify(result).includes('private detail'))
    parseAdvisorResult(method, result)
  }
})

test('malformed list requests and non-empty credential requests never reach the repository or settings', async () => {
  let calls = 0
  const api = new AdvisorService(new Context(), { listSessionAdvice() { calls++; return [] } }, () => { calls++; return {} })
  assert.equal((await api.decisionCredentialStatus({ extra: 1 })).ok, false)
  assert.equal((await api.listSessionAdvice({ sessionId: 's', limit: 51 })).ok, false)
  assert.equal(calls, 0)
})

async function history(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ciel-history-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repository = createAdvisorRepository({ home })
  const api = new AdvisorService(new Context(), repository)
  const put = (id, patch) => writeRecord('advice', 's1', id, { ...ADVICE, callId: id, ...patch }, { home })
  const list = async limit => parseAdvisorResult('listSessionAdvice', await api.listSessionAdvice({ sessionId: 's1', limit })).items
  return { api, repository, list, put }
}

const decision = {
  mode: 'shadow', scope: 'provided-context', requestedModel: 'gemini-decision-1', status: 'completed',
  requestCount: 1, elapsedMs: 5, omittedChecks: 0, checks: [{ id: 'a1', status: 'completed', relation: 'contradicts',
    confidence: 1, probabilities: { supports: 0, contradicts: 1, insufficient: 0 } }],
}

test('stored advice round-trips preamble, redaction and route; summaries count conflicts once without prose', async t => {
  const { api, repository, list, put } = await history(t)
  const usage = { used: [{ provider: 'p', model: 'm' }] }
  const v2 = { ...decision, v: 2, policyVersion: 'test', depth: 'quick', checks: [
    { ...decision.checks[0], signals: ['constraint-conflict', 'context-conflict'], conflictingConstraints: ['k1: 无依赖'] },
    { id: 'a2', status: 'completed', signals: ['constraint-conflict'] },
  ] }
  const text = '知识缺口\n## [high] 标题\t一\nframing: 仅正文可见\n## [low] 二\nframing: 后续'
  await repository.persistAdvice('s1', 'tool', 'c1', text, usage, undefined, v2, { recordStatus: 'redacted' })
  const result = await api.readAdvice({ sessionId: 's1', callId: 'tool:c1' })
  parseAdvisorResult('readAdvice', result)
  assert.equal(result.advice.preamble, '知识缺口')
  assert.equal(result.advice.recordStatus, 'redacted')
  assert.deepEqual(result.advice.decision, v2)
  await put('command:old', { kind: 'command', jev: decision, items: Array(66).fill({ title: 'x'.repeat(180) }) })
  const items = await list()
  assert.deepEqual(items[0], { callId: 'tool:c1', createdAt: result.advice.createdAt, kind: 'tool', itemCount: 2,
    titles: ['标题 一', '二'], hasPreamble: true, conflictCount: 2, decisionStatus: 'completed', modelUsage: usage })
  assert.deepEqual(items[1], { callId: 'command:old', createdAt: 1, kind: 'command', itemCount: 64,
    titles: Array(6).fill('x'.repeat(160)), hasPreamble: false, conflictCount: 1, decisionStatus: 'completed' })
})

test('invalid and sensitive rows cannot hide valid older advice, even when limit is one', async t => {
  const { put, list } = await history(t)
  await put('tool:ok', {})
  await put('tool:wrong', { callId: 'tool:ok', createdAt: 2 })
  await put('tool:other', { sessionId: 'other', createdAt: 3 })
  await put('tool:bad', { modelUsage: { used: [null] }, createdAt: 4 })
  await put('tool:hidden', { text: CREDENTIAL_SHAPED, createdAt: 5 })
  await put('tool:malformed', { callId: '', createdAt: 6 })
  await put('tool:title', { items: [{ title: CREDENTIAL_SHAPED }], createdAt: 7 })
  assert.deepEqual((await list(1)).map(item => item.callId), ['tool:ok'])
  assert.deepEqual((await list()).map(item => item.callId), ['tool:ok'])
})
