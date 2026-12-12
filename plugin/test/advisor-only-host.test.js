import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { resolvedConfig } from './config-fixture.js'
import { apply, Config, configValues, readCallModelUsage } from '../index.js'
import { createAdvisorOperation } from '../advisor-operation.js'
import { ADVISOR_METHODS, parseAdvisorRequest, advisorInvocation } from '../advisor-protocol.js'
import { RECORD_KINDS } from '../record-store.js'
import { advisorRepository } from '../advisor-repository.js'

const previousHome = process.env.DSH_HOME
const tempHome = await mkdtemp(join(tmpdir(), 'ciel-activation-host-'))
process.env.DSH_HOME = tempHome
after(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(tempHome, { recursive: true, force: true })
})

function clock() {
 let time = 0, callback, cleared = false
 return { now: () => time, advance: n => { time += n }, fire: () => callback(),
 timers: { setTimeout(fn) { callback = fn; return { unref() {} } }, clearTimeout() { cleared = true } },
 cleared: () => cleared }
}

async function createHostHarness(configOverrides = {}) {
  const ctx = new Context()
  let guardFn = null
  let registeredTool = null
  let startActivationImpl = null
  const cfg = {
    ...resolvedConfig({}),
    advisorTimeoutSeconds: 30,
    provider: 'test-provider',
    model: 'test-model',
    maxTokens: 2048,
    reasoningEffort: 'high',
    ...configOverrides,
  }
  const subagents = {
    start() {
      throw new Error('subagents.start was removed in DSH 0.2.1-rc.2')
    },
    async startActivation(spec) {
      if (!startActivationImpl) throw new Error('startActivationImpl not configured')
      return startActivationImpl(spec)
    },
  }
  const tools = {
    guard(fn) { guardFn = fn; return () => {} },
    register(def) { registeredTool = def; return () => {} },
  }
  const provider = ctx.plugin({
    name: 'advisor-host-test-boundary',
    apply(c) {
      c.provide('tools', tools)
      c.provide('subagents', subagents)
    },
  })
  await provider.await()
  const owner = ctx.plugin({
    name: 'advisor-host-under-test',
    apply: (c) => apply(c, cfg),
  })
  await owner.await()
  return {
    cfg,
    ctx,
    get tool() { return registeredTool },
    get guard() { return guardFn },
    setStartActivation(fn) { startActivationImpl = fn },
    emitAgentCreated(agent) {
      ctx.emit('agent/created', { agent })
    },
    async runAgentRequest(agent, base = { model: 'test-model' }) {
      return ctx.waterfall(ctx, 'agent/request', { agent }, () => Promise.resolve(base))
    },
    emitVolatileUpdate() {
      ctx.emit('loader/volatile-update')
    },
    async dispose() {
      await owner.dispose()
      await provider.dispose()
    },
  }
}

function readResult(toolCallId) {
  return { type: 'tool/result', data: { message: { role: 'tool', toolCallId, content: [{ type: 'text', text: 'verified' }] } } }
}

function createParentAgent(id = 'parent-session-1') {
  return {
    id,
    session: {
      snapshotEvents: () => [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'tool/call', data: { name: 'read', callId: 'read-1' } },
        readResult('read-1'),
      ],
    },
  }
}

