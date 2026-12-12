// The consultation gate and planning reminder share one event classification.
import { sessionActivityEvents } from './advisor-content.js'

/**
 * Consultation inputs reconstructed from the caller's session log, augmented
 * by createConsultationGate's in-memory reservations: calls already settled
 * this turn, whether independent work succeeded in the turn/session,
 * and whether independent work happened after the last settled consultation.
 * A call counts once its tool/result lands, so the in-flight call never gates
 * itself. Only REAL consultations count: a call rejected by one of these
 * gates (a form error, not a consultation) neither burns budget nor arms the
 * follow-up gap — observed live, where an empty-context rejection poisoned
 * the model's immediate, correctly-filled retry. A call that passed the gates
 * and then failed at the provider still counts (no retry storms). Telemetry
 * surprises return `undefined`; new consultations fail closed rather than
 * spending against an unknown budget.
 */
// New refusals open with a stable `[ciel:gate:<code>] ` machine prefix so a
// caller, a test or a UI can branch on the reason instead of matching prose.
// The historical English and Chinese heads stay accepted verbatim: they are the
// only thing old session logs contain, and replaying an old log must not start
// charging those refusals to the consultation budget. `[ciel:gate:empty_question]`
// (an empty question) rides the generic machine-prefix branch like every code.
const GATE_REJECTION_HEAD =
  /^(?:Error: )?(?:\[ciel:gate:[a-z0-9_]+\]|context is required:|explore first:|follow-ups must be driven by NEW facts:|advisor budget for this planning phase is exhausted|advisor consultation already in flight|advisor telemetry unavailable|invalid advisor route:|咨询输入含疑似凭据|Ciel disabled|Ciel requires tools\.guard)/

/** Planning/advisor bookkeeping and the PTC wrapper are not independent environment work. */
const NON_EXPLORATION_TOOLS = new Set(['ask_advisor', 'run_code', 'todo_write', 'exit_plan_mode'])

function gateFacts(parent) {
  try {
    return consultationFacts(sessionActivityEvents(parent?.session))
  } catch {
    return undefined
  }
}

/** Cheap current-turn lookup for the profile cache as well as admission. */
export function currentTurn(events) {
  if (!Array.isArray(events)) return undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'turn/start') {
      return { turnStart: index, turnKey: event.seq ?? event.data?.turn ?? index }
    }
  }
  return { turnStart: -1, turnKey: 'no-turn' }
}

// Only failed advisor results need text; never concatenate long read outputs.
function resultHead(content) {
  if (typeof content === 'string') return content.slice(0, 160)
  let head = ''
  if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block?.text === 'string') head += block.text.slice(0, 160 - head.length)
      if (head.length === 160) break
    }
  }
  return head
}

/** Shared durable interpretation for both admission and planning reminders. */
function consultationFacts(events) {
  const turn = currentTurn(events)
  if (!turn) return undefined
  const { turnStart, turnKey } = turn
  const firstTurnIndex = Math.max(0, turnStart)
  // Replay in log order. A result can settle only a preceding call in this
  // turn, and only once. Older turns contribute to session exploration only.
  const pending = new Map()
  let unattributedStarts = 0
  let settledThisTurn = 0
  let pendingThisTurn = 0
  let lastSettledAdvisorResult = -1
  let latestWorkCall = -1
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (!event) continue
    const data = event.data
    if (event.type === 'turn/start') {
      pending.clear()
      continue
    }
    if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
      // A legacy start with no parent ID disqualifies only wrappers then
      // in flight, not all future opaque executions in the session.
      if (event.type === 'tool/ptc-dispatch-start' || (data && Object.hasOwn(data, 'parentCallId'))) {
        if (data?.parentCallId) {
          const parent = pending.get(data.parentCallId)
          if (parent) parent.dispatched = true
        } else unattributedStarts += 1
      }
      if (event.type !== 'tool/call') continue
      const { callId, name } = data ?? {}
      if (typeof callId !== 'string' || !callId || typeof name !== 'string' || !name.trim()) continue
      if (pending.has(callId)) continue
      pending.set(callId, { index, name, unattributedStarts, dispatched: false })
      if (name === 'ask_advisor' && index >= firstTurnIndex) pendingThisTurn += 1
      continue
    }
    if (event.type !== 'tool/result') continue
    const message = data?.message
    if (!Array.isArray(message?.content)) continue
    for (const part of message.content) {
      if (part?.type !== 'tool-result') continue
      const call = pending.get(part.toolCallId)
      if (!call) continue
      pending.delete(part.toolCallId)
      const failed = part.isError === true || message.isError === true
      if (call.name === 'ask_advisor') {
        if (call.index < firstTurnIndex) continue
        pendingThisTurn -= 1
        if (failed && GATE_REJECTION_HEAD.test(resultHead(part.content))) continue
        settledThisTurn += 1
        lastSettledAdvisorResult = index
      } else if (!failed && (!NON_EXPLORATION_TOOLS.has(call.name) ||
        (call.name === 'run_code' && !call.dispatched && call.unattributedStarts === unattributedStarts))) {
        // A concurrent read can land after the answer without verifying it.
        latestWorkCall = Math.max(latestWorkCall, call.index)
      }
    }
  }
  const explorationDoneSession = latestWorkCall >= 0
  const explorationDoneTurn = latestWorkCall >= firstTurnIndex
  const workSinceLast = lastSettledAdvisorResult < 0 || latestWorkCall > lastSettledAdvisorResult
  return {
    turnKey,
    settledThisTurn,
    pendingThisTurn,
    turnStart,
    explorationDone: explorationDoneSession,
    explorationDoneSession,
    explorationDoneTurn,
    workSinceLast,
  }
}

