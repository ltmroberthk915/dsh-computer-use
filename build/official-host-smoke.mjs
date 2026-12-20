// Optional Windows integration test. Run with DSHC_SDK pointing at a directory
// containing matching DSH packages under node_modules and DSHC_NATIVE at a
// private copy of the Windows helper. Set DSHC_FIXTURE to click or invoke.
// Set DSHC_ENTRY=program to exercise the host's standalone cua_run_code runtime.
// Optional DSHC_INTERRUPT=panic|exit|handoff holds back a real native reply.
// If startup fails with NATIVE_IO / Windows Job error 1314, use a dedicated
// subdirectory of the user's local Temp for both TEMP/TMP and the helper copy.
// Run while Desktop is closed so the official broker belongs to the private desktop.
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { requirePrivateDesktop } from './private-desktop-test.mjs'

requirePrivateDesktop(import.meta.filename, { timeoutMs: 55000 })
const taskList = execFileSync(path.join(process.env.WINDIR, 'System32/tasklist.exe'),
  ['/FI', 'IMAGENAME eq dsh-cua-windows.exe', '/FO', 'CSV', '/NH'], { windowsHide: true, encoding: 'utf8' })
assert(!taskList.toLowerCase().includes('dsh-cua-windows.exe'), 'Close DSH before the isolated test')
const sdk = createRequire(path.resolve(process.env.DSHC_SDK, 'package.json'))
const load = name => import(pathToFileURL(sdk.resolve('@deepseek-ai/' + name)))
const { Context } = await load('cordis')
const { ToolExecutionPipeline } = await load('dsh-tools/pipeline')
const { connectCua } = await load('dsh-cua/bridge')
const { ComputerUseRegistry } = await load('dsh-computer-use')
const { default: Tools } = await load('dsh-tools')
const { default: Subprocess } = await load('dsh-subprocess-local')
const native = await load('dsh-cua-windows')
const dir = path.dirname(process.env.DSH_COMPUTER_USE_OWNER_FILE)
const program = process.env.DSHC_ENTRY === 'program'
const source = process.env.DSHC_PACKAGE ?? path.join(import.meta.dirname, '..')
const { ComputerUse } = await import(pathToFileURL(path.join(source, 'lib/core/index.js')))
const { installCuaCoordinator, classifyCua } = await import(pathToFileURL(path.join(source, 'lib/official-cua.js')))
const method = process.env.DSHC_FIXTURE
assert(['click', 'invoke'].includes(method))
const interruption = process.env.DSHC_INTERRUPT || ''
assert(['', 'panic', 'exit', 'handoff'].includes(interruption))
const exe = path.join(dir, 'DshFourFixture.exe'), win = path.join(dir, 'hwnd'), clicked = path.join(dir, 'counter')
const framework = path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319')
const refs = method === 'click' ? ['/r:System.Drawing.dll', '/r:System.Windows.Forms.dll']
  : ['/lib:' + path.join(framework, 'WPF'), '/r:WindowsBase.dll', '/r:PresentationCore.dll', '/r:PresentationFramework.dll', '/r:System.Xaml.dll', '/r:UIAutomationTypes.dll']
execFileSync(path.join(framework, 'csc.exe'), ['/nologo', '/target:winexe', ...refs, '/out:' + exe,
  path.join(import.meta.dirname, 'cua-' + method + '.cs')], { windowsHide: true })