test('advisor config and wire surface contain no retired review capability', () => {
 const value = configValues(Config({}))
 assert.deepEqual(Object.keys(value).filter(key=>/^critic|^jevEnabled$/.test(key)), [])
 assert.deepEqual(ADVISOR_METHODS, ['readAdvice', 'callModelUsage', 'decisionCredentialStatus', 'listSessionAdvice'])
 assert.deepEqual(RECORD_KINDS, ['advice','calls'])
 for(const method of ADVISOR_METHODS) assert.equal(advisorInvocation(method).service, 'cielAdvisor')
 for(const method of ['start','feedback','cancel','inboxList','readReview']) assert.throws(()=>parseAdvisorRequest(method,{}))
 assert.throws(()=>parseAdvisorRequest('callModelUsage',{sessionId:'s1',kind:'command',id:'old'}))
})
test('provider retries share one consultation deadline, not a one-request quota', () => {
 const c=clock(), op=createAdvisorOperation({timeoutMs:100,now:c.now,timers:c.timers})
 for(let i=0;i<6;i++) { op.beforeRequest(); c.advance(10) }
 assert.equal(op.remainingMs(),40)
 assert.equal(op.signal.aborted,false)
 c.advance(40)
 assert.throws(()=>op.beforeRequest(),/advisor timeout/)
 assert.equal(op.signal.aborted,true)
 op.dispose()
})
test('cancellation wins over retries and prevents late publication', async () => {
 const c=clock(), op=createAdvisorOperation({timeoutMs:100,now:c.now,timers:c.timers})
 op.beforeRequest(); assert.equal(op.cancel('caller cancelled'),true)
 assert.throws(()=>op.beforeRequest(),/caller cancelled/)
 assert.throws(()=>op.beginCommit(),/caller cancelled/)
 assert.equal(op.cancel(),false)
 op.dispose(); await op.done; assert.equal(c.cleared(),true)
})
test('timer cancellation and atomic publication fence remain independent of retries', async () => {
 const c=clock(), op=createAdvisorOperation({timeoutMs:100,now:c.now,timers:c.timers})
 c.fire(); assert.throws(()=>op.beforeRequest(),/advisor timeout/); op.dispose()
 const d=clock(), committed=createAdvisorOperation({timeoutMs:100,now:d.now,timers:d.timers})
 committed.beforeRequest(); committed.beginCommit()
 assert.equal(d.cleared(),true); assert.equal(committed.cancel(),false)
 assert.throws(()=>committed.beforeRequest(),/already settled/)
 assert.throws(()=>committed.beginCommit(),/already settled/)
 committed.dispose(); await committed.done
})

test('ask_advisor uses 0.2.1-rc.2 subagents.startActivation with caller delivery, zero-tool restriction, persona, and telemetry', async (t) => {
  const harness = await createHostHarness()
  t.after(() => harness.dispose())
  let capturedSpec = null
  let presentAsArg = null
  let restrictArg = null
  let registeredSection = null
  let registeredContexts = []
  let assembleHook = null
  let disposeCount = 0
  let requestConfig = null

  harness.setStartActivation(async (spec) => {
    capturedSpec = spec
    const childAgent = {
      id: spec.childId,
      ctx: {
        get(serviceName) {
          if (serviceName === 'tools') {
            return {
              presentAs(mode) { presentAsArg = mode },
              restrict(filter) { restrictArg = filter },
            }
          }
          if (serviceName === 'systemPrompt') {
            return {
              getSectionOrder(key) { return key === 'DEPLOYMENT_PERSONA_PREFIX' ? 10 : 0 },
              section(sec) { registeredSection = sec; return () => {} },
              context(ctxDef) { registeredContexts.push(ctxDef); return () => {} },
            }
          }
          return undefined
        },
        on(event, fn) {
          if (event === 'system-prompt/assemble') assembleHook = fn
          return () => {}
        },
        effect(fn) {
          fn()
          return () => {}
        },
      },
      session: {
        snapshotEvents: () => [
          {
            type: 'assistant/message',
            data: {
              message: {
                source: { kind: 'model', provider: 'actual-provider', model: 'actual-model' },
                content: [{ type: 'text', text: '## [high] Use startActivation\nframing: Align with 0.2.1-rc.2 SubagentRuntime.\npitfalls: Forgetting post-start abort disposal.\nverification_target: Run node --test in plugin.' }],
              },
            },
          },
        ],
      },
    }
    harness.emitAgentCreated(childAgent)
    requestConfig = await harness.runAgentRequest(childAgent, { model: 'test-model' })
    return {
      childId: spec.childId,
      messageId: 'msg-1',
      result: Promise.resolve({
        stopReason: 'completed',
        output: [{
          type: 'text',
          text: '## [high] Use startActivation\nframing: Align with 0.2.1-rc.2 SubagentRuntime.\npitfalls: Forgetting post-start abort disposal.\nverification_target: Run node --test in plugin.',
        }],
      }),
      async dispose() { disposeCount++ },
    }
  })

  const parent = createParentAgent('parent-ok')
  const out = await harness.tool.execute(
    { question: 'How should we adapt Ciel to 0.2.1-rc.2?', context: 'subagents.start was removed in favor of startActivation.' },
    { agent: parent, callId: 'call-ok-1' },
  )

  assert.equal(capturedSpec.provider, 'spawn')
  assert.equal(capturedSpec.label, 'advisor')
  assert.equal(capturedSpec.delivery, 'caller')
  assert.equal(typeof capturedSpec.childId, 'string')
  assert.equal(capturedSpec.parent, parent)
  assert.equal(capturedSpec.maxDepth, 1)
  assert.equal(capturedSpec.request.parent, parent)
  assert.equal(capturedSpec.request.maxDepth, 1)
  assert.deepEqual(capturedSpec.request.agentOptions, {
    provider: 'test-provider',
    model: 'test-model',
    reasoningEffort: 'high',
    maxTokens: 2048,
  })
  assert.equal(presentAsArg, 'native')
  assert.deepEqual(restrictArg, { allow: [] })
  assert.equal(registeredSection?.name, 'deployment:persona-prefix')
  assert.equal(registeredSection?.order, 10)
  assert.match(registeredSection?.text ?? '', /You are a senior technical advisor/)
  assert.deepEqual(registeredContexts, [])
  assert.equal(typeof assembleHook, 'function')
  const assembled = await assembleHook({}, {}, async () => ({
    sections: [registeredSection],
    contexts: [],
    tools: [{ name: 'spawn_agent' }, { name: 'send_message' }],
  }))
  assert.deepEqual(assembled.tools, [])
  assert.equal(requestConfig.reasoningEffort, 'high')
  assert.equal(disposeCount, 1)
  assert.equal(out.items.length, 1)
  assert.equal(out.items[0].tier, 'high')
  assert.deepEqual(out.modelUsage, {
    requested: { provider: 'test-provider', model: 'test-model' },
    used: [{ provider: 'actual-provider', model: 'actual-model' }],
  })
  const storedAdvice = await advisorRepository.readRecord('advice', 'parent-ok', 'tool:call-ok-1')
  assert.equal(storedAdvice?.items?.length, 1)
  assert.equal(out.recordStatus, 'saved')
  assert.equal(storedAdvice.recordStatus, 'saved')
  const storedUsage = await readCallModelUsage('parent-ok', 'tool', 'call-ok-1')
  assert.deepEqual(storedUsage?.used, [{ provider: 'actual-provider', model: 'actual-model' }])
})

