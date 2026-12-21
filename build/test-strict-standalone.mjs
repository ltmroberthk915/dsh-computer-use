// No desktop I/O. Exercise the same registration and input wrappers as the DSH host.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerTools } from '../lib/tools.js'
const fixture = ({ discrepancy = false, handoff = false, failWrite = false, failRelease = false,
  withInputTurn = false, change, receipt, buttonToken = () => 'save-button', strictBackground = true } = {}) => {
  const calls = [], defs = new Map(), agent = {}, hooks = {}
  let epoch = 7
  const cu = {
    workerGeneration: 'one',
    async call (op, a) {
      assert.equal(op, 'uia')
      calls.push(op)
      if (a.expectPid) assert.equal(a.expectPid, 133)
      const data = { hwnd: a.hwnd, pid: discrepancy && a.expectPid ? 135 : 133, count: 2,
        truncated: false, flat: [
          { pid: 133, runtimeId: '42.1', automationId: 'Note', role: 'Edit', isPassword: false, target: 'observed', value: a.expectPid ? 'ok' : 'before' },
          { pid: 133, runtimeId: '42.2', automationId: 'Save', role: 'Button', target: 'save-button', isPassword: false },
        ] }
      change?.(data, a)
      return data
    },
    async uiaAct (a) {
      calls.push(a.action)
      assert.equal(a.backgroundOnly, true)
      assert.equal(a.hwnd, 10)
      assert.equal(a.target, a.action === 'invoke' ? buttonToken() : 'observed')
      assert.equal(a.automationId, undefined)
      assert.equal(a.allowRebind, false)
      if (failWrite) throw Object.assign(Error('uncertain'), { outcome: 'unknown' })
      if (handoff) cu.stopped = true
      return { action: a.action, actionHwnd: 10, actionPid: 133, backgroundOnly: true, foreground: 'background-sampled',
        resolution: { target: a.target, mode: 'runtime-id', rebound: false }, ...receipt }
    }
  }
  hooks.contextOf = () => ({ cycleId: epoch })
  // Cycle changes and model-turn changes are independent. Keep the legacy
  // fixtures without a turn hook so the cycle-only fallback stays covered.
  let turns = new WeakMap()
  if (withInputTurn) hooks.inputTurn = exec => {
    if (!turns.has(exec.agent)) turns.set(exec.agent, {})
    return turns.get(exec.agent)
  }
  hooks.releaseCycle = async () => { calls.push('release'); if (failRelease) throw Error('handoff'); return { released: true } }
  registerTools({ ctx: {}, cu, config: { desktopMode: 'standalone', strictBackground },
    defineTool: d => d, hooks, register: d => defs.set(d.name, d) })
  const run = (name, args, who = agent) => defs.get('computer_' + name).execute(args, { agent: who, signal: { aborted: false } })
  const act = (args, who) => run('uia_act', args, who)
  const observe = (args = {}) => run('uia', { hwnd: 10, ...args })
  return { calls, defs, run, act, observe, cu, newCycle: () => ++epoch, newTurn: () => { turns = new WeakMap() } }
}
const f = fixture()
for (const n of ['batch', 'window', 'click', 'type', 'key', 'drag', 'scroll', 'clip', 'move', 'launch'])
  assert.equal(f.defs.has('computer_' + n), false)
for (const n of ['shot', 'ocr', 'uia', 'state']) await assert.rejects(f.run(n, {}), /BACKGROUND_SCOPE/)
await assert.rejects(f.run('ctrl', { action: 'calibrate' }), /BACKGROUND_SCOPE/)
for (const args of [{ action: 'focus', hwnd: 10, id: 'item' }, { action: 'invoke', name: 'name' },
  { action: 'invoke', hwnd: 10, id: 'item', rebind: true }]) await assert.rejects(f.act(args), /BACKGROUND_SCOPE/)