const child = spawn(exe, [win, clicked], { windowsHide: false, stdio: 'ignore' })
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const ctx = new Context()
const agent = { inbox: { nextStep: [], nextTurn: [] }, id: 'isolated', session: { id: 'test', header: { origin: 'user' }, append () {} }, ctx }
ctx.provide('agents', { list: () => [agent], get: id => id === agent.id ? agent : undefined, turnBoundaryOf: () => ({ openTurnStartSeq: 1, lastTurn: 1 }) })
ctx.provide('systemPrompt', { tools () {}, getSectionOrder: () => 1, section: () => () => {}, register: () => () => {} })
for (const plugin of [Subprocess, Tools, ComputerUseRegistry]) await ctx.plugin(plugin).await()
let asked = 0, approved = 0, allowed = false
ctx.provide('approval', { async request (request) {
  assert.equal(request.toolName, 'cua')
  assert.match(request.reason, /getApp/)
  approved++
  return 'allowed-once'
} })
ctx.provide('userQuestions', { async ask ({ questions: [q] }) {
  assert.equal(q.id, 'cua-app-access')
  assert.match(q.intent.subject.name, /^DshFourFixture(?:\.exe)?$/)
  asked++
  return { answers: [{ id: q.id, selected: [allowed ? 'Allow for this session' : 'Deny'] }] }
} })
if (program) {
  // Only the fixed, local fixture checks below enter this ephemeral runtime.
  ctx.provide('workingDirectory', { ensure: async () => dir })
  ctx.provide('fs', { processPathFromHostPath: value => value })
  ctx.provide('sandbox', { confine: async () => { throw Error('no sandbox in this fixture') } })
  ctx.provide('sandboxPolicy', { defaultMode: 'danger-full-access',
    resolve: () => ({ mode: 'danger-full-access', sessionId: 'test', workspaceRoot: dir }) })
  await ctx.inject(['tools', 'systemPrompt'], scope => { agent.ctx = scope }).await()
}
const layer = ctx.plugin(native, { agentPreset: program ? 'ptc' : false, helperPath: process.env.DSHC_NATIVE,
  connectTimeoutMs: 10000, graceMs: 2000, timeoutMs: 12000, recentActivityWindowMs: 'off' })
await layer.await()
if (program) await ctx.parallel('agent/created', { agent })
const entry = program ? 'cua_run_code' : 'cua'
let acknowledged = !program
const tool = ctx.tools.registered(entry, agent)
assert(tool)
const receipts = [], prepares = [], events = [], audit = []
ctx.on('cua/operation-submit', e => receipts.push(e))
ctx.on('cua/operation-prepare', e => prepares.push(e))
const cu = new ComputerUse()
cu.on('action', e => events.push(e.op))
const coord = installCuaCoordinator(ctx, {
  cu, config: { automationMode: 'autonomous' },
  claimOf: () => ({ sessionKey: agent.id, turn: allowed ? 2 : 1 }),
  hooks: { onStart () {}, onEnd () {}, assertOwnership () {}, contextOf: () => ({}), askBlocked: () => null },
  ensureCycle: async () => ({}), checkSkill: () => acknowledged ? null : 'FIXTURE_REQUIRES_RECEIPT', approval: () => ({}), audit: e => audit.push(e),
})
// This handler is inside the coordinator. Verify that the action took effect
// before signalling, without altering any provider output or replaying input.
let late = 0
if (interruption) ctx.on('tools/execute', async (exec, next) => {
  const result = await next()
  if (exec.name !== 'cua' || exec.arguments?.method !== method || result?.isError) return result
  assert.equal(++late, 1)
  for (let j = 0; j < 50 && !fs.existsSync(clicked); j++) await delay(50)
  assert.equal(fs.readFileSync(clicked, 'utf8'), '1')
  if (interruption === 'handoff') {
    // Inject just the event, never OS keystrokes, movement, or input hooks.
    cu.cooperation = { ...cu.cooperation, active: true }
    cu.emit('handoff', cu.cooperation)
  } else {
    await cu[interruption]('private late result test')
  }
  assert(exec.signal.aborted)
  return result
})
const pipeline = new ToolExecutionPipeline(ctx, { get: () => tool })
let serial = 0
const call = async args => {
  const e = await pipeline.prepare({ name: entry, callId: String(++serial), rootCallId: 'root', agent, arguments: args, signal: new AbortController().signal })
  if (e.kind !== 'dispatch') throw Error(e.result?.error?.message || e.kind)
  const out = await pipeline.dispatch(e.exec)
  if (out.result.isError) throw Error(out.result.error.message)
  return out.result.value
}
const api = connectCua(() => call)
const run = (fn, ...args) => call({ description: 'Check the private fixture', code:
  'await (' + fn.toString() + ')(cua, ...' + JSON.stringify(args) + ')' })
