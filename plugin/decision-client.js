import { detectSensitiveText } from './sensitive-text.js'

import { DECISION_MODEL, DECISION_ENDPOINT, validDecisionEndpoint, validDecisionModel, validDecisionKey } from './decision-config.js'
import { RELATIONS, SCORE_LEVELS, isProbability, parseTypedAnswer } from './decision-types.js'
export { DECISION_MODEL } from './decision-config.js'

// HTTP 400 codes the Decisions API returns when input filters block a call.
const SAFETY_CODES = ['safety', 'prohibited_content', 'blocklist', 'image_safety', 'content_blocked']
export const MAX_RESPONSE_BYTES = 256 * 1024
export const MAX_TIMEOUT_MS = 30000
export const DEFAULT_TIMEOUT_MS = 10000
const TRANSPORT_REASONS = ['cancelled', 'timeout', 'http-error', 'invalid-response', 'safety-blocked']
const safeModel = value => validDecisionModel(value) && !detectSensitiveText(value)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const failure = reason => Object.assign(new Error('Gemini Decision check unavailable'), { decisionReason: reason })

function parseUsage(usage) {
  if (!object(usage) || !Number.isSafeInteger(usage.total_input_tokens) || usage.total_input_tokens < 0) throw failure('invalid-response')
  const outputTokens = usage.total_output_tokens === undefined ? 0 : usage.total_output_tokens
  if (!Number.isSafeInteger(outputTokens) || outputTokens < 0) throw failure('invalid-response')
  return { inputTokens: usage.total_input_tokens, outputTokens }
}

/** Legacy v1 contract: every id is a strict three-way relation `choice`. */
function parseLegacyResponse(body, ids) {
  if (!ids.length || new Set(ids).size !== ids.length || !object(body.answers)
    || Object.keys(body.answers).length !== ids.length) throw failure('invalid-response')
  const answers = ids.map(id => {
    if (typeof id !== 'string' || !Object.hasOwn(body.answers, id)) throw failure('invalid-response')
    const answer = body.answers[id], probabilities = answer?.probabilities
    if (answer?.type !== 'choice' || !RELATIONS.includes(answer.choice) || !isProbability(answer.confidence)
      || !object(probabilities) || Object.keys(probabilities).length !== 3
      || !RELATIONS.every(label => Object.hasOwn(probabilities, label) && isProbability(probabilities[label]))
      || Math.abs(RELATIONS.reduce((sum, label) => sum + probabilities[label], 0) - 1) > 0.001
      || RELATIONS.some(label => probabilities[label] > probabilities[answer.choice] + 0.000001)) throw failure('invalid-response')
    return [id, { relation: answer.choice, confidence: answer.confidence, probabilities: Object.fromEntries(RELATIONS.map(label => [label, probabilities[label]])) }]
  })
  return { answers: Object.fromEntries(answers) }
}

/**
 * v2 contract: each question is validated against its own `type`. A single
 * malformed or missing answer is isolated in `invalid` and never sinks the
 * batch; only a batch with no valid answer at all is an `invalid-response`.
 * Answers for unknown ids are ignored, never copied.
 */
function parseTypedResponse(body, questions) {
  const ids = Object.keys(questions)
  if (!ids.length || !object(body.answers)) throw failure('invalid-response')
  const answers = [], invalid = []
  for (const id of ids) {
    const parsed = Object.hasOwn(body.answers, id) ? parseTypedAnswer(questions[id], body.answers[id]) : null
    if (parsed) answers.push([id, parsed])
    else invalid.push(id)
  }
  if (!answers.length) throw failure('invalid-response')
  return { answers: Object.fromEntries(answers), invalid }
}

/**
 * Gemini Decisions response: one typed answer per question, no top-level
 * `model` field, and an optional `usage` object whose output tokens are always
 * zero (the model generates no text).
 *
 * `parseDecisionResponse(body, ids[])` keeps the strict legacy relation-only
 * contract; `parseDecisionResponse(body, questions{})` validates noul, choice
 * and score answers per question.
 */
