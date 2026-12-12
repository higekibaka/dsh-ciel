// Advisor Remote lifecycle retained after removal of review transport.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {loadClientFactory,flush} from './advisor-ui.harness.js'
import {Context,getTraceable,symbols} from '@deepseek-ai/cordis'
import {
  ADVISOR_METHODS, ADVISOR_REMOTE, ADVISOR_DECISION_SCHEMA, ADVICE_SIGNALS,
  isAdvisorDecision, parseAdvisorRequest, parseAdvisorResult,
} from '../advisor-protocol.js'
function fixture(remote,api) {
 const cleanups=[]
 const plugin=loadClientFactory().factory({createElement:()=>null,useState:()=>[],useEffect(){}})
 plugin.apply({settingsScope:{bind:()=>({getSnapshot:()=>({status:'ready',value:{},user:{},writable:true}),subscribe:()=>()=>{}})},
   get:key=>key==='remote'?remote():key==='remote.cielAdvisor'?api:undefined,on:()=>()=>{},slots:{inject:()=>()=>{},register:()=>()=>{}},
   effect(fn){const off=fn();if(typeof off==='function')cleanups.push(off)}})
 const call=plugin.__test.runtime.advisorCall
 return {call,async dispose(){await Promise.all(cleanups.map(fn=>fn()))}}
}
test('Cordis facade churn does not remount while advisor reads are active',async t=>{
 const ctx=new Context();let mounts=0,disposals=0,release
 const remote={[symbols.tracker]:{property:'ctx'},ctx:null,async $mount(){mounts++;return()=>{disposals++}}}
 const rt=fixture(()=>getTraceable(ctx,remote),{callModelUsage:()=>new Promise(resolve=>{release=()=>resolve({modelUsage:null})})});t.after(()=>rt.dispose())
 await flush();const pending=rt.call('callModelUsage',{sessionId:'s',kind:'tool',id:'c'});await flush()
 assert.equal(mounts,1);assert.equal(disposals,0);release();assert.deepEqual(await pending,{modelUsage:null})
 await rt.dispose();assert.equal(disposals,1)
})
test('malformed or removed requests never dispatch and malformed results fail explicitly',async t=>{
 let calls=0
 const rt=fixture(()=>({$mount:async()=>()=>{}}),{callModelUsage:async()=>{calls++;return{modelUsage:'wrong'}}});t.after(()=>rt.dispose())
 assert.equal((await rt.call('start',{})).ok,false)
 assert.equal((await rt.call('readAdvice',{sessionId:'s',callId:[]})).ok,false)
 assert.equal(calls,0)
 assert.equal((await rt.call('callModelUsage',{sessionId:'s',kind:'tool',id:'c'})).ok,false)
 assert.equal(calls,1)
})
test('disposal during Remote mount releases its late registration without dispatch',async()=>{
 let release,mounts=0,calls=0
 const mounted=new Promise(resolve=>{release=resolve})
 const rt=fixture(()=>({$mount:()=>mounted}),{callModelUsage:async()=>{calls++;return{modelUsage:null}}})
 const pending=rt.call('callModelUsage',{sessionId:'s',kind:'tool',id:'c'})
 const stopping=rt.dispose();release(()=>{mounts++});await stopping
 assert.equal((await pending).ok,false);assert.equal(calls,0);assert.equal(mounts,1)
})

const invalidRequest = { code: 'CIEL_PROTOCOL_REQUEST_INVALID' }
const invalidResponse = { code: 'CIEL_PROTOCOL_RESPONSE_INVALID' }
const summary = { callId: 'tool:c', kind: 'tool', createdAt: 0, itemCount: 1, titles: [''], hasPreamble: false, conflictCount: 0 }
const ready = { officialEndpoint: true, endpointValid: true, modelValid: true, keyFormatValid: true, configured: true, source: 'settings' }

