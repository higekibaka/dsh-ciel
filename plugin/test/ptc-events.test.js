import test from 'node:test'
import assert from 'node:assert/strict'
import { toolEventView, gateFacts, reminderTextFor, createConsultationGate } from '../index.js'
import { sessionActivityEvents, sessionEvents } from '../advisor-content.js'
import { currentTurn, consultationFacts } from '../advisor-state.js'
const NL = String.fromCharCode(10)
const answer = ['## [high] 检查边界','framing: 多看一种情况','pitfalls: 别漏空值','verification_target: 验证空值'].join(NL)
const start = (seq, id, name, args = {}) => ({ seq, type: 'tool/ptc-dispatch-start', data: { parentCallId: 'outer', subCallId: id, name, arguments: args } })
const end = (seq, id, name, text, isError = false) => ({ seq, type: 'tool/ptc-dispatch', data: { parentCallId: 'outer', subCallId: id, name, arguments: {}, isError, content: [{ type: 'text', text }] } })
const turn = { seq: 0, type: 'turn/start', data: { turn: 1 } }
const wrapper = { seq: 1, type: 'tool/call', data: { callId: 'outer', name: 'run_code' } }
const call = (callId, name = 'read') => ({ type: 'tool/call', data: { callId, name } })
const result = (toolCallId, isError = false, text = 'ok') => ({ type: 'tool/result', data: {
  message: { role: 'tool', toolCallId, content: [{ type: 'text', text }], isError },
} })
const legacy = (...parts) => ({ type: 'tool/result', data: { message: { content: parts } } })
const part = (toolCallId, isError) => ({ type: 'tool-result', toolCallId, content: [], isError })
const facts = (...events) => gateFacts({ session: { events } })

test('PTC wrapper alone is not exploration; an actual dispatched read is', () => {
  const events = [turn, wrapper]
  const parent = { session: { snapshotEvents: () => events } }
  assert.equal(gateFacts(parent).explorationDone, false)
  events.push(start(2, 'read-1', 'read', { file_path: 'file.txt' }), end(3, 'read-1', 'read', 'contents'))
  assert.equal(gateFacts(parent).explorationDone, true)
})
test('PTC consultations count exact sub-call results and enforce independent work', () => {
  const events = [turn, wrapper, start(2, 'r1', 'read'), end(3, 'r1', 'read', 'x'), start(4, 'a1', 'ask_advisor'), end(5, 'a1', 'ask_advisor', answer)]
  const parent = { session: { snapshotEvents: () => events } }
  assert.equal(gateFacts(parent).settledThisTurn, 1)
  assert.equal(gateFacts(parent).workSinceLast, false)
  events.push({ seq: 6, type: 'tool/call', data: { name: 'run_code', callId: 'outer-2' } })
  assert.equal(gateFacts(parent).workSinceLast, false)
  events.push(start(7, 'r2', 'grep'))
  assert.equal(gateFacts(parent).workSinceLast, false)
  events.push(end(8, 'r2', 'grep', 'found'))
  assert.equal(gateFacts(parent).workSinceLast, true)
})
test('event adaptation is read-only and idempotent with native events', () => {
  const events = [turn, wrapper, start(2, 'r1', 'read'), end(3, 'r1', 'read', 'x')]
  const before = JSON.stringify(events)
  const view = toolEventView(events)
  assert.equal(JSON.stringify(events), before)
  assert.deepEqual(toolEventView(view), view)
  assert.equal(view[2].data.callId, 'r1')
  assert.equal(view[3].data.message.content[0].toolCallId, 'r1')
})
test('sensitive-input rejections do not spend consultation quota', () => {
  const events = [turn, start(1, 'a1', 'ask_advisor'), end(2, 'a1', 'ask_advisor', 'Error: 咨询输入含疑似凭据，未发送给顾问', true)]
  assert.equal(gateFacts({ session: { snapshotEvents: () => events } }).settledThisTurn, 0)
})

