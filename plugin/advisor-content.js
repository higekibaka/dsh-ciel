import { redactSensitiveText } from './sensitive-text.js'

function outputText(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/** Collapse whitespace and clip a diagnostic string to one readable line. */
function clip(text, max = 300) {
  const oneLine = String(text).replace(/\s+/g, ' ').trim()
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`
}

/**
 * Unwrap nested provider envelopes (`{"error":{"message":"{\"error":…"}}}` —
 * adapters sometimes stringify an upstream body into their own message) down
 * to the innermost plain message, then clip it.
 */
function unwrapErrorMessage(message) {
  let text = String(message === undefined || message === null ? '' : message)
  for (let depth = 0; depth < 3; depth += 1) {
    const trimmed = text.trim()
    if (!trimmed.startsWith('{')) break
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      break
    }
    const inner = parsed && typeof parsed === 'object'
      ? (parsed.error && parsed.error.message !== undefined ? parsed.error.message : parsed.message)
      : undefined
    if (typeof inner !== 'string' || inner === text) break
    text = inner
  }
  return clip(redactSensitiveText(text).text)
}

/**
 * Best-effort terminal-error detail from a one-shot child's own log. The run
 * result carries only a stopReason, but the child records `turn/end` with the
 * model/transport failure before the run settles, and `run.localAgent` keeps
 * the session reachable until disposal. Reads leaf fields only; any shape
 * surprise degrades to the bare stopReason, never to a secondary failure.
 */
function childErrorDetail(run) {
  const agent = run.localAgent
  if (agent === undefined) return ''
  let events
  try {
    events = sessionActivityEvents(agent.session)
  } catch {
    return ''
  }
  if (!Array.isArray(events)) return ''
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (!event || event.type !== 'turn/end') continue
    const reason = event.data && event.data.reason
    if (reason && reason.kind === 'error' && reason.error !== undefined) {
      const message = typeof reason.error === 'object' && reason.error !== null
        ? reason.error.message
        : reason.error
      return unwrapErrorMessage(message)
    }
    return ''
  }
  return ''
}

/** Read-only adapter for V3/V4 native and PTC tool event vocabularies.
 * This never appends synthetic events to the session or guesses model identity.
 * A PTC result is accepted only after its exact matching dispatch start.
 */
function toolEventView(events) {
  return normalizeToolEvents(events, true)
}

/** PTC fallback metadata: the same lean shape the native presentationMeta carries. */
function ptcAdvisorMeta(content) {
  const parsed = parseAdvisorItems(outputText(content))
  return { v: 1, items: parsed.items, issues: parsed.issues, ...(parsed.preamble ? { preamble: parsed.preamble } : {}) }
}

function normalizeToolEvents(events, withAdvisorMeta) {
  if (!Array.isArray(events)) return events
  const starts = new Map()
  let turn, step
  return events.map(event => {
    if (event?.type === 'turn/start') {
      starts.clear()
      turn = event.data?.turn
      step = undefined
    }
    if (event?.type === 'step/start') step = event.data?.step
    if (event?.type === 'tool/result' && event.data?.message?.role === 'tool'
      && typeof event.data.message.toolCallId === 'string'
      && Array.isArray(event.data.message.content)
      && !event.data.message.content.some(block => block?.type === 'tool-result')) {
      const message = event.data.message
      return { ...event, data: { ...event.data, message: { ...message, content: [{
        type: 'tool-result', toolCallId: message.toolCallId, content: message.content, isError: message.isError,
      }] } } }
    }
    if (event?.type === 'tool/ptc-dispatch-start' && typeof event.data?.subCallId === 'string') {
      const data = event.data
      starts.set(data.subCallId, data)
      return { ...event, type: 'tool/call', data: { turn, step, callId: data.subCallId, name: data.name, arguments: JSON.stringify(data.arguments), parentCallId: typeof data.parentCallId === 'string' ? data.parentCallId : null } }
    }
    if (event?.type === 'tool/ptc-dispatch' && typeof event.data?.subCallId === 'string') {
      const data = event.data, start = starts.get(data.subCallId)
      if (!start || start.name !== data.name || start.parentCallId !== data.parentCallId) return event
      starts.delete(data.subCallId)
      const meta = withAdvisorMeta && data.name === 'ask_advisor' && !data.isError
        ? ptcAdvisorMeta(data.content) : undefined
      return { ...event, type: 'tool/result', data: { turn, step, ...(meta ? { meta } : {}), message: { content: [{ type: 'tool-result', toolCallId: data.subCallId, content: data.content, isError: data.isError }] } } }
    }
    return event
  })
}
function readSession(session, withAdvisorMeta) {
  if (!session) return undefined
  if (typeof session.snapshotEvents === 'function') return normalizeToolEvents(session.snapshotEvents(), withAdvisorMeta)
  const events = session.events
  return Array.isArray(events) ? normalizeToolEvents(events, withAdvisorMeta) : undefined
}
function sessionEvents(session) {
  return readSession(session, true)
}
/**
 * Lightweight view for the admission gate and reminder: identical V3/V4 and
 * PTC normalization, but never parses advisor Markdown (it runs on every
 * system-prompt assembly).
 */
function sessionActivityEvents(session) {
  return readSession(session, false)
}

const RENDERED_DECISION_HEADS = ['[Ciel Gemini Decision 顾问建议检查：', '[Ciel · 顾问建议背景体检：']

/**
 * Drop the Decision check block Ciel itself prepends to the caller-visible
 * tool result (PTC fallback text), so it is never parsed as advisor preamble.
 */
function stripRenderedDecisionHeader(text) {
  if (typeof text !== 'string') return text
  if (!RENDERED_DECISION_HEADS.some(head => text.startsWith(head))) return text
  const gap = /\r?\n\r?\n/.exec(text)
  return gap ? text.slice(gap.index + gap[0].length) : ''
}

const CANONICAL_HEAD = /^## \[(high|mid|low)\][ \t]*(.*)$/
const TOLERANT_HEAD = /^[ \t]{0,3}#{2,3}[ \t]*\[[ \t]*(high|mid|low)[ \t]*\][ \t]*(.*)$/i
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/
const FIELD_ALIASES = { '方向': 'framing', '思路': 'framing', '陷阱': 'pitfalls', '验证目标': 'verification_target', '验证': 'verification_target' }
const FIELD = /^(?:(\*\*|__)[ \t]*)?(framing|pitfalls|verification[_ ]target|验证目标|方向|思路|陷阱|验证)[ \t]*(?:(\*\*|__)[ \t]*)?[:：]/i
const CANONICAL_FIELD = /^(framing|pitfalls|verification_target)[ \t]*:/

/** Split into lines with absolute offsets, tagging lines inside a code fence. */
function scanLines(text) {
  const lines = []
  let fence = null
  let at = 0
  while (at <= text.length) {
    let end = text.indexOf('\n', at)
    if (end < 0) end = text.length
    const line = text.slice(at, end).replace(/\r$/, '')
    const marker = FENCE.exec(line)
    let fenced = fence !== null
    if (marker) {
      if (fence === null) { fence = marker[1]; fenced = true }
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && line.trim() === marker[1]) { fence = null; fenced = true }
    }
    lines.push({ text: line, at, fenced })
    if (end >= text.length) break
    at = end + 1
  }
  // An unfinished code fence extends to the end of the answer.
  return lines
}

