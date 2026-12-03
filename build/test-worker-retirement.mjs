import assert from 'node:assert/strict'
import fs from 'node:fs'
import { once } from 'node:events'
import { fork } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { ComputerUse } from '../lib/core/index.js'
import { createCycleGate } from '../lib/cycle.js'
import { createCycleLifecycle } from '../lib/cycle-lifecycle.js'
import { requirePrivateDesktop } from './private-desktop-test.mjs'

requirePrivateDesktop(import.meta.filename)
if (process.argv.includes('--host')) {
  const host = new ComputerUse()
  await host.call('windows')
  process.send({ pid: host.proc.pid })
} else {
  const cu = new ComputerUse(), peer = new ComputerUse(), records = []
  const session = { id: 'owner-session' }, agent = { id: 'owner', session }, exec = { session, agent }
  const gate = createCycleGate(), claimOf = who => gate.claim(who)
  const lifecycle = createCycleLifecycle({ gate, cu, claimOf, owner: () => exec,
    paused: () => cu.stopped, inFlight: () => 0 })
  cu.on('worker-lifecycle', row => records.push(row))
  const open = () => gate.open(claimOf(exec), async () => ({}))
  const assertAlive = child => { assert.equal(child.exitCode, null); process.kill(child.pid, 0) }
  let disposableHost, phase = 'empty cycle'
  try {
    await open()
    assert.equal((await lifecycle.completeTurn(session)).released, true)
    assert.equal(records.at(-1).outcome, 'no-worker')
    assert.equal(cu.proc, null)

    for (const ending of ['turn', 'explicit']) {
      phase = ending
      await open()
      const ask = await cu.ask({ question: 'Private test desktop', onAsk: async () => {
        const child = cu.proc
        assert.equal(lifecycle.completeTurn(session), null)
        assert.equal(lifecycle.idle({ id: 'foreign' }), null)
        assert.equal((await lifecycle.release(exec)).released, false)
        await assert.rejects(peer.call('windows'), /MACHINE_OWNED|Another agent owns/)
        await delay(cu.shutdownGraceMs + 100)
        assertAlive(child)
        assert.ok(fs.existsSync(process.env.DSH_COMPUTER_USE_STOP_FILE))
        return { answered: true, keepPause: false }
      } })
      assert.equal(ask.release.cycleLit, true)
      const child = cu.proc, generation = cu.workerGeneration
      const receipt = ending === 'turn' ? await lifecycle.completeTurn(session) : await lifecycle.release(exec)
      assert.equal(receipt.released, true)
      assert.equal(child.exitCode, 0)
      assert.equal(cu.proc, null)
      assert.equal(cu.workerStateInvalid, false)
      assert.match(fs.readFileSync(process.env.DSH_COMPUTER_USE_OWNER_FILE, 'utf8'), new RegExp('pid=' + child.pid + '\\b'))
      const history = records.filter(row => row.workerGeneration === generation)
      assert.deepEqual(history.slice(-3).map(row => row.outcome), ['release-requested', 'released', 'exited'])
      assert.equal(history.at(-2).ownedInputCount, 0)
      assert.equal(history.at(-2).desktopOwned, false)
      assert.ok(Array.isArray((await peer.call('windows')).windows))
      await peer.kill()
    }

    // A passive refresh and a new user of the desktop arrive during the old
    // release. All three requests wait for the old child, then share one spawn.
    phase = 'concurrent requests'
    await open()
    await cu.call('windows')
    const original = cu.proc, priorGeneration = cu.workerGeneration
    let requests, starts = 0
    const overlaps = row => {
      if (row.outcome !== 'release-requested') return
      cu.off('worker-lifecycle', overlaps)
      requests = Promise.all([cu.callPassive('windows'), cu.call('windows'), cu.call('windows')])
    }
    cu.on('worker-lifecycle', overlaps)
    cu.on('ready', () => { starts++ })
    await lifecycle.completeTurn(session)
    assert.ok((await requests).every(result => Array.isArray(result.windows)))
    assert.equal(starts, 1)
    assert.equal(original.exitCode, 0)
    assert.notEqual(cu.workerGeneration, priorGeneration)
    assertAlive(cu.proc)
    assert.equal(lifecycle.completeTurn(session), null)
    await open()
    assert.equal((await lifecycle.release(exec)).released, true)

    // An inventory-only child must neither acquire the live owner's lease nor
    // survive its last reader. A later real call still gets a single new worker.
    phase = 'passive reads with foreign owner'
    await peer.call('windows')
    const ownerFile = process.env.DSH_COMPUTER_USE_OWNER_FILE
    const holder = fs.readFileSync(ownerFile, 'utf8')
    const beforeReads = starts
    await Promise.all([cu.callPassive('windows'), cu.callPassive('windows')])
    assert.equal(starts, beforeReads + 1)
    assert.equal(cu.proc, null)
    assert.equal(fs.readFileSync(ownerFile, 'utf8'), holder)
    assertAlive(peer.proc)
    await peer.kill()

    // The test kills its own hosting Node process, leaving the worker to
    // observe EOF while the outer private-desktop job stays alive.
    phase = 'abrupt host exit'
    disposableHost = fork(import.meta.filename, ['--host'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true })
    const [{ pid }] = await once(disposableHost, 'message')
    assert.match(fs.readFileSync(ownerFile, 'utf8'), new RegExp('pid=' + pid + '\\b'))
    await assert.rejects(peer.call('windows'), /MACHINE_OWNED|Another agent owns/)
    const hostExit = once(disposableHost, 'exit')
    disposableHost.kill()
    await hostExit
    const deadline = Date.now() + 5000
    let gone = false
    while (Date.now() < deadline) {
      try { process.kill(pid, 0) } catch (e) { if (e.code !== 'ESRCH') throw e; gone = true; break }
      await delay(25)
    }
    assert.ok(gone, 'worker exited after the original host died')
    // Windows may still be closing handles after a terminating PID stops
    // accepting process queries. The second owner's acquisition is the witness.
    let acquired = false
    while (Date.now() < deadline) {
      try { acquired = Array.isArray((await peer.call('windows')).windows); break }
      catch (error) { if (error.code !== 'MACHINE_OWNED') throw error }
      await delay(25)
    }
    assert.ok(acquired, 'peer acquired the lease after host exit')
    await peer.kill()

    phase = 'manual pause and unload'
    await open()
    await cu.ask({ question: 'Hold the manual brake', onAsk: async () => ({ answered: true, keepPause: true }) })
    assert.equal(lifecycle.completeTurn(session), null)
    const paused = cu.proc
    await delay(cu.shutdownGraceMs + 100)
    assertAlive(paused)
    assert.ok(fs.existsSync(process.env.DSH_COMPUTER_USE_STOP_FILE))
    await cu.kill({ unload: { trigger: 'plugin unload' } })
    assert.equal(cu.proc, null)
    assert.equal(records.at(-1).outcome, 'exited')
    await assert.rejects(cu.callPassive('windows'), /unloaded/)
    console.log('ok worker-retirement: real ask, pause, owner completion, release, concurrent reuse, passive reads, unload, host crash and lease reacquisition')
  } catch (error) {
    throw new Error(`${phase}: ${error.message}; cu=${cu.proc?.pid} peer=${peer.proc?.pid}`, { cause: error })
  } finally {
    if (disposableHost?.exitCode === null && disposableHost.signalCode === null) disposableHost.kill()
    await cu.kill()
    await peer.kill()
  }
}