test('ask_advisor disposes active subagent activation on caller abort, tool guard violation, and child error', async (t) => {
  const harness = await createHostHarness()
  t.after(() => harness.dispose())

  // 1. Caller abort while run.result is pending disposes the activation once
  let abortedDisposeCount = 0
  let resolveAbortedResult
  harness.setStartActivation(async (spec) => {
    const childAgent = { id: spec.childId, ctx: { get: () => undefined }, session: { snapshotEvents: () => [] } }
    harness.emitAgentCreated(childAgent)
    return {
      childId: spec.childId,
      messageId: 'msg-abort',
      result: new Promise((resolve) => { resolveAbortedResult = resolve }),
      async dispose() {
        abortedDisposeCount++
        resolveAbortedResult?.({ stopReason: 'aborted', output: [] })
      },
    }
  })

  const abortController = new AbortController()
  const parent = createParentAgent('parent-abort')
  const pendingAbort = harness.tool.execute(
    { question: 'Abort test?', context: 'Testing post-start abort disposal.' },
    { agent: parent, callId: 'call-abort-1', signal: abortController.signal },
  )
  await new Promise((r) => setImmediate(r))
  abortController.abort()
  await assert.rejects(pendingAbort, /advisor cancelled/)
  assert.equal(abortedDisposeCount, 1)

  // 2. Unexpected tool call inside advisor child triggers tools.guard and disposes activation
  let guardDisposeCount = 0
  harness.setStartActivation(async (spec) => {
    const childAgent = { id: spec.childId, ctx: { get: () => undefined }, session: { snapshotEvents: () => [] } }
    harness.emitAgentCreated(childAgent)
    return {
      childId: spec.childId,
      messageId: 'msg-guard',
      result: new Promise((resolve) => {
        setImmediate(() => {
          const verdict = harness.guard({ agent: childAgent })
          assert.equal(verdict, 'advisor has no tools')
          resolve({ stopReason: 'aborted', output: [] })
        })
      }),
      async dispose() { guardDisposeCount++ },
    }
  })
  await assert.rejects(
    harness.tool.execute(
      { question: 'Guard test?', context: 'Testing tool guard in advisor child.' },
      { agent: createParentAgent('parent-guard'), callId: 'call-guard-1' },
    ),
    /unexpected tool in advisor/,
  )
  assert.equal(guardDisposeCount, 1)

  // 3. Child error surfaces childErrorDetail from the agent captured on agent/created
  harness.setStartActivation(async (spec) => {
    const childAgent = {
      id: spec.childId,
      ctx: { get: () => undefined },
      session: {
        snapshotEvents: () => [
          { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'upstream model 503' } } } },
        ],
      },
    }
    harness.emitAgentCreated(childAgent)
    return {
      childId: spec.childId,
      messageId: 'msg-err',
      result: Promise.resolve({ stopReason: 'error', output: [] }),
      async dispose() {},
    }
  })
  await assert.rejects(
    harness.tool.execute(
      { question: 'Error detail test?', context: 'Testing childErrorDetail extraction.' },
      { agent: createParentAgent('parent-err'), callId: 'call-err-1' },
    ),
    /advisor consultation ended with "error": upstream model 503/,
  )
})