export function parseDecisionResponse(body, questionsOrIds) {
  if (!object(body)) throw failure('invalid-response')
  // A missing model is normal; a malformed one is still a protocol violation.
  if (body.model !== undefined && !safeModel(body.model)) throw failure('invalid-response')
  let parsed
  if (Array.isArray(questionsOrIds)) parsed = parseLegacyResponse(body, questionsOrIds)
  else if (object(questionsOrIds)) parsed = parseTypedResponse(body, questionsOrIds)
  else throw failure('invalid-response')
  if (body.model !== undefined) parsed.model = body.model
  if (body.usage !== undefined && body.usage !== null) parsed.usage = parseUsage(body.usage)
  return parsed
}

// Never await cancellation: a custom stream's cancel hook may itself stall.
function discard(stream) {
  try { void stream?.cancel()?.catch(() => {}) } catch { /* already locked or closed */ }
}

async function boundedJson(response, signal, checkActive) {
  const parts = []
  let reader, bytes = 0
  const cancel = () => discard(reader)
  try {
    reader = response.body.getReader()
    signal.addEventListener('abort', cancel, { once: true })
    while (true) {
      const { done, value } = await reader.read()
      // Already queued chunks can keep the microtask queue busy past the timer.
      checkActive()
      if (done) break
      if (!(value instanceof Uint8Array)) throw failure('invalid-response')
      bytes += value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) throw failure('invalid-response')
      if (value.byteLength) parts.push(value)
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, bytes)))
  } catch {
    cancel()
    checkActive()
    throw failure('invalid-response')
  } finally {
    signal.removeEventListener('abort', cancel)
    reader?.releaseLock()
  }
}

/** Safety blocks surface as HTTP 400 with one of five error codes. */
async function safetyBlocked(response, signal, checkActive) {
  if (response.status !== 400) { discard(response.body); return false }
  try {
    const body = await boundedJson(response, signal, checkActive)
    return SAFETY_CODES.includes(body?.error?.code)
  } catch { checkActive(); return false }
}

const requestedModelOf = model => safeModel(model) ? model : DECISION_MODEL
const description = value => typeof value === 'string' && value.trim() !== ''
function validQuestion(question) {
  if (!object(question) || !description(question.instructions)) return false
  const { type, criteria } = question
  if (type === 'noul') return criteria === undefined || (object(criteria)
    && description(criteria.true_description) && description(criteria.false_description))
  if (type === 'choice') return object(criteria) && Object.keys(criteria).length >= 2 && Object.values(criteria).every(description)
  return type === 'score' && Array.isArray(criteria) && criteria.length === SCORE_LEVELS && [...criteria].every(description)
}

function encodeRequest({ input, questions } = {}, model) {
  const blocks = Array.isArray(input) && input.length > 0 && [...input].every(block =>
    object(block) && block.type === 'text' && typeof block.text === 'string' && Object.keys(block).length === 2)
  if ((!blocks && typeof input !== 'string') || !object(questions) || !Object.keys(questions).length
    || !Object.values(questions).every(validQuestion)) throw failure('invalid-config')
  return JSON.stringify({ model, input, questions })
}

/**
 * One bounded Decisions request. The supplied `resolveConnection` runs inside
 * the same deadline and cancellation boundary as the request, so a hanging or
 * throwing host credential lookup can neither outlive the optional check nor
 * turn a provider refusal into a consultation failure. Never throws; returns
 * `{ status: 'completed'|'skipped'|'error'|'cancelled', reason?, requestedModel,
 * requestCount, elapsedMs, model?, usage?, parsed? }`.
 */
