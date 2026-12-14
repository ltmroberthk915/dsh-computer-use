import assert from 'node:assert/strict'
import { ComputerUse } from '../lib/core/index.js'

// Simulate focus and worker races without touching the current desktop.
const active = { hwnd: 87, pid: 1203, active: true }
const good = { hwnd: 87, pid: 1203, root: { name: 'expected' }, flat: [{ name: 'expected' }], count: 1, truncated: false }
async function observe (read, window = active) {
  const calls = []
  const core = { workerGeneration: 1, async call (op, args) {
    calls.push(op)
    if (op === 'windows') return { windows: [window] }
    if (op === 'cursor') return { x: 4, y: 8 }
    assert.equal(op, 'uia')
    assert.deepEqual(args, { hwnd: active.hwnd, expectPid: active.pid, requireForeground: true, depth: 4, maxNodes: 260 })
    return read(this)
  } }
  const state = await ComputerUse.prototype.screenState.call(core, { uiaDepth: 4 })
  assert.deepEqual(state.windows, [window])
  assert.equal(state.cursor.y, 8)
  assert.equal(calls.filter(op => op === 'uia').length, window.active ? 1 : 0)
  return state
}
const stable = await observe(() => good)
assert.deepEqual(stable.uiaFlat, good.flat)
assert.equal(stable.uiaIssue, undefined)
const partial = await observe(() => ({ ...good, hasUnreadableElements: true, truncated: true }))
assert.equal(partial.hasUnreadableElements, true)
for (const read of [
  () => ({ ...good, hwnd: 91 }),
  () => ({ ...good, pid: 72 }),
  core => { core.workerGeneration++; return good },
  () => { throw Object.assign(new Error('private details'), { code: 'STALE_SNAPSHOT' }) },
]) {
  const state = await observe(read)
  assert.deepEqual(state.uiaFlat, [])
  assert.equal(state.uiaRoot, null)
  assert.equal(state.uiaTruncated, true)
  assert.equal(state.uiaIssue, 'STALE_SNAPSHOT')
  assert(!JSON.stringify(state).includes('private details'))
}
assert.equal((await observe(assert.fail, { ...active, active: false })).uiaIssue, 'NO_ACTIVE_WINDOW')
for (const code of ['INPUT_CANCELLED', 'ABORTED', 'HUMAN_REOBSERVE']) {
  await assert.rejects(observe(() => { throw Object.assign(new Error(code), { code }) }), { code })
}
console.log('ok window snapshot: bound foreground, window identity, partial tree, host replacement, stale root, empty foreground')