test('ask_advisor pins reasoningEffort before DSH 0.2.2+ step preparation lock without mutating agent/request', async (t) => {
  const harness = await createHostHarness({ reasoningEffort: 'low' })
  t.after(() => harness.dispose())

  let selectedBeforeStep = null
  let preparedConfig = null
  harness.setStartActivation(async (spec) => {
    let fixedSelection = {
      provider: spec.request.agentOptions.provider,
      model: spec.request.agentOptions.model,
      reasoningEffort: spec.request.agentOptions.reasoningEffort,
    }
    const childAgent = {
      id: spec.childId,
      model: {
        current: () => ({ ...fixedSelection }),
        select: (nextSel) => {
          selectedBeforeStep = nextSel
          fixedSelection = { ...fixedSelection, ...nextSel }
        },
      },
      ctx: { get: () => undefined },
      session: { snapshotEvents: () => [] },
    }
    harness.emitAgentCreated(childAgent)

    // Simulate DSH 0.2.2+ ReactLoopAgent.prepareRequest strict lock check
    const seed = { ...fixedSelection, maxTokens: spec.request.agentOptions.maxTokens }
    const proposed = await harness.runAgentRequest(childAgent, seed)
    if (proposed.reasoningEffort !== fixedSelection.reasoningEffort) {
      throw new Error(
        `agent "${childAgent.id}": agent/request proposed reasoning effort "${proposed.reasoningEffort ?? 'adapter default'}" after step preparation fixed "${fixedSelection.reasoningEffort ?? 'adapter default'}"; use agent.model.select() before step preparation`,
      )
    }
    preparedConfig = proposed
    return {
      childId: spec.childId,
      localAgent: childAgent,
      messageId: 'msg-022',
      result: Promise.resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: '## [high] Pin effort via AgentOptions\nframing: Pass reasoningEffort before step preparation.\npitfalls: Mutating agent/request after lock.\nverification_target: Run prepareRequest lock assertion.' }],
      }),
      async dispose() {},
    }
  })

  const out = await harness.tool.execute(
    { question: 'How does DSH 0.2.2 lock reasoning effort?', context: 'ReactLoopAgent.prepareRequest checks selection equality.' },
    { agent: createParentAgent('parent-022'), callId: 'call-022-1' },
  )
  assert.equal(out.items.length, 1)
  assert.equal(preparedConfig?.reasoningEffort, 'low')
  assert.equal(selectedBeforeStep, null)

  // Verify configureAdvisorChildAgent fallback calls agent.model.select() if initial selection lacked reasoningEffort
  harness.setStartActivation(async (spec) => {
    let fixedSelection = {
      provider: spec.request.agentOptions.provider,
      model: spec.request.agentOptions.model,
      reasoningEffort: undefined,
    }
    const childAgent = {
      id: spec.childId,
      model: {
        current: () => ({ ...fixedSelection }),
        select: (nextSel) => {
          selectedBeforeStep = nextSel
          fixedSelection = { ...fixedSelection, ...nextSel }
        },
      },
      ctx: { get: () => undefined },
      session: { snapshotEvents: () => [] },
    }
    harness.emitAgentCreated(childAgent)
    const proposed = await harness.runAgentRequest(childAgent, { ...fixedSelection })
    assert.equal(proposed.reasoningEffort, 'low')
    return {
      childId: spec.childId,
      localAgent: childAgent,
      messageId: 'msg-022-sel',
      result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '[high] Select fallback — Verification: ok.' }] }),
      async dispose() {},
    }
  })
  await harness.tool.execute(
    { question: 'What if startActivation strips effort?', context: 'Independent step ran; testing select() fallback.' },
    {
      agent: {
        id: 'parent-022-sel',
        session: {
          snapshotEvents: () => [
            { type: 'turn/start', data: { turn: 1 } },
            { type: 'tool/call', data: { name: 'read', callId: 'read-sel-1' } },
            readResult('read-sel-1'),
          ],
        },
      },
      callId: 'call-022-sel',
    },
  )
  assert.deepEqual(selectedBeforeStep, {
    provider: 'test-provider',
    model: 'test-model',
    reasoningEffort: 'low',
  })

  // Also verify 'provider' leaves effort unset
  const defaultHarness = await createHostHarness({ reasoningEffort: 'provider' })
  t.after(() => defaultHarness.dispose())
  let providerAgentOpts = null
  defaultHarness.setStartActivation(async (spec) => {
    providerAgentOpts = spec.request.agentOptions
    const fixedSelection = {
      provider: spec.request.agentOptions.provider,
      model: spec.request.agentOptions.model,
      reasoningEffort: spec.request.agentOptions.reasoningEffort,
    }
    const childAgent = {
      id: spec.childId,
      model: { current: () => ({ ...fixedSelection }), select: () => {} },
      ctx: { get: () => undefined },
      session: { snapshotEvents: () => [] },
    }
    defaultHarness.emitAgentCreated(childAgent)
    const proposed = await defaultHarness.runAgentRequest(childAgent, { ...fixedSelection })
    assert.equal(proposed.reasoningEffort, undefined)
    return {
      childId: spec.childId,
      localAgent: childAgent,
      messageId: 'msg-022-def',
      result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '## [mid] Default effort\nframing: ok.\npitfalls: none.\nverification_target: check.' }] }),
      async dispose() {},
    }
  })
  await defaultHarness.tool.execute(
    { question: 'Provider default?', context: 'Testing provider default effort.' },
    { agent: createParentAgent('parent-022-def'), callId: 'call-022-2' },
  )
  assert.equal('reasoningEffort' in providerAgentOpts, false)

  // Legacy host (no agent.model.select): mid-flight change from 'provider' -> 'high' must NOT pollute in-flight call
  let legacyRequestCfg = null
  defaultHarness.setStartActivation(async (spec) => {
    const legacyChild = { id: spec.childId, ctx: { get: () => undefined }, session: { snapshotEvents: () => [] } }
    defaultHarness.emitAgentCreated(legacyChild)
    defaultHarness.cfg.reasoningEffort = 'high'
    defaultHarness.emitVolatileUpdate()
    legacyRequestCfg = await defaultHarness.runAgentRequest(legacyChild, { model: 'test-model' })
    return {
      childId: spec.childId,
      messageId: 'msg-legacy-freeze',
      result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '## [mid] Frozen default\nframing: ok.\npitfalls: drift.\nverification_target: check.' }] }),
      async dispose() {},
    }
  })
  await defaultHarness.tool.execute(
    { question: 'Legacy mid-flight mutation?', context: 'Independent step ran before follow-up.' },
    {
      agent: {
        id: 'parent-legacy-freeze',
        session: {
          snapshotEvents: () => [
            { type: 'turn/start', data: { turn: 1 } },
            { type: 'tool/call', data: { name: 'read', callId: 'read-lf-1' } },
            readResult('read-lf-1'),
          ],
        },
      },
      callId: 'call-legacy-freeze',
    },
  )
  assert.equal('reasoningEffort' in legacyRequestCfg, false)
})