test('reservation prevents parallel and pre-publication quota bypass, resets only on a new turn',()=>{
 const gate=createConsultationGate(),parent={}
 const facts={turnKey:1,settledThisTurn:0}
 const release=gate.reserve(parent,facts,1)
 assert.throws(()=>gate.reserve(parent,facts,1),/in flight/)
 release();release()
 assert.throws(()=>gate.reserve(parent,facts,1),/exhausted/)
 gate.reserve(parent,{turnKey:2,settledThisTurn:0},1)()
 assert.throws(()=>gate.reserve({},undefined,1),/telemetry unavailable/)
})
test('planning reminders use durable source identity and never consume a consultation',()=>{
 const events=[turn,{seq:1,type:'tool/call',data:{name:'todo_write',callId:'plan'}}]
 const parent={session:{snapshotEvents:()=>events}},current=()=>({enabled:true,planReminderEnabled:true})
 const reminder=reminderTextFor(parent,current)
 assert.match(reminder,/advisor:plan-reminder/)
 events.push({type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:reminder}]}})
 assert.equal(reminderTextFor(parent,current),reminder,'user quoting marker does not consume reminder')
 events.push({type:'user/message',data:{source:{kind:'runtime-context',sections:[{name:'advisor:plan-reminder'}]},content:[{type:'text',text:reminder}]}})
 assert.equal(reminderTextFor(parent,current),'')
 assert.equal(gateFacts(parent).settledThisTurn,0)
 assert.equal(reminderTextFor(parent,()=>({enabled:false,planReminderEnabled:true})),'')
})
test('failed provider execution spends quota while preflight rejections do not',()=>{
 const events=[turn,start(1,'a1','ask_advisor'),end(2,'a1','ask_advisor','provider failed',true)]
 assert.equal(gateFacts({session:{snapshotEvents:()=>events}}).settledThisTurn,1)
 assert.equal(gateFacts({session:{snapshotEvents:()=>{throw new Error('unavailable')}}}),undefined)
})

test('only matching successful calls qualify; both log formats obey ordering and turn boundaries', () => {
  for (const name of ['todo_write', 'exit_plan_mode', 'ask_advisor']) {
    assert.equal(facts(turn, call('p', name), result('p')).explorationDoneSession, false)
  }
  for (const events of [
    [call('r')], [result('r'), call('r')], [call('r'), result('other')],
    [call('r'), result('r', true)], [call('r'), legacy(part('r', true))],
    [call('r'), result('r', true), result('r')], [call('r', null), result('r')],
    [call('r'), turn, result('r')], [result('r'), turn, call('r')],
  ]) assert.equal(facts(...events).explorationDoneSession, false, JSON.stringify(events))
  const second = { type: 'turn/start', seq: 44, data: { turn: 2 } }
  const events = [turn, call('r'), legacy(part('r')), second, call('r')]
  assert.equal(facts(...events).explorationDoneSession, true)
  assert.equal(facts(...events).explorationDoneTurn, false)
  assert.equal(facts(...events, result('r')).explorationDoneTurn, true)
  assert.deepEqual(currentTurn(events), { turnStart: 3, turnKey: 44 })
  assert.deepEqual(currentTurn([turn]), { turnStart: 0, turnKey: 0 })
  assert.deepEqual(currentTurn([]), { turnStart: -1, turnKey: 'no-turn' })
  assert.equal(currentTurn(null), undefined)
  assert.equal(consultationFacts(undefined), undefined)
})

