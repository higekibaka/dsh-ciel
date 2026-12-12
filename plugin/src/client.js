import { ADVISOR_REMOTE } from '../advisor-protocol.js'
import { createCielSidebar } from './sidebar.js'
import { advisorDecisionPanel, advisorDecisionSummary, adviceSignalTags, adviceDecisionBlock } from './advisor-decision.js'
import { DECISION_MODEL, DECISION_ENDPOINT, validDecisionEndpoint, validDecisionModel, validDecisionKey } from '../decision-config.js'
import { parseAdvisorItems, stripRenderedDecisionHeader } from '../advisor-content.js'
import SIDEBAR_CSS from './sidebar.css'
import SETTINGS_CSS from './settings.css'

// dsh-ciel browser half: the bundle detail-page panel editing the existing
// `advisor` config form. Local controls use the host theme tokens.
// The hand-written module factory remains the package's browser artifact.
//
// The dedicated page retains staged edits with one atomic Save, per-field
// override/reset, and revision fencing. Its plugin-owned draft survives
// navigation; groups keep their open state across page changes.
// Provider/model are dropdowns fed by the `session.modelCatalog` Remote (the
// same source the shipped Subagent card uses; it replaced the removed
// `connection.api.llm.models` RPC), degrading to text inputs when the
// catalog is unreachable.

