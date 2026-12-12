// Gemini Decisions connection, wire contract and response validation.
import { Config } from '../index.js'
import { resolvedConfig } from './config-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decisionConnection, resolveDecisionConnection, DECISION_ENDPOINT } from '../decision-config.js'
import {
  DECISION_MODEL, parseDecisionResponse, checkDecisionBatch, sendDecisionRequest,
  DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MAX_RESPONSE_BYTES,
} from '../decision-client.js'
import { noulQuestion, choiceQuestion, scoreQuestion, compareUtf8 } from '../decision-types.js'

test('Gemini Decision connection defaults, precedence and endpoint credential isolation are explicit', () => {
  const defaults = resolvedConfig({})
  assert.equal(defaults.decisionEndpoint, DECISION_ENDPOINT)
  assert.equal(defaults.decisionModel, DECISION_MODEL)
  assert.equal(defaults.decisionApiKey, undefined)
  assert.equal(defaults.advisorDecisionEnabled, false)
  assert.equal(Config.dict.decisionApiKey.meta.role, 'secret')
  assert.equal(decisionConnection({}, 'env-fixture').apiKey, 'env-fixture')
  assert.equal(decisionConnection({ decisionApiKey: 'saved-fixture' }, 'env-fixture').apiKey, 'saved-fixture')
  assert.equal(decisionConnection({ decisionEndpoint: 'https://proxy.invalid/decisions' }, 'env-fixture').apiKey, '')
  for (const config of [{ decisionEndpoint: 'http://proxy.invalid' }, { decisionEndpoint: 'https://user:password@proxy.invalid/' }, { decisionModel: 'bad model' }, { decisionApiKey: 'key with spaces' }]) {
    assert.throws(() => resolvedConfig(config))
  }
})

test('retired JEV configuration fields are gone from the host schema', () => {
  const keys = Object.keys(Config.dict)
  assert.equal(keys.some(key => /jev/i.test(key)), false)
  for (const key of ['advisorDecisionEnabled', 'decisionApiKey', 'decisionEndpoint', 'decisionModel']) assert.ok(keys.includes(key), key)
})

const answer = () => ({ type: 'choice', choice: 'supports', confidence: 0.8, probabilities: { supports: 0.8, contradicts: 0.1, insufficient: 0.1 } })
const body = () => ({ answers: { a1: answer() }, usage: { total_input_tokens: 20, total_output_tokens: 0, total_tokens: 20 } })
const prepared = {
  request: {
    model: DECISION_MODEL,
    input: '{"items":{"a1":{"advice":"Synthetic advice"}}}',
    questions: { a1: { type: 'choice', instructions: 'Compare', criteria: { supports: 's', contradicts: 'c', insufficient: 'i' } } },
  },
  checks: [{ id: 'a1', status: 'pending' }],
}

test('untrusted Decision distributions, optional model and usage cannot enter stored reports', () => {
  assert.equal(parseDecisionResponse(body(), ['a1']).answers.a1.relation, 'supports')
  const lean = body()
  delete lean.usage
  assert.equal(parseDecisionResponse(lean, ['a1']).usage, undefined)
  assert.equal(parseDecisionResponse(body(), ['a1']).usage.outputTokens, 0)
  assert.equal(parseDecisionResponse({ ...body(), model: 'gemini-decision-1' }, ['a1']).model, 'gemini-decision-1')
  for (const mutate of [
    b => { b.answers.a1.choice = 'true' },
    b => { b.answers.a1.probabilities.supports = 0 },
    b => { b.answers.a1.confidence = 2 },
    b => { b.model = 'unsafe model' },
    b => { b.usage.total_input_tokens = -1 },
    b => { b.usage.total_output_tokens = 1.5 },
    b => { b.usage.total_output_tokens = null },
    b => { b.answers.extra = answer() },
    b => { b.answers = null },
  ]) {
    const b = body()
    mutate(b)
    assert.throws(() => parseDecisionResponse(b, ['a1']), /unavailable/)
  }
})

