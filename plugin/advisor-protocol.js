// Strict read-only advisor data contracts shared by Host and Client.
// Browser-safe: also bundled into the client.
export const ADVISOR_METHODS = Object.freeze(['readAdvice', 'callModelUsage', 'decisionCredentialStatus', 'listSessionAdvice'])
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const string = (value, max = 512) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value)
const session = value => string(value, 128) && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
const integer = (value, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= 0 && value <= max
const array = (value, check, max) => Array.isArray(value) && value.length <= max && value.every(item => check(item))
const optional = (value, check) => value === undefined || check(value)
const enumOf = (...values) => value => values.includes(value)
const onlyKeys = (value, keys) => Object.keys(value).every(key => keys.includes(key))
const route = value => object(value) && string(value.provider, 256) && string(value.model, 256)
const usage = value => object(value) && optional(value.requested, route) && array(value.used, route, 32)
const probability = value => Number.isFinite(value) && value >= 0 && value <= 1
const boolean = value => typeof value === 'boolean'
const relation = enumOf('supports', 'contradicts', 'insufficient')
const decisionStatus = enumOf('completed', 'partial', 'skipped', 'error', 'cancelled')
// Historical reasons stay accepted so old records remain readable; new writes
// add 'safety-blocked' for Gemini Decisions input-filter refusals.
const decisionReason = enumOf('disabled', 'no-eligible-claims', 'invalid-config', 'missing-key', 'time-unavailable', 'cancelled', 'timeout', 'http-error', 'invalid-response', 'transport-error', 'safety-blocked', 'no-exact-claim', 'sensitive-input', 'no-source-evidence', 'limited-evidence', 'input-too-large')

/** Deterministic per-advice anomaly signals shared by Host synthesis and Client rendering. */
export const ADVICE_SIGNALS = Object.freeze(['context-conflict', 'constraint-conflict', 'assumption-unverified', 'unsupported-specifics', 'procedural-or-code', 'weak-verification-target', 'exploratory-framing', 'inconclusive'])
export const DECISION_POLICY_VERSION = 'ciel-decision-v2.0'
export const DECISION_DEPTHS = Object.freeze(['standard', 'quick'])
export const CREDENTIAL_SOURCES = Object.freeze(['settings', 'credentials', 'launchEnvironment', 'environment', 'custom-missing-key', 'none'])

// ---- v1 (value.v === undefined): unchanged historical contract ----
const advisorDecisionCheck = value => object(value) && /^a[1-6]$/.test(value.id)
  && (value.status === 'skipped' ? decisionReason(value.reason) : value.status === 'completed'
    && relation(value.relation) && probability(value.confidence) && object(value.probabilities)
    && Object.keys(value.probabilities).length === 3
    && ['supports', 'contradicts', 'insufficient'].every(key => probability(value.probabilities[key]))
    && Math.abs(Object.values(value.probabilities).reduce((a, b) => a + b, 0) - 1) <= 0.001)
const isAdvisorDecisionV1 = value => object(value) && value.mode === 'shadow' && value.scope === 'provided-context'
  && string(value.requestedModel, 128) && enumOf('completed', 'partial', 'skipped', 'error', 'cancelled')(value.status)
  && integer(value.requestCount, 1) && integer(value.elapsedMs) && integer(value.omittedChecks)
  && array(value.checks, advisorDecisionCheck, 6) && new Set(value.checks.map(row => row.id)).size === value.checks.length
  && optional(value.reason, decisionReason) && optional(value.model, model => string(model, 128))
  && optional(value.usage, tokens => object(tokens) && integer(tokens.inputTokens) && integer(tokens.outputTokens))

// ---- v2 (value.v === 2): multi-axis measurement ----
const SCORE_KEYS = ['0', '1', '2', '3']
const noulMetric = value => object(value) && onlyKeys(value, ['noul', 'confidence']) && probability(value.noul) && probability(value.confidence)
const scoreMetric = value => object(value) && onlyKeys(value, ['score', 'maxScore', 'confidence', 'probabilities'])
  && Number.isSafeInteger(value.maxScore) && value.maxScore >= 1 && value.maxScore <= 3
  && Number.isFinite(value.score) && value.score >= 0 && value.score <= value.maxScore
  && probability(value.confidence) && object(value.probabilities)
  && Object.keys(value.probabilities).length > 0
  && Object.keys(value.probabilities).every(key => SCORE_KEYS.indexOf(key) >= 0 && Number(key) <= value.maxScore && probability(value.probabilities[key]))
  && Math.abs(Object.values(value.probabilities).reduce((a, b) => a + b, 0) - 1) <= 0.01
const METRIC_CHECKS = { applicablePremise: noulMetric, contextConflict: noulMetric, premiseSupport: scoreMetric, proceduralOrCodeLeak: noulMetric, unverifiedSpecifics: noulMetric, verificationQuality: scoreMetric }
const metrics = value => object(value) && Object.entries(value).every(([key, metric]) => Object.hasOwn(METRIC_CHECKS, key) && METRIC_CHECKS[key](metric))
const relationDistribution = value => object(value) && Object.keys(value).length === 3
  && ['supports', 'contradicts', 'insufficient'].every(key => probability(value[key]))
  && Math.abs(Object.values(value).reduce((a, b) => a + b, 0) - 1) <= 0.01
const signals = value => array(value, enumOf(...ADVICE_SIGNALS), 8) && new Set(value).size === value.length
const CHECK_IDS = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']
const CHECK_V2_KEYS = ['id', 'status', 'reason', 'relation', 'confidence', 'probabilities', 'signals', 'conflictingConstraints', 'metrics']
const advisorDecisionCheckV2 = value => object(value) && onlyKeys(value, CHECK_V2_KEYS) && CHECK_IDS.includes(value.id)
  && enumOf('completed', 'partial', 'skipped')(value.status)
  && (value.status === 'skipped' ? decisionReason(value.reason) : optional(value.reason, decisionReason))
  && optional(value.relation, relation)
  && optional(value.confidence, probability)
  && optional(value.probabilities, relationDistribution)
  && optional(value.signals, signals)
  && optional(value.conflictingConstraints, list => array(list, item => string(item, 240), 8))
  && optional(value.metrics, metrics)
const DECISION_V2_KEYS = ['v', 'mode', 'scope', 'policyVersion', 'depth', 'requestedModel', 'model', 'status', 'reason', 'requestCount', 'elapsedMs', 'omittedChecks', 'usage', 'inputCoaching', 'checks']
const isAdvisorDecisionV2 = value => object(value) && onlyKeys(value, DECISION_V2_KEYS) && value.v === 2
  && value.mode === 'shadow' && value.scope === 'provided-context'
  && string(value.policyVersion, 64) && enumOf(...DECISION_DEPTHS)(value.depth)
  && string(value.requestedModel, 128) && optional(value.model, model => string(model, 128))
  && decisionStatus(value.status) && optional(value.reason, decisionReason)
  && integer(value.requestCount, 1) && integer(value.elapsedMs) && integer(value.omittedChecks)
  && optional(value.usage, tokens => object(tokens) && onlyKeys(tokens, ['inputTokens', 'outputTokens']) && integer(tokens.inputTokens) && integer(tokens.outputTokens))
  && optional(value.inputCoaching, coaching => object(coaching) && onlyKeys(coaching, ['draftApproval', 'weakGrounding']) && boolean(coaching.draftApproval) && boolean(coaching.weakGrounding))
  && array(value.checks, advisorDecisionCheckV2, 6) && new Set(value.checks.map(row => row.id)).size === value.checks.length

/** Accepts legacy v1 records (`v` absent) and v2 measurements (`v: 2`). */
export const isAdvisorDecision = value => object(value) && (value.v === undefined ? isAdvisorDecisionV1(value) : value.v === 2 && isAdvisorDecisionV2(value))

// DSH's tool schema subset excludes numeric bounds, patterns and maxItems.
// Transport parsing and isAdvisorDecision enforce those constraints at the boundary.
const decisionCountSchema = { type: 'integer' }
const decisionProbabilitySchema = { type: 'number' }
const noulMetricSchema = { type: 'object', additionalProperties: false, required: ['noul', 'confidence'],
  properties: { noul: decisionProbabilitySchema, confidence: decisionProbabilitySchema } }
const scoreMetricSchema = { type: 'object', additionalProperties: false, required: ['score', 'maxScore', 'confidence', 'probabilities'],
  properties: {
    score: { type: 'number' }, maxScore: decisionCountSchema, confidence: decisionProbabilitySchema,
    probabilities: { type: 'object', additionalProperties: false, properties: Object.fromEntries(SCORE_KEYS.map(key => [key, decisionProbabilitySchema])) },
  } }
export const ADVISOR_DECISION_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['mode', 'scope', 'requestedModel', 'status', 'requestCount', 'elapsedMs', 'omittedChecks', 'checks'],
  properties: {
    v: { type: 'integer', enum: [2] },
    mode: { type: 'string', enum: ['shadow'] }, scope: { type: 'string', enum: ['provided-context'] },
    policyVersion: { type: 'string' }, depth: { type: 'string', enum: [...DECISION_DEPTHS] },
    requestedModel: { type: 'string' }, model: { type: 'string' }, reason: { type: 'string' },
    status: { type: 'string', enum: ['completed', 'partial', 'skipped', 'error', 'cancelled'] },
    requestCount: { ...decisionCountSchema, enum: [0, 1] }, elapsedMs: decisionCountSchema, omittedChecks: decisionCountSchema,
    usage: { type: 'object', additionalProperties: false, required: ['inputTokens', 'outputTokens'],
      properties: { inputTokens: decisionCountSchema, outputTokens: decisionCountSchema } },
    inputCoaching: { type: 'object', additionalProperties: false, required: ['draftApproval', 'weakGrounding'],
      properties: { draftApproval: { type: 'boolean' }, weakGrounding: { type: 'boolean' } } },
    checks: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['id', 'status'],
      properties: {
        id: { type: 'string', enum: [...CHECK_IDS] }, status: { type: 'string', enum: ['completed', 'partial', 'skipped'] },
        reason: { type: 'string' }, relation: { type: 'string', enum: ['supports', 'contradicts', 'insufficient'] },
        confidence: decisionProbabilitySchema,
        probabilities: { type: 'object', additionalProperties: false, required: ['supports', 'contradicts', 'insufficient'],
          properties: { supports: decisionProbabilitySchema, contradicts: decisionProbabilitySchema, insufficient: decisionProbabilitySchema } },
        signals: { type: 'array', items: { type: 'string', enum: [...ADVICE_SIGNALS] } },
        conflictingConstraints: { type: 'array', items: { type: 'string' } },
        metrics: { type: 'object', additionalProperties: false, properties: {
          applicablePremise: noulMetricSchema, contextConflict: noulMetricSchema, premiseSupport: scoreMetricSchema,
          proceduralOrCodeLeak: noulMetricSchema, unverifiedSpecifics: noulMetricSchema, verificationQuality: scoreMetricSchema,
        } },
      },
    } },
  },
}