const expectResult = fn => interruption ? assert.rejects(fn, /CUA_INTERRUPTED/) : fn()
try {
  for (let i = 0; i < 80 && !fs.existsSync(win); i++) await delay(60)
  assert(fs.existsSync(win))
  const hwnd = fs.readFileSync(win, 'utf8')
  assert.equal(coord.backend({ agent }).entry, entry)
  if (program) {
    const select = async (cua, app) => { await cua.getApp(app) }
    await assert.rejects(run(select, exe), /FIXTURE_REQUIRES_RECEIPT/)
    assert.equal(asked, 0)
    assert.equal(approved, 0)
    acknowledged = true
    await assert.rejects(run(select, exe), /DENIED|denied/i)
    assert.equal(asked, 1)
    assert(!fs.existsSync(clicked))
    allowed = true
    await expectResult(() => run(async (cua, exe, hwnd, method) => {
      const caps = await cua.getCapabilities()
      if (caps.platform !== 'windows' || caps.systemInput !== false || caps.methods.length !== 25) throw Error('unexpected capabilities')
      const row = (await cua.listApps()).find(x => x.displayName === 'DshFourFixture' && x.id === exe)
      if (!row) throw Error('private fixture missing')
      const app = await cua.getApp(row.id)
      const ws = await app.getWindows()
      if (!ws.some(x => x.title === 'DshFourFixture' && x.windowId === hwnd)) throw Error('wrong window')
      const win = await app.getWindow(hwnd)
      const tree = await win.getAccessibilityTree({ details: true })
      const id = tree.match(/\[([^\]]+)\] Button[^"\n]*"Local check" automationId="OnlyAction"/)?.[1]
      if (!id) throw Error('wrong control')
      await win[method](id)
      for (let i = 0; i < 6; i++) {
        const after = await win.getAccessibilityTree({ details: true })
        if (after.includes('"Finished 1" automationId="OnlyAction"')) return
      }
      throw Error('no readback')
    }, exe, hwnd, method))
  } else {
    const caps = await api.getCapabilities()
    assert.equal(caps.platform, 'windows')
    assert.equal(caps.systemInput, false)
    assert.equal(caps.methods.length, 25)
    for (const name of caps.methods) classifyCua({ method: name, params: {} })
    const only = (await api.listApps()).find(x => x.displayName === 'DshFourFixture' && x.id === exe)
    assert(only)
    // Exercise the real provider's denial with a simulated user in this private Context only.
    await assert.rejects(api.getApp(only.id), /DENIED|denied/i)
    assert.equal(asked, 1)
    assert(!fs.existsSync(clicked))
    allowed = true
    const app = await api.getApp(only.id)
    const match = (await app.getWindows()).find(x => x.title === 'DshFourFixture' && x.windowId === hwnd)
    assert(match)
    const w = await app.getWindow(hwnd)
    const tree = await w.getAccessibilityTree({ details: true })
    const id = tree.match(/\[([^\]]+)\] Button[^"\n]*"Local check" automationId="OnlyAction"/)?.[1]
    assert(id)
    await expectResult(() => w[method](id))
    if (!interruption) {
      for (let j = 0; j < 50 && !fs.existsSync(clicked); j++) await delay(50)
      await delay(160)
      const after = await w.getAccessibilityTree({ details: true })
      assert(after.includes('"Finished 1" automationId="OnlyAction"'))
    }
  }
  assert.equal(fs.readFileSync(clicked, 'utf8'), '1')
  const sent = receipts.filter(e => e.method === method)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].target.windowId, hwnd)
  await sent[0].finished
  assert.equal(prepares.filter(e => e.method === method).length, 1)
  assert.equal(late, interruption ? 1 : 0)
  assert.equal(coord.backend({ agent }).last.outcome, interruption ? 'unconfirmed' : 'returned')
  assert.equal(coord.backend({ agent }).completed, interruption ? 1 : 2)
  assert.equal(asked, 2)
  assert.equal(approved, 2)
  assert(events.includes('cuaPrepare'))
  assert(!events.some(e => e === method))
  assert(!JSON.stringify(audit).includes('DshFourFixture'))
  console.log('PASS isolated Windows DSH', entry, method, '1 action,',
    interruption ? interruption + ' interrupted late success, unconfirmed' : 'readback',
    '25 methods, consent denied then granted, systemInput off')
} finally {
  await cu.kill({ unload: true })
  await layer.dispose()
  child.kill()
  await ctx.fiber.dispose()
}