function fieldKey(label) {
  const lower = label.toLowerCase()
  if (lower === 'verification target' || lower === 'verification_target') return 'verification_target'
  return FIELD_ALIASES[label] ?? lower
}

/** Use original offsets even in mixed-style answers: keep CRLF, code blocks
 * and inline bold intact. As in the canonical parser, first occurrence wins.
 */
function sectionFields(text, lines, start, end, secEnd) {
  const values = { framing: '', pitfalls: '', verification_target: '' }
  const recovered = []
  const seen = new Set()
  let key, valueStart
  const finish = at => {
    if (key) values[key] = text.slice(valueStart, at).trim()
  }
  for (let i = start; i < end; i += 1) {
    const line = lines[i]
    if (line.fenced) continue
    const field = line.text.replace(/^[ \t]+/, '')
    const match = FIELD.exec(field)
    if (!match) continue
    const [, open, label, close] = match
    let prefix = match[0].length
    if (close && close !== open) continue
    if (open && !close) {
      // **label:** value — never strip a value's own bold opener.
      if (!field.startsWith(open, prefix)) continue
      prefix += open.length
    }
    finish(line.at)
    key = fieldKey(label)
    if (seen.has(key)) { key = undefined; continue }
    seen.add(key)
    valueStart = line.at + line.text.length - field.length + prefix
    if (!CANONICAL_FIELD.test(field)) recovered.push(key)
  }
  finish(secEnd)
  return { values, recovered }
}

function parseAdvisorItems(text) {
  const cleanText = stripRenderedDecisionHeader(typeof text === 'string' ? text : '')
  const lines = scanLines(cleanText)
  const heads = []
  lines.forEach((line, index) => {
    if (line.fenced) return
    const canonical = CANONICAL_HEAD.exec(line.text)
    const match = canonical || TOLERANT_HEAD.exec(line.text)
    if (!match) return
    heads.push({ tier: match[1].toLowerCase(), title: (match[2] || '').trim(), at: line.at, line: index, recovered: !canonical, raw: line.text })
  })
  if (heads.length === 0) return { items: [], issues: [], preamble: '', sections: [] }
  const issues = []
  if (heads.length > 6) issues.push('item count ' + heads.length + ' exceeds the 6-item cap')
  const items = []
  const sections = []
  for (let i = 0; i < heads.length; i += 1) {
    const head = heads[i]
    const next = heads[i + 1]
    const secEnd = next ? next.at : cleanText.length
    const title = head.title.slice(0, 120)
    const { values, recovered: recoveredFields } = sectionFields(
      cleanText, lines, head.line + 1, next ? next.line : lines.length, secEnd,
    )
    const item = {
      tier: head.tier,
      title,
      framing: values.framing.slice(0, 1200),
      pitfalls: values.pitfalls.slice(0, 1200),
      verificationTarget: values.verification_target.slice(0, 600),
    }
    const label = 'item ' + (i + 1) + ' ("' + item.title + '")'
    if (head.recovered) issues.push(label + ' heading recovered from non-canonical form "' + head.raw.trim().slice(0, 80) + '"')
    for (const name of recoveredFields) issues.push(label + ' ' + name + ' recovered from a non-canonical label')
    if (item.framing === '') issues.push(label + ' lacks framing')
    if (item.verificationTarget === '') issues.push(label + ' lacks verification_target')
    items.push(item)
    sections.push({ id: 'a' + (i + 1), tier: item.tier, title: item.title, raw: cleanText.slice(head.at, secEnd), hasFraming: item.framing !== '' })
  }
  const preamble = cleanText.slice(0, heads[0].at).trim().slice(0, 1200)
  return { items, issues, preamble, sections }
}

export { outputText, childErrorDetail, toolEventView, sessionEvents, sessionActivityEvents, stripRenderedDecisionHeader, parseAdvisorItems }