window.__ModuleLoader__.load({
  id: 'dsh-ciel',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')
    const { useState, useEffect } = React
    const h = React.createElement

    // Keep these small controls local: the host palette is the only UI dependency.
    function Switch({ id, checked, onChange, label, disabled = false, title, describedBy }) {
      return h('button', { id, type: 'button', role: 'switch', 'aria-checked': checked,
        'aria-label': label, 'aria-describedby': describedBy,
        title, disabled, className: 'ciel-switch',
        onClick: () => { if (!disabled) onChange(!checked) } }, h('span', { className: 'ciel-switch-thumb' }))
    }
    function Tag({ tone = 'outline', className = '', children }) {
      return h('span', { className: 'ciel-tag ' + className, 'data-tone': tone }, children)
    }
    function Button({ variant = 'ghost', size = 'md', icon, className = '', children, ...rest }) {
      return h('button', { type: 'button', ...rest, className: 'ciel-button ciel-button-' + variant + ' ciel-button-' + size + ' ' + className },
        icon == null ? null : h('span', { className: 'ciel-button-icon', 'aria-hidden': true }, icon), children)
    }

    // Navigation is a filled, full-size action, not a readonly status chip.
    const navigationButton = (props, label) => h(Button, {
      type: 'button',
      variant: 'primary', size: 'md', icon: h('span', { 'aria-hidden': true }, '→'),
      'data-ciel-action': '',
      ...props,
    }, label)

    /** Bound in apply() before the card registers. */
    let scope = null
    let settingsDescribe = null
    let sidebar = null
    /** Lazy remote readers: a hard inject would park the card's registration. */
    let getSessionRemote = () => undefined
    let getRemote = () => undefined
    /** Client cordis event subscription, bound in apply(). */
    let clientOn = null
    /** Exact invocation lookup for historical model-usage records and tool metadata. */
    let advisorCall = async () => ({ ok: false })
    let readCallModelUsage = async () => null
    /** Live internals captured by apply() for node integration tests. */
    const __runtime = {}

    /** Mirror of the host schema defaults — what a reset stages. */
    const DEFAULTS = {
      provider: 'kimi-coding',
      model: 'kimi-for-coding',
      maxTokens: 4096,
      maxCallsPerTurn: 3,
      requireExploration: true,
      enforceFollowupGap: true,
      planReminderEnabled: true,
      reasoningEffort: 'provider',
      guidanceEnabled: true,
      advisorDecisionEnabled: false,
      decisionApiKey: '',
      decisionEndpoint: DECISION_ENDPOINT,
      decisionModel: DECISION_MODEL,
      enabled: true,
      advisorTimeoutSeconds: 180,
      explorationScope: 'session',
      decisionCheckDepth: 'standard',
      decisionTimeoutSeconds: 10,
      decisionReminderEnabled: false,
      decisionEffortRoutingEnabled: false,
    }
    const MAX_TOKENS_MIN = 256
    const MAX_TOKENS_MAX = 32768
    const MAX_CALLS_MIN = 1
    const MAX_CALLS_MAX = 20

    /** Reasoning-effort levels the host schema admits, in escalation order. */
    const EFFORT_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    const EFFORT_LABELS = {
      provider: '跟随提供方默认',
      off: '关闭',
      minimal: '极简',
      low: '低',
      medium: '中',
      high: '高',
      xhigh: '极高',
      max: '最大',
    }

    /**
     * Declarative field descriptors — the card body is one map over this
     * list. kinds: route (catalog dropdown, text fallback), effort (reasoning
     * dropdown tracking the selected route), select (static enum), number (validated text input),
     * check (boolean toggle), group (collapsible section folding its
     * children behind a header row; groups nest, and `summarize` renders the
     * closed-state preview of the descendant staged values).
     * `fallback` is the value a dirty-check compares against when the
     * snapshot leaves the key unset.
     */
    const FIELD_DEFS = [
      {
        kind: 'check', key: 'enabled', label: '启用 Ciel',
        hint: '关闭并保存后，停止顾问咨询（ask_advisor），并取消正在进行的 Ciel 请求；既有结果仍可查看。重新开启也须保存。',
      },
      {
        kind: 'group', key: 'common', label: '常用与咨询节律', defaultOpen: true,
        summarize: (staged) => `每回合最多 ${staged.maxCallsPerTurn} 次 · 最多 ${staged.advisorTimeoutSeconds} 秒`,
        children: [
          { kind: 'number', key: 'maxCallsPerTurn', label: '每个代理回合最多咨询几次', min: MAX_CALLS_MIN, max: MAX_CALLS_MAX, hint: '每个代理回合可咨询 1–20 次。追问也计入次数，达到上限后须等到下一回合。' },
          { kind: 'number', key: 'advisorTimeoutSeconds', label: '顾问时限（秒）', min: 10, max: 600, hint: '一次 ask_advisor 从开始到结束的总等待时间；经常等不到回复时可调高，想更快结束等待时调低。超时会中断，不是费用上限，已发生的调用仍可能计费。' },
          { kind: 'select', key: 'explorationScope', label: '首次咨询前的探查范围',
            options: [ ['session', '本会话内探查过即可（session）'], ['turn', '每回合首次咨询前须重新探查（turn）'] ],
            hint: '仅在高级设置中开启「首次咨询前先了解现场」时生效。有效探查指已经成功完成的独立读取、检索等工作。' },
        ],
      },
      {
        kind: 'group', key: 'advisor', label: '顾问模型管道', defaultOpen: true,
        summarize: (staged) => `${staged.provider} / ${staged.model} · ${staged.reasoningEffort}`,
        children: [
          { kind: 'route', key: 'provider', label: '提供方路由', options: 'provider', hint: '选择「设置 → 模型」中已注册的提供方。' },
          { kind: 'route', key: 'model', label: '顾问模型', options: 'model', hint: '选用与主模型不同系列的模型，可获得不同视角。' },
          {
            kind: 'effort', key: 'reasoningEffort', label: '思考深度', opts: 'advisor', fallback: 'provider',
            hintReady: '选项来自当前模型支持的档位。选择「跟随提供方默认」时，不固定思考深度。',
            hintFallback: '模型目录暂不可用，无法确认支持的档位。建议先跟随提供方默认。',
          },
          { kind: 'check', key: 'decisionEffortRoutingEnabled', label: '按任务复杂度提升思考深度', hint: '仅在思考深度跟随提供方默认、且本回合已取得复杂度画像时，尝试提高复杂任务的思考深度。未取得画像或模型不支持时沿用原设置。' },
        ],
      },
      {
        kind: 'group', key: 'decisionApi', label: 'Gemini Decision 语义体检与提醒', defaultOpen: true,
        summarize: staged => staged.decisionModel,
        children: [
          { kind: 'check', key: 'advisorDecisionEnabled', label: '启用顾问建议检查（Gemini Decision）', hint: '咨询后将本次问题、背景、硬约束、追问时补充的新事实和建议发送至 Decision 接口，比对已提供的信息，不独立查证外部事实。会产生额外 API 用量，结果随建议一起保存。' },
          { kind: 'select', key: 'decisionCheckDepth', label: '建议体检深度',
            options: [ ['standard', '标准多维体检（5 维 + 硬约束定位 + 输入反哺）'], ['quick', '快速轻量核对（仅背景关系与硬约束）'] ],
            hint: '标准模式还会检查前提、具体细节、操作步骤与验证目标，并给出提问建议。快速模式仅核对背景关系和硬约束。' },
          { kind: 'check', key: 'decisionReminderEnabled', label: '咨询前语义规划提醒', hint: '每回合通过本地预筛后，最多发起一次后台请求，判断任务复杂度并减少机械任务的规划提醒。独立于咨询后的建议检查，默认关闭，开启会产生额外 API 用量。' },
          { kind: 'number', key: 'decisionTimeoutSeconds', label: 'Decision 请求时限（秒）', min: 2, max: 30, hint: '咨询后的体检受咨询总时限约束，超时仍保留顾问原文。咨询前的语义提醒最多等待 4 秒。' },
          { kind: 'secret', key: 'decisionApiKey', label: 'Gemini API Key', hint: '留空保留原值；输入新值会替换。清除覆盖后继承 DSH 凭据（GEMINI_API_KEY / GOOGLE_API_KEY）；自定义接口地址永不继承宿主或环境凭据。密钥保存在本机 DSH 配置（不是加密保险库），不回传原值；草稿只留在当前页面内存。' },
          { kind: 'text', key: 'decisionEndpoint', label: 'Decision 接口地址', fallback: DECISION_ENDPOINT, hint: '完整 HTTPS 地址，不会自动追加路径；仅支持 Gemini Developer API 的 v1beta/decisions（Vertex 通道不支持）。自定义地址将收到 API Key 和检查原文，请只填写可信服务；不自动发送宿主或环境凭据。不允许 URL 内凭据、查询参数、片段或重定向。' },
          { kind: 'text', key: 'decisionModel', label: 'Decision 模型 ID', fallback: DECISION_MODEL, hint: '默认 gemini-decision-1，可填写接口支持的其他 Decision 模型 ID；不经过「设置 → 模型」路由。保存后下一次检查使用，正在进行的请求不变。' },
        ],
      },
      {
        kind: 'group', key: 'advanced', label: '协议门禁与高级设置', defaultOpen: false,
        summarize: staged => '上限 ' + staged.maxTokens + ' tokens · 已开 '
          + ['requireExploration', 'enforceFollowupGap', 'planReminderEnabled', 'guidanceEnabled'].filter(key => staged[key]).length + '/4 项门禁',
        children: [
          { kind: 'number', key: 'maxTokens', label: '顾问每次请求最多输出多少（tokens）', min: MAX_TOKENS_MIN, max: MAX_TOKENS_MAX, hint: 'tokens 是模型的文本计量单位，不等于汉字数。顾问回复经常被截断时可调高；这是每次模型请求的输出长度上限，不是整次咨询的费用上限。' },
          { kind: 'check', key: 'requireExploration', label: '首次咨询前先了解现场', hint: '按上方探查范围检查是否已有成功完成的独立工作。仅列计划、失败的调用或顾问咨询本身不算探查。' },
          { kind: 'check', key: 'enforceFollowupGap', label: '再次咨询前先做一点工作', hint: '同一回合内，须在收到上次顾问答复之后开始并成功完成一次独立核实，再发起追问。' },
          { kind: 'check', key: 'planReminderEnabled', label: '开始规划时提醒咨询顾问', hint: '主代理进入规划阶段且尚未咨询时，提示考虑咨询顾问，不会自动咨询。开启语义规划提醒后，机械任务的提示可能被略过。' },
          { kind: 'check', key: 'guidanceEnabled', label: '向主代理说明何时使用顾问', hint: '保存后，在系统提示中提供咨询时机、先查事实和追问规则。通常保持开启；已有自己的同类提示时可关闭以减少重复。关闭只移除这段说明，不会停用 Ciel 或取消其他限制。' },
        ],
      },
    ]
    /** Recursive leaf walk: group wrappers index their descendants. */
    const FIELD_DEF_BY_KEY = {}
    const FIELD_KEYS = []
    const INITIAL_CLOSED_GROUPS = {}
    const walkDefs = (defs) => {
      for (const def of defs) {
        if (def.kind === 'group') {
          if (def.defaultOpen === false) INITIAL_CLOSED_GROUPS[def.key] = true
          walkDefs(def.children)
          continue
        }
        FIELD_DEF_BY_KEY[def.key] = def
        FIELD_KEYS.push(def.key)
      }
    }
    walkDefs(FIELD_DEFS)

    function createSettingsEditor() {
      const initial = () => ({ drafts: null, resets: {}, revision: undefined, saving: false, saveFailed: false, catalog: { status: 'idle', groups: [] }, groupClosed: { ...INITIAL_CLOSED_GROUPS } })
      let state = initial(), active = true
      const listeners = new Set()
      return {
        get: (key) => state[key],
        set(key, next) {
          if (!active) return
          const value = typeof next === 'function' ? next(state[key]) : next
          if (Object.is(value, state[key])) return
          state = { ...state, [key]: value }
          for (const listener of listeners) listener()
        },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
        dispose() { active = false; listeners.clear(); state = initial() },
      }
    }
    let settingsEditor = createSettingsEditor()
    function useSettingsField(key) {
      const editor = settingsEditor
      const [, tick] = useState(0)
      useEffect(() => editor.subscribe(() => tick((n) => n + 1)), [editor])
      return [editor.get(key), (next) => editor.set(key, next)]
    }

    const css = {
      head: { display: 'flex', alignItems: 'center', gap: '8px' },
      label: { minWidth: 0, fontSize: '13px', fontWeight: 500, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
      badges: { display: 'inline-flex', alignItems: 'center', gap: '8px' },
      input: { font: 'inherit', fontSize: '13px' },
      inputInvalid: {
        border: '1px solid var(--dsw-alias-state-error-primary)',
      },
      hint: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      invalidText: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-state-error-primary)' },
      checkRow: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--dsw-alias-label-primary)' },
    }

    function Chevron({ open }) {
      return h('svg', {
        width: 14,
        height: 14,
        viewBox: '0 0 14 14',
        'aria-hidden': true,
        style: {
          flex: 'none',
          color: 'var(--dsw-alias-label-secondary)',
          transition: 'transform .16s',
          transform: open ? 'rotate(180deg)' : 'none',
        },
      }, h('path', {
        d: 'M3.5 5.25 7 8.75l3.5-3.5',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }))
    }

    /** Field head row: label plus the override badge and reset link. */
    function FieldHead({ htmlFor, label, overridden, disabled, onReset, children }) {
      return h('div', { style: css.head, 'data-ciel-setting-head': '' },
        h(htmlFor ? 'label' : 'span', { htmlFor, style: css.label }, label),
        children,
        overridden
          ? h('span', { style: css.badges },
              h(Tag, { tone: 'neutral' }, '已覆盖'),
              h('button', { type: 'button', className: 'ciel-reset-button', disabled, onClick: onReset, 'aria-label': `重置${label}`, title: `重置${label}` }, '重置'))
          : null,
      )
    }

    const SHORT_HINTS = {
      enabled: '保存后生效；停用时已有结果仍可查看。',
      advisorDecisionEnabled: '回答后向 Decision 接口发送问题、背景、约束、新事实和建议，会产生额外 API 用量。',
      explorationScope: '决定首次咨询前，哪些已完成的探查可以计入。',
      decisionCheckDepth: '仅影响咨询后的建议检查，不改变顾问的思考深度。',
      decisionReminderEnabled: '即使尚未咨询顾问，也可能向 Decision 接口发送本回合最新用户消息的原文（最多 6000 字符），不只是任务摘要。',
      decisionEffortRoutingEnabled: '仅对跟随提供方默认的思考深度生效。',
      decisionTimeoutSeconds: '2–30 秒；超时仍保留顾问原文。',
      ['decisionApiKey']: '留空保留已有密钥。自定义接口必须单独填写密钥。',
      decisionEndpoint: '完整 HTTPS 地址，不会自动追加路径。',
      decisionModel: '独立于顾问模型和主模型的路由。',
      maxTokens: '每次模型请求的输出上限，并非整次咨询的费用上限。',
      maxCallsPerTurn: '每个代理回合最多咨询次数，包含追问。',
      advisorTimeoutSeconds: '等待上限，不是费用上限。',
    }
    function settingHelp(key, hint, brief) {
      const short = brief || SHORT_HINTS[key]
      return h('div', { id: 'ciel-setting-hint-' + key, 'data-ciel-setting-help': '' },
        short ? h('p', { style: css.hint }, short) : null,
        short ? h('details', {}, h('summary', { 'aria-label': FIELD_DEF_BY_KEY[key].label + '的详细说明' }, '详细说明'), h('p', {}, hint)) : h('p', { style: css.hint }, hint))
    }
    function hasSettingsDraft() {
      const draft = settingsEditor.get('drafts')
      if (!draft) return false
      const snapshot = scope?.getSnapshot?.()
      if (snapshot?.status !== 'ready') return true
      const resets = settingsEditor.get('resets')
      return FIELD_KEYS.some(key => {
        if (resets[key]) return true
        const def = FIELD_DEF_BY_KEY[key], value = snapshot.value?.[key] ?? DEFAULTS[key]
        if (def.kind === 'secret') return Boolean(draft[key])
        if (def.kind === 'number') return String(draft[key]).trim() === '' || Number(draft[key]) !== value
        return def.kind === 'check' ? draft[key] !== Boolean(value) : draft[key] !== String(value ?? def.fallback ?? '')
      })
    }
    function SettingsDraftNotice() {
      useSettingsField('drafts'); useSettingsField('resets')
      return hasSettingsDraft() ? h(Tag, { tone: 'warning' }, 'Ciel 草稿未保存') : null
    }

    const CREDENTIAL_SOURCES = {
      settings: '设置覆盖', credentials: 'DSH 凭据仓',
      launchEnvironment: '启动环境', environment: '环境变量',
    }
    function credentialLabel(status) {
      if (!status.endpointValid) return '接口地址无效'
      if (!status.modelValid) return '模型 ID 无效'
      if (!status.keyFormatValid) return '密钥格式无效'
      if (status.source === 'custom-missing-key') return '自定义接口需填专属密钥'
      if (!status.configured) return '未检测到 Gemini 密钥'
      return '密钥就绪 · ' + CREDENTIAL_SOURCES[status.source]
    }

    // A save may finish while an older check is pending. Only the latest read
    // owns the badge, including across navigation and editor disposal.
    async function refreshCredentials(editor) {
      const pending = { loading: true }
      editor.set('credential', pending)
      const result = await advisorCall('decisionCredentialStatus', {})
      if (editor.get('credential') !== pending) return
      editor.set('credential', { status: result.ok ? result.status : null })
    }

    function CielSettingsSection() {
      const [, setTick] = useState(0)
      const editor = settingsEditor
      const [drafts, setDrafts] = useSettingsField('drafts')
      const [resets, setResets] = useSettingsField('resets')
      const [saving, setSaving] = useSettingsField('saving')
      const [saveFailed, setSaveFailed] = useSettingsField('saveFailed')
      const [catalog, setCatalog] = useSettingsField('catalog')
      const [groupClosed, setGroupClosed] = useSettingsField('groupClosed')
      const [credential] = useSettingsField('credential')
      useEffect(() => {
        if (!editor.get('credential')?.loading) void refreshCredentials(editor)
      }, [editor])

      useEffect(() => {
        if (scope === null) return undefined
        return scope.subscribe(() => setTick((tick) => tick + 1))
      }, [])

      // Load the catalog on page entry, retained across navigation. Source:
      // `session.modelCatalog` Remote (ClientResult envelope), successor of
      // the removed `connection.api.llm.models` RPC — same groups shape the
      // shipped Subagent card consumes. A failed load is NOT latched: the
      // hint offers a retry that re-stages 'idle'.
      useEffect(() => {
        if (catalog.status !== 'idle') return
        const session = getSessionRemote()
        if (!session || typeof session.modelCatalog !== 'function') {
          setCatalog({ status: 'unavailable', groups: [] })
          return
        }
        setCatalog({ status: 'loading', groups: [] })
        Promise.resolve(session.modelCatalog())
          .then((response) => {
            if (response && typeof response === 'object' && response.ok === false) {
              throw new Error((response.error && response.error.message) || '模型目录接口返回失败')
            }
            const value = response && typeof response === 'object' && 'value' in response
              ? response.value
              : response
            const groups = value && Array.isArray(value.groups) ? value.groups : []
            setCatalog({ status: 'ready', groups })
          })
          .catch(() => setCatalog({ status: 'unavailable', groups: [] }))
      }, [catalog.status])

      // New invalidation model: provider-topology pushes and connection
      // resets expire a fetched catalog, so the next expand refetches (and
      // an open card converges without polling), matching the shipped cards.
      useEffect(() => {
        const expire = () => setCatalog((current) =>
          current.status === 'ready' ? { status: 'idle', groups: [] } : current)
        const disposers = []
        if (clientOn) disposers.push(clientOn('connection/reset', expire))
        const remote = getRemote()
        if (remote && typeof remote.$on === 'function') {
          disposers.push(remote.$on('llm/adapters-updated', expire))
        }
        return () => { for (const dispose of disposers) dispose() }
      }, [])

      if (scope === null) return null
      const snap = scope.getSnapshot()
      if (snap.status !== 'ready') return h('section', { 'aria-label': '夏尔 Ciel' },
        h('p', { role: 'status' }, snap.status === 'loading' ? '正在加载 Ciel 设置…' : 'Ciel 设置暂不可用，请检查连接或插件状态。'))
      const value = { ...DEFAULTS, ...snap.value, decisionApiKey: '' }
      const section = settingsDescribe?.getSnapshot?.().view?.namespaces?.find(row => row.ns === 'advisor')
      const secretSlot = (section?.secrets || snap.secrets)?.find(row => row.path?.length === 1 && row.path[0] === 'decisionApiKey')
      const decisionSettingsReady = secretSlot !== undefined && typeof snap.value?.decisionEndpoint === 'string' && typeof snap.value?.decisionModel === 'string'
      const user = snap.user && typeof snap.user === 'object' ? snap.user : {}
      const overridden = (key) => Object.prototype.hasOwnProperty.call(user, key)

      // Stage drafts from the first ready snapshot; user edits own them until
      // a save lands or a discard re-stages.
      // Stage only declared keys; saved secrets never enter a draft.
      const staged = drafts || Object.fromEntries(FIELD_KEYS.map(key => {
        const raw = value[key] ?? DEFAULTS[key]
        return [key, FIELD_DEF_BY_KEY[key].kind === 'check' ? Boolean(raw) : String(raw)]
      }))
      // Pristine pages follow the latest snapshot; first edit captures the
      // revision. Unsaved drafts live in the plugin-owned editor, not this mount.
      const startDraft = () => { if (editor.get('drafts') === null) editor.set('revision', snap.revision) }

      /** Parse/validate one number descriptor against the staged draft. */
      const numState = (def) => {
        const parsed = Number(staged[def.key])
        const invalid = staged[def.key].trim() === ''
          || !Number.isInteger(parsed)
          || parsed < def.min
          || parsed > def.max
        return { parsed, invalid }
      }

      const textInvalid = key => key === 'decisionEndpoint' ? !validDecisionEndpoint(staged[key])
        : key === 'decisionModel' ? !validDecisionModel(staged[key])
          : key === 'decisionApiKey' && Boolean(staged[key]) && !validDecisionKey(staged[key])
      const dirtyKey = (key) => {
        if (resets[key]) return true
        const def = FIELD_DEF_BY_KEY[key]
        if (def && def.kind === 'number') {
          const { parsed, invalid } = numState(def)
          return invalid ? String(staged[key]) !== String(value[key] ?? '') : parsed !== value[key]
        }
        if (def && def.kind === 'check') return staged[key] !== Boolean(value[key])
        if (def && def.kind === 'secret') return Boolean(staged[key])
        return staged[key] !== String(value[key] ?? (def && def.fallback) ?? '')
      }
      const dirty = FIELD_KEYS.some(dirtyKey)

      const edit = (key, next) => {
        startDraft()
        const changes = { [key]: next }
        if (key === 'provider') {
          const group = catalog.groups?.find(group => group.id === next)
          if (Array.isArray(group?.models) && group.models.length > 0) {
            changes.model = group.models[0].id
            changes.reasoningEffort = 'provider'
          }
        }
        setDrafts({ ...staged, ...changes })
        if (Object.keys(changes).some(changed => resets[changed])) {
          const rest = { ...resets }
          for (const changed of Object.keys(changes)) delete rest[changed]
          setResets(rest)
        }
        setSaveFailed(false)
      }
      const resetField = (key) => {
        startDraft()
        const next = FIELD_DEF_BY_KEY[key].kind === 'number' ? String(DEFAULTS[key]) : DEFAULTS[key]
        setDrafts({ ...staged, [key]: next })
        setResets({ ...resets, [key]: true })
        setSaveFailed(false)
      }
      const discard = () => {
        editor.set('revision', undefined)
        setDrafts(null)
        setResets({})
        setSaveFailed(false)
      }
      const invalidField = key => {
        const def = FIELD_DEF_BY_KEY[key]
        return (def.kind === 'number' && numState(def).invalid)
          || (def.kind === 'select' && !def.options.some(([option]) => option === staged[key])) || textInvalid(key)
          || (['decisionApiKey', 'decisionEndpoint', 'decisionModel'].includes(key) && !decisionSettingsReady && dirtyKey(key))
      }
      const save = async () => {
        if (editor.get('saving') || !snap.writable || FIELD_KEYS.some(invalidField)) return
        setSaving(true)
        setSaveFailed(false)
        try {
          const revision = editor.get('revision')
          if (revision !== undefined && scope.getSnapshot().revision !== revision) throw new Error('settings revision changed')
          const ops = []
          for (const key of FIELD_KEYS) {
            if (resets[key]) {
              ops.push({ op: 'unset', path: [key] })
            } else if (dirtyKey(key)) {
              const def = FIELD_DEF_BY_KEY[key]
              const parsed = def && def.kind === 'number' ? numState(def).parsed : undefined
              ops.push({ op: 'set', path: [key], value: parsed !== undefined ? parsed : staged[key] })
            }
          }
          // One explicit Save, one atomic namespace operation; never save on
          // navigation or a Switch click, and never overwrite a newer snapshot.
          if (ops.length > 0 && await scope.mutate(ops, revision) === false) throw new Error('settings write refused')
          editor.set('revision', undefined)
          setDrafts(null)
          setResets({})
          void refreshCredentials(editor)
        } catch {
          setSaveFailed(true)
        } finally {
          setSaving(false)
        }
      }

      const disabled = !snap.writable || saving
      const groups = catalog.status === 'ready' ? catalog.groups : []
      const providerOptions = groups.map((group) => ({
        value: group.id,
        label: group.displayName || group.name || group.id,
      }))
      const selectedGroup = groups.find((group) => group.id === staged.provider)
      const modelOptions = selectedGroup && Array.isArray(selectedGroup.models)
        ? selectedGroup.models.map((model) => ({
            value: model.id,
            label: model.name ? `${model.name}（${model.id}）` : model.id,
          }))
        : []
      // Reasoning-effort options follow the SELECTED model's declared levels
      // when the catalog advertises them (adapter-supplied names, and the
      // model's own default marked); otherwise the full host-schema set
      // stays offered so the field remains usable without the catalog.
      // 跟随提供方默认 leaves the advisor request's reasoning setting untouched.
      const effortOptionsFor = (providerKey, modelKey) => {
        const group = groups.find((g) => g.id === staged[providerKey])
        const sel = group && Array.isArray(group.models)
          ? group.models.find((model) => model.id === staged[modelKey])
          : undefined
        const declared = sel && sel.reasoning && Array.isArray(sel.reasoning.efforts)
          ? sel.reasoning.efforts
          : []
        const declaredName = {}
        for (const effort of declared) {
          if (effort && typeof effort.id === 'string') declaredName[effort.id] = effort.name
        }
        const modelDefault = sel && sel.reasoning && typeof sel.reasoning.defaultEffort === 'string'
          ? sel.reasoning.defaultEffort
          : undefined
        const levels = declared.length > 0 ? declared.map((effort) => effort.id) : EFFORT_LEVELS
        return {
          declared,
          options: [
            { value: 'provider', label: EFFORT_LABELS.provider },
            ...levels.map((level) => ({
              value: level,
              label: `${EFFORT_LABELS[level] || declaredName[level] || level}（${level}）${level === modelDefault ? ' · 模型默认' : ''}`,
            })),
          ],
        }
      }
      const advisorEffort = effortOptionsFor('provider', 'model')

      const selectStyle = { ...css.input, appearance: 'auto' }
      const fieldProps = key => ({
        key, 'data-ciel-setting': key, 'data-ciel-setting-kind': FIELD_DEF_BY_KEY[key].kind,
        'data-dirty': dirtyKey(key),
      })

      /** One dropdown or text fallback field for provider/model. */
      const routeField = (key, label, hint, options) => {
        const fieldId = 'ciel-setting-' + key
        const selectOptions = options.some((option) => option.value === staged[key])
          ? options
          : [...options, { value: staged[key], label: `${staged[key]}（自定义）` }]
        return h('div', fieldProps(key),
          h(FieldHead, {
            htmlFor: fieldId,
            label,
            overridden: overridden(key) && !resets[key],
            disabled,
            onReset: () => resetField(key),
          }),
          options.length > 0
            ? h('select', {
                id: fieldId,
                style: selectStyle,
                value: staged[key],
                'aria-describedby': 'ciel-setting-hint-' + key,
                disabled,
                onChange: (event) => edit(key, event.target.value),
              }, selectOptions.map((option) =>
                h('option', { key: option.value, value: option.value }, option.label)))
            : h('input', {
                id: fieldId,
                style: css.input,
                type: 'text',
                value: staged[key],
                'aria-describedby': 'ciel-setting-hint-' + key,
                disabled,
                onChange: (event) => edit(key, event.target.value),
              }),
          h('p', { id: 'ciel-setting-hint-' + key, style: css.hint },
            catalog.status === 'loading'
              ? '正在加载模型目录（与「设置 → 模型」同源）…'
              : catalog.status === 'unavailable'
                ? h(React.Fragment, null,
                    '模型目录不可用，请直接输入 ID。',
                    h('button', {
                      type: 'button',
                      className: 'ciel-reset-button',
                      disabled,
                      'aria-label': '重试加载模型目录',
                      title: '重试加载模型目录',
                      onClick: () => setCatalog({ status: 'idle', groups: [] }),
                    }, '重试'),
                    ' ',
                    hint)
                : hint),
        )
      }

      const checkField = (key, label, hint) => {
        const fieldId = 'ciel-setting-' + key
        return h('div', fieldProps(key),
          h(FieldHead, {
            htmlFor: fieldId,
            label,
            overridden: overridden(key) && !resets[key],
            disabled,
            onReset: () => resetField(key),
          }, key === 'decisionReminderEnabled' ? h(Tag, { tone: 'warning' }, '独立外发开关') : null),
          h('div', { style: css.checkRow, 'data-ciel-setting-control': '', role: 'group', 'aria-describedby': 'ciel-setting-hint-' + key },
            h(Switch, {
              id: fieldId,
              label,
              title: hint, describedBy: 'ciel-setting-hint-' + key,
              checked: Boolean(staged[key]),
              disabled,
              onChange: (next) => edit(key, next),
            }),
            dirtyKey(key) ? h(Tag, { tone: 'warning' }, '待保存 · ' + (Boolean(staged[key]) ? '已开启' : '已关闭')) : null,
          ),
          settingHelp(key, hint),
          key === 'decisionReminderEnabled' && staged.decisionReminderEnabled && !staged.planReminderEnabled
            && (!staged.decisionEffortRoutingEnabled || staged.reasoningEffort !== 'provider')
            ? h('p', { 'data-ciel-setting-linkage': '', role: 'status' },
                '当前设置不会使用任务画像，但仍可能外发消息。可关闭此项，或在高级设置中开启「开始规划时提醒咨询顾问」。') : null,
          key === 'decisionEffortRoutingEnabled' && !staged.decisionReminderEnabled
            ? h('p', { 'data-ciel-setting-linkage': '' }, '需同时开启下方“咨询前语义规划提醒”以获取回合复杂度画像。') : null,
        )
      }

      // Static enums and catalog-derived effort use the same accessible editor.
      const selectField = ({ key, label, hint, options }) => {
        const fieldId = 'ciel-setting-' + key
        return h('div', fieldProps(key),
          h(FieldHead, { htmlFor: fieldId, label, overridden: overridden(key) && !resets[key],
            disabled, onReset: () => resetField(key) },
            dirtyKey(key) ? h(Tag, { tone: 'warning' }, '待保存') : null),
          h('select', {
            id: fieldId, style: selectStyle, value: staged[key], disabled,
            'aria-describedby': 'ciel-setting-hint-' + key,
            onChange: event => edit(key, event.target.value),
          }, options.map(([value, name]) => h('option', { key: value, value }, name))),
          settingHelp(key, hint))
      }

      const effortField = (key, label, opts, hintReady, hintFallback) => {
        const options = opts.options.some((option) => option.value === staged[key])
          ? opts.options
          : [...opts.options, { value: staged[key], label: `${staged[key]}（自定义）` }]
        const hint = catalog.status === 'ready'
          ? opts.declared.length > 0
            ? hintReady
            : '所选模型未声明思考档位；显式选择不支持的档位会在运行时报错。'
          : hintFallback
        return selectField({ key, label, hint, options: options.map(option => [option.value, option.label]) })
      }

      const textField = ({ key, label, hint, kind, fallback }) => {
        const fieldId = 'ciel-setting-' + key
        const secret = kind === 'secret', invalid = textInvalid(key)
        return h('div', fieldProps(key),
          h(FieldHead, { htmlFor: fieldId, label, overridden: !secret && overridden(key) && !resets[key], disabled: disabled || !decisionSettingsReady, onReset: () => resetField(key) }),
          h('input', { id: fieldId, style: css.input, type: secret ? 'password' : 'text', value: staged[key],
            'aria-invalid': invalid, 'aria-describedby': 'ciel-setting-hint-' + key,
            autoComplete: secret ? 'new-password' : 'off', spellCheck: false,
            placeholder: secret ? '留空保留；输入以替换' : fallback,
            disabled: disabled || !decisionSettingsReady, onChange: event => edit(key, event.target.value) }),
          secret ? h('p', { role: 'status', style: css.hint }, !decisionSettingsReady ? '宿主尚未提供 Gemini Decision API 安全配置，请更新并重启 DSH 后刷新页面。'
            : resets[key] ? '待保存：清除密钥覆盖' : staged[key] ? '待保存：替换密钥'
              : secretSlot.set ? '已配置密钥（原值不回传）' : '未在设置中配置；官方接口将尝试 DSH 凭据与 GEMINI_API_KEY / GOOGLE_API_KEY，是否可用由检查结果确认。') : null,
          secret ? h('button', { type: 'button', className: 'ciel-reset-button', disabled: disabled || !decisionSettingsReady || resets[key], onClick: () => resetField(key), 'aria-label': `清除${label}覆盖`, title: `清除${label}覆盖` }, '清除密钥覆盖') : null,
          key === 'decisionEndpoint' && staged[key] !== DECISION_ENDPOINT ? h('p', { role: 'status', 'data-ciel-setting-linkage': '' },
            '自定义服务将收到密钥和原文；不会继承宿主或环境凭据。',
            dirtyKey(key) && secretSlot?.set && !dirtyKey('decisionApiKey') ? '保存后将沿用已设置的密钥，请确认它适用于新地址。' : '') : null,
          invalid ? h('p', { role: 'alert', style: css.hint }, secret ? '密钥须为 1–4096 个可打印 ASCII 字符，不含空白。'
            : key === 'decisionEndpoint' ? '请输入完整 HTTPS 地址，不含凭据、查询参数或片段。' : '请输入 1–128 位模型 ID（字母、数字、点、下划线、冒号、斜杠或连字符）。') : null,
          settingHelp(key, hint))
      }

      /** One validated numeric input, driven by its descriptor. */
      const numberField = (def) => {
        const fieldId = 'ciel-setting-' + def.key
        const { invalid } = numState(def)
        return h('div', fieldProps(def.key),
          h(FieldHead, {
            htmlFor: fieldId,
            label: def.label,
            overridden: overridden(def.key) && !resets[def.key],
            disabled,
            onReset: () => resetField(def.key),
          }),
          h('input', {
            id: fieldId,
            style: invalid ? { ...css.input, ...css.inputInvalid } : css.input,
            type: 'text',
            inputMode: 'numeric',
            value: staged[def.key],
            'aria-describedby': 'ciel-setting-hint-' + def.key,
            disabled,
            'aria-invalid': invalid || undefined,
            placeholder: String(DEFAULTS[def.key] ?? ''),
            onChange: (event) => edit(def.key, event.target.value),
          }),
          invalid ? h('p', { id: 'ciel-setting-hint-' + def.key, 'data-ciel-setting-help': '', style: css.invalidText, role: 'alert' }, `须是 ${def.min}–${def.max} 之间的整数`) : settingHelp(def.key, def.hint),
        )
      }

      const ROUTE_OPTIONS = { provider: providerOptions, model: modelOptions }
      const EFFORT_OPTS = { advisor: advisorEffort }

      /** Dirty check across a group's whole descendant leaf set. */
      const groupDirty = (def) => def.children.some((child) =>
        child.kind === 'group' ? groupDirty(child) : dirtyKey(child.key))

      /** The card body: one recursive renderer dispatch over FIELD_DEFS. */
      const renderField = def => {
        if (def.kind === 'group') {
          const open = groupClosed[def.key] !== true
          const bodyId = 'ciel-group-' + def.key
          return h('section', { key: def.key, 'data-ciel-settings-group': def.key },
            h('button', {
              type: 'button', 'data-ciel-settings-group-head': '', 'aria-expanded': open, 'aria-controls': bodyId,
              onClick: () => setGroupClosed({ ...groupClosed, [def.key]: open }),
            }, h(Chevron, { open }), h('strong', {}, def.label),
            groupDirty(def) ? h(Tag, { tone: 'warning' }, '未保存') : null,
            open ? null : h('span', { 'data-ciel-settings-group-summary': '' }, def.summarize(staged))),
            open ? h('div', { id: bodyId, 'data-ciel-settings-group-body': '' },
              def.key === 'decisionApi' ? credentialCard() : null,
              ...def.children.map(renderField)) : null)
        }
        switch (def.kind) {
          case 'route': return routeField(def.key, def.label, def.hint, ROUTE_OPTIONS[def.options])
          case 'select': return selectField(def)
          case 'effort': return effortField(def.key, def.label, EFFORT_OPTS[def.opts], def.hintReady, def.hintFallback)
          case 'check': return checkField(def.key, def.label, def.hint)
          case 'text': case 'secret': return textField(def)
          case 'number': return numberField(def)
        }
      }

      const status = credential?.status
      const checking = !credential || credential.loading === true
      const readiness = checking ? '正在检测凭据…' : status ? credentialLabel(status) : '检测暂不可用'
      const connectionDirty = ['decisionApiKey', 'decisionEndpoint', 'decisionModel'].some(dirtyKey)
      const credentialCard = () => {
        const warn = (staged.advisorDecisionEnabled || staged.decisionReminderEnabled)
          && status?.configured === false && !staged.decisionApiKey
        return h('div', { 'data-ciel-credential-card': '', 'data-tone': warn ? 'warning' : undefined },
          h('strong', {}, '当前配置 · ' + readiness),
          h('p', {}, status ? (status.officialEndpoint ? '官方接口' : '自定义接口') + ' · ' : '',
            '仅检查本地凭据和配置格式，不调用模型，也不验证额度。'),
          connectionDirty ? h('p', { 'data-ciel-setting-linkage': '' }, '连接设置已修改，保存后重新检测。') : null,
          warn ? h('p', { role: 'status', 'data-ciel-credential-warning': '' },
            '当前配置无法执行已开启的体检或提醒。请检查接口、模型和密钥；仍可保存其他设置。') : null)
      }

      const blocked = !dirty || FIELD_KEYS.some(invalidField) || saving

      return h('section', { 'aria-label': '夏尔 Ciel', 'data-ciel-settings': '' },
        h('header', { 'data-ciel-settings-header': '' },
          h('div', { 'data-ciel-settings-heading': '' },
            h(Tag, { tone: value.enabled ? 'success' : 'neutral' }, value.enabled ? '当前已启用' : '当前已停用'),
            h('span', { 'data-ciel-active-route': '', title: '当前生效的顾问模型' },
              h(Tag, { tone: 'neutral' }, value.provider + ' / ' + value.model)),
            h('span', { 'data-ciel-credential-pill': '', role: 'status' },
              h(Tag, { tone: status?.configured ? 'success' : status ? 'warning' : 'neutral' }, 'Gemini Decision · ' + readiness + (connectionDirty ? '（当前生效）' : ''))),
            h(Button, { size: 'sm', disabled: Boolean(checking || saving), title: '重新读取当前生效的凭据配置，不发起模型请求',
              onClick: () => refreshCredentials(editor) }, '刷新检测')),
          h('div', { 'data-ciel-settings-enabled': '' }, renderField(FIELD_DEFS[0]))),
        h('p', { 'data-ciel-settings-notice': '' }, !snap.writable ? '当前设置为只读。' : dirty
          ? staged.enabled === false && value.enabled ? '保存后将停用 Ciel 并取消正在进行的请求。已有结果仍可查看。'
            : '草稿尚未保存。切换设置页会保留修改，刷新或关闭页面会丢失草稿。'
          : '以下修改均在点击「保存」后生效；恢复默认值也需要保存。'),
        h('div', { 'data-ciel-settings-groups': '' }, ...FIELD_DEFS.slice(1).map(renderField)),
        h('footer', { 'data-ciel-settings-footer': '', 'data-dirty': dirty, 'aria-label': '设置保存操作' },
          saveFailed ? h('p', { 'data-ciel-settings-footer-error': '', role: 'status' }, '保存未确认，草稿已保留。配置可能已在别处更新，请核对后重试或放弃草稿。') : null,
          h('span', { 'data-ciel-settings-footer-status': '', role: 'status' }, saving ? '正在保存…' : blocked && dirty ? '请先修正无效设置' : dirty ? FIELD_KEYS.filter(dirtyKey).length + ' 项未保存的修改' : '没有未保存的修改'),
          h('div', { 'data-ciel-settings-footer-actions': '' },
            h(Button, { type: 'button', variant: 'toolbar', size: 'md', disabled: (!dirty && !saveFailed) || saving, title: saving ? '正在保存中' : (!dirty && !saveFailed) ? '没有需要放弃的修改' : undefined, onClick: discard }, '放弃'),
          h(Button, { type: 'button', variant: 'primary', size: 'md', disabled: blocked || !snap.writable, title: saving ? '正在保存中' : !snap.writable ? '当前设置为只读' : blocked && dirty ? '请先修正无效设置' : !dirty ? '没有需要保存的修改' : undefined, onClick: save }, saving ? '保存中…' : '保存'))))

    }

    // Only recorded invocation facts belong on historical cards. Never consult
    // settings here: requested is not proof of execution, and older records may
    // have no model provenance at all.
    function modelUsageLabel(modelUsage) {
      const route = (value) => value && typeof value.provider === 'string' && value.provider !== ''
        && typeof value.model === 'string' && value.model !== ''
        ? value.provider + ' / ' + value.model : null
      const used = modelUsage && Array.isArray(modelUsage.used)
        ? modelUsage.used.map(route).filter(Boolean) : []
      if (used.length > 0) return '本次模型：' + [...new Set(used)].join('；')
      const requested = route(modelUsage && modelUsage.requested)
      return requested ? '请求模型：' + requested + '（未确认执行）' : '本次模型：未记录'
    }

    function createModelUsageReader(call) {
      const pending = new Map()
      return (request) => {
        const key = JSON.stringify([request.sessionId, request.kind, request.id])
        if (pending.has(key)) return pending.get(key)
        const promise = Promise.resolve().then(() => call('callModelUsage', request)).then((res) => {
          if (!res || res.ok === false || !Object.prototype.hasOwnProperty.call(res, 'modelUsage')) {
            throw new Error('model usage unavailable')
          }
          return res.modelUsage
        }).finally(() => pending.delete(key))
        pending.set(key, promise)
        return promise
      }
    }

    // PTC has no presentationMeta. Prefer its durable record before asking
    // the older provenance-only endpoint; never mix results across calls.
    function useCallFacts(meta, sessionId, id, settled, isError) {
      const hydrate = settled && !isError && meta == null
      const canRead = settled && meta?.modelUsage == null && typeof sessionId === 'string' && sessionId !== ''
        && typeof id === 'string' && id !== ''
      const key = canRead ? JSON.stringify([sessionId, id, hydrate]) : ''
      const [lookup, setLookup] = useState(null)
      useEffect(() => {
        if (!canRead) return
        let live = true
        const load = async () => {
          if (!live) return
          const result = hydrate ? await advisorCall('readAdvice', { sessionId, callId: 'tool:' + id }) : null
          if (!live) return
          const advice = result?.ok ? result.advice : null
          const missing = hydrate && !advice
          if (hydrate) setLookup({ key, advice, missing, loading: !advice?.modelUsage })
          if (advice?.modelUsage) return
          const usage = await readCallModelUsage({ sessionId, kind: 'tool', id }).catch(() => null)
          if (live) setLookup({ key, advice, missing, usage })
        }
        void Promise.resolve().then(load)
        return () => { live = false }
      }, [key])
      const current = lookup?.key === key ? lookup : null
      const facts = meta ?? current?.advice
      const modelLabel = canRead && (!current || current.loading) ? '模型信息加载中…'
        : modelUsageLabel(facts?.modelUsage ?? current?.usage)
      return { facts, modelLabel, missing: current?.missing }
    }

    const ADVISOR_CARD_CSS = [
      '.ciel-model-usage{padding:6px 10px;font-size:12px;opacity:.75;overflow-wrap:anywhere}',
      '.adv-card{--ciel-advisor-inset:14px;color:var(--dsw-alias-label-primary);margin:8px 0;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;overflow:hidden;font-size:13px;line-height:1.6;background:var(--dsw-alias-bg-layer-2)}',
      '.adv-head{padding:9px var(--ciel-advisor-inset);display:flex;gap:10px;align-items:center;cursor:pointer;user-select:none;background:var(--dsw-alias-bg-layer-2);border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.adv-navigation-error{margin:0;padding:6px var(--ciel-advisor-inset);color:var(--dsw-alias-state-error-primary)}',
      '.adv-disclosure{width:100%;border:0;text-align:left;color:inherit;font:inherit}',
      '.adv-disclosure:focus-visible,.adv-glance-row:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
      '.adv-disclosure:hover,.adv-glance-row:hover{background:var(--dsw-alias-bg-layer-1)}',
      '.adv-card [data-ciel-summary-head]{cursor:default;flex-wrap:wrap;gap:6px 10px}',
      '.adv-card [data-ciel-action]{margin-left:auto}',
      '.adv-card>[data-ciel-preamble]{padding:8px var(--ciel-advisor-inset)}',
      '.adv-card [data-ciel-preamble]{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,transparent)}',
      '.adv-body [data-ciel-preamble]{padding:8px 10px;border-radius:6px}',
      '.adv-glance-row{padding:8px var(--ciel-advisor-inset);display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;width:100%;cursor:pointer;text-align:left;font:inherit;color:inherit;background:none;border:0;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.adv-glance-index{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}',
      '.adv-glance-title{flex:1 1 12em;min-width:0;overflow-wrap:anywhere;font-weight:500}',
      '.adv-glance-signals{display:flex;gap:4px;flex-wrap:wrap}',
      '.adv-card .adv-record-note{margin:0;padding:4px var(--ciel-advisor-inset);font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.adv-caret{flex:none;width:14px;opacity:.55;font-size:11px}',
      '.adv-head-icon{flex:none;font-size:13px}',
      '.adv-head-title{font-weight:600;font-size:13px;white-space:nowrap;flex:none}',
      '.adv-chips{display:inline-flex;gap:6px;align-items:center;margin-left:2px;flex:none}',
      '.adv-chip{font-size:10.5px;font-family:ui-monospace,monospace;font-weight:600;line-height:16px;padding:0 8px;border-radius:999px}',
      '.adv-chip-high{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 13%, transparent)}',
      '.adv-chip-mid{color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 13%, transparent)}',
      '.adv-chip-low{color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1)}',
      '.adv-head-note{margin-left:auto;font-size:11px;opacity:.5;font-family:ui-monospace,monospace;flex:none}',
      '.adv-head-q{margin-left:auto;font-size:12px;opacity:.55;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.adv-head-issues{font-size:11px;color:var(--dsw-alias-state-warn-primary);font-family:ui-monospace,monospace;flex:none}',
      // Summary, Gemini Decision and model metadata share the card's content
      // edge. Keep these selectors card-scoped: sidebars own their spacing.
      '.adv-card .adv-head[data-ciel-summary-head]{padding-inline:var(--ciel-advisor-inset)}',
      '.adv-card>.ciel-model-usage,.adv-card>[data-ciel-advisor-decision-summary],.adv-card>[data-ciel-advisor-jev-summary]{padding:6px var(--ciel-advisor-inset)}',
      '.adv-card>[data-ciel-advisor-decision-summary],.adv-card>[data-ciel-advisor-jev-summary]{margin:0;font-size:12px;overflow-wrap:anywhere}',
      '.adv-body{padding:4px var(--ciel-advisor-inset) 12px}',
      '.adv-q{margin:8px 0 4px;padding:6px 10px;border-left:2px solid var(--dsw-alias-border-l2);font-size:12px;opacity:.72;font-style:italic;white-space:pre-wrap;word-break:break-word}',
      '.adv-item{display:flex;gap:12px;align-items:flex-start;padding:12px 0;border-top:1px solid var(--dsw-alias-border-l2)}',
      '.adv-item:first-of-type{border-top:none}',
      '.adv-badge{flex:none;margin-top:2px;font-size:10px;font-family:ui-monospace,monospace;font-weight:700;line-height:15px;padding:0 6px;border-radius:4px;border:1px solid}',
      '.adv-badge-high{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}',
      '.adv-badge-mid{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}',
      '.adv-badge-low{color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-label-secondary)}',
      '.adv-item-content{flex:1;min-width:0}',
      '.adv-item-title{font-weight:600;font-size:13.5px;margin-bottom:6px}',
      '.adv-frow{display:flex;gap:8px;margin-bottom:5px;font-size:12.5px}',
      '.adv-frow:last-child{margin-bottom:0}',
      '.adv-flabel{flex:none;width:56px;font-size:11.5px;opacity:.6;padding-top:1px}',
      '.adv-fval{flex:1;min-width:0;white-space:pre-wrap;word-break:break-word;opacity:.88}',
      '.adv-issues{margin-top:10px;padding:6px 10px;font-size:12px;color:var(--dsw-alias-state-warn-primary);border:1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, transparent);border-radius:8px;background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 6%, transparent)}',
      '.adv-raw{white-space:pre-wrap;word-break:break-word;opacity:.92;font-size:12.5px;padding-top:8px}',
      // The inline card reuses the sidebar's raw-text disclosure; only the
      // separation from the item list belongs to this card.
      '.adv-body [data-ciel-advice-raw]{margin-top:10px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l2)}',
      '.adv-err{color:var(--dsw-alias-state-error-primary);font-size:12.5px;white-space:pre-wrap;word-break:break-word;padding-top:8px}',
      '.adv-ctx{margin-top:10px;font-size:12px;opacity:.7}',
      '.adv-ctx summary{cursor:pointer;opacity:.8}',
      '.adv-ctx-body{margin-top:4px;white-space:pre-wrap;word-break:break-word;font-style:normal}',
    ].join('\n')

    /** One-line clip for the card head/question quote. */
    function clipAdv(text, max) {
      const oneLine = String(text).replace(/\s+/g, ' ').trim()
      return oneLine.length <= max ? oneLine : oneLine.slice(0, max - 1) + '…'
    }
    /** Visible text of a settled tool result's content blocks. */
    function advBodyText(content) {
      if (!Array.isArray(content)) return ''
      return content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
        .trim()
    }
    /** ask_advisor argsRaw → { question, context } (tolerant). */
    function advArgs(raw) {
      if (typeof raw !== 'string' || raw === '') return {}
      try {
        const v = JSON.parse(raw)
        return v && typeof v === 'object' ? v : {}
      } catch { return {} }
    }

    const ADV_TIERS = ['high', 'mid', 'low']

    /** Tier-count chips for the card head: one pill per present tier. */
    function advTierChips(items) {
      const counts = { high: 0, mid: 0, low: 0 }
      for (const it of items) {
        if (Object.prototype.hasOwnProperty.call(counts, it.tier)) counts[it.tier] += 1
      }
      const chips = []
      for (const t of ADV_TIERS) {
        if (counts[t] > 0) chips.push(h('span', { key: t, className: 'adv-chip adv-chip-' + t }, counts[t] + ' ' + t))
      }
      return chips.length > 0 ? h('span', { className: 'adv-chips' }, chips) : null
    }

    /** One labeled field row inside an advisor item. */
    function AdvField({ label, value }) {
      if (!value) return null
      return h('div', { className: 'adv-frow' },
        h('span', { className: 'adv-flabel' }, label),
        h('span', { className: 'adv-fval' }, String(value)))
    }

    const signalChip = (tone, text, key) => h(Tag, { key, tone }, text)
    function AdvisorItem({ item, decision, index }) {
      const tier = ADV_TIERS.includes(item.tier) ? item.tier : 'low'
      return h('div', { className: 'adv-item' },
        h('span', { className: 'adv-badge adv-badge-' + tier }, tier),
        h('div', { className: 'adv-item-content' },
          h('div', { className: 'adv-item-title' }, String(item.title || '（无标题）')),
          h(AdvField, { label: '思路', value: item.framing }),
          h(AdvField, { label: '陷阱', value: item.pitfalls }),
          h(AdvField, { label: '验证目标', value: item.verificationTarget }),
          adviceDecisionBlock(h, decision, index, { chip: signalChip })))
    }

    /** The ask_advisor keyed tool view (tool.call.toolview, key 'ask_advisor'). */
    function AdvisorToolView(props) {
      const [open, setOpen] = useState(true)
      const [navigationError, setNavigationError] = useState('')
      const [localId] = useState(() => 'adv-body-local-' + Math.random().toString(36).slice(2))

      const block = props.block
      const settled = block !== null && typeof block === 'object' && 'kind' in block
      const argsRaw = settled
        ? (block.call && typeof block.call.argsRaw === 'string' ? block.call.argsRaw : '')
        : (block && typeof block.argsRaw === 'string' ? block.argsRaw : '')
      const args = advArgs(argsRaw)
      const question = typeof args.question === 'string' ? args.question : ''
      const context = typeof args.context === 'string' ? args.context : ''
      const isError = settled && block.isError === true
      const { facts: meta, modelLabel, missing } = useCallFacts(settled ? block.meta : null,
        props.sessionId, props.callId, settled, isError)

      // In-flight: tool/call seen, result not yet.
      if (!settled) {
        return h('div', { className: 'adv-card' },
          h('div', { className: 'adv-head', style: { cursor: 'default' } },
            h('span', { className: 'adv-head-icon', 'aria-hidden': true }, '💡'),
            h('span', { className: 'adv-head-title', style: { opacity: .7 } }, '顾问咨询中…'),
            question !== '' ? h('span', { className: 'adv-head-note' }, clipAdv(question, 60)) : null))
      }

      const body = advBodyText(block.content)
      const savedItems = Array.isArray(meta?.items) ? meta.items.filter(it => it && typeof it === 'object') : []
      const parsed = !isError && !savedItems.length && body ? parseAdvisorItems(body) : null
      const items = parsed?.items ?? savedItems
      const issues = [...new Set([...(Array.isArray(meta?.issues) ? meta.issues.map(String) : []), ...(parsed?.issues ?? [])])]
      const decision = meta?.decision ?? meta?.jev
      const legacy = !meta?.decision && Boolean(meta?.jev)
      const preamble = (typeof meta?.preamble === 'string' && meta.preamble.trim()) || parsed?.preamble
      const callout = !isError && preamble ? h('p', { 'data-ciel-preamble': '', role: 'note' },
        h('strong', {}, '顾问说明 · '), preamble) : null
      const notSaved = meta?.recordStatus === 'not-saved'
      const recordNote = notSaved ? '本次记录未写入侧栏' : missing ? '侧栏记录暂不可用，以下为本次回复' : meta?.recordStatus === 'redacted' ? '含脱敏内容' : ''
      const note = recordNote ? h('p', { className: 'adv-record-note' }, recordNote) : null
      const chips = advTierChips(items)
      // 耗时：settled 节点同时带 callTime 与 time。
      const duration = typeof block.callTime === 'number' && typeof block.time === 'number' && block.time >= block.callTime
        ? Math.round((block.time - block.callTime) / 1000) + 's'
        : ''
      const headText = isError
        ? '顾问咨询失败'
        : items.length > 0
          ? '顾问建议 · ' + items.length + ' 条'
          : '顾问建议（未解析出结构化条目，原文如下）'

      if (sidebar && !isError && !notSaved && !missing && props.sessionId && props.callId) {
        const callId = 'tool:' + props.callId
        const navigate = itemIndex => {
          const result = sidebar.openAdvice(props.sessionId, callId, itemIndex == null ? undefined : { itemIndex })
          setNavigationError(result?.ok === false ? String(result.error || '侧栏暂不可用') : '')
        }
        return h('div', { className: 'adv-card ciel-advice-summary' },
          h('div', { className: 'adv-head', 'data-ciel-summary-head': '' },
            h('span', { className: 'adv-head-title' }, items.length ? headText : '顾问建议 · 原文'), chips,
            duration ? h('span', { className: 'adv-head-note' }, duration) : null,
            navigationButton({ onClick: () => navigate() }, '在侧栏查看')),
          note, callout,
          items.map((item, i) => {
            const signals = legacy ? [] : adviceSignalTags(decision, i, 2)
            return h('button', { type: 'button', key: i, className: 'adv-glance-row',
              'data-ciel-advice-row': i, onClick: () => navigate(i) },
              h('span', { className: 'adv-glance-index' }, String(i + 1).padStart(2, '0')),
              h('span', { className: 'adv-glance-title' }, String(item.title || '（无标题）')),
              signals.length ? h('span', { className: 'adv-glance-signals' },
                signals.map(tag => signalChip(tag.tone, tag.text, tag.signal))) : null)
          }),
          decision ? h('p', { 'data-ciel-advisor-decision-summary': '', 'data-ciel-advisor-legacy': legacy ? '' : undefined },
            advisorDecisionSummary(decision, { legacy })) : null,
          h('div', { className: 'ciel-model-usage' }, modelLabel),
          navigationError ? h('p', { role: 'status', className: 'adv-navigation-error' }, navigationError) : null)
      }

      // Match the stored reply: PTC may prefix the advisor's words with a
      // host-rendered Decision block. Preserve all original prose, not just fields.
      const rawText = !isError && items.length > 0 && body !== ''
        ? h('details', { 'data-ciel-advice-raw': '' },
            h('summary', {}, '原始文本'),
            h('pre', { 'data-ciel-advice-text': '' }, stripRenderedDecisionHeader(body) || body))
        : null

      const bodyId = props.callId ? 'adv-body-' + props.callId : localId

      return h('div', { className: 'adv-card' },
        h('button', {
          type: 'button', className: 'adv-head adv-disclosure',
          onClick: () => setOpen(!open),
          'aria-expanded': open,
          'aria-controls': bodyId,
        },
          h('span', { className: 'adv-caret', 'aria-hidden': true }, open ? '▾' : '▸'),
          h('span', { className: 'adv-head-icon', 'aria-hidden': true }, '💡'),
          h('span', { className: 'adv-head-title', style: isError ? { color: 'var(--dsw-alias-state-error-primary)' } : undefined }, headText),
          chips,
          issues.length > 0 ? h('span', { className: 'adv-head-issues' }, '解析问题 ' + issues.length) : null,
          duration !== '' ? h('span', { className: 'adv-head-note', style: { marginLeft: 0 } }, duration) : null,
          question !== '' ? h('span', { className: 'adv-head-q' }, clipAdv(question, 80)) : null),
        h('div', { className: 'ciel-model-usage' }, modelLabel),
        note,
        open
          ? h('div', { id: bodyId, className: 'adv-body' },
              callout,
              advisorDecisionPanel(h, decision, { legacy, itemDetails: items.length > 0 }),
              question !== '' ? h('div', { className: 'adv-q' }, '咨询：' + clipAdv(question, 300)) : null,
              isError
                ? h('div', { className: 'adv-err' }, body !== '' ? body : '（无错误详情）')
                : items.length > 0
                  ? items.map((item, i) => h(AdvisorItem, { key: i, item, index: i, decision: legacy ? undefined : decision }))
                  : h('div', { className: 'adv-raw' }, body !== '' ? body : '（空回复）'),
              rawText,
              issues.length > 0
                ? h('div', { className: 'adv-issues' }, '解析问题：' + issues.join('；'))
                : null,
              context !== ''
                ? h('details', { className: 'adv-ctx' },
                    h('summary', null, '已确立的事实与约束（咨询输入）'),
                    h('div', { className: 'adv-ctx-body' }, context))
                : null)
          : null)
    }


    function mountClient(ctx, settingsForm) {
      settingsEditor = createSettingsEditor()
      ctx.slots.inject('settings.action', () => ctx.slots.register({ name: 'settings.action', id: 'ciel-draft-status', order: 30 }, SettingsDraftNotice))
      ctx.effect(() => {
        const beforeUnload = event => { if (hasSettingsDraft()) { event.preventDefault(); event.returnValue = '' } }
        if (typeof window.addEventListener !== 'function') return
        window.addEventListener('beforeunload', beforeUnload)
        return () => window.removeEventListener('beforeunload', beforeUnload)
      }, 'Ciel: unsaved browser exit warning')
      const ownedEditor = settingsEditor
      ctx.effect(() => () => ownedEditor.dispose(), 'dsh-ciel: page-local settings draft')
      scope = settingsForm
      settingsDescribe = ctx.configForms?.describe?.() || null
      clientOn = (name, fn) => ctx.on(name, fn)
      getSessionRemote = () => {
        try {
          return ctx.get('remote.session')
        } catch {
          return undefined
        }
      }
      getRemote = () => {
        try {
          return ctx.get('remote')
        } catch {
          return undefined
        }
      }
      // The bundle detail page hosts this panel inline; the host passes only
      // { view: 'page' }, and the panel reads the module-scope form bound above.
      ctx.slots.inject('plugins.bundle.config', () =>
        ctx.slots.register(
          { name: 'plugins.bundle.config', key: 'dsh-ciel' },
          CielSettingsSection,
        ),
      )

      ctx.effect(() => {
        const styleEl = document.createElement('style')
        styleEl.textContent = ADVISOR_CARD_CSS + '\n' + SIDEBAR_CSS + '\n' + SETTINGS_CSS
        document.head.appendChild(styleEl)
        return () => styleEl.remove()
      }, 'Ciel: advisor styles')

      // One owned, lazy Remote mount. No model invocation is exposed by this UI.
      let active = true, mountedOn, pendingMount, disposeMount
      const identity = remote => remote?.[Symbol.for('cordis.original')] ?? remote
      async function ready() {
        if (!active) throw new Error('顾问界面已关闭')
        if (pendingMount) return pendingMount
        const remote = getRemote()
        if (mountedOn && mountedOn === identity(remote)) return
        pendingMount = (async () => {
          const release = disposeMount
          disposeMount = undefined
          mountedOn = undefined
          await release?.()
          if (!remote || typeof remote.$mount !== 'function') throw new Error('顾问连接尚未就绪，请重试')
          const dispose = await remote.$mount(ADVISOR_REMOTE)
          if (!active) { await dispose?.(); throw new Error('顾问界面已关闭') }
          disposeMount = dispose
          mountedOn = identity(remote)
        })()
        try { await pendingMount } finally { pendingMount = undefined }
      }
      async function callAdvisorRemote(method, request) {
        const invocation = ADVISOR_REMOTE.descriptors.find(item => item.method === method)
        if (!invocation) return { ok: false, error: '未知顾问读取操作' }
        try { invocation.parameters[0].codec.create().parse(request) }
        catch { return { ok: false, error: '顾问读取参数无效' } }
        try {
          await ready()
          if (!active) throw new Error('顾问界面已关闭')
          const api = ctx.get('remote.cielAdvisor')
          if (typeof api?.[method] !== 'function') throw new Error('顾问读取接口不可用，请刷新页面后重试')
          const response = await api[method](request)
          if (response?.ok === false && typeof response.error === 'object') {
            return { ok: false, error: String(response.error?.message || '顾问读取失败') }
          }
          const result = response?.ok === true && Object.hasOwn(response, 'value') ? response.value : response
          invocation.result.create().parse(result)
          if (result?.ok === true && method === 'readAdvice' &&
            (result.advice?.sessionId !== request.sessionId || result.advice?.callId !== request.callId)) {
            throw new Error('顾问记录与请求不匹配')
          }
          return result
        } catch { return { ok: false, error: '顾问记录读取失败；请检查连接并重试。' } }
      }
      advisorCall = callAdvisorRemote
      readCallModelUsage = createModelUsageReader(callAdvisorRemote)
      ctx.effect(() => {
        void ready().catch(() => {})
        return async () => {
          active = false
          await pendingMount?.catch(() => {})
          const dispose = disposeMount
          disposeMount = undefined
          mountedOn = undefined
          await dispose?.()
        }
      }, 'Ciel: advisor remote lifetime')
      ctx.on('connection/reset', () => { void ready().catch(() => {}) })

      const installSidebar = sctx => {
        const native = createCielSidebar({ React, Tag })
        native.install(sctx, { call: advisorCall })
        sidebar = native
        sctx.effect(() => () => { native.dispose(); if (sidebar === native) sidebar = null }, 'Ciel: advice sidebar lifetime')
      }
      ctx.inject(['resources', 'sidebarRightTabs', 'sidebarRight'], installSidebar)
      ctx.slots.inject('tool.call.toolview', () =>
        ctx.slots.register({ name: 'tool.call.toolview', key: 'ask_advisor' }, props => h(AdvisorToolView, props)))
      Object.assign(__runtime, { advisorCall })
      ctx.effect(() => () => {
        for (const key of Object.keys(__runtime)) delete __runtime[key]
      }, 'Ciel: advisor runtime cleanup')
    }

    exports.__test = {
      modelUsageLabel, createModelUsageReader, CielSettingsSection, AdvisorToolView,
      getSettingsEditor: () => settingsEditor,
      runtime: __runtime,
      remoteMethodNames: ADVISOR_REMOTE.descriptors.map(row => row.method),
      defaults: { ...DEFAULTS },
      fieldKeys: FIELD_KEYS.slice(),
    }
    // A host may expose both settings seams at once; mount exactly once per
    // apply instance so the module singletons (scope, sidebar, editor, remote
    // reader) are never double-registered. The flag is per apply and resets
    // when the owning injection is disposed, so a later remount works again.
    // configForms wins when both are present.
    exports.apply = (ctx) => {
      let mounted = false
      const mountOnce = (child, form) => {
        if (mounted || form === undefined || form === null) return false
        mounted = true
        mountClient(child, form)
        // Reset with the child's lifetime as well, so disposing the injection
        // (or the whole plugin) never leaves the guard stuck for a later apply.
        child.effect?.(() => () => { mounted = false }, 'Ciel: mount guard reset')
        return true
      }
      ctx.inject(['configForms'], child => {
        if (mountOnce(child, child.configForms?.get?.('advisor'))) return () => { mounted = false }
        return undefined
      })
      ctx.inject(['settingsScope'], child => {
        // Check the guard BEFORE binding: a modern host that exposes both seams
        // may not register the legacy `ciel` namespace, and `bind` can throw.
        if (mounted) return undefined
        if (mountOnce(child, child.settingsScope?.bind?.({ namespace: 'ciel' }))) return () => { mounted = false }
        return undefined
      })
    }
    exports.inject = ['slots', 'resources', 'sidebarRightTabs', 'sidebarRight']
    // The module system materializes the factory's RETURN VALUE as the plugin
    // exports — assigning without returning leaves the kernel `undefined`.
    return module.exports
  },
})
