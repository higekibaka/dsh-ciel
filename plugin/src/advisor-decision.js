import { isAdvisorDecision } from '../advisor-protocol.js'

// Historical Gemini Decision results only: nothing here starts a check, reads a
// setting, or contacts a service. Three record generations stay readable:
// legacy `jev` (retired provider, read-only label), v1 `decision` (single
// supports/contradicts/insufficient relation) and v2 multi-axis `decision`.

const statusLabels = { completed: '已完成', partial: '部分完成', skipped: '已跳过', error: '不可用', cancelled: '已取消' }
const reasons = {
  disabled: '开关已关闭', 'no-eligible-claims': '没有可检查的结构化建议', 'missing-key': '请在插件 → 夏尔 Ciel →「Gemini Decision 语义体检与提醒」中填写密钥；官方接口也可使用 DSH 凭据或 GEMINI_API_KEY / GOOGLE_API_KEY',
  'invalid-config': 'Gemini Decision API 配置无效，请检查 HTTPS 地址、模型 ID 和密钥格式',
  'time-unavailable': '咨询剩余时间不足', cancelled: '检查已取消', timeout: '检查超时',
  'http-error': '服务请求失败', 'invalid-response': '服务响应无法解析', 'transport-error': '服务连接失败',
  'safety-blocked': '请求被 Gemini 安全策略拦截',
  'no-exact-claim': '建议缺少方向正文', 'sensitive-input': '输入包含敏感内容',
  'input-too-large': '问题、背景和建议超过单次检查大小限制',
  'no-source-evidence': '缺少可对照的来源', 'limited-evidence': '可对照的依据有限',
}
const relationLabels = { supports: '背景支持', contradicts: '背景冲突', insufficient: '依据不足' }
const depthLabels = { standard: '标准多维体检', quick: '快速轻量核对' }

/** Per-idea signal chips, highest priority first. Danger is reserved for conflicts. */
const SIGNALS = {
  'constraint-conflict': { tone: 'danger', text: '违反约束', rank: 0 },
  'context-conflict': { tone: 'danger', text: '背景冲突', rank: 1 },
  'assumption-unverified': { tone: 'warning', text: '前提待核实', rank: 2 },
  'unsupported-specifics': { tone: 'warning', text: '细节缺依据', rank: 3 },
  'weak-verification-target': { tone: 'warning', text: '验证目标偏弱', rank: 4 },
  'procedural-or-code': { tone: 'neutral', text: '偏操作步骤', rank: 5 },
  'exploratory-framing': { tone: 'info', text: '探索性方向', rank: 6 },
  inconclusive: { tone: 'neutral', text: '体检无定论', rank: 7 },
}

const METRICS = [
  ['applicablePremise', '前提适用'],
  ['contextConflict', '背景冲突'],
  ['premiseSupport', '前提支撑度'],
  ['proceduralOrCodeLeak', '操作步骤/代码倾向'],
  ['unverifiedSpecifics', '未经核实的具体细节'],
  ['verificationQuality', '验证目标质量'],
]

// Historical records saved under the retired key keep their own label: the
// provenance must never be relabeled as Gemini, and it is never guessed from
// the model string. Callers pass `legacy` when they read `advice.jev`.
const label = legacy => legacy ? '历史 Jev 顾问建议检查（旧版，仅只读）' : 'Gemini Decision 顾问建议检查'
const isV2 = result => result !== null && typeof result === 'object' && result.v === 2
const pct = value => Number.isFinite(value) ? Math.round(value * 100) + '%' : '—'
const ideaNumber = id => String(id).slice(1)

/** The decision check for zero-based idea `index`, or undefined. */
export function adviceDecisionCheck(result, index) {
  if (!Number.isInteger(index) || index < 0 || !isAdvisorDecision(result)) return undefined
  return result.checks.find(row => row.id === 'a' + (index + 1))
}