test('Decision transport sends the Gemini wire contract without Authorization', async () => {
  let seen
  const result = await checkDecisionBatch({
    prepared, enabled: true, apiKey: ' fixture ', timeoutMs: 1000,
    fetchImpl: async (url, init) => { seen = { url, init }; return Response.json(body()) },
  })
  assert.equal(result.status, 'completed')
  assert.equal(result.requestCount, 1)
  assert.equal(result.usage.inputTokens, 20)
  assert.equal(result.model, undefined)
  assert.equal(seen.url, DECISION_ENDPOINT)
  assert.equal(seen.init.method, 'POST')
  assert.equal(seen.init.headers['x-goog-api-key'], 'fixture')
  assert.equal(Object.keys(seen.init.headers).includes('Authorization'), false)
  const payload = JSON.parse(seen.init.body)
  assert.deepEqual(Object.keys(payload).sort(), ['input', 'model', 'questions'])
  assert.equal(payload.model, DECISION_MODEL)
  assert.equal(payload.state, undefined)
  assert.equal(typeof payload.input, 'string')
})

test('Decision transport reports disabled, empty and missing-key skips without a request', async () => {
  const cases = [
    ['disabled', { enabled: false }],
    ['no-eligible-claims', { enabled: true, prepared: { ...prepared, checks: [{ id: 'a1', status: 'skipped', reason: 'sensitive-input' }] } }],
    ['missing-key', { enabled: true, apiKey: '' }],
    ['time-unavailable', { enabled: true, apiKey: 'fixture', timeoutMs: 0 }],
  ]
  for (const [reason, overrides] of cases) {
    let calls = 0
    const result = await checkDecisionBatch({ prepared, enabled: true, apiKey: 'fixture', fetchImpl: async () => { calls++; return Response.json(body()) }, ...overrides })
    assert.equal(result.reason, reason)
    assert.equal(calls, 0)
    assert.equal(result.requestCount, 0)
  }
})

test('Decision transport maps safety refusals, bounds bodies and never echoes upstream data', async () => {
  for (const options of [{ endpoint: 'http://invalid.test' }, { endpoint: 'https://u:p@invalid.test/' }, { endpoint: 'https://invalid.test/?key=x' }, { model: 'invalid model' }, { apiKey: 'invalid key' }]) {
    let calls = 0
    const result = await checkDecisionBatch({ prepared, enabled: true, apiKey: 'fixture', ...options, fetchImpl: async () => { calls++; return Response.json(body()) } })
    assert.equal(result.reason, 'invalid-config')
    assert.equal(calls, 0)
  }
  const cases = [
    ['safety-blocked', async () => new Response(JSON.stringify({ error: { code: 'safety', message: 'PRIVATE_BODY' } }), { status: 400 })],
    ['safety-blocked', async () => Response.json({ prompt_feedback: { block_reason: 'PRIVATE_BODY' }, answers: { a1: answer() } })],
    ['http-error', async () => new Response('PRIVATE_BODY', { status: 503 })],
    ['http-error', async () => new Response(JSON.stringify({ error: { code: 'invalid_argument' } }), { status: 400 })],
    ['invalid-response', async () => new Response('x'.repeat(70 * 1024))],
    ['timeout', async () => new Response(new ReadableStream({ start() {} }))],
  ]
  for (const [reason, fetchImpl] of cases) {
    let calls = 0
    const result = await checkDecisionBatch({ prepared, enabled: true, apiKey: 'fixture', timeoutMs: 10, fetchImpl: async (...args) => { calls++; return fetchImpl(...args) } })
    assert.equal(result.reason, reason)
    assert.equal(calls, 1)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BODY|fixture/)
  }
})

