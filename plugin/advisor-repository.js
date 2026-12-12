import * as records from './record-store.js'
import { detectSensitiveText } from './sensitive-text.js'
import { modelUsageSnapshot } from './model-usage.js'
import { parseAdvisorItems } from './advisor-content.js'
import { isAdviceSummary, isStoredAdvice } from './advisor-protocol.js'

const CONFLICT_SIGNALS = new Set(['context-conflict', 'constraint-conflict'])

/** Count Decision checks that flagged a background or hard-constraint conflict (v1 and v2). */
function conflictCount(decision) {
  if (!decision || !Array.isArray(decision.checks)) return 0
  let count = 0
  for (const check of decision.checks) {
    if (!check || typeof check !== 'object') continue
    const signals = Array.isArray(check.signals) ? check.signals : []
    if (check.relation === 'contradicts' || signals.some(signal => CONFLICT_SIGNALS.has(signal))
      || (Array.isArray(check.conflictingConstraints) && check.conflictingConstraints.length > 0)) count += 1
  }
  return Math.min(count, 64)
}

// Old or damaged records can have derived fields inconsistent with the prose.
export function hasSensitiveAdvice(value) {
  return detectSensitiveText(value.text)
    || (typeof value.preamble === 'string' && detectSensitiveText(value.preamble))
    || (Array.isArray(value.items) && value.items.some(item => typeof item?.title === 'string' && detectSensitiveText(item.title)))
}

/** Only summarize records that the detail RPC can actually open. */
function adviceSummary(row, sessionId) {
  const value = row?.value
  if (!isStoredAdvice(value) || value.sessionId !== sessionId || value.callId !== row.id || hasSensitiveAdvice(value)) return null
  const items = Array.isArray(value.items) ? value.items : []
  const decision = value.decision ?? value.jev
  const usage = value.modelUsage && modelUsageSnapshot(value.modelUsage)
  const summary = {
    callId: value.callId,
    kind: value.kind ?? (value.callId.startsWith('command:') ? 'command' : 'tool'),
    createdAt: value.createdAt ?? 0,
    itemCount: Math.min(items.length, 64),
    titles: items.slice(0, 6).map(item => typeof item?.title === 'string'
      ? item.title.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 160) : ''),
    hasPreamble: !!value.preamble?.trim(),
    conflictCount: conflictCount(decision),
    ...(decision ? { decisionStatus: decision.status } : {}),
    ...(usage ? { modelUsage: usage } : {}),
  }
  return isAdviceSummary(summary) ? summary : null
}

export function createAdvisorRepository({ store = records, home } = {}) {
  const options = home === undefined ? {} : { home }
  const readRecord = (kind, session, id, opts) => store.readRecord(kind, session, id, { ...options, ...opts })
  const writeRecord = (kind, session, id, value, opts) => store.writeRecord(kind, session, id, value, { ...options, ...opts })
  const validSession = sessionId => typeof sessionId === 'string' && sessionId.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)
  const callRecordId = (kind, id) => kind + ':' + id
  async function persistCallModelUsage(sessionId, kind, id, usage) {
    if (!validSession(sessionId) || !(kind === 'tool') || typeof id !== 'string' || id === '') return false
    await writeRecord('calls', sessionId, callRecordId(kind, id), { kind, id, modelUsage: modelUsageSnapshot(usage), createdAt: Date.now() })
    return true
  }
  async function readCallModelUsage(sessionId, kind, id) {
    if (!validSession(sessionId) || !(kind === 'tool') || typeof id !== 'string' || id === '') return null
    const record = await readRecord('calls', sessionId, callRecordId(kind, id))
    return record ? modelUsageSnapshot(record.modelUsage) : null
  }
  /**
   * Persist one advice record. `text` must already be screened (index.js
   * redacts first); a credential-shaped text is still refused here.
   * `recordStatus` is 'redacted' when the caller masked secrets, else 'saved'.
   */
  async function persistAdvice(sessionId, kind, id, text, usage, operation, decision, { recordStatus = 'saved' } = {}) {
    if (detectSensitiveText(text)) throw new Error('顾问输出含疑似敏感内容，未保存')
    const callId = callRecordId(kind, id)
    const { items, issues, preamble } = parseAdvisorItems(text)
    await writeRecord('advice', sessionId, callId, {
      sessionId, callId, kind, text, items, issues,
      ...(preamble ? { preamble: preamble.slice(0, 2000) } : {}),
      recordStatus: recordStatus === 'redacted' ? 'redacted' : 'saved',
      modelUsage: modelUsageSnapshot(usage),
      ...(decision ? { decision } : {}),
      createdAt: Date.now(),
    }, { beforeCommit: operation ? () => operation.beginCommit() : undefined })
  }
  /** Newest-first summaries of this session's stored advice; sensitive or foreign records are skipped. */
  async function listSessionAdvice(sessionId, limit = 50) {
    if (!validSession(sessionId)) return []
    const cap = Math.min(Math.max(1, Number.isInteger(limit) ? limit : 50), 50)
    // Filter before the store truncates its top results. Cache by row identity
    // so the winning records need no second privacy scan or projection.
    const summaries = new WeakMap()
    function accept(row) {
      try {
        const summary = adviceSummary(row, sessionId)
        if (!summary) return false
        summaries.set(row, summary)
        return true
      } catch {
        return false // One malformed historical payload must not break the list.
      }
    }
    const rows = await store.listSessionRecords('advice', sessionId, { ...options, limit: cap, accept })
    const out = []
    for (const row of rows) {
      if (summaries.has(row) || accept(row)) out.push(summaries.get(row))
      if (out.length === cap) break
    }
    return out
  }
  return { persistCallModelUsage, readCallModelUsage, persistAdvice, listSessionAdvice, readRecord }
}
export const advisorRepository = createAdvisorRepository()
export const { persistCallModelUsage, readCallModelUsage, persistAdvice, listSessionAdvice } = advisorRepository