function signalSet(check) {
  if (!check || check.status === 'skipped') return []
  const set = new Set(Array.isArray(check.signals) ? check.signals.filter(signal => Object.hasOwn(SIGNALS, signal)) : [])
  if (check.relation === 'contradicts') set.add('context-conflict')
  if (Array.isArray(check.conflictingConstraints) && check.conflictingConstraints.length > 0) set.add('constraint-conflict')
  return [...set].sort((a, b) => SIGNALS[a].rank - SIGNALS[b].rank)
}

/**
 * The top `limit` signal chips for one idea: `[{ signal, tone, text }]`.
 * v1 records only contribute a context conflict; skipped checks contribute none.
 */
export function adviceSignalTags(result, index, limit = 2) {
  const max = Number.isInteger(limit) && limit > 0 ? limit : 8
  return signalSet(adviceDecisionCheck(result, index)).slice(0, max).map(signal => ({ signal, ...SIGNALS[signal] }))
}

function counts(result) {
  let conflicts = 0, constraints = 0, unverified = 0
  for (const check of result.checks) {
    const signals = signalSet(check)
    if (signals.includes('context-conflict')) conflicts += 1
    if (signals.includes('constraint-conflict')) constraints += 1
    if (signals.includes('assumption-unverified')) unverified += 1
  }
  return { conflicts, constraints, unverified }
}

export function advisorDecisionSummary(result, { legacy = false } = {}) {
  if (!isAdvisorDecision(result)) return label(legacy) + '：结果无法解析'
  if (!isV2(result)) {
    const conflicts = result.checks.filter(row => row.relation === 'contradicts').length
    return label(legacy) + ' · ' + statusLabels[result.status] + (conflicts ? ' · 背景冲突 ' + conflicts + ' 项' : '')
  }
  const { conflicts, constraints, unverified } = counts(result)
  return label(legacy) + ' · ' + statusLabels[result.status]
    + (constraints ? ' · 违反约束 ' + constraints + ' 项' : '')
    + (conflicts ? ' · 背景冲突 ' + conflicts + ' 项' : '')
    + (unverified ? ' · 前提待核实 ' + unverified + ' 项' : '')
}

function checkLine(result, row) {
  if (row.status === 'skipped') return '未检查（' + (reasons[row.reason] || row.reason) + '）'
  if (!isV2(result)) return relationLabels[row.relation]
  const parts = [row.relation ? relationLabels[row.relation] : (row.status === 'partial' ? '部分测量' : '已测量')]
  const tags = signalSet(row).filter(signal => signal !== 'context-conflict' || row.relation !== 'contradicts').map(signal => SIGNALS[signal].text)
  if (tags.length > 0) parts.push(tags.join('、'))
  if (row.status === 'partial') parts.push('部分维度未完成')
  return parts.join(' · ')
}

function scoreExpectation(metric) {
  const probabilities = metric && typeof metric.probabilities === 'object' && metric.probabilities !== null ? metric.probabilities : {}
  const levels = Object.keys(probabilities).filter(key => /^\d+$/.test(key) && Number.isFinite(probabilities[key])).sort((a, b) => Number(a) - Number(b))
  const total = levels.reduce((sum, key) => sum + probabilities[key], 0)
  const expected = total > 0 ? levels.reduce((sum, key) => sum + Number(key) * probabilities[key], 0) / total
    : Number.isFinite(metric?.score) ? metric.score : undefined
  return { levels, probabilities, total, expected }
}