test('host credential resolution shares the check deadline and degrades safely', async () => {
  const hanging = await checkDecisionBatch({
    prepared, enabled: true, timeoutMs: 10,
    resolveConnection: () => new Promise(() => {}),
    fetchImpl: async () => { throw new Error('must not request') },
  })
  assert.equal(hanging.status, 'error')
  assert.equal(hanging.reason, 'timeout')
  assert.equal(hanging.requestCount, 0)

  const failing = await checkDecisionBatch({
    prepared, enabled: true,
    resolveConnection: () => { throw new Error('vault PRIVATE_BODY') },
    fetchImpl: async () => { throw new Error('must not request') },
  })
  assert.equal(failing.status, 'skipped')
  assert.equal(failing.reason, 'missing-key')
  assert.equal(failing.requestCount, 0)
  assert.doesNotMatch(JSON.stringify(failing), /PRIVATE_BODY|vault/)

  const controller = new AbortController()
  const pending = checkDecisionBatch({
    prepared, enabled: true, timeoutMs: 5000, signal: controller.signal,
    resolveConnection: () => new Promise(() => {}),
    fetchImpl: async () => { throw new Error('must not request') },
  })
  controller.abort()
  const cancelled = await pending
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.reason, 'cancelled')

  let seen
  const resolved = await checkDecisionBatch({
    prepared, enabled: true,
    resolveConnection: async () => ({ endpoint: DECISION_ENDPOINT, model: DECISION_MODEL, apiKey: ' resolved-key ' }),
    fetchImpl: async (url, init) => { seen = { url, init }; return Response.json(body()) },
  })
  assert.equal(resolved.status, 'completed')
  assert.equal(seen.url, DECISION_ENDPOINT)
  assert.equal(seen.init.headers['x-goog-api-key'], 'resolved-key')
})

test('Decision transport cancels a hanging request without retrying', async () => {
  const controller = new AbortController()
  let calls = 0
  const pending = checkDecisionBatch({
    prepared, enabled: true, apiKey: 'fixture', timeoutMs: 5000, signal: controller.signal,
    fetchImpl: async (url, init) => {
      calls++
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  })
  controller.abort()
  const result = await pending
  assert.equal(result.status, 'cancelled')
  assert.equal(result.reason, 'cancelled')
  assert.equal(calls, 1)
})

const levels = ['absent', 'weak', 'likely', 'certain']
const questions = {
  n: noulQuestion('yes or no?', 'yes', 'no'),
  c: choiceQuestion('compare', { '𐀀': 'higher', '\uE000': 'lower' }),
  s: scoreQuestion('rate', levels),
}
const mixed = () => ({ answers: {
  n: { type: 'noul', noul: 0.99, confidence: 0 },
  c: { type: 'choice', choice: '𐀀', confidence: 1, probabilities: { '𐀀': 0.5, '\uE000': 0.5 } },
  s: { type: 'score', score: 3, confidence: 0.9, legend: levels, probabilities: { 0: 0, 1: 0.1, 2: 0.2, 3: 0.7 } },
} })
const invalidResponse = error => error.decisionReason === 'invalid-response'
const request = { input: [{ type: 'text', text: '任务' }], questions }
const send = options => sendDecisionRequest({
  request, apiKey: 'test', parse: payload => parseDecisionResponse(payload, questions),
  fetchImpl: async () => Response.json(mixed()), ...options,
})

test('typed wire request and response preserve blocks, UTF-8 ties and four-level expectation', async () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 10000)
  assert.equal(MAX_TIMEOUT_MS, 30000)
  assert.equal(MAX_RESPONSE_BYTES, 256 * 1024)
  assert.deepEqual(noulQuestion('binary'), { type: 'noul', instructions: 'binary' })
  assert.throws(() => scoreQuestion('rate', levels.slice(1)), TypeError)
  const labels = ['𐀀', '\uE000', 'a', 'aa', '中']
  assert.deepEqual([...labels].sort(compareUtf8), [...labels].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))))
  let wire
  const response = mixed()
  response.answers.unrequested = { text: 'PRIVATE_BODY' }
  const result = await send({ fetchImpl: async (url, init) => { wire = { url, ...init }; return Response.json(response) } })
  assert.equal(wire.url, DECISION_ENDPOINT)
  assert.equal(wire.redirect, 'error')
  assert.equal(wire.headers['x-goog-api-key'], 'test')
  assert.deepEqual(JSON.parse(wire.body), { ...request, model: DECISION_MODEL })
  assert.deepEqual(questions.n.criteria, { true_description: 'yes', false_description: 'no' })
  assert.deepEqual(questions.s.criteria, levels)
  assert.equal(result.status, 'completed')
  const { answers, invalid } = result.parsed
  assert.deepEqual(invalid, [])
  assert.deepEqual(answers.n, response.answers.n)
  assert.equal(answers.c.choice, '\uE000')
  assert.deepEqual(Object.keys(answers.c.probabilities), ['\uE000', '𐀀'])
  assert.deepEqual(answers.s, { type: 'score', score: 2.6, maxScore: 3, confidence: 0.9, probabilities: response.answers.s.probabilities })
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BODY/)
})

