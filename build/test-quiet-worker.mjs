// Exercise the real hello merge and dispatch path. No worker, desktop or DSH.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import path from 'node:path'
import { ComputerUse } from '../lib/core/index.js'

const tests = [
  { title: 'current worker', capability: true, requested: true, send: true },
  { title: 'unsupported', capability: false, requested: true },
  { title: 'legacy hello', requested: true },
  { title: 'null capability', capability: null, requested: true },
  { title: 'string capability', capability: 'true', requested: true },
  { title: 'numeric capability', capability: 1, requested: true },
  { title: 'invalid option type', capability: true, requested: 'true' },
  { title: 'stale identity', capability: true, requested: true, stale: true },
  { title: 'legacy default', send: true },
  { title: 'explicit ordinary mode', capability: false, requested: false, send: true },
]

function fixture (capability, { strictCycle = false, advertised, scoped = false } = {}) {
  const cu = new ComputerUse({ strictCycle, strictWindowControls: scoped })
  const writes = []
  const workerGeneration = 'current'
  cu.proc = {
    stdin: {
      write (line) {
        const message = JSON.parse(line)
        writes.push(message)
        cu.onLine(JSON.stringify({ id: message.id, ok: true, data: { mock: true } }))
      },
    },
  }
  cu.ensureWorker = async () => {}
  cu.waitInputReady = async () => {}
  cu.spawnRuntime = { binaryHash: 'fixture', verified: scoped }
  cu.onLine(JSON.stringify({
    event: 'ready',
    protocolVersion: 2,
    workerGeneration,
    runtime: { workerGeneration, backgroundOnly: capability, strictCycle: advertised,
      ...(scoped && { strictWindowControls: true, backgroundRadioSelect: true }) },
    cooperation: { workerGeneration, stateSeq: 1 },
  }))
  assert.equal(cu.runtime.binaryHash, 'fixture')
  assert.equal(cu.runtime.backgroundOnly, capability)
  assert.equal(cu.runtime.strictCycle, advertised)
  return { cu, writes }
}

for (const { title, capability, requested, send, stale } of tests) {
  const { cu, writes } = fixture(capability)
  if (stale) cu.runtime.workerGeneration = 'previous'
  const args = { action: 'invoke', target: 'observed' }
  if (requested !== undefined) args.backgroundOnly = requested
  const result = cu.uiaAct(args)
  if (send) {
    assert.deepEqual(await result, { mock: true }, title)
    assert.equal(writes.length, 1, title)
    assert.equal(writes[0].op, 'uiaAct', title)
    assert.equal(writes[0].args.backgroundOnly, requested, title)
  } else {
    await assert.rejects(result, {
      code: 'BACKGROUND_UNSUPPORTED',
      outcome: 'not-dispatched',
      operationDispatched: false,
    }, title)
    assert.equal(writes.length, 0, title)
  }
  assert.equal(cu.pending.size, 0, title)
  assert.equal(cu.activeActions.size, 0, title)
}