/** One-shot reminder rendered by the agent-scoped context when planning starts unconsulted. */
const PLAN_REMINDER_TEXT =
  "[advisor:plan-reminder] Planning has started in this turn and the advisor has not been consulted. If this task involves an open design space, an unfamiliar domain, an irreversible decision, or a difficult diagnosis—and the task is bigger than one consultation round-trip—call ask_advisor now with the facts you have gathered. Judge the decision space, not prompt length: a one-line request can hide a large open design. If the task is mechanical or fully specified, ignore this reminder."

/** Variant used while the exploration gate would still refuse a consultation. */
const PLAN_REMINDER_EXPLORE_TEXT =
  "[advisor:plan-reminder] Planning has started in this turn and the advisor has not been consulted. If this task involves an open design space, an unfamiliar domain, an irreversible decision, or a difficult diagnosis—and the task is bigger than one consultation round-trip—first complete at least one environment read or search (ask_advisor refuses consultations before independent exploration), then call ask_advisor with the facts you gathered. Judge the decision space, not prompt length. If the task is mechanical or fully specified, ignore this reminder."

/**
 * Self-evaluating text for the per-agent reminder context: the reminder string
 * exactly when this turn shows a planning signal with no consultation and no
 * reminder yet, `''` (excluded from the snapshot) otherwise. Every condition
 * reads the durable session log, including the reminder's own
 * `[advisor:plan-reminder]` marker in an earlier snapshot — at-most-once per
 * turn, immune to compaction and process restarts; any surprise hides the
 * reminder rather than blocking a request. When the optional Decision turn
 * profile (looked up, never awaited) classified the turn as mechanical, the
 * reminder stays silent.
 */
function reminderTextFor(agent, current, turnProfileLookup) {
  try {
    const cfg = current()
    if (cfg.enabled === false || !cfg.planReminderEnabled) return ''
    const events = sessionActivityEvents(agent.session)
    if (!Array.isArray(events)) return ''
    const facts = consultationFacts(events)
    if (!facts || facts.turnStart < 0 || facts.settledThisTurn > 0 || facts.pendingThisTurn > 0) return ''
    const turnStart = facts.turnStart
    let planning = false
    for (let index = turnStart; index < events.length; index += 1) {
      const event = events[index]
      if (!event) continue
      if (event.type === 'tool/call' && event.data) {
        if (event.data.name === 'todo_write' || event.data.name === 'exit_plan_mode') planning = true
      } else if (event.type === 'user/message') {
        const source = event.data?.source
        if (source?.kind !== 'runtime-context' && (source?.kind !== 'plugin' || source.plugin !== '@deepseek-ai/dsh-system-prompt')) continue
        if (Array.isArray(source.sections) && !source.sections.some(section => section?.name === 'advisor:plan-reminder')) continue
        const content = event.data && event.data.content
        if (
          Array.isArray(content) &&
          content.some(
            (part) => part && typeof part.text === 'string' && part.text.includes('[advisor:plan-reminder]'),
          )
        ) {
          return ''
        }
      }
    }
    if (!planning) return ''
    if (cfg.decisionReminderEnabled === true && typeof turnProfileLookup === 'function') {
      let profile
      try { profile = turnProfileLookup(agent, facts.turnKey) } catch { profile = undefined }
      if (profile && profile.status === 'completed' && profile.suppressReminder === true) return ''
    }
    const explored = cfg.explorationScope === 'turn' ? facts.explorationDoneTurn : facts.explorationDoneSession
    return cfg.requireExploration && !explored ? PLAN_REMINDER_EXPLORE_TEXT : PLAN_REMINDER_TEXT
  } catch {
    return ''
  }
}

function createConsultationGate() {
  const entries = new WeakMap()
  return {
    reserve(parent, facts, limit) {
      if (!facts) throw new Error('[ciel:gate:telemetry_unavailable] advisor telemetry unavailable; refusing an unmetered consultation')
      let entry = entries.get(parent)
      if (entry?.active) throw new Error('[ciel:gate:in_flight] advisor consultation already in flight for this session')
      if (!entry || entry.turnKey !== facts.turnKey) {
        entry = { turnKey: facts.turnKey, spent: facts.settledThisTurn, active: false }
        entries.set(parent, entry)
      }
      entry.spent = Math.max(entry.spent, facts.settledThisTurn)
      if (entry.spent >= limit) throw new Error('[ciel:gate:budget_exhausted] advisor budget for this planning phase is exhausted')
      entry.spent += 1
      entry.active = true
      return () => { entry.active = false }
    },
  }
}

export { GATE_REJECTION_HEAD, NON_EXPLORATION_TOOLS, gateFacts, consultationFacts, PLAN_REMINDER_TEXT, PLAN_REMINDER_EXPLORE_TEXT, reminderTextFor, createConsultationGate }