test('typed response isolates missing and malformed answers but rejects an entirely invalid batch', () => {
  for (const [id, patch] of [
    ['n', { noul: 0.0099999 }], ['n', { noul: 0.9900001 }], ['n', { confidence: NaN }],
    ['c', { type: 'noul' }], ['c', { choice: 'unknown' }], ['c', { probabilities: { '𐀀': 0.1, '\uE000': 0.9 } }],
    ['s', { score: -0.0000001 }], ['s', { score: 4 }], ['s', { confidence: Infinity }],
    ['s', { probabilities: { 3: 1 } }], ['s', { probabilities: { 0: 0, 1: 0, 2: 0, 3: 1, 4: 0 } }],
    ['s', { probabilities: { 0: 0, 1: 0, 2: 0, 3: 0.1 } }], ['s', { legend: null }], ['s', { legend: undefined }],
  ]) {
    const payload = mixed()
    Object.assign(payload.answers[id], patch)
    const parsed = parseDecisionResponse(payload, questions)
    assert.deepEqual(parsed.invalid, [id], JSON.stringify(patch))
    assert.equal(Object.keys(parsed.answers).length, 2)
    assert.equal(parsed.answers[id], undefined)
  }
  const close = mixed()
  close.answers.c.probabilities = { '𐀀': 0.5000001, '\uE000': 0.4999999 }
  assert.equal(parseDecisionResponse(close, questions).answers.c.choice, '𐀀')
  const partial = parseDecisionResponse({ answers: { n: { ...mixed().answers.n, noul: 0.01 } } }, questions)
  assert.deepEqual(partial.invalid, ['c', 's'])
  assert.throws(() => parseDecisionResponse(body(), questions), invalidResponse)
  assert.throws(() => parseDecisionResponse(mixed(), { s: { type: 'score', criteria: levels.slice(1) } }), invalidResponse)
})

test('v1 keeps strict all-or-nothing ids and original choice on a tie', () => {
  const payload = body()
  payload.answers.a1.probabilities = { supports: 0.5, contradicts: 0.5, insufficient: 0 }
  assert.equal(parseDecisionResponse(payload, ['a1']).answers.a1.relation, 'supports')
  payload.answers.a2 = answer()
  assert.throws(() => parseDecisionResponse(payload, ['a1', 'a1']), invalidResponse)
  assert.throws(() => parseDecisionResponse(payload, ['a1', 'a3']), invalidResponse)
  assert.throws(() => parseDecisionResponse({ answers: {} }, []), invalidResponse)
})

test('a failed resolver cannot fall back to a separately supplied key', async () => {
  let calls = 0
  for (const resolveConnection of [() => { throw Error('private') }, async () => undefined, async () => null]) {
    const result = await send({ resolveConnection, fetchImpl: () => { calls++ } })
    assert.equal(result.reason, 'missing-key')
    assert.equal(result.requestCount, 0)
  }
  assert.equal(calls, 0)
})

test('cancellation before dispatch prevents fetch even from a preflight hook', async () => {
  const controller = new AbortController()
  let calls = 0
  const result = await send({ signal: controller.signal, beforeRequest: () => controller.abort(), fetchImpl: () => { calls++ } })
  assert.equal(result.reason, 'cancelled')
  assert.equal(result.requestCount, 0)
  assert.equal(calls, 0)
  const cancelled = await send({ signal: controller.signal, resolveConnection: () => { calls++ } })
  assert.equal(cancelled.reason, 'cancelled')
  assert.equal(calls, 0)
})