// Supporting individual background actions does not establish foreground
// monitoring across a cycle. Every active observation needs that second flag.
const guarded = ['windows', 'uia', 'capture', 'ocr', 'uiaAct']
const unconfirmed = [undefined, false, null, 'true', 1]
async function requireRefusal (cu, writes, op) {
  const before = writes.length
  try {
    const args = op === 'uiaAct' ? { action: 'invoke', target: 'observed', backgroundOnly: true } : { hwnd: 42 }
    await assert.rejects(cu.call(op, { ...args, __cycle: false, __passiveRead: true }), {
      code: 'BACKGROUND_UNSUPPORTED',
      outcome: 'not-dispatched',
      operationDispatched: false,
    }, op)
    assert.equal(writes.length, before, op)
    assert.equal(cu.pending.size, 0, op)
    assert.equal(cu.activeActions.size, 0, op)
    assert.ok(!cu.uiaRead, 'an unsent read must not keep a recovery watchdog alive')
  } finally {
    cu.finishUiaRead(false)
  }
}
for (const advertised of unconfirmed) {
  const { cu, writes } = fixture(true, { strictCycle: true, advertised })
  for (const op of guarded) await requireRefusal(cu, writes, op)
  assert.deepEqual(await cu.callPassive('windows'), { mock: true })
  assert.equal(writes.length, 1)
  assert.equal(writes[0].args.__cycle, false)
  assert.equal(writes[0].args.__passiveRead, true)
}
{
  const { cu, writes } = fixture(true, { strictCycle: true, advertised: true })
  for (const op of guarded) {
    const args = op === 'uiaAct' ? { action: 'invoke', target: 'observed', backgroundOnly: true } : { hwnd: 42 }
    assert.deepEqual(await cu.call(op, args), { mock: true })
    assert.equal(writes.at(-1).op, op)
    assert.equal(writes.at(-1).args.__cycle, true)
  }
  cu.runtime.workerGeneration = 'previous'
  await requireRefusal(cu, writes, 'uia')
  cu.runtime.workerGeneration = cu.workerGeneration
  delete cu.runtime.strictCycle
  await requireRefusal(cu, writes, 'uiaAct')
}
// Host transport only. The OS proof and actual readback are native checks.
{
  assert.throws(() => new ComputerUse({ strictWindowControls: true }), /strictCycle/)
  const ordinary = fixture(true, { strictCycle: true, advertised: true })
  const { cu, writes } = fixture(true, { strictCycle: true, advertised: true, scoped: true })
  const binding = 'a'.repeat(32)
  const identity = { hwnd: 42, expectPid: 100, binding }
  const read = { ...identity, query: true, targets: true }
  const write = { ...identity, backgroundOnly: true, requireUnique: true, action: 'select', target: 'T42' }
  const refused = async (host, op, args, code = 'BACKGROUND_SCOPE') => {
    const sent = host.writes.length
    await assert.rejects(host.cu.call(op, args), { code, outcome: 'not-dispatched' })
    assert.equal(host.writes.length, sent)
  }
  await refused(ordinary, 'windowBinding', { hwnd: 42 })
  await refused(ordinary, 'uia', read)
  for (const bad of [{ hwnd: 0 }, { hwnd: '42' }, { hwnd: 42, pid: 100 },
    { hwnd: 42, expectPid: 100 }, { hwnd: 42, title: 'pretend' }, identity])
    await refused({ cu, writes }, 'windowBinding', bad)
  for (const bad of [{ binding: '' }, { binding: 'f'.repeat(31) }, { expectPid: '100' }, { hwnd: 0 }]) {
    await refused({ cu, writes }, 'uia', { ...read, ...bad })
    await refused({ cu, writes }, 'uiaAct', { ...write, ...bad })
  }
  for (const bad of [{ target: '' }, { action: 'focus' }, { requireUnique: false },
    { allowRebind: true }, { backgroundOnly: false }, { value: '1' }, { action: 'setValue' }])
    await refused({ cu, writes }, 'uiaAct', { ...write, ...bad })
  for (const bad of [{ targets: 1 }, { query: false }, { focused: true }, { anchor: '1,1' }])
    await refused({ cu, writes }, 'uia', { ...read, ...bad })
  assert.equal(writes.length, 0)
  const notice = { activation: true, selection: true, selectionNotice: true, selectionRunning: true, selectionMethod: 'getApp' }
  await refused(ordinary, 'cuaPrepare', notice)
  for (const op of ['key', 'activate', 'uiaAct', 'getApp']) await refused({ cu, writes }, op, notice)
  for (const bad of [{ activation: false }, { selection: false }, { selectionNotice: false },
    { selectionRunning: 'true' }, { selectionMethod: 'launchApp' }, { extra: true }])
    await refused({ cu, writes }, 'cuaPrepare', { ...notice, ...bad })
  await cu.call('cuaPrepare', notice)
  assert.equal(writes.at(-1).args.selectionMethod, 'getApp')
  for (const [op, args] of [['cuaPrepare', { activation: true, selection: true, selectionNotice: true }],
    ['windowBinding', { hwnd: 42 }], ['uia', read], ['uiaAct', write],
    ['uiaAct', { ...write, action: 'invoke' }], ['uiaAct', { ...write, action: 'setValue', value: '5' }]]) {
    await cu.call(op, args)
    assert.equal(writes.at(-1).op, op)
    assert.equal(writes.at(-1).args.__cycle, true)
    for (const [key, value] of Object.entries(args)) assert.equal(writes.at(-1).args[key], value)
  }
  for (const key of ['verified', 'strictCycle', 'strictWindowControls']) {
    cu.runtime[key] = false
    await refused({ cu, writes }, 'windowBinding', { hwnd: 42 }, 'BACKGROUND_UNSUPPORTED')
    await refused({ cu, writes }, 'uiaAct', write, 'BACKGROUND_UNSUPPORTED')
    cu.runtime[key] = true
  }
}
// The production module's spawn binding is replaced in this test process.
// No executable runs, even on hosts with the verified bundle installed.
{
  const original = childProcess.spawn
  const launched = []
  const workerExe = path.resolve(import.meta.dirname, '../lib/core/bin/dsh-computer-use-worker.exe')
  const create = () => new ComputerUse({ strictCycle: true, strictWindowControls: true, workerExe })
  try {
    childProcess.spawn = (exe, argv, { env, windowsHide }) => {
      const child = Object.assign(new EventEmitter(), { exe, argv, windowsHide, token: env.DSH_CU_STANDBY,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null, killed: false, writes: [], kill () { this.killed = true } })
      launched.push(child)
      child.stdin.on('data', data => { child.writes.push(data.toString()) })
      return child
    }
    syncBuiltinESMExports()
    const controller = new AbortController()
    const signal = controller.signal
    const auth = { signal, assertOwnership () {} }
    new ComputerUse({ workerExe }).prewarmWorker({ signal })
    new ComputerUse({ workerExe, strictCycle: true }).prewarmWorker({ signal })
    for (const key of ['dryRun', 'disposed', 'stopped', 'exited', 'secureDesktop', 'workerStateInvalid', 'retirement']) {
      const cu = create()
      cu[key] = true
      cu.prewarmWorker({ signal })
    }
    assert.equal(launched.length, 0)
    for (const why of ['abort', 'cancel', 'input', 'dispose', 'expired', 'rejected', 'changed', 'error', 'early-ready']) {
      const cu = create(), attempt = new AbortController()
      const cancel = cu.prewarmWorker({ signal: attempt.signal })
      const child = launched.at(-1)
      assert(child && !child.killed)
      assert.equal(cu.proc, null)
      assert.equal(cu.workerGeneration, null)
      assert.deepEqual(child.writes, [])
      if (why === 'abort') attempt.abort()
      if (why === 'cancel') cancel()
      if (why === 'input') cu.cancelInputs()
      if (why === 'dispose') await cu.kill({ unload: {} })
      if (why === 'expired') {
        cu._standby.until = 0
        assert.equal(await cu.promoteWorker(auth), false)
      }
      if (why === 'rejected')
        await assert.rejects(cu.promoteWorker({ signal, assertOwnership: () => false }), { code: 'INPUT_CANCELLED' })
      if (why === 'changed') {
        cu._standby.stamp = 'stale'
        await assert.rejects(cu.promoteWorker(auth), { code: 'WORKER_PROTOCOL_INCOMPATIBLE' })
      }
      if (why === 'error') child.emit('error', new Error('fixture'))
      if (why === 'early-ready') child.stdout.write('{"event":"ready"}\r\n')
      assert(child.killed && !cu.proc && !cu.ready && !cu._standby, why)
      assert.deepEqual(child.writes, [])
      assert.equal(await cu.promoteWorker(auth), false)
    }
    // Discovery yields before starting the standby. All cancellation paths
    // must still work without a running child, even if a new request wins.
    const tick = () => new Promise(resolve => setImmediate(resolve))
    for (const why of ['abort', 'cancel', 'input', 'dispose', 'secure', 'stale', 'exception', 'ready']) {
      const cu = create(), attempt = new AbortController()
      const n = launched.length
      const options = { signal: attempt.signal, current () {
        if (why === 'exception') throw Error('stale discovery')
        return why !== 'stale'
      } }
      const cancel = cu.prewarmWorker(options)
      assert.equal(cu.prewarmWorker(options), cancel)
      assert.equal(launched.length, n)
      if (why === 'abort') attempt.abort()
      if (why === 'cancel') cancel()
      if (why === 'input') cu.cancelInputs()
      if (why === 'dispose') await cu.kill({ unload: {} })
      if (why === 'secure') cu.secureDesktop = true
      await tick()
      assert(!cu._queuedStandby && !cu.proc && !cu.workerGeneration)
      assert.equal(launched.length, n + Number(why === 'ready'), why)
      if (why === 'ready') {
        const child = launched.at(-1)
        assert(child && !child.killed)
        assert.deepEqual(child.writes, [])
        cancel()
        assert(child.killed && !cu._standby)
      }
    }
    {
      const cu = create(), newer = new AbortController(), n = launched.length
      const retire = cu.prewarmWorker({ signal, current: () => true })
      cu.prewarmWorker({ signal: newer.signal, current: () => true })
      retire()
      await tick()
      assert.equal(launched.length, n + 1)
      assert.equal(cu._standby.signal, newer.signal)
      retire()
      assert(!launched.at(-1).killed)
      newer.abort()
      assert(launched.at(-1).killed && !cu._standby && !cu._queuedStandby)
    }
    const cu = create(), cancel = cu.prewarmWorker({ signal })
    const child = launched.at(-1)
    assert.equal(child.exe, workerExe)
    assert.deepEqual(child.argv, ['--standby'])
    assert(child.windowsHide && /^[a-f0-9]{32}$/.test(child.token))
    assert.equal(cu.prewarmWorker({ signal }), cancel)
    const started = cu.promoteWorker(auth)
    assert(!cu.ready && cu.proc === child)
    assert.deepEqual(child.writes, ['START ' + child.token + '\n'])
    cancel()
    assert(!child.killed)
    const workerGeneration = 'test-generation'
    child.stdout.write(JSON.stringify({ event: 'ready', protocolVersion: 2, workerGeneration,
      runtime: { workerGeneration, strictCycle: true, strictWindowControls: true },
      cooperation: { workerGeneration, stateSeq: 1 } }) + '\r\n')
    assert.equal(await started, true)
    assert(cu.ready && cu.runtime.verified && cu.workerGeneration === workerGeneration)
    assert.equal(await cu.promoteWorker(auth), false)
    assert.equal(child.writes.length, 1)
  } finally {
    childProcess.spawn = original
    syncBuiltinESMExports()
  }
}
console.log('ok test-quiet-worker — ' + tests.length + ' background action checks, strict gates, standby lifecycle and running selection')