/** One metric row inside the measurement disclosure. */
function metricRow(h, key, name, metric) {
  if (metric === null || typeof metric !== 'object') return null
  if (Number.isFinite(metric.noul)) {
    return h('div', { key, 'data-ciel-decision-metric': key },
      h('dt', {}, name),
      h('dd', {}, '判定为「是」的概率 ' + pct(metric.noul) + ' · 置信 ' + pct(metric.confidence)))
  }
  const { levels, probabilities, total, expected } = scoreExpectation(metric)
  const max = Number.isFinite(metric.maxScore) ? metric.maxScore : (levels.length > 0 ? Number(levels.at(-1)) : 3)
  return h('div', { key, 'data-ciel-decision-metric': key },
    h('dt', {}, name),
    h('dd', {},
      h('span', {}, '期望 ' + (Number.isFinite(expected) ? expected.toFixed(2) : '—') + ' / ' + max
        + (Number.isFinite(metric.score) ? ' · 判定 ' + metric.score : '') + ' · 置信 ' + pct(metric.confidence)),
      levels.length === 0 ? null : h('span', { 'data-ciel-score-distribution': '', 'aria-label': '各等级概率分布' },
        ...levels.map(level => h('span', { key: level, 'data-ciel-score-level': level, title: '等级 ' + level + '：' + pct(total > 0 ? probabilities[level] / total : 0) },
          h('span', { 'data-ciel-score-label': '' }, level),
          h('span', { 'data-ciel-score-track': '' }, h('span', { 'data-ciel-score-fill': '', style: { width: pct(total > 0 ? probabilities[level] / total : 0) } })),
          h('span', { 'data-ciel-score-value': '' }, pct(total > 0 ? probabilities[level] / total : 0)))))))
}

function checkMeasurements(h, row) {
  const rows = []
  if (row.relation) {
    const p = row.probabilities
    rows.push(h('div', { key: 'relation', 'data-ciel-decision-metric': 'relation' },
      h('dt', {}, '背景关系'),
      h('dd', {}, relationLabels[row.relation] + ' · 置信 ' + pct(row.confidence)
        + (p ? '（支持 ' + pct(p.supports) + ' / 冲突 ' + pct(p.contradicts) + ' / 不足 ' + pct(p.insufficient) + '）' : ''))))
  }
  const metrics = row.metrics !== null && typeof row.metrics === 'object' ? row.metrics : {}
  for (const [key, name] of METRICS) {
    const element = metricRow(h, key, name, metrics[key])
    if (element) rows.push(element)
  }
  return rows
}

/**
 * The collapsible measurement disclosure for one idea (v2 only), or null.
 * Shows each axis: noul probabilities, 4-level score expectation/distribution
 * and confidence.
 */
export function adviceDecisionDetails(h, result, index) {
  if (!isV2(result)) return null
  const check = adviceDecisionCheck(result, index)
  if (!check || check.status === 'skipped') return null
  const rows = checkMeasurements(h, check)
  if (rows.length === 0) return null
  return h('details', { key: 'decision-details', 'data-ciel-decision-details': check.id },
    h('summary', {}, 'Decision 测量详情'),
    h('dl', {}, ...rows),
    h('p', { 'data-ciel-decision-footnote': '' }, '语义概率只反映与本次传入背景的一致程度，不是外部事实正确率。'))
}

/**
 * Per-idea Decision block for sidebar or inline items: signal chips,
 * conflicting hard constraints and the measurement disclosure. `chip(tone,
 * text, key)` renders one chip in the host's palette.
 */
export function adviceDecisionBlock(h, result, index, { chip, details = true } = {}) {
  const check = adviceDecisionCheck(result, index)
  if (!check) return null
  const render = typeof chip === 'function' ? chip : (tone, text, key) => h('span', { key, 'data-ciel-signal-tone': tone }, text)
  const tags = adviceSignalTags(result, index, 8)
  const constraints = Array.isArray(check.conflictingConstraints) ? check.conflictingConstraints : []
  const disclosure = details ? adviceDecisionDetails(h, result, index) : null
  if (check.status === 'skipped') {
    return h('div', { key: 'decision', 'data-ciel-advice-decision': check.id, 'data-ciel-advice-decision-skipped': '' },
      h('span', { 'data-ciel-advice-decision-note': '' }, 'Decision 未检查此条（' + (reasons[check.reason] || check.reason) + '）'))
  }
  if (tags.length === 0 && constraints.length === 0 && disclosure === null && check.status !== 'partial') return null
  return h('div', { key: 'decision', 'data-ciel-advice-decision': check.id, ...(check.status === 'partial' ? { 'data-ciel-advice-decision-partial': '' } : {}) },
    tags.length === 0 ? null : h('div', { 'data-ciel-advice-signals': '' }, ...tags.map(tag => render(tag.tone, tag.text, tag.signal))),
    constraints.length === 0 ? null : h('ul', { 'data-ciel-advice-constraints': '', 'aria-label': '可能违反的硬约束' },
      ...constraints.map((text, i) => h('li', { key: 'k' + i }, '可能违反：' + String(text)))),
    check.status === 'partial' ? h('span', { 'data-ciel-advice-decision-partial-note': '' }, '部分维度未完成') : null,
    disclosure)
}