const shapes = {
 readAdvice: { sessionId: session, callId: string },
 callModelUsage: { sessionId: session, kind: enumOf('tool'), id: string },
 decisionCredentialStatus: {},
 listSessionAdvice: { sessionId: session, limit: v => optional(v, n => integer(n, 50) && n >= 1) },
}
function invalid(method, direction) {
  const error = new Error('Ciel ' + method + ' ' + direction + ' does not match the advisor protocol')
  error.code = direction === 'request' ? 'CIEL_PROTOCOL_REQUEST_INVALID' : 'CIEL_PROTOCOL_RESPONSE_INVALID'
  error.stack = 'Error: ' + error.message // Never echo the offending value.
  throw error
}

export function parseAdvisorRequest(method, value) {
  if (!ADVISOR_METHODS.includes(method) || !object(value)) invalid(method, 'request')
  const fields = shapes[method]
  if (Object.keys(value).some(key => !Object.hasOwn(fields, key)) || Object.entries(fields).some(([key, check]) => !check(value[key]))) invalid(method, 'request')
  return value
}

/** Readiness of the Gemini Decision credential chain; never carries a secret. */
export const isDecisionCredentialStatus = value => object(value)
  && onlyKeys(value, ['officialEndpoint', 'endpointValid', 'modelValid', 'keyFormatValid', 'configured', 'source'])
  && boolean(value.officialEndpoint) && boolean(value.endpointValid) && boolean(value.modelValid)
  && boolean(value.keyFormatValid) && boolean(value.configured) && enumOf(...CREDENTIAL_SOURCES)(value.source)