test('ask_advisor registers with deferLoading: true so routine turns avoid schema overhead', async () => {
  const harness = await createHostHarness()
  try {
    assert.equal(harness.tool?.name, 'ask_advisor')
    assert.equal(harness.tool?.deferLoading, true)
  } finally {
    await harness.dispose()
  }
})

const query = { question: 'Which trade-offs matter?', context: 'Two adapters are installed.' }
const sampleAdvice = 'Missing live version data.\n## [mid] Inspect both\nframing: Compare adapters.\nverification_target: Read their manifests.'
function finishedRun(text = sampleAdvice) {
  return { result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text }] }) }
}

test('only real settled exploration admits a consultation; form errors never reserve a slot', async t => {
  const h = await createHostHarness({ explorationScope: 'turn', maxCallsPerTurn: 1 })
  t.after(() => h.dispose())
  const agent = createParentAgent('scope-host')
  const events = [...agent.session.snapshotEvents(), { type: 'turn/start', data: { turn: 2 } }]
  agent.session.snapshotEvents = () => events
  const invoke = args => h.tool.execute({ ...query, ...args }, { agent, callId: 'form' })
  let started = 0
  h.setStartActivation(() => { started++; return finishedRun() })
  await assert.rejects(invoke({ question: '  \t' }), /\[ciel:gate:empty_question\]/)
  await assert.rejects(invoke({ context: '' }), /\[ciel:gate:empty_context\]/)
  const sensitive = 'Bearer ' + 'A'.repeat(32)
  for (const field of ['constraints', 'newFacts']) {
    await assert.rejects(invoke({ [field]: [sensitive] }), /\[ciel:gate:sensitive_input\]/)
    await assert.rejects(invoke({ [field]: [...Array(6).fill('safe'), sensitive] }), /\[ciel:gate:sensitive_input\]/)
  }
  await assert.rejects(invoke({}), /\[ciel:gate:explore_first\].*in this turn/)
  assert.equal(started, 0)
  h.cfg.explorationScope = 'session'
  assert.equal((await invoke({})).recordStatus, 'saved')
  await assert.rejects(invoke({}), /\[ciel:gate:budget_exhausted\]/)
  assert.equal(started, 1)
})

