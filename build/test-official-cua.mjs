// No window access. Exercise the exact call/Agent binding and lifecycle under races.
import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import { createCuaCoordinator, classifyCua, officialPolicy, installCuaCoordinator } from '../lib/official-cua.js'
import { policyDecision } from '../lib/policy.js'
import { registerTools } from '../lib/tools.js'

const config = { automationMode: 'autonomous' }
const a = { id: 'a' }, b = { id: 'b' }
let registered = 'dsh-cua', exposed = 'cua_run_code', blocked = '', skill = '', start = 0, end = 0
let prepare = () => ({ ready: true, desktopOwned: true })
const audit = []
const cu = Object.assign(new EventEmitter(), {
  cooperation: { active: false, inputEpoch: 1 },
  async withInputContext (context, fn) { context.assertOwnership(); return fn() },
  async waitInputReady () {},
  async actuate (op) { assert.equal(op, 'cuaPrepare'); return prepare() },
})
const options = {
  cu, config, audit: e => audit.push(e),
  provider: () => registered, available: () => exposed,
  checkSkill: () => skill, approval: () => ({}),
  hooks: { onStart () { start++ }, onEnd () { end++ }, contextOf: () => ({}), assertOwnership () {}, askBlocked: () => blocked },
  ensureCycle: async () => ({}),
}
const c = createCuaCoordinator(options)
// Direct skill loads skip computer_use_activate. The receipt must still
// describe the current Agent's entry and must not open a desktop cycle.
{
  const defs = new Map()
  registerTools({
    ctx: { get: () => undefined }, cu, defineTool: d => d, register: d => defs.set(d.name, d),
    hooks: { backend: c.backend }, config: { actionFeedback: false },
    dataDir: { root: import.meta.dirname, shots: import.meta.dirname },
    ensureCycle: async () => assert.fail('skill receipt opened control'),
  })
  const ctrl = defs.get('computer_ctrl'), args = { action: 'acknowledge' }
  for (const entry of ['cua_run_code', 'cua', null]) {
    exposed = entry
    const receipt = await ctrl.execute(args, { agent: a })
    assert.equal(receipt.acknowledged, true)
    assert.deepEqual(receipt.backend, await ctrl.execute({ action: 'backend' }, { agent: a }))
    assert.equal(receipt.backend.entry, entry)
    assert.equal(receipt.backend.primary, entry ? 'dsh-cua' : 'unavailable')
    assert.match(JSON.stringify(ctrl.output.render(args, receipt)), entry ? new RegExp(entry) : /unavailable/)
  }
  exposed = 'cua_run_code'
}
const request = (method, params = {}, agent = a) => ({
  name: 'cua', agent, arguments: { method, params }, signal: new AbortController().signal,
})
const select = () => request('getApp', { selector: 'fixture' })
const app = { appHandle: 'opaque-fixture', name: 'App' }
const target = { appHandle: app.appHandle, windowId: '123' }
const click = () => request('click', { ...target })
const ok = (value = {}) => ({ value })
const allow = exec => { assert.equal(c.preflight(exec).kind, 'allow'); return exec }
const deny = exec => assert.equal(c.preflight(exec).kind, 'deny')
const policy = (method, params = {}, mode = 'autonomous', env = {}) =>
  officialPolicy(classifyCua({ method, params }), { automationMode: mode }, env).kind