const input = { action: 'setValue', target: 'observed', value: 'ok' }
// Model ComputerUse.call checking before and after the initial worker handshake.
// Only ready creates the baseline. Even a completed handoff during the first
// provider read must invalidate the result before it can authorize input.
for (const exact of [false, true]) for (const change of [null, 'input', 'handoff', 'worker', 'control']) {
  const t = fixture({ withInputTurn: true })
  const provider = t.cu.call
  t.cu.workerGeneration = null
  t.cu.call = async (op, args, timeout, kill, beforeDispatch) => {
    beforeDispatch?.()
    const starting = !t.cu.workerGeneration
    if (starting) Object.assign(t.cu, { workerGeneration: 'ready', stateSeq: 0,
      cooperation: { inputEpoch: 4, revision: 1, active: false } })
    beforeDispatch?.()
    if (starting) {
      if (change === 'input') t.cu.cooperation.inputEpoch++
      if (change === 'handoff') t.cu.cooperation.revision++
      if (change === 'worker') t.cu.workerGeneration = 'replacement'
      if (change === 'control') t.cu.stateSeq++
    }
    if (op !== 'windows') return provider(op, args)
    t.calls.push(op)
    return { windows: [{ hwnd: 10, pid: 133, title: 'Ticket', class: 'Form', process: 'fixture', minimized: false }] }
  }
  const read = exact ? t.run('uia', { windowTitle: 'Ticket', process: 'fixture.exe' }) : t.observe()
  if (change) {
    await assert.rejects(read, /STALE_SNAPSHOT/)
    await assert.rejects(t.act(input), /TARGET_NOT_OBSERVED/)
    assert.deepEqual(t.calls, [exact ? 'windows' : 'uia'])
  } else {
    assert.equal((await read).elements[0].target, 'observed')
    assert.deepEqual(t.calls, exact ? ['windows', 'uia', 'windows'] : ['uia'])
  }
}
await assert.rejects(f.act(input), /TARGET_NOT_OBSERVED/)
await f.run('uia', { hwnd: 10 })
await assert.rejects(f.act(input, {}), /TARGET_NOT_OBSERVED/)
const written = await f.act(input)
assert.equal(written.readback.elements[0].value, 'ok')
const click = { hwnd: 10, id: 'Save', action: 'invoke' }
{
  const t = fixture({ withInputTurn: true, receipt: { note: 'Submitted once. Verify the effect by reading the same window. Do not replay.' } })
  await t.observe()
  for (const finish of [null, 'false', 0, {}])
    await assert.rejects(t.act({ ...click, finish }), { code: 'BACKGROUND_SCOPE', outcome: 'not-dispatched' })
  assert.deepEqual(t.calls, ['uia'])
  assert.match((await t.act(click)).note, /readback\.elements.*Do not replay/)
  const other = fixture({ receipt: { note: 'Unexpected provider warning' } })
  await other.observe()
  assert.equal((await other.act(click)).note, 'Unexpected provider warning')
}
// An omitted button finish flag takes the same readback, reservation and
// release path as an explicit final invoke. A failed release permits no replay.
for (const failRelease of [true, false]) {
  const t = fixture({ withInputTurn: true, failRelease, receipt: { via: 'UIA.NoAutoFocus.Invoke' },
    change (view, a) { view.flat[1].name = a.expectPid ? 'Order received' : 'Submit' } })
  await t.observe()
  const input = Object.freeze({ ...click })
  const result = await t.act(input)
  assert.equal(result.finishStatus, failRelease ? 'unconfirmed' : 'released')
  assert.equal(result.readback.elements[1].name, 'Order received')
  assert.deepEqual(t.calls, ['uia', 'invoke', 'uia', 'release'])
  assert.equal(Object.hasOwn(input, 'finish'), false)
  const blocks = t.defs.get('computer_uia_act').output.render(input, result)
  assert.deepEqual(JSON.parse(blocks[0].text), JSON.parse(JSON.stringify(result)))
  if (!failRelease) t.newCycle()
  await t.observe()
  await assert.rejects(t.act(click), { code: 'BACKGROUND_ALREADY_SUBMITTED', outcome: 'not-dispatched' })
}
{
  const render = f.defs.get('computer_uia_act').output.render
  const compact = render(input, written)[0].text
  assert.deepEqual(JSON.parse(compact), JSON.parse(JSON.stringify(written)))
  assert.ok(compact.length < JSON.stringify(written, null, 1).length)
  const large = 'x'.repeat(31_000)
  const oversizedField = '备注🔓'.repeat(8_000)
  for (const options of [
    { change (data, request) {
      if (request.expectPid) data.flat.push({ ...data.flat[0], automationId: 'Aux', runtimeId: '42.3',
        target: 'aux-field', value: oversizedField })
    } },
    { receipt: { actionHwnd: 11, details: large } }
  ]) {
    const t = fixture({ withInputTurn: true, ...options })
    await t.observe()
    const result = await t.act({ ...input, finish: true })
    assert.deepEqual(Object.keys(result).sort(), ['finishStatus', 'incomplete', 'note', 'outcome'])
    assert.equal(result.finishStatus, 'released')
    assert.equal(result.outcome, 'unconfirmed')
    const blocks = t.defs.get('computer_uia_act').output.render(input, result)
    assert.ok(JSON.stringify([result, blocks]).length < 800)
    assert.equal(JSON.stringify([result, blocks]).includes('备注'), false)
    t.newCycle()
    await t.observe()
    await assert.rejects(t.act(click), /BACKGROUND_UNCONFIRMED/)
    assert.equal(t.calls.filter(name => name === 'setValue').length, 1)
  }
  for (const mismatch of [true, false]) {
    const t = fixture({ withInputTurn: true, receipt: { details: large }, change (data, request) {
      if (mismatch && request.expectPid) data.flat[0].value = 'other'
    } })
    await t.observe()
    const result = await t.act({ ...input, finish: true })
    const blocks = t.defs.get('computer_uia_act').output.render(input, result)
    assert.equal(result.outcome, 'unconfirmed')
    assert.equal(result.readback, undefined)
    assert.equal(result.details, undefined)
    assert.ok(JSON.stringify(result).length < 300 && !JSON.stringify(blocks).includes(large))
    assert.ok(blocks.map(b => b.text).join('').length < 300)
    const message = JSON.parse(blocks[0].text)
    assert.deepEqual(message, result)
    assert.equal(message.outcome, 'unconfirmed')
    assert.equal(message.incomplete, true)
    assert.match(message.note, /Do not replay/)
    assert.equal(message.finishStatus, 'released')
    assert.equal(blocks[1].text, 'Desktop release: released')
    assert.ok(blocks[0].text.length < 300)
    t.newCycle()
    await t.observe()
    await assert.rejects(t.act(click), /BACKGROUND_UNCONFIRMED/)
    assert.equal(t.calls.filter(name => name === 'setValue').length, 1)
  }
}
assert.equal((await f.act({ ...click, finish: true })).finishStatus, 'released')
assert.deepEqual(f.calls, ['uia', 'setValue', 'uia', 'invoke', 'uia', 'release'])
for (const options of [{ discrepancy: true }, { handoff: true }, { receipt: { actionPid: 134 } }, { receipt: { actionHwnd: 11 } },
  { receipt: { action: 'setValue' } }, { receipt: { resolution: undefined } },
  { receipt: { resolution: { target: 'other', rebound: false } } }, { receipt: { resolution: { target: 'save-button', rebound: true } } }]) {
  const t = fixture(options)
  await t.observe()
  assert.equal((await t.act(click)).outcome, 'unconfirmed')
  await assert.rejects(t.act(click), /BACKGROUND_UNCONFIRMED/)
  assert.equal(t.calls.filter(n => n === 'invoke').length, 1)
}
// Simulate WPF provider replies by read number. The caller still has to
// verify the displayed receipt against the intended ticket.
const initialLabel = 'Save ticket', businessReceipt = 'Receipt 1|Memo-09B|12acc330'
// A visible receipt can change the button's name and opaque token. A fresh
// observation after release can also assign the Save control a new runtime ID.
for (const failRelease of [false, true]) for (const identity of ['same', 'recreated', 'token-only']) {
  let saved = false, other = false, token = 'save-button', runtimeId = '42.2'
  const submit = () => t.act({ ...(identity === 'token-only' ? { action: 'invoke', target: token } : click), finish: true })
  const t = fixture({ withInputTurn: true, failRelease, receipt: { via: 'UIA.NoAutoFocus.Invoke' },
    buttonToken: () => other ? 'other-button' : token,
    change (data, request) {
      if (request.expectPid && !other) saved = true
      const button = data.flat[1]
      Object.assign(button, { runtimeId, target: token, name: saved ? businessReceipt : initialLabel })
      if (identity === 'token-only') button.automationId = ''
      data.flat.push({ ...button, automationId: 'Other', runtimeId: '42.3', target: 'other-button',
        name: other && request.expectPid ? 'Other done' : 'Other' })
      if (request.role) data.flat = data.flat.filter(e => e.role === request.role)
      data.count = data.flat.length
    } })
  await t.observe()
  const submitted = await submit()
  assert.equal(submitted.readback.elements[1].name, businessReceipt)
  assert.notEqual(submitted.outcome, 'unconfirmed')
  assert.equal(submitted.finishStatus, failRelease ? 'unconfirmed' : 'released')
  if (!failRelease) { t.newCycle(); t.cu.workerGeneration = 'two' }
  if (identity === 'recreated') runtimeId = '42.22'
  for (const byTarget of [false, true]) {
    token = byTarget ? 'new-token-2' : 'new-token-1'
    const filtered = identity === 'recreated' && byTarget
    const view = await t.observe(filtered ? { role: 'Button' } : {})
    if (filtered) assert.deepEqual(view.elements.map(e => e.role), ['Button', 'Button'])
    const fresh = view.elements[filtered ? 0 : 1]
    assert.equal(fresh.name, businessReceipt)
    assert.equal(fresh.target, token)
    const retry = byTarget || identity === 'token-only' ? { action: 'invoke', target: fresh.target, finish: byTarget } : click
    await assert.rejects(t.act(retry), { code: 'BACKGROUND_ALREADY_SUBMITTED', outcome: 'not-dispatched' })
  }
  assert.deepEqual(t.calls, ['uia', 'invoke', 'uia', 'release', 'uia', 'uia'])
  other = true
  await t.observe()
  const second = await t.act({ ...click, id: 'Other' })
  assert.equal(second.readback.elements[2].name, 'Other done')
  assert.notEqual(second.outcome, 'unconfirmed')
  t.newTurn()
  t.newCycle()
  other = saved = false
  await t.observe()
  const next = await submit()
  assert.notEqual(next.outcome, 'unconfirmed')
  assert.equal(next.readback.elements[1].name, businessReceipt)
  assert.equal(t.calls.filter(c => c === 'invoke').length, 3)
}
// Only a final button that may have been delivered consumes the turn's
// submission. A clean refusal and a dry run both require a fresh observation.
for (const first of ['dry-run', 'not-dispatched', 'non-final']) {
  let count = 0
  const t = fixture({ withInputTurn: true, receipt: { via: 'UIA.NoAutoFocus.Invoke' }, change (data, request) {
    if (request.expectPid) count++
    data.flat[1].name = count ? 'Receipt ' + count : initialLabel
  } })
  const send = t.cu.uiaAct
  await t.observe()
  if (first === 'dry-run') {
    t.cu.uiaAct = async () => ({ dryRun: true })
    const preview = await t.act({ ...click, finish: true })
    assert.equal(preview.dryRun, true)
    assert.equal(preview.finishStatus, 'released')
    t.newCycle()
  } else if (first === 'not-dispatched') {
    t.cu.uiaAct = async () => { throw Object.assign(Error('clean refusal'),
      { code: 'BACKGROUND_UNAVAILABLE', outcome: 'not-dispatched' }) }
    await assert.rejects(t.act({ ...click, finish: true }), { code: 'BACKGROUND_UNAVAILABLE', outcome: 'not-dispatched' })
  } else {
    const ordinary = await t.act({ ...click, finish: false })
    assert.equal(ordinary.finishStatus, undefined)
    assert.ok(!t.calls.includes('release'))
    assert.equal(ordinary.readback.elements[1].name, 'Receipt 1')
    assert.notEqual(ordinary.outcome, 'unconfirmed')
  }
  t.cu.uiaAct = send
  const observed = await t.observe()
  const result = await t.act({ action: 'invoke', target: observed.elements[1].target, finish: true })
  assert.equal(result.finishStatus, 'released')
  assert.notEqual(result.outcome, 'unconfirmed')
  const delivered = first === 'non-final' ? 2 : 1
  assert.equal(result.readback.elements[1].name, 'Receipt ' + delivered)
  assert.equal(t.calls.filter(c => c === 'invoke').length, delivered)
}
{
  let nextTicket = false
  const t = fixture({ withInputTurn: true, receipt: { via: 'UIA.NoAutoFocus.Invoke' }, change (data, request) {
    data.flat[1].name = nextTicket && request.expectPid ? businessReceipt : initialLabel
  } })
  await t.observe()
  const submitted = await t.act({ ...click, finish: true })
  assert.equal(submitted.outcome, 'unconfirmed')
  assert.equal(submitted.finishStatus, 'released')
  assert.deepEqual(t.calls, ['uia', 'invoke', 'uia', 'uia', 'release'])

  // A successful release can retire the worker. A new observation in the
  // same model turn is allowed but neither selector can resubmit the save.
  t.newCycle()
  t.cu.workerGeneration = 'two'
  const fresh = await t.observe()
  const byTarget = { action: 'invoke', target: fresh.elements[1].target }
  await assert.rejects(t.act(click), /BACKGROUND_UNCONFIRMED/)
  await assert.rejects(t.act(byTarget), /BACKGROUND_UNCONFIRMED/)
  assert.deepEqual(t.calls, ['uia', 'invoke', 'uia', 'uia', 'release', 'uia'])

  // Another model turn on the same Agent must start with a fresh binding.
  t.newTurn()
  t.newCycle()
  nextTicket = true
  await assert.rejects(t.act(byTarget), /TARGET_NOT_OBSERVED/)
  await t.observe()
  const saved = await t.act({ ...click, finish: true })
  assert.notEqual(saved.outcome, 'unconfirmed')
  assert.equal(saved.readback.elements[1].name, businessReceipt)
  assert.equal(saved.finishStatus, 'released')
  assert.deepEqual(t.calls.slice(6), ['uia', 'invoke', 'uia', 'release'])
}
await Promise.all(['immediate', 'delayed', 'late', 'missing', 'truncated', 'read-error', 'handoff'].map(async scenario => {
  let reads = 0
  const t = fixture({ receipt: { via: 'UIA.NoAutoFocus.Invoke' }, change (view, a) {
    const button = view.flat[1]
    button.name = initialLabel
    if (!a.expectPid) {
      if (scenario === 'late' && reads === 2) button.name = businessReceipt
      return
    }
    reads++
    if (scenario === 'immediate' || (scenario === 'delayed' && reads === 2)) {
      button.name = businessReceipt
      // Name changes may result in a refreshed opaque token for the same button.
      if (scenario === 'delayed') button.target = 'new-save-token'
    }
    if (scenario === 'truncated' && reads === 2) view.truncated = true
    if (scenario === 'read-error' && reads === 2) throw Error('provider unavailable')
    if (scenario === 'handoff' && reads === 1) setImmediate(() => { t.cu.cooperation = { active: true } })
  } })
  const expected = scenario === 'immediate' || scenario === 'delayed'
  await t.observe()
  const result = await t.act({ ...click, finish: expected })
  assert.equal(reads, ['immediate', 'handoff'].includes(scenario) ? 1 : 2, scenario)
  if (expected) {
    assert.equal(result.readback.elements[1].name, businessReceipt)
    assert.notEqual(result.outcome, 'unconfirmed')
    assert.equal(result.finishStatus, 'released')
    assert.equal(t.calls.at(-1), 'release')
  } else {
    assert.equal(result.outcome, 'unconfirmed', scenario)
    assert.ok(!JSON.stringify(result).includes(businessReceipt))
    if (scenario === 'handoff') t.cu.cooperation = { active: false }
    // Even if a receipt arrives after the bounded check, a fresh observation
    // cannot authorize a second submission in the same uncertain cycle.
    const observed = await t.observe()
    assert.equal(observed.elements[1].name, scenario === 'late' ? businessReceipt : initialLabel)
    await assert.rejects(t.act(click), /BACKGROUND_UNCONFIRMED/)
    await assert.rejects(t.act({ action: 'invoke', target: 'save-button' }), /BACKGROUND_UNCONFIRMED/)
  }
  assert.deepEqual(t.calls.filter(c => c !== 'uia' && c !== 'release'), ['invoke'], scenario)
}))
// A plausible receipt on another control cannot verify the original action.
// Keep the fresh observation available, but block repeat input by either alias.
const invalidButton = {
  missing: d => { d.flat.pop() },
  replaced: d => { d.flat[1].runtimeId = '42.8' },
  duplicate: d => { d.flat.push({ ...d.flat[1], target: 'another-token' }) },
  foreign: d => { d.flat[1].pid = 198 },
  role: d => { d.flat[1].role = 'Text' },
  id: d => { d.flat[1].automationId = 'Other' },
}
await Promise.all(Object.entries(invalidButton).flatMap(([name, change]) => [1, 2].flatMap(failedRead => [true, false].map(async final => {
  const scenario = name + ' on read ' + failedRead + ', final=' + final
  let reads = 0
  const t = fixture({ receipt: { via: 'UIA.NoAutoFocus.Invoke' }, change (data, a) {
    data.flat[1].name = initialLabel
    if (!a.expectPid || ++reads !== failedRead) return
    data.flat[1].name = businessReceipt
    change(data)
    data.count = data.flat.length
  } })
  await t.observe()
  const result = await t.act(final ? click : { ...click, finish: false })
  assert.equal(result.finishStatus, final ? 'released' : undefined, scenario)
  assert.equal(result.outcome, 'unconfirmed', scenario)
  assert.equal(reads, failedRead, scenario)
  assert.equal(result.readback?.elements[0].automationId, 'Note', scenario)
  if (name !== 'missing') assert.equal(result.readback.elements[1].name, businessReceipt, scenario)
  await t.observe()
  await assert.rejects(t.act(click), /BACKGROUND_UNCONFIRMED/)
  await assert.rejects(t.act({ action: 'invoke', target: 'save-button' }), /BACKGROUND_UNCONFIRMED/)
  assert.deepEqual(t.calls.filter(c => c !== 'uia'), final ? ['invoke', 'release'] : ['invoke'], scenario)
}))))
const interrupted = fixture({ failWrite: true })
await interrupted.observe()
await assert.rejects(interrupted.act(click), /uncertain/)
await assert.rejects(interrupted.act(click), /BACKGROUND_UNCONFIRMED/)
assert.deepEqual(interrupted.calls, ['uia', 'invoke'])
const lost = fixture({ failRelease: true })
await lost.observe()
const after = await lost.act({ ...click, finish: true })
assert.equal(after.finishStatus, 'unconfirmed')
assert.equal(after.readback.elements.length, 2)
assert.equal((await f.run('uia', { hwnd: 10, finish: true })).finishStatus, 'released')
// Known id is a shorthand for the unique native target in this exact cycle.
const edit = { hwnd: 10, id: 'Note', action: 'setValue', value: 'ok' }
// A successful edit can change a provider's display name and its next target.
const normal = fixture({ change: (d, a) => { if (a.expectPid) d.flat[0].target = 'fresh-observation' } })
await assert.rejects(normal.act(edit), /TARGET_NOT_OBSERVED/)
await normal.observe()
await assert.rejects(normal.act(click, {}), /TARGET_NOT_OBSERVED/)
await assert.rejects(normal.act({ ...edit, id: 'note' }), /TARGET_NOT_OBSERVED/)
await assert.rejects(normal.act({ ...edit, hwnd: 11 }), /TARGET_NOT_OBSERVED/)
await assert.rejects(normal.act({ ...edit, id: 'Save' }), /TARGET_NOT_OBSERVED/)
assert.equal((await normal.act(edit)).readback.elements[0].value, 'ok')
assert.equal((await normal.act({ action: 'invoke', target: 'save-button', finish: true })).finishStatus, 'released')
assert.deepEqual(normal.calls, ['uia', 'setValue', 'uia', 'invoke', 'uia', 'release'])
for (const invalidate of [t => t.newCycle(), t => { t.cu.workerGeneration = 'two' },
  t => { t.cu.cooperation = { inputEpoch: 2 } }, t => t.observe({ hwnd: 12 })]) {
  const t = fixture()
  const original = await t.observe()
  await invalidate(t)
  await t.observe({ snapshot: original.observation })
  await assert.rejects(t.act({ ...input, hwnd: 10 }), /TARGET_NOT_OBSERVED/)
  await assert.rejects(t.act(click), /TARGET_NOT_OBSERVED/)
  assert.equal(t.calls.some(c => c !== 'uia'), false)
}
for (const change of [d => d.flat.push({ ...d.flat[0], target: 'also-Note', runtimeId: '42.3' }),
  d => { d.truncated = true }, d => { d.hasUnreadableElements = true }, d => { d.flat[0].pid = 144 },
  d => { delete d.flat[0].target }, d => { d.flat[0].isPassword = null }, d => { delete d.flat[0].runtimeId }]) {
  const t = fixture({ change })
  await t.observe()
  await assert.rejects(t.act(edit), /TARGET_NOT_OBSERVED/)
  assert.deepEqual(t.calls, ['uia'])
}
for (const args of [{ targets: false }, { anchor: '2,3' }, { role: 'Edit' }, { name: 'note' }]) {
  const t = fixture()
  await t.observe(args)
  await assert.rejects(t.act(edit), /TARGET_NOT_OBSERVED/)
}
// Even if a write was submitted, the next save must wait for a complete
// readback of the same field. A later observation cannot unlock an unclear write.
for (const change of [d => { d.flat = [] }, d => { d.flat.shift() }, d => { d.truncated = true },
  d => { d.hasUnreadableElements = true }, d => { d.flat[0].value = 'wrong' }, d => { delete d.flat[0].value },
  d => { d.flat[0].pid = 144 }, d => { d.flat[0].isPassword = true }, d => { d.flat[0].runtimeId = '42.3' },
  d => { d.flat[0].automationId = 'Other' }, d => d.flat.push({ ...d.flat[0] })]) {
  const t = fixture({ change: (d, a) => { if (a.expectPid) change(d) } })
  await t.observe()
  const failed = await t.act(edit)
  assert.equal(failed.outcome, 'unconfirmed')
  assert.ok(failed.readback)
  await t.observe()
  await assert.rejects(t.act(click), /BACKGROUND_UNCONFIRMED/)
  assert.deepEqual(t.calls, ['uia', 'setValue', 'uia', 'uia'])
}
// A provider may issue new opaque targets for *every* field after a selection
// or edit. Only the current readback is authority for the next action.
function radioForm ({ selected = false, before, after, receipt, fail } = {}) {
  const t = fixture({ withInputTurn: true })
  const values = ['', '']
  let version = 0, selectedBefore
  t.cu.call = async (op, a) => {
    assert.equal(op, 'uia')
    assert.equal(a.hwnd, 10)
    assert.equal(a.targets, true)
    if (version) assert.equal(a.expectPid, 133)
    t.calls.push(op)
    const data = { hwnd: 10, pid: 133, count: 4, truncated: false, flat: [
      { role: 'RadioButton', automationId: 'Choice', isSelected: selected },
      { role: 'Edit', automationId: 'One', isPassword: false, value: values[0] },
      { role: 'Edit', automationId: 'Two', isPassword: false, value: values[1] },
      { role: 'Button', automationId: 'Commit' }
    ].map((e, i) => ({ ...e, pid: 133, runtimeId: 'rt.' + i, target: version + '-' + i })) }
    if (!version) before?.(data)
    else after?.(data)
    return data
  }
  t.cu.uiaAct = async a => {
    t.calls.push(a.action)
    assert.equal(a.backgroundOnly, true)
    assert.equal(a.requireUnique, true)
    assert.equal(a.hwnd, 10)
    assert.equal(a.automationId, undefined)
    if (a.action === 'select') {
      assert.deepEqual(a, { action: 'select', hwnd: 10, target: '0-0', backgroundOnly: true, requireUnique: true })
      if (fail) throw Object.assign(Error('selection unknown'), { outcome: 'unknown' })
      selectedBefore = selected
      selected = true
    } else {
      assert.equal(a.target, version + '-' + version)
      if (a.action === 'setValue') values[version - 1] = a.value
      else assert.equal(a.action, 'invoke')
    }
    version++
    return { action: a.action, actionHwnd: 10, actionPid: 133, backgroundOnly: true, foreground: 'background-sampled',
      resolution: { target: a.target, mode: 'runtime-id', rebound: false },
      ...(a.action === 'select' && { isSelected: selected, changed: !selectedBefore, ...receipt }) }
  }
  return t
}
const selectRadio = { hwnd: 10, id: 'Choice', action: 'select' }
for (const selected of [false, true]) {
  const t = radioForm({ selected })
  assert.deepEqual(t.defs.get('computer_uia_act').parameters.action.enum, ['setValue', 'select', 'invoke'])
  await assert.rejects(t.act(selectRadio), /TARGET_NOT_OBSERVED/)
  await t.observe()
  await assert.rejects(t.act(selectRadio, {}), /TARGET_NOT_OBSERVED/)
  for (const extra of [{ hwnd: 11 }, { id: 'One' }, { id: 'Commit' }])
    await assert.rejects(t.act({ ...selectRadio, ...extra }), /TARGET_NOT_OBSERVED/)
  for (const extra of [{ target: '0-0' }, { target: '' }, { id: 1 }, { name: '' }, { anchor: '1,2' }, { role: 'RadioButton' },
    { value: 'true' }, { finish: true }, { rebind: true }, { backgroundOnly: false }])
    await assert.rejects(t.act({ ...selectRadio, ...extra }), /BACKGROUND_SCOPE/)
  const choice = await t.act(selected ? { target: '0-0', action: 'select', finish: false } : selectRadio)
  assert.equal(choice.finishStatus, undefined)
  assert.equal(choice.outcome, undefined)
  assert.equal(choice.changed, !selected)
  assert.equal(choice.readback.elements[0].isSelected, true)
  assert.deepEqual(choice.readback.elements.slice(1, 3).map(e => e.target), ['1-1', '1-2'])
  await assert.rejects(t.act({ action: 'setValue', target: '0-1', value: 'a' }), /TARGET_NOT_OBSERVED/)
  const first = await t.act({ action: 'setValue', target: choice.readback.elements[1].target, value: 'a' })
  assert.equal(first.readback.elements[1].value, 'a')
  await assert.rejects(t.act({ action: 'setValue', target: '1-2', value: 'b' }), /TARGET_NOT_OBSERVED/)
  const second = await t.act({ action: 'setValue', hwnd: 10, target: first.readback.elements[2].target, value: 'b' })
  assert.deepEqual(second.readback.elements.slice(1, 3).map(e => e.value), ['a', 'b'])
  assert.equal((await t.act({ action: 'invoke', target: second.readback.elements[3].target })).finishStatus, 'released')
  assert.deepEqual(t.calls, ['uia', 'select', 'uia', 'setValue', 'uia', 'setValue', 'uia', 'invoke', 'uia', 'release'])
}
for (const before of [d => { delete d.flat[0].isSelected }, d => { d.flat[0].isSelected = 'false' },
  d => { d.flat[0].role = 'ListItem' }, d => { d.flat[0].pid++ },
  d => { d.flat.push({ ...d.flat[0], automationId: 'Duplicate', target: 'other' }) }]) {
  const t = radioForm({ before })
  await t.observe()
  await assert.rejects(t.act({ action: 'select', target: '0-0' }), /TARGET_NOT_OBSERVED/)
  assert.deepEqual(t.calls, ['uia'])
}
for (const options of [{ fail: true }, { receipt: { changed: false } }, { receipt: { isSelected: false } },
  ...[d => { d.pid++ }, d => { d.flat[0].isSelected = false }, d => { delete d.flat[0].isSelected },
    d => { d.flat[0].role = 'Button' }, d => { d.flat[0].pid++ }, d => { d.flat[0].runtimeId = 'changed' },
    d => { d.flat[0].automationId = 'changed' }, d => { delete d.flat[0].target },
    d => { d.flat.push({ ...d.flat[0] }) }, d => { d.flat[1].target = d.flat[0].target },
    d => { d.truncated = true }, d => { d.hasUnreadableElements = true }
  ].map(after => ({ after }))]) {
  const t = radioForm(options)
  await t.observe()
  if (options.fail) await assert.rejects(t.act(selectRadio), /selection unknown/)
  else assert.equal((await t.act(selectRadio)).outcome, 'unconfirmed')
  t.newCycle()
  await assert.rejects(t.act(selectRadio), /BACKGROUND_UNCONFIRMED/)
  await assert.rejects(t.act({ hwnd: 10, id: 'Commit', action: 'invoke' }), /BACKGROUND_UNCONFIRMED/)
  assert.deepEqual(t.calls.filter(c => c !== 'uia'), ['select'])
}