test('optional fields form separate prompt sections; both focus and verified follow-ups narrow the request', async t => {
  const h = await createHostHarness()
  t.after(() => h.dispose())
  const { properties, required } = h.tool.parameters
  assert.deepEqual(required, ['question', 'context'])
  assert.deepEqual(properties.focus.enum, ['alternatives', 'pitfalls', 'prior-art', 'evaluation'])
  for (const field of ['constraints', 'newFacts']) {
    assert.equal(properties[field].type, 'array')
    assert.equal(properties[field].items.type, 'string')
  }
  const prompts = []
  h.setStartActivation(spec => { prompts.push(spec.prompt[0].text); return finishedRun() })
  const agent = createParentAgent('follow-up')
  const events = agent.session.snapshotEvents()
  agent.session.snapshotEvents = () => events
  await h.tool.execute({ ...query, focus: 'pitfalls', constraints: [' ', ' No packages '], newFacts: ['Tests pass'] }, { agent, callId: 'a' })
  assert.match(prompts[0], /Hard constraints.*\n- k1: No packages\n\nNew facts.*\n- f1: Tests pass/)
  assert.match(prompts[0], /Focus: .*pitfalls/)
  assert.match(prompts[0], /2–4/)
  events.push({ type: 'tool/call', data: { name: 'ask_advisor', callId: 'a' } },
    { type: 'tool/call', data: { name: 'grep', callId: 'parallel' } }, readResult('a'), readResult('parallel'))
  await assert.rejects(h.tool.execute(query, { agent, callId: 'b' }), /\[ciel:gate:followup_gap\]/)
  events.push({ type: 'tool/call', data: { name: 'read', callId: 'checked' } }, readResult('checked'))
  await h.tool.execute(query, { agent, callId: 'c' })
  assert.match(prompts[1], /2–4/)
  assert.doesNotMatch(prompts[1], /Focus:/)
})

test('redaction precedes parsing, output metadata and persistent history; a failed write falls back inline', async t => {
  const h = await createHostHarness()
  t.after(() => h.dispose())
  const secret = 'ghp_' + 'a'.repeat(32)
  h.setStartActivation(() => finishedRun(sampleAdvice.replace('Inspect both', secret)))
  const agent = createParentAgent('redact-answer')
  const result = await h.tool.execute(query, { agent, callId: 'ok' })
  const meta = h.tool.output.presentationMeta(query, result)
  const record = await advisorRepository.readRecord('advice', agent.id, 'tool:ok')
  for (const value of [result, meta, record]) {
    assert.equal(value.recordStatus, 'redacted')
    assert.equal(value.preamble, 'Missing live version data.')
    assert.equal(value.items[0].title, '[REDACTED]')
    assert.ok(!JSON.stringify(value).includes(secret))
  }
  assert.deepEqual(h.tool.output.schema.properties.recordStatus.enum, ['saved', 'redacted', 'not-saved'])
  assert.equal(h.tool.output.schema.properties.preamble.type, 'string')
  const failed = await h.tool.execute(query, { agent, callId: 'x'.repeat(513) })
  assert.equal(failed.recordStatus, 'not-saved')
  assert.equal(h.tool.output.presentationMeta(query, failed).recordStatus, 'not-saved')
  assert.equal(failed.text, result.text)
})

