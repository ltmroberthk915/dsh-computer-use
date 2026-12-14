// Exercise real Windows pause / exit IPC with a deliberately late provider.
// No OS input. The private launcher guarantees distinct latch and lease files.
import assert from 'node:assert/strict'
import path from 'node:path'
import { requirePrivateDesktop } from './private-desktop-test.mjs'
import { ComputerUse } from '../lib/core/index.js'
import { createCuaCoordinator } from '../lib/official-cua.js'
import { createCycleGate } from '../lib/cycle.js'

requirePrivateDesktop(import.meta.filename, { timeoutMs: 50000 })
const isolated = path.dirname(process.env.DSH_COMPUTER_USE_OWNER_FILE)
for (const action of ['panic', 'exit']) {
  for (const name of ['STOP', 'EXIT']) process.env['DSH_COMPUTER_USE_' + name + '_FILE'] = path.join(isolated, action + '-' + name)
  const agent = { id: 'fixture', session: { id: 'private' } }
  const cu = new ComputerUse(), gate = createCycleGate()
  gate.noteTurnStart(agent.session)
  const claim = () => gate.claim({ agent, session: agent.session })
  cu.on('panic', () => gate.mark('paused'))
  cu.on('exit', () => gate.mark('ended'))
  const c = createCuaCoordinator({
    cu, config: { automationMode: 'autonomous' }, provider: () => 'dsh-cua', available: () => 'cua',
    checkSkill: () => null, approval: () => ({}),
    endedInTurn: () => gate.endedInTurn(claim()),
    ensureCycle: () => gate.open(claim(), async () => ({ opened: false })),
    hooks: { contextOf: () => ({}), onStart () {}, onEnd () {}, assertOwnership () { gate.assertOwnership(claim(), gate.snapshot().id) } },
  })
  const request = (method, params = { appHandle: 'fixture', windowId: '1' }) =>
    ({ name: 'cua', agent, arguments: { method, params }, signal: new AbortController().signal })
  const allowed = exec => { assert.equal(c.preflight(exec).kind, 'allow'); return exec }
  try {
    await c.dispatch(allowed(request('getApp', { selector: 'FlowDeskQA' })), async () => ({ value: { appHandle: 'fixture', name: 'FlowDeskQA' } }))
    const staged = allowed(request('getState'))
    const late = allowed(request('listApps', {}))
    const complete = Promise.withResolvers()
    const reading = c.dispatch(late, () => complete.promise)
    const pending = allowed(request('click'))
    let calls = 0
    await assert.rejects(c.dispatch(pending, async () => {
      calls++
      assert(cu.ready)
      await cu[action]('private acceptance test')
      assert(pending.signal.aborted)
      assert(late.signal.aborted)
      return { value: { delivered: true } }
    }), { code: 'CUA_INTERRUPTED', outcome: 'unconfirmed' })
    assert.equal(calls, 1)
    complete.resolve({ value: [] })
    await assert.rejects(reading, { code: 'CUA_INTERRUPTED' })
    assert.equal(c.backend({ agent }).last.outcome, 'unconfirmed')
    await assert.rejects(c.dispatch(staged, () => assert.fail('queued read reached the provider')), { code: 'CUA_NOT_CHECKED' })
    for (const op of ['screenshot', 'listApps', 'getState']) assert.equal(c.preflight(request(op)).kind, 'deny')
    assert.equal(cu.stopped, action === 'panic')
    assert.equal(cu.exited, action === 'exit')
    gate.noteTurnStart(agent.session)
    assert.equal(c.preflight(request('listApps', {})).kind, action === 'exit' ? 'allow' : 'deny')
    assert.equal(cu.stopped, action === 'panic')
    assert.equal(cu.exited, action === 'exit')
    console.log('passed', action, 'native signal, discarded late results, refused queued and fresh reads, verified next-turn policy')
  } finally {
    c.dispose()
    await cu.kill({ unload: true })
  }
}