test('invalid input shapes and unencodable requests never count as a network attempt', async () => {
  let calls = 0
  const circular = { ...questions.n }
  circular.extra = circular
  const invalid = [{ parts: request.input }, [], Array(1), [{ type: 'text', text: 1 }], [{ parts: [] }]]
    .map(input => ({ input, questions }))
  for (const question of [circular, { ...questions.s, criteria: Array(4) }, { ...questions.n, criteria: {} }, { type: 'unknown' }]) {
    invalid.push({ input: 'text', questions: { q: question } })
  }
  for (const malformed of invalid) {
    const result = await send({ request: malformed, fetchImpl: () => { calls++ } })
    assert.equal(result.reason, 'invalid-config')
    assert.equal(result.requestCount, 0)
  }
  assert.equal(calls, 0)
})

test('byte limit accepts exactly 256 KiB, rejects overflow, bad UTF-8 and locked streams', async () => {
  const json = JSON.stringify(mixed())
  const full = json + ' '.repeat(MAX_RESPONSE_BYTES - Buffer.byteLength(json))
  assert.equal((await send({ fetchImpl: () => new Response(full) })).status, 'completed')
  const locked = Response.json(mixed())
  const reader = locked.body.getReader()
  try {
    for (const response of [new Response(full + ' '), new Response(Uint8Array.of(255)), locked, new Response(null)]) {
      const result = await send({ fetchImpl: () => response })
      assert.equal(result.reason, 'invalid-response')
      assert.equal(result.requestCount, 1)
    }
  } finally { reader.releaseLock() }
})

test('deadline cancels a stalled body even when the adapter ignores the signal', async () => {
  for (const status of [200, 400]) {
    let cancelled = false
    const stream = new ReadableStream({ cancel() { cancelled = true } })
    const result = await send({ timeoutMs: 30, fetchImpl: () => new Response(stream, { status }) })
    assert.equal(result.reason, 'timeout')
    assert.equal(result.requestCount, 1)
    assert.equal(cancelled, true)
    assert.equal(stream.locked, false)
  }
})

test('oversize response does not wait for a hanging stream cancellation', async () => {
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 1)) },
    cancel() { return new Promise(() => {}) },
  })
  const result = await send({ timeoutMs: 50, fetchImpl: () => new Response(stream) })
  assert.equal(result.reason, 'invalid-response')
  assert.equal(stream.locked, false)
})

test('a late fetch response is discarded without parsing after cancellation', async () => {
  let resolve, parsed = false
  const controller = new AbortController()
  const pending = send({ signal: controller.signal, fetchImpl: () => new Promise(done => { resolve = done }), parse() { parsed = true } })
  controller.abort()
  assert.equal((await pending).status, 'cancelled')
  resolve(Response.json(mixed()))
  await new Promise(done => setImmediate(done))
  assert.equal(parsed, false)
})

test('async preflight and late credential completion cannot dispatch after timeout', async () => {
  let calls = 0
  for (const hook of ['resolveConnection', 'beforeRequest']) {
    let resume
    const result = await send({ timeoutMs: 25, fetchImpl: () => { calls++ }, [hook]: () => new Promise(done => { resume = done }) })
    assert.equal(result.reason, 'timeout')
    assert.equal(result.requestCount, 0)
    resume(decisionConnection({}, 'test'))
    await new Promise(done => setImmediate(done))
    assert.equal(calls, 0)
  }
})

test('an always-ready stream cannot starve the deadline with empty chunks', async () => {
  let cancelled = false
  const end = performance.now() + 150
  const stream = new ReadableStream({
    pull(controller) {
      if (performance.now() < end) controller.enqueue(new Uint8Array(0))
      else controller.close()
    },
    cancel() { cancelled = true },
  })
  const result = await send({ timeoutMs: 25, fetchImpl: () => new Response(stream) })
  assert.equal(result.reason, 'timeout')
  assert.equal(cancelled, true)
  assert.equal(stream.locked, false)
})