test('verification must start after the latest actual consultation result, not after its call', () => {
  const events = [turn, call('a', 'ask_advisor'), start(1, 'r', 'read'), result('a'), end(2, 'r', 'read', 'x')]
  assert.equal(facts(...events).explorationDoneTurn, true)
  assert.equal(facts(...events).workSinceLast, false)
  events.push(call('b', 'ask_advisor'), result('b', true, 'Error: [ciel:gate:empty_question] retry'))
  assert.equal(facts(...events).settledThisTurn, 1)
  assert.equal(facts(...events).workSinceLast, false)
  events.push(call('x'), result('x', true), call('y', 'todo_write'), result('y'))
  assert.equal(facts(...events).workSinceLast, false)
  events.push(call('z'), legacy(part('z')))
  assert.equal(facts(...events).workSinceLast, true)
  events.push(call('c', 'ask_advisor'), result('c', true, 'provider failed'))
  assert.equal(facts(...events).workSinceLast, false)
  assert.equal(facts(...events).settledThisTurn, 2)
})

test('opaque run_code must succeed and have no visible sub-call of its own', () => {
  assert.equal(facts(turn, wrapper, result('outer', true)).explorationDone, false)
  assert.equal(facts(turn, wrapper, result('outer')).explorationDone, true)
  for (const name of ['todo_write', 'exit_plan_mode', 'ask_advisor', 'read']) {
    const events = [turn, wrapper, start(2, 's', name), end(3, 's', name, 'x', name === 'read'), result('outer')]
    assert.equal(facts(...events).explorationDone, false)
    assert.equal(facts(...events, call('opaque', 'run_code'), result('opaque')).explorationDone, true)
  }
  const anonymous = start(2, 's', 'todo_write')
  delete anonymous.data.parentCallId
  const prior = [turn, wrapper, anonymous, result('outer')]
  assert.equal(facts(...prior).explorationDone, false)
  assert.equal(facts(...prior, call('next', 'run_code'), result('next')).explorationDone, true)
})

test('PTC results require the right parent, tool and live start; light view skips Markdown', () => {
  const header = '[Ciel · 顾问建议背景体检：completed]\n\n知识缺口\n'
  const complete = end(4, 'a', 'ask_advisor', header + answer)
  const wrong = end(3, 'a', 'ask_advisor', 'x')
  wrong.data.parentCallId = 'other'
  const events = [turn, wrapper, start(2, 'a', 'ask_advisor'), wrong, end(3, 'a', 'read', 'x')]
  assert.equal(facts(...events).pendingThisTurn, 1)
  events.push(complete, complete)
  const full = sessionEvents({ events })
  assert.equal(full[5].data.meta.preamble, '知识缺口')
  assert.equal(full[5].data.meta.items[0].title, '检查边界')
  assert.equal(full[6].type, 'tool/ptc-dispatch')
  const light = sessionActivityEvents({ events })
  assert.equal(light[5].data.meta, undefined)
  assert.deepEqual(consultationFacts(light), consultationFacts(full))
  assert.equal(facts(...events).settledThisTurn, 1)
  assert.equal(toolEventView([...events.slice(0, 3), turn, complete]).at(-1).type, 'tool/ptc-dispatch')
})

test('reminder respects scope, successful exploration, same-turn profile and pending consultations', () => {
  const events = [call('r'), result('r'), turn, start(1, 'p', 'todo_write')]
  const agent = { session: { events } }
  const cfg = { planReminderEnabled: true, requireExploration: true, explorationScope: 'turn' }
  const reminder = lookup => reminderTextFor(agent, () => cfg, lookup)
  assert.match(reminder(), /first complete/)
  cfg.explorationScope = 'session'
  assert.match(reminder(), /call ask_advisor now/)
  cfg.explorationScope = 'turn'
  events.push(call('new'), result('new'))
  const suppress = () => ({ status: 'completed', suppressReminder: true })
  assert.match(reminder(suppress), /call ask_advisor now/)
  cfg.decisionReminderEnabled = true
  let seen
  assert.equal(reminder((who, key) => { seen = [who, key]; return suppress() }), '')
  assert.deepEqual(seen, [agent, 0])
  assert.match(reminder(() => ({ status: 'error', suppressReminder: true })), /plan-reminder/)
  assert.match(reminder(() => { throw new Error('lookup unavailable') }), /plan-reminder/)
  events.push(call('a', 'ask_advisor'))
  assert.equal(reminder(), '')
})