// Text-only access never authorizes a new target. A completed intermediate
// read in a different app can leave the single current form binding intact.
for (const mode of ['ok', 'exact-id', 'same', 'final', 'handoff', 'epoch', 'cycle', 'empty', 'truncated', 'replaced', 'overlap']) {
  const t = fixture(), hwnd = mode === 'same' ? 10 : 20
  const provider = t.cu.call
  const original = await t.observe()
  let inspected = 0
  t.cu.call = async (op, a) => {
    if (op === 'windows') {
      assert.equal(a.inspectHwnd, hwnd)
      return { window: { hwnd, pid: 200, active: false, minimized: false, class: 'Chrome_WidgetWin_1',
        title: mode === 'replaced' ? String(++inspected) : 'Reference', rect: { x: 0, y: 0, width: 100, height: 100 } },
        ownedPopups: [], hitSamples: Array.from({ length: 9 }, () => ({ target: true, receiver: hwnd, x: 20, y: 20 })) }
    }
    if (!a.coveredDocument) return provider(op, a)
    assert.deepEqual(a, { hwnd, expectPid: 200, coveredDocument: true })
    if (mode === 'handoff') t.cu.stopped = true
    if (mode === 'epoch') t.cu.workerGeneration = 'replacement'
    if (mode === 'cycle') t.newCycle()
    if (mode === 'overlap') {
      await assert.rejects(t.act(input), /TARGET_NOT_OBSERVED/)
      await t.observe({ hwnd: 12 })
    }
    return { hwnd, pid: 200, documentOnly: true, truncated: mode === 'truncated', hasUnreadableElements: false,
      flat: mode === 'empty' ? [] : [{ pid: 200, role: 'Text', target: 'not-authority', isPassword: false, isOffscreen: false,
        rectValid: true, intersectsVirtualScreen: true, rect: { x: 10, y: 10, width: 25, height: 20 }, name: 'Data' }] }
  }
  const read = t.observe({ hwnd, visibleText: true, finish: mode === 'final' })
  if (['handoff', 'epoch', 'truncated', 'replaced'].includes(mode)) await assert.rejects(read, /UIA_READ_STOPPED|STALE_SNAPSHOT/)
  else await read
  t.cu.stopped = false
  await assert.rejects(t.act({ action: 'setValue', target: 'not-authority', value: 'ok' }), /TARGET_NOT_OBSERVED/)
  if (mode === 'ok' || mode === 'exact-id') {
    const changed = await t.act(mode === 'ok' ? input : edit)
    assert.equal(changed.readback.elements[0].value, 'ok')
    assert.deepEqual(t.calls, ['uia', 'setValue', 'uia'])
  } else {
    await t.observe({ snapshot: original.observation })
    await assert.rejects(t.act({ ...input, hwnd: 10 }), /TARGET_NOT_OBSERVED/)
    assert(!t.calls.includes('setValue'))
  }
}
// Oversized, unanchored form queries are reduced before the first dispatch.
// The original control binding is discarded. Even apparently complete output
// from the reduced search cannot authorize an edit, selection or submit.
for (const [request, effective] of [
  [{ actions: true, budgetMs: 5000, depth: 10, maxNodes: 300 }, { depth: 6, maxNodes: 300 }],
  [{ depth: 7 }, { depth: 6, maxNodes: 120 }],
  [{ maxNodes: 301, depth: 2 }, { depth: 2, maxNodes: 300 }],
  [{ depth: 8, maxNodes: 500, id: 'Note', targets: false }, { depth: 6, maxNodes: 300 }]
]) for (const truncated of [false,true]) {
  let seen
  const t = fixture({ change (view, args) {
    seen = args
    view.truncated = truncated
    view.hasUnreadableElements = truncated
    view.budget = { depth: args.depth, maxNodes: args.maxNodes, truncatedReasons: truncated ? ['depth'] : [] }
  } })
  const previous = await t.observe()
  const args = Object.freeze({ ...request, hwnd: 10, since: previous.observation })
  const result = await t.run('uia', args)
  assert.equal(seen.hwnd, 10)
  assert.equal(seen.anchor, undefined)
  assert.equal(seen.depth, effective.depth)
  assert.equal(seen.maxNodes, effective.maxNodes)
  assert.equal(seen.actions, request.actions === true)
  assert.equal(seen.budgetMs, request.budgetMs ?? 1200)
  assert.equal(seen.automationId, request.id)
  assert.equal(seen.targets, request.targets ?? true)
  assert.equal(result.resetReason, 'scope-narrowed')
  assert.equal(result.readOnly, true)
  assert.equal(result.targetsValid, false)
  assert.deepEqual(result.scopeLimited, { requested: { depth: request.depth ?? 6, maxNodes: request.maxNodes ?? 120 }, effective })
  assert.equal(result.truncated, truncated)
  assert.equal(result.hasUnreadableElements, truncated)
  assert.deepEqual(result.budget.truncatedReasons, truncated ? ['depth'] : [])
  assert.ok(result.elements.every(e => !Object.hasOwn(e, 'target')))
  assert.equal(result.observation, undefined)
  assert.match(result.note, /ID uniqueness/)
  const rendered = t.defs.get('computer_uia').output.render(args, result)
  assert.deepEqual(JSON.parse(rendered[0].text).scopeLimited, result.scopeLimited)
  await assert.rejects(t.act(edit), /TARGET_NOT_OBSERVED/)
  await assert.rejects(t.act(input), /TARGET_NOT_OBSERVED/)
  await assert.rejects(t.act(click), /TARGET_NOT_OBSERVED/)
  assert.deepEqual(t.calls, ['uia','uia'])
  await t.observe({ snapshot: previous.observation })
  await assert.rejects(t.act(input), /TARGET_NOT_OBSERVED/)
}
for (const extra of [{ depth: 9.5 }, { depth: '10' }, { maxNodes: null }, { maxNodes: 9 },
  { depth: 12, maxNodes: 301.5 }, { depth: 1e40 }, { depth: 9, anchor: ' ' },
  { depth: 10, hwnd: '10' }, { depth: 9, at: '' }, { depth: 9, at: '1,2' }]) {
  const t = fixture()
  await assert.rejects(t.observe(extra))
  assert.deepEqual(t.calls, [])
}
for (const alter of [d => { d.hwnd++ }, d => { delete d.pid }, d => { delete d.truncated },
  d => { d.budget = { depth: 9, maxNodes: 120 } }]) {
  const t = fixture({ change: alter })
  await assert.rejects(t.observe({depth: 9}), /STALE_SNAPSHOT/)
  await assert.rejects(t.act(input), /TARGET_NOT_OBSERVED/)
  assert.deepEqual(t.calls,['uia'])
}
{
  const t = fixture({ change (d, a) { if (a.anchor) assert.equal(a.depth, 10) } })
  const anchored = await t.observe({ depth: 10, anchor: '10,20' })
  assert.equal(anchored.scopeLimited, undefined)
  await assert.rejects(t.act(edit), /TARGET_NOT_OBSERVED/)
  const ordinary = await t.observe({ depth: 6, maxNodes: 300 })
  assert.equal(ordinary.scopeLimited, undefined)
  assert.equal((await t.act(edit)).readback.elements[0].value, 'ok')
}
{
  const standard = fixture({ strictBackground: false, change (d, a) {
    assert.equal(a.depth, 10)
    assert.equal(a.maxNodes, 500)
    throw Error('UIA_ANCHOR_REQUIRED')
  } })
  await assert.rejects(standard.observe({ depth: 10, maxNodes: 500 }), /UIA_ANCHOR_REQUIRED/)
  assert.deepEqual(standard.calls, ['uia'])
  for (const [name, param] of [['uia','at'], ['state','appQuery'], ['state','depth'], ['shot','preset'], ['shot','region']]) {
    const key = 'computer_' + name
    assert.ok(standard.defs.get(key).parameters[param])
    assert.equal(f.defs.get(key).parameters[param], undefined)
  }
  assert.match(f.defs.get('computer_uia').description, /form directly with \{hwnd\}/)
  assert.match(f.defs.get('computer_state').description, /Never enumerate/)
  assert.match(f.defs.get('computer_uia').description, /Omit finish if input follows/)
  assert.match(f.defs.get('computer_uia_act').description, /last field before a button/)
  assert.match(f.defs.get('computer_uia_act').parameters.finish.description, /Never use true before a planned submit/)
  const skill = readFileSync(new URL('../skills/windows-computer-use-plus/SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /Skip window enumeration and app search/)
  assert.match(skill, /order requested by the user/)
}
// Simulate a form, a read-only reference document, and one more inspection
// of that document's controls. Every write must still use the original
// native token. No selector lookup or additional UIA query may precede it.
function crossForm ({ form, reference, withInputTurn = true, pid = 200, fail = false } = {}) {
  const t = fixture({ withInputTurn, change: form })
  const provider = t.cu.call, write = t.cu.uiaAct
  t.cu.call = async (op,a) => {
    if (a.hwnd === 10) return provider(op,a)
    t.calls.push(op)
    if (op === 'windows') {
      assert.equal(a.inspectHwnd,20)
      return { window: { hwnd: 20, pid, active: false, minimized: false, class: 'Chrome_WidgetWin_1',
        title: 'Reference', rect: { x: 0, y: 0, width: 100, height: 100 } }, ownedPopups: [],
        hitSamples: Array.from({length:9}, () => ({ target: true, receiver: 20, x: 20, y: 20 })) }
    }
    assert.equal(op, 'uia')
    const text = { role: 'Text', pid, runtimeId: 'ref.1', automationId: 'Note', name: 'Reference',
      isOffscreen: false, isPassword: false, rectValid: true, intersectsVirtualScreen: true,
      rect: { x: 12, y: 12, width: 30, height: 15 } }
    const response = { hwnd: a.hwnd, pid, truncated: false, hasUnreadableElements: false, count: 1, flat: [text] }
    if (a.coveredDocument) return { ...response, documentOnly: true }
    if (a.targets) text.target = 'reference-only'
    await reference?.(response, t)
    return response
  }
  t.cu.uiaAct = async a => {
    assert.equal(a.hwnd,10)
    assert.equal(a.target,'observed')
    assert.equal(a.automationId,undefined)
    assert.equal(a.allowRebind,false)
    assert.equal(a.requireUnique,true)
    if (fail) {
      t.calls.push('stale-target')
      throw Object.assign(Error('TARGET_STALE'), { outcome:'not-dispatched' })
    }
    return write(a)
  }
  t.reference = (args={}) => t.observe({hwnd:20,...args})
  return t
}
for (const readText of [true,false]) {
  const t = crossForm()
  await t.observe()
  if (readText) await t.reference({visibleText:true})
  const ref = await t.reference()
  assert.equal(ref.previousWindowNote,undefined)
  const changed = await t.act({...edit,finish:false})
  assert.equal(changed.readback.elements[0].value,'ok')
  assert.deepEqual(t.calls,['uia',...(readText?['windows','uia','windows']:[]),'uia','setValue','uia'])
}
for (const change of [d => { d.truncated=true }, d => { d.hasUnreadableElements=true },
  d => { d.budget={truncatedReasons:['depth']} }, d => { d.budget={incompleteChildLists:1} },
  d => { d.pid++; d.flat[0].pid++ }, d => { d.flat=[]; d.count=0 }, d => { d.count++ }]) {
  const t = crossForm({reference:change})
  await t.observe()
  await t.reference({visibleText:true})
  assert.match((await t.reference()).previousWindowNote,/Read the form again/)
  await assert.rejects(t.act(edit),/TARGET_NOT_OBSERVED/)
  assert(!t.calls.includes('setValue'))
}
for (const args of [{depth:10},{targets:false},{role:'Text'},{name:'Reference'},{id:'Note'},{anchor:'1,2'}]) {
  const t = crossForm()
  await t.observe()
  assert.match((await t.reference(args)).previousWindowNote,/Read the form again/)
  await assert.rejects(t.act(edit),/TARGET_NOT_OBSERVED/)
}
for (const options of [{withInputTurn:false}, {pid:133}, {reference:d=>{d.flat[0].target='observed'}},
  ...[d=>{d.truncated=true},d=>{d.hasUnreadableElements=true},d=>{d.flat[0].isPassword=true},
    d=>{delete d.flat[0].target},d=>{delete d.flat[0].runtimeId},d=>{d.flat[1].automationId='Note'},
    d=>{d.flat[1].runtimeId=d.flat[0].runtimeId},d=>{d.flat[1].target=d.flat[0].target}
  ].map(form=>({form}))]) {
  const t = crossForm(options)
  await t.observe()
  await t.reference()
  await assert.rejects(t.act(edit),/TARGET_NOT_OBSERVED/)
  assert.deepEqual(t.calls,['uia','uia'])
}
for (const invalidate of [t=>t.newTurn(),t=>t.newCycle(),t=>{t.cu.workerGeneration='two'},
  t=>{t.cu.cooperation={inputEpoch:1}},t=>{t.cu.cooperation={revision:2}},t=>{t.cu.stateSeq=4},
  t=>{t.cu.officialRevision=1},t=>t.reference({hwnd:30}),t=>t.reference({visibleText:true}),
  (t,v)=>t.observe({snapshot:v.observation}),t=>t.run('ctrl',{action:'backend'})]) {
  const t = crossForm()
  const original = await t.observe()
  await t.reference()
  await invalidate(t,original)
  await assert.rejects(t.act(edit),/TARGET_NOT_OBSERVED/)
  assert(!t.calls.includes('setValue'))
}
for (const args of [input,{...input,hwnd:10},{...edit,id:'note'},{...edit,hwnd:11},
  {hwnd:10,id:'Save',action:'invoke'},{hwnd:10,id:'Note',action:'select'},{...edit,anchor:'1,2'}]) {
  const t = crossForm()
  await t.observe()
  await t.reference()
  await assert.rejects(t.act(args),/TARGET_NOT_OBSERVED/)
  await assert.rejects(t.act(edit),/TARGET_NOT_OBSERVED/)
  assert.deepEqual(t.calls,['uia','uia'])
}
{
  const t = crossForm({fail:true})
  await t.observe()
  await t.reference()
  await assert.rejects(t.act(edit,{}),/TARGET_NOT_OBSERVED/)
  await assert.rejects(t.act(edit),/TARGET_STALE/)
  await assert.rejects(t.act(edit),/TARGET_NOT_OBSERVED/)
  assert.deepEqual(t.calls,['uia','uia','stale-target'])
}
for (const scenario of ['error','overlap','finish','handoff']) {
  const t = crossForm({reference:async(d,u)=>{
    if (scenario==='error') throw Error('read failed')
    if (scenario==='overlap') await assert.rejects(u.act(edit),/TARGET_NOT_OBSERVED/)
    if (scenario==='handoff') u.cu.stopped=true
  }})
  await t.observe()
  const ref=t.reference({finish:scenario==='finish'})
  if (scenario==='handoff'||scenario==='error') await assert.rejects(ref,/read failed|UIA_READ_STOPPED/)
  else await ref
  t.cu.stopped=false
  await assert.rejects(t.act(edit),/TARGET_NOT_OBSERVED/)
  assert(!t.calls.includes('setValue'))
}
// A tool waiting to dispatch must not keep its claim across another step.
{
  const t = crossForm()
  await t.observe()
  await t.reference()
  t.cu.waitInputReady = () => t.run('ctrl',{action:'backend'})
  await assert.rejects(t.act(edit),/TARGET_NOT_OBSERVED/)
  assert.deepEqual(t.calls,['uia','uia'])
}
console.log('ok strict standalone scope, ids, cycle binding, edit, radio selection, cross-window reads, handoff, no replay, release and read-only range limits')