const never = () => assert.fail('provider must not run')
const reread = () => c.dispatch(allow(request('getState', target)), async () => ok())
// A background request can activate a WinForms button before its Click handler.
// A fresh cast can also briefly leave the foreground HWND unavailable.
for (const [samples, expected, notify] of [
  [[456, 123], 'became-foreground', true],
  [[456, 456, 123], 'became-foreground', true],
  [[0, 123], 'foreground-observed', true],
  [[123, 123], 'already-foreground', true],
  [[123, 456], 'already-foreground', true],
  [[456, 456, 456], 'background-sampled', false],
  [[456, 0, 456], 'unknown', false],
]) {
  const notices = [], records = [], preparations = []
  let writes = 0
  const worker = Object.assign(new EventEmitter(), {
    cooperation: { active: false, inputEpoch: 0 }, workerGeneration: 'gen', ready: true,
    withInputContext: cu.withInputContext, waitInputReady: cu.waitInputReady,
    async actuate (op, args) { preparations.push(args); return cu.actuate(op, args) },
    async call (name, params, timeout, kill, validate) {
      validate()
      records.push([name, params.refocus, params.strictHwnd, kill])
      return { hwnd: samples.shift() }
    },
  })
  const count = samples.length
  const probe = createCuaCoordinator({ ...options, cu: worker, audit: () => {},
    hooks: { ...options.hooks, onStart () {}, onEnd () {}, focusNotice: (_, phase) => notices.push(phase) } })
  const use = async (exec, fn) => {
    assert.equal(probe.preflight(exec).kind, 'allow')
    return probe.dispatch(exec, fn)
  }
  await use(select(), async () => ok(app))
  const response = ok({ foregroundChanged: false })
  assert.equal(await use(request('invoke', target), async () => { writes++; return response }), response)
  assert.equal(writes, 1)
  assert.deepEqual(preparations, [
    { activation: true, selection: true, selectionNotice: true },
    { activation: false, selection: false, selectionNotice: false },
  ])
  assert.deepEqual(records, Array(count).fill(['focus', false, true, false]))
  assert.equal(probe.backend({ agent: a }).last.foreground, expected)
  assert.deepEqual(notices, notify ? [expected] : [])
  probe.dispose()
}
// A diagnostic pause permits observation by its owner only. A call prepared
// before a manual pause may not slip through once a person resumes.
const diagnostic = createCuaCoordinator({ ...options, diagnosticOwner: e => e.agent === a })
const pendingRead = request('listApps')
assert.equal(diagnostic.preflight(pendingRead).kind, 'allow')
cu.stopped = true
cu.stateSeq = 1
assert.equal(diagnostic.preflight(request('listApps')).kind, 'allow')
assert.equal(diagnostic.preflight(request('listApps', {}, b)).kind, 'deny')
cu.stopped = false
cu.stateSeq = 2
await assert.rejects(diagnostic.dispatch(pendingRead, never), { code: 'CUA_NOT_CHECKED' })
diagnostic.dispose()

assert.equal(c.backend({ agent: a }).primary, 'dsh-cua')
assert.equal(c.backend({ agent: a }).entry, 'cua_run_code')
assert.match(c.backend({ agent: a }).guide, /start with cua_run_code .*supplied cua object/)
assert.match(c.backend({ agent: a }).guide, /independent reads in one program.*Await each in order.*stop on the first error or ambiguity.*Keep writes separate/)
assert.equal(c.backend({ agent: a }, { withManual: true }).guide, undefined)
assert.match(c.backend({ agent: a }).guide, /Never switch on denial, interruption or uncertain delivery/)
exposed = 'cua'
assert.match(c.backend({ agent: a }).guide, /start with cua .*Initialize the cua bridge/)
assert.doesNotMatch(c.backend({ agent: a }).guide, /independent reads in one program/)
exposed = 'cua_run_code'
assert.equal(c.backend({ agent: a }).automaticReplay, false)
exposed = null
assert.equal(c.backend({ agent: a }).primary, 'unavailable')
assert.equal(c.backend({ agent: a }).entry, null)
assert.doesNotMatch(c.backend({ agent: a }).guide, /start with cua/)
registered = 'other'
deny(select())
registered = 'dsh-cua'
deny(request('futureMethod'))
deny(request('getApp', { selector: 'DeepSeek Harness.exe' }))
deny(click())
deny(request('listWindows', target))
assert.equal(policyDecision('computer_ctrl', { action: 'backend' }, 'read-only').kind, 'allow')
for (const op of ['getApp', 'launchApp', 'activate', 'show', 'mouseMove', 'click', 'drag', 'scroll',
  'typeText', 'paste', 'pressKey', 'sendKeyEvent', 'toggleMouse', 'setValue', 'selectText', 'invoke', 'performAction']) {
  assert.equal(policy(op, { key: 'a' }, 'read-only'), 'deny', op)
  assert.equal(policy(op, { key: 'a' }, 'standard'), 'ask', op)
}
for (const op of ['getCapabilities', 'listApps', 'findApps', 'listWindows', 'getState', 'listActions', 'getActionSchema', 'screenshot'])
  assert.equal(policy(op, {}, 'read-only'), 'allow', op)