const COACHING = {
  draftApproval: '这次提问更像在请顾问认可既定方案：下次可改为请顾问给出替代方向或指出最大风险。',
  weakGrounding: '这次提问附带的已核实事实偏少：下次请补充读到的关键代码/文档、硬约束和已排除的方向。',
}

/** Historical results only; rendering never starts a check. */
export function advisorDecisionPanel(h, result, { legacy = false, itemDetails = false } = {}) {
  if (!result) return null
  if (!isAdvisorDecision(result)) return h('p', { 'data-ciel-advisor-decision': 'invalid', 'data-ciel-advisor-legacy': legacy ? '' : undefined }, advisorDecisionSummary(result, { legacy }))
  const v2 = isV2(result)
  const coaching = v2 && result.inputCoaching ? Object.keys(COACHING).filter(key => result.inputCoaching[key] === true) : []
  const measured = v2 && !itemDetails ? result.checks.map(row => {
    if (row.status === 'skipped') return null
    const rows = checkMeasurements(h, row)
    return rows.length === 0 ? null : h('section', { key: row.id, 'data-ciel-decision-measure': row.id },
      h('strong', {}, '建议 ' + ideaNumber(row.id)), h('dl', {}, ...rows))
  }).filter(Boolean) : []
  return h('section', { 'data-ciel-advisor-decision': result.status, 'data-ciel-advisor-legacy': legacy ? '' : undefined, 'data-ciel-decision-version': v2 ? '2' : '1', 'aria-label': label(legacy) },
    h('strong', {}, advisorDecisionSummary(result, { legacy })),
    h('p', {}, '仅对照本次传入的背景，未独立查证事实。依据不足不代表建议错误，采用前仍需验证。'),
    result.reason ? h('p', {}, reasons[result.reason] || result.reason) : null,
    coaching.length === 0 ? null : h('ul', { 'data-ciel-decision-coaching': '', 'aria-label': '提问改进建议' },
      ...coaching.map(key => h('li', { key }, COACHING[key]))),
    result.omittedChecks ? h('p', { 'data-ciel-decision-omitted': '' }, '另有 ' + result.omittedChecks + ' 条建议未检查。') : null,
    h('p', { 'data-ciel-decision-meta': '' }, (result.model || result.requestedModel)
      + (v2 && depthLabels[result.depth] ? ' · ' + depthLabels[result.depth] : '')
      + (v2 && typeof result.policyVersion === 'string' && result.policyVersion !== '' ? ' · 策略 ' + result.policyVersion : '')
      + ' · ' + result.requestCount + ' 次请求 · ' + result.elapsedMs + ' ms'
      + (result.usage ? ' · 输入 ' + result.usage.inputTokens + ' / 输出 ' + result.usage.outputTokens + ' tokens' : '')),
    ...result.checks.map(row => h('p', { key: row.id, 'data-ciel-advisor-decision-check': row.id },
      '建议 ' + ideaNumber(row.id) + '：' + checkLine(result, row)
      + (v2 && Array.isArray(row.conflictingConstraints) && row.conflictingConstraints.length > 0
        ? '（可能违反 ' + row.conflictingConstraints.join('；') + '）' : ''))),
    measured.length === 0 ? null : h('details', { 'data-ciel-decision-details': 'all' },
      h('summary', {}, 'Decision 测量详情'),
      ...measured,
      h('p', { 'data-ciel-decision-footnote': '' }, '语义概率只反映与本次传入背景的一致程度，不是外部事实正确率。')))
}