const message = (text, kind = 'user') => ({ type: 'user/message', data: { source: { kind }, content: [{ type: 'text', text }] } })
const nextTick = () => new Promise(resolve => setImmediate(resolve))
function installPlanningContext(h, agent) {
  let reminder
  agent.ctx = { get: name => name === 'systemPrompt' ? { context(def) { reminder = def.text } } : undefined }
  h.emitAgentCreated(agent)
  return reminder
}
function planningResponse(request, mechanical) {
  const binary = yes => ({ type: 'noul', noul: yes ? 0.95 : 0.05, confidence: 0.95 })
  return Response.json({ answers: {
    openSpace: binary(!mechanical), mechanical: binary(mechanical), environmentDetermined: binary(false),
    irreversibility: { type: 'score', score: mechanical ? 0 : 3, confidence: 0.95,
      legend: request.questions.irreversibility.criteria,
      probabilities: mechanical ? { 0: 1, 1: 0, 2: 0, 3: 0 } : { 0: 0, 1: 0, 2: 0, 3: 1 } },
  } })
}

test('planning profile is non-blocking, reads only the latest real task and is cached once per agent and turn', async t => {
  const h = await createHostHarness({ decisionApiKey: 'fixture', reasoningEffort: 'provider', maxCallsPerTurn: 4 })
  t.after(() => h.dispose())
  const pending = []
  t.mock.method(globalThis, 'fetch', (_, init) => new Promise(resolve => {
    const request = JSON.parse(init.body)
    pending.push({ request, signal: init.signal, finish: mechanical => resolve(planningResponse(request, mechanical)) })
  }))
  const agent = createParentAgent('profile-host')
  const events = agent.session.snapshotEvents()
  agent.session.snapshotEvents = () => events
  const reminder = installPlanningContext(h, agent)
  events.push({ type: 'tool/call', data: { name: 'todo_write', callId: 'plan' } })
  assert.match(reminder(), /plan-reminder/)
  await h.runAgentRequest(agent)
  await nextTick()
  assert.equal(pending.length, 0, 'reminder classification is opt-in')
  h.cfg.decisionReminderEnabled = true
  h.emitVolatileUpdate()
  reminder() // Assembly may precede publication of the user event.
  const task = 'Choose a storage boundary for the new public API.'
  events.push(message('Superseded task content.'), message(task + '<system-reminder>private</system-reminder>'),
    message('Internal runtime context.', 'runtime-context'), message('System prompt content.', 'system-prompt'),
    message('Injected by a plugin.', 'plugin'), message('<system-reminder>private</system-reminder>'))
  reminder()
  const base = { model: 'caller' }
  const request = h.runAgentRequest(agent, base)
  assert.equal(await Promise.race([request, nextTick()]), base, 'caller must not wait for the pending decision')
  await nextTick()
  assert.equal(pending.length, 1)
  assert.deepEqual(pending[0].request.input.map(part => JSON.parse(part.text).text), [task])
  const efforts = []
  h.setStartActivation(async spec => {
    efforts.push(spec.agentOptions.reasoningEffort)
    const child = { id: spec.childId, ctx: { get: () => undefined }, session: agent.session }
    h.emitAgentCreated(child)
    await h.runAgentRequest(child)
    return finishedRun()
  })
  const consult = () => h.tool.execute(query, { agent, callId: 'profile-' + efforts.length })
  await consult()
  pending[0].finish(false)
  await nextTick()
  await consult() // Ready, but the independent effort switch is still off.
  h.cfg.decisionEffortRoutingEnabled = true
  await consult()
  h.cfg.reasoningEffort = 'low'
  await consult()
  assert.deepEqual(efforts, [undefined, undefined, 'high', 'low'])
  assert.equal(pending.length, 1, 'advisor children must not launch profiles')
  h.cfg.reasoningEffort = 'provider'
  events.push({ type: 'turn/start', data: { turn: 2 } }, message('Rename every usage of the old method.'),
    { type: 'tool/call', data: { name: 'todo_write', callId: 'plan2' } })
  assert.match(reminder(), /plan-reminder/)
  await nextTick()
  assert.equal(pending.length, 2)
  pending[1].finish(true)
  await nextTick()
  assert.equal(reminder(), '')
  await consult()
  assert.equal(efforts.at(-1), undefined, 'previous turn effort is not inherited')
  h.cfg.decisionReminderEnabled = false
  h.emitVolatileUpdate()
  assert.match(reminder(), /plan-reminder/)
})