const title = value => typeof value === 'string' && value.length <= 160 && !/[\u0000-\u001f\u007f]/.test(value)
/** One compact row of the in-session consultation switcher. */
export const isAdviceSummary = value => object(value)
  && onlyKeys(value, ['callId', 'kind', 'createdAt', 'itemCount', 'titles', 'hasPreamble', 'conflictCount', 'decisionStatus', 'modelUsage'])
  && string(value.callId) && enumOf('tool', 'command')(value.kind) && integer(value.createdAt)
  && integer(value.itemCount, 64) && array(value.titles, title, 6) && boolean(value.hasPreamble)
  && integer(value.conflictCount, 64) && optional(value.decisionStatus, decisionStatus) && optional(value.modelUsage, usage)

/** The persisted subset; 'not-saved' only exists in live tool metadata. */
export const isStoredAdvice = value => object(value) && session(value.sessionId) && string(value.callId)
  && typeof value.text === 'string' && optional(value.modelUsage, usage)
  && optional(value.decision, isAdvisorDecision) && optional(value.jev, isAdvisorDecision)
  && optional(value.preamble, v => typeof v === 'string' && v.length <= 2000)
  && optional(value.recordStatus, enumOf('saved', 'redacted'))

export function parseAdvisorResult(method, value) {
 if (!ADVISOR_METHODS.includes(method) || !object(value)) invalid(method, 'response')
 if (value.ok === false) {
  if (!string(value.error, 4096) || !optional(value.code, v => string(v, 128)) || !optional(value.retryable, v => typeof v === 'boolean')) invalid(method, 'response')
  return value
 }
 let valid
 switch (method) {
  case 'callModelUsage':
   valid = value.modelUsage === null || usage(value.modelUsage)
   break
  case 'decisionCredentialStatus':
   valid = value.ok === true && isDecisionCredentialStatus(value.status)
   break
  case 'listSessionAdvice':
   valid = value.ok === true && array(value.items, isAdviceSummary, 50)
   break
  default:
   valid = value.ok === true && isStoredAdvice(value.advice)
 }
 if (!valid) invalid(method, 'response')
 return value
}
function advisorCodec(method, direction) {
  const schema = { parse: value => direction === 'request' ? parseAdvisorRequest(method, value) : parseAdvisorResult(method, value) }
  return { mode: 'strict', typeSymbol: `dsh-advisor/${method}${direction === 'request' ? 'Request' : 'Result'}`, schema, create: () => schema }
}
export function advisorInvocation(method) {
  if (!ADVISOR_METHODS.includes(method)) invalid(method, 'request')
  return {
    id: `dsh-advisor#cielAdvisor/${method}`, service: 'cielAdvisor', namespace: 'cielAdvisor', method,
    invocation: { kind: 'direct' },
    parameters: [{ name: 'request', wire: 'request', source: 'json', codec: advisorCodec(method, 'request') }],
    result: advisorCodec(method, 'result'),
  }
}
export const ADVISOR_REMOTE = { package: 'dsh-advisor', descriptors: ADVISOR_METHODS.map(advisorInvocation) }

export function assertAdvisorResultIdentity(method, request, value) {
 if (!object(value)) invalid(method, 'response')
 if (value.advice && ['sessionId','callId'].some(key => value.advice[key] !== request[key])) invalid(method, 'response')
 return value
}
