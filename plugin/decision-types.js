// Gemini Decisions API (v1beta/decisions, gemini-decision-1) typed questions
// and strict per-answer validators. Browser-safe: no `node:*`, no `Buffer`
// (UTF-8 byte order is computed with TextEncoder, identical to Buffer.compare).

export const DECISION_TYPES = Object.freeze(['noul', 'choice', 'score'])
export const RELATIONS = Object.freeze(['supports', 'contradicts', 'insufficient'])
/** Official noul answers are clamped to this open-ended probability band. */
export const NOUL_MIN = 0.01
export const NOUL_MAX = 0.99
/** Ciel always asks fixed 4-level linear scales (0..3) so schemas stay static. */
export const SCORE_LEVELS = 4
export const SCORE_MAX = SCORE_LEVELS - 1
/** Strong-signal thresholds used by every local synthesis. */
export const STRONG_YES = 0.7
export const STRONG_NO = 0.3

const SUM_TOLERANCE = 0.01
const encoder = new TextEncoder()
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const isProbability = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
const round = value => Math.round(value * 1e6) / 1e6

/** Byte-wise UTF-8 comparison, equal to `Buffer.compare(Buffer.from(a), Buffer.from(b))`. */
export function compareUtf8(a, b) {
  const x = encoder.encode(String(a)), y = encoder.encode(String(b))
  const length = Math.min(x.length, y.length)
  for (let index = 0; index < length; index++) if (x[index] !== y[index]) return x[index] < y[index] ? -1 : 1
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1
}

export const utf8Bytes = text => encoder.encode(String(text)).length

/** Option labels of a choice question in canonical UTF-8 byte order. */
export function choiceOptions(question) {
  return object(question?.criteria) ? Object.keys(question.criteria).sort(compareUtf8) : []
}

/** Deterministic argmax: highest probability, ties broken by UTF-8 byte order. */
export function argmaxChoice(probabilities, options) {
  let best
  for (const option of [...options].sort(compareUtf8)) {
    if (best === undefined || probabilities[option] > probabilities[best]) best = option
  }
  return best
}

// ---- question builders (official wire shapes) ----

export function noulQuestion(instructions, trueDescription, falseDescription) {
  const question = { type: 'noul', instructions }
  if (trueDescription || falseDescription) question.criteria = { true_description: trueDescription, false_description: falseDescription }
  return question
}

export function choiceQuestion(instructions, criteria) {
  return { type: 'choice', instructions, criteria: { ...criteria } }
}

export function scoreQuestion(instructions, levels) {
  if (!Array.isArray(levels) || levels.length !== SCORE_LEVELS) throw new TypeError('score questions use exactly ' + SCORE_LEVELS + ' levels')
  return { type: 'score', instructions, criteria: [...levels] }
}

// ---- answer validators: return a normalized answer or null, never throw ----

const SCORE_KEYS = Array.from({ length: SCORE_LEVELS }, (_, i) => String(i))

function validDistribution(probabilities, keys) {
  return object(probabilities) && Object.keys(probabilities).length === keys.length
    && keys.every(key => Object.hasOwn(probabilities, key) && isProbability(probabilities[key]))
    && Math.abs(keys.reduce((sum, key) => sum + probabilities[key], 0) - 1) <= SUM_TOLERANCE
}

export function parseNoulAnswer(answer) {
  if (!object(answer) || answer.type !== 'noul') return null
  const { noul, confidence } = answer
  if (!isProbability(noul) || noul < NOUL_MIN || noul > NOUL_MAX || !isProbability(confidence)) return null
  return { type: 'noul', noul, confidence }
}

export function parseChoiceAnswer(answer, options) {
  if (!object(answer) || answer.type !== 'choice' || !Array.isArray(options) || options.length < 2) return null
  const probabilities = answer.probabilities
  if (!options.includes(answer.choice) || !isProbability(answer.confidence) || !object(probabilities)) return null
  if (!validDistribution(probabilities, options)) return null
  const ordered = [...options].sort(compareUtf8)
  const choice = argmaxChoice(probabilities, ordered)
  if (probabilities[answer.choice] !== probabilities[choice]) return null
  // Only exact ties resolve by UTF-8 byte order, never a near miss.
  return { type: 'choice', choice, confidence: answer.confidence,
    probabilities: Object.fromEntries(ordered.map(option => [option, probabilities[option]])) }
}

/**
 * Score answers carry a 0..N-1 value, a legend and a level distribution. The
 * stored `score` is always the probability-weighted expected value, so a
 * provider that reports the argmax level and one that reports the mean agree.
 */
export function parseScoreAnswer(answer, levels = SCORE_LEVELS) {
  if (!object(answer) || answer.type !== 'score' || levels !== SCORE_LEVELS) return null
  const { score, confidence, probabilities, legend } = answer
  if (!Number.isFinite(score) || score < 0 || score > SCORE_MAX || !isProbability(confidence)) return null
  // Legend is wire metadata only. Do not pass provider text through to reports.
  if (!(typeof legend === 'string' && legend.trim()) && !(Array.isArray(legend) && legend.length)
    && !(object(legend) && Object.keys(legend).length)) return null
  if (!validDistribution(probabilities, SCORE_KEYS)) return null
  const sum = SCORE_KEYS.reduce((total, key) => total + probabilities[key], 0)
  const expected = SCORE_KEYS.reduce((total, key) => total + Number(key) * probabilities[key], 0) / sum
  return { type: 'score', score: round(expected), maxScore: SCORE_MAX, confidence,
    probabilities: Object.fromEntries(SCORE_KEYS.map(key => [key, probabilities[key]])) }
}

/** Validate one answer against its own question; null marks it invalid. */
export function parseTypedAnswer(question, answer) {
  if (!object(question)) return null
  if (question.type === 'noul') return parseNoulAnswer(answer)
  if (question.type === 'choice') return parseChoiceAnswer(answer, choiceOptions(question))
  if (question.type === 'score') return parseScoreAnswer(answer, Array.isArray(question.criteria) ? question.criteria.length : SCORE_LEVELS)
  return null
}

export const strongYes = answer => answer?.type === 'noul' && answer.noul >= STRONG_YES
export const strongNo = answer => answer?.type === 'noul' && answer.noul <= STRONG_NO
/** Expected value at or above `threshold` on a 0..3 scale. */
export const highScore = (answer, threshold = 2) => answer?.type === 'score' && answer.score >= threshold
export const lowScore = (answer, threshold = 1.5) => answer?.type === 'score' && answer.score < threshold