test('a new turn and disabling the independent toggle cancel pending profiles without blocking the caller', async t => {
  const h = await createHostHarness({ decisionApiKey: 'fixture', decisionReminderEnabled: true })
  t.after(() => h.dispose())
  const requests = []
  t.mock.method(globalThis, 'fetch', (_, init) => { requests.push(init); return new Promise(() => {}) })
  const agent = createParentAgent('profile-cancel')
  const events = [...agent.session.snapshotEvents(), message('Design a new API for this module.')]
  agent.session.snapshotEvents = () => events
  await h.runAgentRequest(agent)
  await nextTick()
  assert.equal(requests.length, 1)
  events.push({ type: 'turn/start', data: { turn: 2 } }, message('Compare database migration options.'))
  await h.runAgentRequest(agent)
  await nextTick()
  assert.equal(requests.length, 2)
  assert.equal(requests[0].signal.aborted, true)
  h.cfg.decisionReminderEnabled = false
  h.emitVolatileUpdate()
  assert.equal(requests[1].signal.aborted, true)
  h.cfg.decisionReminderEnabled = true
  const other = { id: 'other', session: agent.session }
  await h.runAgentRequest(other)
  await nextTick()
  assert.equal(requests.length, 3, 'same turn key on another agent needs a separate lookup')
  h.ctx.emit('agent/disposed', { agent: other })
  assert.equal(requests[2].signal.aborted, true)
})

test('quick Decision receives only screened sections, constraints and facts; live RPCs expose status and history', async t => {
  const h = await createHostHarness({ advisorDecisionEnabled: true, decisionCheckDepth: 'quick', decisionApiKey: 'fixture' })
  t.after(() => h.dispose())
  const secret = 'ghp_' + 'z'.repeat(32)
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    requests.push(JSON.parse(init.body))
    return Response.json({ answers: {
      a1__contextConflict: { type: 'noul', noul: 0.1, confidence: 0.8 },
      a1__relation: { type: 'choice', choice: 'insufficient', confidence: 0.9,
        probabilities: { supports: 0.1, contradicts: 0.1, insufficient: 0.8 } },
      a1__k1: { type: 'noul', noul: 0.98, confidence: 0.9 },
    } })
  })
  const service = h.ctx.get('cielAdvisor')
  const readiness = await service.decisionCredentialStatus({})
  assert.equal(readiness.status.source, 'settings')
  assert.equal(requests.length, 0)
  const agent = createParentAgent('quick-history')
  h.setStartActivation(() => finishedRun(sampleAdvice + ' ' + secret))
  const out = await h.tool.execute({ ...query, constraints: ['No dependencies'], newFacts: ['Node 24'] }, { agent, callId: 'quick' })
  assert.equal(requests.length, 1)
  assert.deepEqual(Object.keys(requests[0].questions).sort(), ['a1__contextConflict', 'a1__k1', 'a1__relation'])
  const blocks = requests[0].input.map(part => JSON.parse(part.text))
  assert.deepEqual(blocks.map(part => part.block), ['QUESTION', 'CONTEXT', 'CONSTRAINT k1', 'NEW_FACT f1', 'ADVICE a1'])
  assert.equal(blocks[2].text, 'No dependencies')
  assert.equal(blocks[3].text, 'Node 24')
  assert.match(blocks[4].text, /\[REDACTED\]/)
  assert.ok(!JSON.stringify(requests).includes(secret))
  assert.equal(out.decision.depth, 'quick')
  assert.equal(out.decision.status, 'completed')
  const history = await service.listSessionAdvice({ sessionId: agent.id, limit: 1 })
  assert.equal(history.items.length, 1)
  assert.equal(history.items[0].callId, 'tool:quick')
  assert.equal(history.items[0].hasPreamble, true)
  assert.equal(history.items[0].conflictCount, 1)
  assert.equal(history.items[0].decisionStatus, 'completed')
  const saved = await service.readAdvice({ sessionId: agent.id, callId: history.items[0].callId })
  assert.equal(saved.advice.recordStatus, 'redacted')
  assert.deepEqual(saved.advice.decision, out.decision)
  assert.equal(requests.length, 1)
})
