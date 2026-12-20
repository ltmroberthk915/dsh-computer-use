// Exercise the real hello merge and dispatch path. No worker, desktop, DSH or files.
import assert from 'node:assert/strict'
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

function fixture (capability, { strictCycle = false, advertised } = {}) {
  const cu = new ComputerUse({ strictCycle })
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
  cu.spawnRuntime = { binaryHash: 'fixture' }
  cu.onLine(JSON.stringify({
    event: 'ready',
    protocolVersion: 2,
    workerGeneration,
    runtime: { workerGeneration, backgroundOnly: capability, strictCycle: advertised },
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
console.log('ok test-quiet-worker — ' + tests.length + ' background action checks and strict-cycle read/write gating')