assert.equal(policy('pressKey', { key: 'Delete' }), 'ask')
assert.equal(policy('pressKey', { key: 'a' }), 'allow')
assert.equal(policy('getApp', { selector: 'run.exe' }), 'ask')
assert.equal(policy('performAction', { action: 'Close' }), 'ask')
for (const method of ['typeText', 'paste', 'setValue']) {
  assert.equal(policy(method), 'ask')
  assert.equal(policy(method, {}, 'autonomous', { delegated: true, fullAccess: true, approvalPolicy: 'never' }), 'deny')
}
skill = 'missing'
deny(select())
skill = ''
blocked = 'stop'
deny(select())
blocked = ''
config.dryRun = true
deny(select())
config.dryRun = false
const open = allow(select())
await c.dispatch(open, async () => ok(app))
await assert.rejects(c.dispatch(open, never), { code: 'CUA_NOT_CHECKED' })
deny(request('click', target, b))
const changed = allow(click())
changed.arguments.params.x = 12
await assert.rejects(c.dispatch(changed, never), { code: 'CUA_NOT_CHECKED' })
const copied = allow(click())
await assert.rejects(c.dispatch({ ...copied }, never), { code: 'CUA_NOT_CHECKED' })
const swap = allow(click())
prepare = () => { swap.arguments.params.windowId = '2'; return { ready: true, desktopOwned: true } }
await assert.rejects(c.dispatch(swap, never), { code: 'CUA_CHANGED' })
prepare = () => ({ ready: true, desktopOwned: false })
await assert.rejects(c.dispatch(allow(click()), never), { code: 'CUA_NOT_READY' })
prepare = () => ({ ready: true, desktopOwned: true })
cu.stopped = true
await assert.rejects(c.dispatch(allow(click()), never), { code: 'CUA_BLOCKED' })
cu.stopped = false
const leave = c.enterLocal('computer_batch', { actions: [{ tool: 'computer_click' }] })
await assert.rejects(c.dispatch(allow(click()), never), { code: 'CUA_BUSY' })
leave(); leave()
await assert.rejects(c.dispatch(allow(click()), never), { code: 'CUA_REOBSERVE' })
await reread()
cu.cooperation.inputEpoch++
await assert.rejects(c.dispatch(allow(click()), never), { code: 'CUA_REOBSERVE' })
await reread()
let attempts = 0
cu.lastMarks = [1]
const dispatch = allow(click())
const signal = dispatch.signal
await assert.rejects(c.dispatch(dispatch, async () => {
  attempts++
  assert.deepEqual(cu.lastMarks, [])
  assert.throws(() => c.enterLocal('computer_click'), { code: 'CUA_BUSY' })
  assert.equal(c.enterLocal('computer_ctrl', { action: 'stop' }), undefined)
  await assert.rejects(c.dispatch(allow(click()), never), { code: 'CUA_BUSY' })
  cu.emit('panic')
  assert(dispatch.signal.aborted)
  return ok()
}), { code: 'CUA_INTERRUPTED', outcome: 'unconfirmed' })
assert.equal(dispatch.signal, signal)
assert.equal(c.backend({ agent: a }).last.outcome, 'unconfirmed')
await assert.rejects(c.dispatch(allow(click()), never), { code: 'CUA_REOBSERVE' })
assert.equal(attempts, 1)
await reread()
await assert.rejects(c.dispatch(allow(request('screenshot', target)), async () => {
  cu.cooperation.active = true
  cu.emit('handoff')
  return ok('private frame')
}), { code: 'CUA_INTERRUPTED' })
cu.cooperation.active = false
await reread()
const failed = request('typeText', { ...target, text: 'never-logged' })
assert.equal(c.preflight(failed).kind, 'ask')
await assert.rejects(c.dispatch(failed, async () => { throw Error('lost response') }), /lost response/)
assert(!JSON.stringify(audit).includes('never-logged'))
assert(!JSON.stringify(audit).includes('opaque-fixture'))
await reread()
for (const method of ['toggleMouse', 'sendKeyEvent']) {
  const key = (direction, agent) => request(method, { ...target, direction, key: 'A', mouseButton: 'left' }, agent)
  deny(key('up'))
  const down = key('down')
  assert.notEqual(c.preflight(down).kind, 'deny')
  await c.dispatch(down, async () => ok())
  assert.equal(c.backend({ agent: a }).input, 'official-held')
  deny(key('up', b))
  assert.throws(() => c.enterLocal('computer_click'), { code: 'CUA_BUSY' })
  blocked = 'manual stop'
  const stale = allow(key('up'))
  await c.dispatch(allow(key('up')), async () => ok())
  await assert.rejects(c.dispatch(stale, never), { code: 'CUA_RELEASE_STALE' })
  blocked = ''
}
await assert.rejects(c.dispatch(allow(select()), async () => ok({ ...app, name: 'DeepSeek Harness' })), /CUA_APP_UNAVAILABLE/)
assert.equal(c.backend({ agent: a }).last.outcome, 'unconfirmed')
deny(click())
assert.equal(start, end)
assert.deepEqual(cu.eventNames(), [])
c.forget(a)
assert.equal(c.backend({ agent: a }).completed, 0)
c.dispose()
deny(select())