test('the four direct Remote descriptors enforce closed request shapes including optional list limit', () => {
  assert.deepEqual(ADVISOR_METHODS, ['readAdvice', 'callModelUsage', 'decisionCredentialStatus', 'listSessionAdvice'])
  assert.ok(Object.isFrozen(ADVISOR_METHODS))
  assert.deepEqual(ADVISOR_REMOTE.descriptors.map(d => d.method), ADVISOR_METHODS)
  const valid = [{ sessionId: 's', callId: 'tool:c' }, { sessionId: 's', kind: 'tool', id: 'c' }, {}, { sessionId: 's' }]
  ADVISOR_REMOTE.descriptors.forEach((descriptor, index) => {
    const codec = descriptor.parameters[0].codec.create()
    assert.equal(codec.parse(valid[index]), valid[index])
    for (const bad of [null, [], { ...valid[index], extra: true }]) assert.throws(() => codec.parse(bad), invalidRequest)
  })
  for (const limit of [1, 50]) parseAdvisorRequest('listSessionAdvice', { sessionId: 's', limit })
  for (const limit of [0, -1, 51, 1.2, '1', null, Infinity, NaN]) {
    assert.throws(() => parseAdvisorRequest('listSessionAdvice', { sessionId: 's', limit }), invalidRequest)
  }
  for (const sessionId of [undefined, '../x', '', 's'.repeat(129)]) {
    assert.throws(() => parseAdvisorRequest('listSessionAdvice', { sessionId }), invalidRequest)
  }
  assert.throws(() => parseAdvisorRequest('decisionCredentialStatus', { sessionId: 's' }), invalidRequest)
})

test('credential and history codecs enforce minimal metadata, bounds and enumerations', () => {
  const status = value => parseAdvisorResult('decisionCredentialStatus', { ok: true, status: value })
  for (const source of ['settings', 'credentials', 'launchEnvironment', 'environment', 'custom-missing-key', 'none']) status({ ...ready, source })
  for (const key of Object.keys(ready)) assert.throws(() => status({ ...ready, [key]: 1 }), invalidResponse)
  assert.throws(() => status({ ...ready, apiKey: 1 }), invalidResponse)
  assert.throws(() => parseAdvisorResult('decisionCredentialStatus', { status: ready }), invalidResponse)
  const list = items => parseAdvisorResult('listSessionAdvice', { ok: true, items })
  list(Array(50).fill({ ...summary, kind: 'command', decisionStatus: 'cancelled', titles: Array(6).fill('x'.repeat(160)),
    itemCount: 64, conflictCount: 64, modelUsage: { used: [] } }))
  assert.throws(() => list(Array(51).fill(summary)), invalidResponse)
  for (const patch of [{ text: 'prose' }, { callId: '' }, { kind: 'other' }, { createdAt: -1 }, { createdAt: 1.5 },
    { itemCount: 65 }, { titles: Array(7).fill('') }, { titles: ['x'.repeat(161)] }, { hasPreamble: 'yes' },
    { conflictCount: 65 }, { decisionStatus: 'pending' }, { modelUsage: { used: [null] } }]) {
    assert.throws(() => list([{ ...summary, ...patch }]), invalidResponse)
  }
})

const v1 = {
  mode: 'shadow', scope: 'provided-context', requestedModel: 'gemini-decision-1', status: 'completed',
  requestCount: 1, elapsedMs: 100, omittedChecks: 0, checks: [{ id: 'a1', status: 'completed', relation: 'supports',
    confidence: 0.9, probabilities: { supports: 0.8, contradicts: 0.1, insufficient: 0.1 } }],
}
const v2 = { ...v1, v: 2, depth: 'standard', policyVersion: 'ciel-decision-v2.0', status: 'partial',
  inputCoaching: { draftApproval: true, weakGrounding: false }, usage: { inputTokens: 5, outputTokens: 0 },
  checks: [{ ...v1.checks[0], signals: ['constraint-conflict'], conflictingConstraints: ['k1: 无新依赖'], metrics: {
    applicablePremise: { noul: 0.8, confidence: 0.9 },
    premiseSupport: { score: 2.5, maxScore: 3, confidence: 0.8, probabilities: { 2: 0.5, 3: 0.5 } },
  } }, { id: 'a2', status: 'partial', signals: ['inconclusive'] }, { id: 'a3', status: 'skipped', reason: 'sensitive-input' }],
}

