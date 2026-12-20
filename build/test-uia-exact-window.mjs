// No worker, host, desktop or on-disk observation store.
import assert from 'node:assert/strict'
import { registerTools } from '../lib/tools.js'
import { ObservationStore } from '../lib/observations.js'

const args = { windowTitle: 'Draft', process: 'Editor.EXE' }
const win = { title: 'Draft', process: 'editor', class: 'App', hwnd: 101, pid: 51, minimized: false }
const other = { ...win, title: 'Other', hwnd: 105 }
function fixture ({ before = [win, other], after = before, onCall, mismatch = {}, truncated = false, mode = 'standalone' } = {}) {
  const calls = []
  const defs = new Map()
  const exec = { agent: {}, signal: { aborted: false } }
  const hooks = {}
  const cu = {
    workerGeneration: 'A',
    async call (op, params) {
      calls.push([op, params])
      onCall?.({ op, index: calls.length, cu, hooks, exec })
      if (op === 'windows') return { windows: calls.length === 1 ? before : after, truncated }
      if (op === 'uiaFromPoint') return { point: true }
      assert.equal(op, 'uia')
      return { hwnd: win.hwnd, pid: win.pid, count: 1, flat: [{ name: 'Field', target: 'T1' }], ...mismatch }
    },
  }
  registerTools({ ctx: {}, cu, config: { desktopMode: mode }, defineTool: d => d, hooks,
    register: d => defs.set(d.name, d) })
  const read = input => defs.get('computer_uia').execute(input, exec)
  return { calls, defs, read, exec }
}

const direct = fixture()
const snapshot = await direct.read(args)
assert.equal(snapshot.hwnd, win.hwnd)
assert.equal(snapshot.pid, win.pid)
assert.equal(snapshot.elements[0].target, 'T1')
assert.deepEqual(direct.calls.map(([op]) => op), ['windows', 'uia', 'windows'])
assert.equal(direct.calls[1][1].expectPid, win.pid)
assert.equal(direct.calls[1][1].targets, true)
assert.equal((await direct.read({ snapshot: snapshot.observation })).hwnd, win.hwnd)
assert.equal(direct.calls.length, 3)
assert.ok(!fixture({ mode: 'enhanced' }).defs.has('computer_uia'))
const legacy = fixture()
await legacy.read({ hwnd: win.hwnd })
assert.deepEqual(await legacy.read({ at: '1,2' }), { point: true })
assert.deepEqual(legacy.calls.map(([op]) => op), ['uia', 'uiaFromPoint'])
assert.ok(!Object.hasOwn(legacy.calls[0][1], 'expectPid'))
const batch = fixture()
const result = await batch.defs.get('computer_batch').execute({ shot: 'never',
  actions: [{ tool: 'computer_uia', args: { ...args, process: 'editor' } }] }, batch.exec)
assert.equal(result.actions[0].result.pid, win.pid)

// A rejected read must never populate a snapshot or confer ownership of a target.
let published = 0
const publish = ObservationStore.prototype.publish
ObservationStore.prototype.publish = function (...a) { published++; return publish.apply(this, a) }
try {
  for (const bad of [{ windowTitle: undefined }, { process: undefined }, { process: 'C:/editor.exe' },
    { windowTitle: 'W'.repeat(511) }, { process: ' ' }, { hwnd: 101 }, { at: '2,1' }, { focused: true },
    { snapshot: 'cached' }, { since: 'old' }, { anchor: '2,1' }]) {
    const test = fixture()
    await assert.rejects(test.read({ ...args, ...bad }), /UIA_EXACT_SCOPE/)
    assert.equal(test.calls.length, 0)
  }
  for (const before of [[], [other], [win, { ...win, hwnd: 109 }], [{ ...win, process: 'other' }],
    [{ ...win, minimized: true }], [{ ...win, pid: 0 }], [{ ...win, hwnd: null }]]) {
    const test = fixture({ before })
    await assert.rejects(test.read(args), /UIA_WINDOW|window handle/)
    assert.equal(test.calls.length, 1)
  }
  await assert.rejects(fixture({ truncated: true }).read(args), /UIA_WINDOW_NOT_UNIQUE/)
  await assert.rejects(fixture({ after: [win, { ...win, hwnd: 111 }] }).read(args), /UIA_WINDOW_NOT_UNIQUE/)
  for (const mismatch of [{ pid: 29 }, { hwnd: 119 }]) {
    await assert.rejects(fixture({ mismatch }).read(args), /STALE_SNAPSHOT/)
  }
  for (const changed of [{ pid: 29 }, { hwnd: 119 }, { title: 'New' }, { class: 'Change' },
    { minimized: true }, { process: 'other' }]) {
    await assert.rejects(fixture({ after: [{ ...win, ...changed }] }).read(args), /UIA_WINDOW|STALE_SNAPSHOT/)
  }
  for (const index of [1, 2, 3]) {
    for (const interrupt of [({ cu }) => { cu.stopped = true }, ({ exec }) => { exec.signal.aborted = true },
      ({ hooks }) => { hooks.assertOwnership = () => { throw Error('ownership lost') } },
      ({ hooks }) => { hooks.askBlocked = () => 'stopped' }]) {
      const test = fixture({ onCall: state => { if (state.index === index) interrupt(state) } })
      await assert.rejects(test.read(args), /UIA_READ_STOPPED|ownership lost|stopped/)
      assert.equal(test.calls.length, index)
    }
  }
  for (const step of [1, 2, 3]) {
    await assert.rejects(fixture({ onCall: ({ index, cu }) => { if (index === step) cu.workerGeneration = 'B' } }).read(args), /STALE_SNAPSHOT/)
  }
  assert.equal(published, 0)
} finally { ObservationStore.prototype.publish = publish }
console.log('ok test-uia-exact-window')