// Official listeners must compose with host decisions in either direction.
const handlers = {}, ctx = {
  get: () => ({ providerName: 'dsh-cua' }), on (name, fn) { handlers[name] = fn },
  tools: { guard (fn) { handlers.guard = fn }, registered: name => name === 'cua_run_code' },
  effect (fn) { handlers.dispose = fn() },
}
let turn = 1
const bridge = installCuaCoordinator(ctx, { ...options,
  claimOf: e => ({ sessionKey: e.agent.id === 'b' ? 'elsewhere' : 'here', turn }),
})
assert.equal(bridge.backend({ agent: a }).entry, 'cua_run_code')
// Prefer the program entry only when registered for this Agent. The
// underlying native preflight, approval and guard tests below still apply.
{
  const single = ctx.tools.registered
  const seen = []
  ctx.tools.registered = (name, agent) => {
    seen.push(name)
    return agent === a ? ['cua', 'cua_run_code'].includes(name) : false
  }
  assert.equal(bridge.backend({ agent: a }).entry, 'cua_run_code')
  assert.deepEqual(seen, ['cua_run_code'])
  assert.equal(bridge.backend({ agent: {} }).entry, null)
  ctx.tools.registered = name => name === 'cua'
  assert.equal(bridge.backend({ agent: a }).entry, 'cua')
  ctx.tools.registered = single
}
const pre = handlers['tools/pre-execute'], run = handlers['tools/execute']
const rejected = select()
assert.equal((await pre(rejected, async () => ({ kind: 'deny' }))).kind, 'deny')
await assert.rejects(run(rejected, never), /CUA_NOT_CHECKED/)
assert.match(bridge.localBlocked('computer_state', {}, rejected), /CUA_SELECTION_INCOMPLETE/)
assert.equal((await pre(select(), never)).kind, 'deny')
turn++
// An actual approval timeout has no execute callback. No alternate desktop
// route, second getApp or batch should be possible in this same user turn.
const timeout = request('getApp', { selector: 'fixture.exe' })
assert.equal((await pre(timeout, async () => ({ kind: 'allow' }))).kind, 'ask')
assert.equal(handlers.guard(timeout), undefined)
assert.equal((await pre(select(), never)).kind, 'deny')
assert.equal((await pre(request('listApps'), async () => ({ kind: 'allow' }))).kind, 'allow')
assert.match(bridge.backend(timeout).guide, /CUA_SELECTION_INCOMPLETE/)
assert.match(bridge.backend(timeout, { withManual: true }).guide, /CUA_SELECTION_INCOMPLETE/)
const same = { agent: { id: 'same session replacement' } }
for (const method of ['computer_state', 'computer_window', 'computer_shot', 'computer_uia_act', 'computer_batch']) {
  assert.match(bridge.localBlocked(method, {}, same), /CUA_SELECTION_INCOMPLETE/)
  assert.throws(() => bridge.enterLocal(method, {}, same), { code: 'CUA_SELECTION_INCOMPLETE', outcome: 'not-dispatched' })
  assert.equal(bridge.localBlocked(method, {}, { agent: b }), undefined)
}
for (const action of ['backend', 'stop', 'exit', 'release']) {
  assert.equal(bridge.enterLocal('computer_ctrl', { action }, same), undefined)
}
assert.equal(bridge.enterLocal('computer_ask', {}, same), undefined)
handlers['agent/disposed']({ agent: same.agent })
assert.match(bridge.backend(timeout).guide, /CUA_SELECTION_INCOMPLETE/)
turn++
assert.equal(bridge.localBlocked('computer_state', {}, same), undefined)
assert.match(handlers.guard(timeout), /CUA_SELECTION_INCOMPLETE/)
await assert.rejects(run(timeout, never), /CUA_NOT_CHECKED/)
// A late provider response must not clear a newer request.
const late = select()
assert.equal((await pre(late, async () => ({ kind: 'allow' }))).kind, 'allow')
await assert.rejects(run(late, async () => {
  turn++
  assert.equal((await pre(select(), async () => ({ kind: 'allow' }))).kind, 'allow')
  return ok(app)
}), /CUA_INTERRUPTED/)
assert.match(bridge.localBlocked('computer_state', {}, same), /CUA_SELECTION_INCOMPLETE/)
turn++
const noGrant = select()
assert.equal((await pre(noGrant, async () => ({ kind: 'allow' }))).kind, 'allow')
await run(noGrant, async () => ({ isError: true }))
assert.match(bridge.localBlocked('computer_shot', {}, same), /CUA_SELECTION_INCOMPLETE/)
assert(audit.some(e => e.session === 'here' && e.stage === 'selection' && e.decision === 'deny'))
turn++
assert.equal(await pre({ name: 'read' }, async () => 'other'), 'other')
assert.match(handlers.guard(select()), /not checked/)
await assert.rejects(run(select(), never), /CUA_NOT_CHECKED/)
const exec = select()
assert.equal((await pre(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
assert.equal(handlers.guard(exec), undefined)
await run(exec, async () => ok(app))
assert.equal(bridge.localBlocked('computer_state', {}, same), undefined)
assert.equal((await pre(click(), async () => ({ kind: 'allow' }))).kind, 'allow')
handlers['agent/disposed']({ agent: a })
assert.equal((await pre(click(), never)).kind, 'deny')
handlers.dispose()
console.log('passed: official CUA policy, Agent binding, interruption, re-observation, input leases, audit and middleware')