test('readAdvice keeps v1 decision/jev and accepts stored v2 metadata, not transient status', () => {
  const read = patch => parseAdvisorResult('readAdvice', { ok: true, advice: { sessionId: 's', callId: 'tool:c', text: 'ok', ...patch } })
  read({ decision: v1 })
  read({ jev: v1 })
  read({ decision: v2, preamble: 'x'.repeat(2000), recordStatus: 'redacted' })
  read({ recordStatus: 'saved' })
  for (const patch of [{ preamble: 'x'.repeat(2001) }, { preamble: null }, { recordStatus: 'not-saved' },
    { jev: { ...v1, checks: [{ id: 'a1', status: 'partial' }] } }, { decision: { ...v1, v: 1 } }]) {
    assert.throws(() => read(patch), invalidResponse)
  }
  assert.equal(isAdvisorDecision({ ...v1, checks: [{ ...v1.checks[0], probabilities: { supports: 0.805, contradicts: 0.1, insufficient: 0.1 } }] }), false)
})

test('v2 validates check ids without coercion, partial fields independently and nested metrics strictly', () => {
  const row = { id: 'a1', status: 'partial' }
  const withRow = patch => isAdvisorDecision({ ...v2, checks: [{ ...row, ...patch }] })
  for (const id of [['a1'], { toString: null }, 'a0', 'a7', 1]) assert.equal(withRow({ id }), false)
  for (const patch of [{ v: 3 }, { depth: 'unknown' }, { policyVersion: '' }, { policyVersion: 'x'.repeat(65) },
    { requestCount: 2 }, { usage: { inputTokens: -1, outputTokens: 0 } }, { inputCoaching: { draftApproval: true } },
    { checks: [row, row] }, { checks: Array(7).fill(row) }, { extra: true }]) {
    assert.equal(isAdvisorDecision({ ...v2, ...patch }), false)
  }
  const score = v2.checks[0].metrics.premiseSupport
  for (const patch of [{ status: 'skipped' }, { reason: 'unknown' }, { confidence: 2 }, { relation: 'unknown' },
    { signals: ['unknown'] }, { signals: Array(9).fill('inconclusive') }, { conflictingConstraints: [''] },
    { conflictingConstraints: ['x'.repeat(241)] }, { conflictingConstraints: Array(9).fill('k1') },
    { metrics: { contextConflict: { noul: 0, confidence: NaN } } }, { metrics: { extra: {} } },
    { metrics: { verificationQuality: { ...score, probabilities: { 4: 1 } } } },
    { metrics: { premiseSupport: { ...score, score: Infinity } } }, { probabilities: { supports: 1 } }]) {
    assert.equal(withRow(patch), false)
  }
  for (const patch of [{ relation: 'contradicts' }, { confidence: 0 }, { probabilities: v1.checks[0].probabilities },
    { signals: [...ADVICE_SIGNALS] }, { conflictingConstraints: ['x'.repeat(240)] }]) assert.equal(withRow(patch), true)
  const schema = ADVISOR_DECISION_SCHEMA.properties.checks.items.properties
  assert.deepEqual(schema.status.enum, ['completed', 'partial', 'skipped'])
  assert.deepEqual(schema.signals.items.enum, ADVICE_SIGNALS)
  assert.deepEqual(Object.keys(schema.metrics.properties.premiseSupport.properties.probabilities.properties), ['0', '1', '2', '3'])
  assert.equal(JSON.stringify(ADVISOR_DECISION_SCHEMA).includes('oneOf'), false)
})