export async function sendDecisionRequest({ request, parse, enabled = true, signal, timeoutMs = DEFAULT_TIMEOUT_MS,
  endpoint = DECISION_ENDPOINT, model = DECISION_MODEL, apiKey = '', resolveConnection,
  fetchImpl = globalThis.fetch, beforeRequest = () => {} }) {
  const started = performance.now()
  const outcome = { status: 'skipped', requestedModel: requestedModelOf(model), requestCount: 0, elapsedMs: 0 }
  const skip = reason => Object.assign(outcome, { status: 'skipped', reason })
  if (!enabled) return skip('disabled')
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) return skip('time-unavailable')
  if (signal?.aborted) return skip('cancelled')
  const controller = new AbortController()
  const budget = Math.min(timeoutMs, MAX_TIMEOUT_MS)
  const checkActive = () => {
    if (signal?.aborted) throw failure('cancelled')
    if (controller.signal.aborted || performance.now() - started >= budget) throw failure('timeout')
  }
  let timer, onAbort
  try {
    // One deadline for credentials, preflight, fetch, body and parsing. Settle
    // the race before aborting so adapter errors cannot hide the actual reason.
    const interrupted = new Promise((_, reject) => {
      const stop = reason => { reject(failure(reason)); controller.abort() }
      onAbort = () => stop('cancelled')
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => stop('timeout'), budget)
    })
    const send = async () => {
      let connection = { endpoint, model, apiKey }
      if (typeof resolveConnection === 'function') {
        try { connection = await resolveConnection() } catch { connection = null }
        checkActive()
        if (connection == null) return skip('missing-key')
      }
      const { endpoint: url, model: selected } = connection
      outcome.requestedModel = requestedModelOf(selected)
      if (!validDecisionEndpoint(url) || !safeModel(selected)) return skip('invalid-config')
      const key = typeof connection.apiKey === 'string' ? connection.apiKey.trim() : ''
      if (!key) return skip('missing-key')
      if (!validDecisionKey(key)) return skip('invalid-config')
      let body
      try { body = encodeRequest(request, selected) } catch { return skip('invalid-config') }
      const preflight = beforeRequest()
      if (typeof preflight?.then === 'function') await preflight
      checkActive()
      outcome.requestCount = 1
      const response = await fetchImpl(url, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, body,
      })
      // A custom adapter may resolve long after the caller has gone away.
      try { checkActive() } catch (error) { discard(response?.body); throw error }
      if (!response.ok) {
        const blocked = await safetyBlocked(response, controller.signal, checkActive)
        throw failure(blocked ? 'safety-blocked' : 'http-error')
      }
      const payload = await boundedJson(response, controller.signal, checkActive)
      checkActive()
      if (payload?.prompt_feedback?.block_reason != null) throw failure('safety-blocked')
      const parsed = await parse(payload)
      checkActive()
      if (parsed.model !== undefined) outcome.model = parsed.model
      if (parsed.usage !== undefined) outcome.usage = parsed.usage
      return Object.assign(outcome, { parsed, status: 'completed' })
    }
    return await Promise.race([interrupted, send()])
  } catch (error) {
    outcome.status = error?.decisionReason === 'cancelled' ? 'cancelled' : 'error'
    outcome.reason = TRANSPORT_REASONS.includes(error?.decisionReason) ? error.decisionReason : 'transport-error'
    return outcome
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    controller.abort()
    outcome.elapsedMs = Math.floor(performance.now() - started)
  }
}

/**
 * Legacy v1 batch for relation-only advisor checks (`prepared.request.questions`
 * keyed by `a1..a6`, every question a three-way `choice`).
 */
export async function checkDecisionBatch({ prepared, enabled, ...options }) {
  const started = Date.now()
  const result = { mode: 'shadow', requestedModel: requestedModelOf(options.model ?? DECISION_MODEL), status: 'skipped', requestCount: 0, elapsedMs: 0, omittedChecks: prepared.omittedChecks || 0, checks: prepared.checks.map(row => ({ ...row })) }
  const pending = result.checks.filter(row => row.status === 'pending')
  const settle = (reason, status = 'skipped') => {
    result.status = status
    result.reason = reason
    for (const row of pending) Object.assign(row, { status: 'skipped', reason })
  }
  if (!enabled) settle('disabled')
  else if (!pending.length) settle('no-eligible-claims')
  else {
    const outcome = await sendDecisionRequest({ ...options, enabled, request: prepared.request, parse: payload => parseDecisionResponse(payload, pending.map(row => row.id)) })
    result.requestedModel = outcome.requestedModel
    result.requestCount = outcome.requestCount
    if (outcome.status !== 'completed') settle(outcome.reason, outcome.status)
    else {
      if (outcome.model !== undefined) result.model = outcome.model
      if (outcome.usage !== undefined) result.usage = outcome.usage
      for (const row of pending) Object.assign(row, outcome.parsed.answers[row.id], { status: 'completed' })
      result.status = pending.length === result.checks.length && result.omittedChecks === 0 ? 'completed' : 'partial'
    }
  }
  result.elapsedMs = Date.now() - started
  return result
}
