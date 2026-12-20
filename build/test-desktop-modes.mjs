// Scoped tool registry and action boundary. No host, worker or UI is started.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ACTIVATION_TOOL, EXTENSION_SKILL, installToolExposure } from '../lib/exposure.js'
import { registerTools } from '../lib/tools.js'
import { ACK_HINT, REQUIRED_PHRASE } from '../lib/skill-gate.js'

const noop = () => {}
const manual = readFileSync(new URL('../skills/windows-computer-use-plus/SKILL.md', import.meta.url), 'utf8')
assert.equal(EXTENSION_SKILL, 'windows-computer-use-plus')
assert.match(manual, /^name: windows-computer-use-plus$/m)
assert.ok(manual.includes(REQUIRED_PHRASE))
assert.ok(!ACK_HINT.includes(REQUIRED_PHRASE), 'a denial should direct the Agent to read the extension manual')

function registry () {
  const map = new Map()
  return {
    map, get: name => map.get(name),
    register: def => {
      assert.ok(!map.has(def.name))
      map.set(def.name, def)
      return () => map.delete(def.name)
    },
    guard: () => noop,
  }
}

function setup (desktopMode, enabled) {
  const listeners = new Map()
  const ctx = { tools: registry(), on: (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name) }, effect: noop }
  const agent = { ctx: { tools: registry() } }
  const exec = { agent }
  let opened = 0
  const calls = []
  const cu = {
    panic: async () => { calls.push('stop'); return {} },
    exit: async () => { calls.push('exit'); return {} },
    calibrate: async () => assert.fail('calibration should be unreachable'),
    selfTest: async () => assert.fail('unknown actions must not reach self-test'),
  }
  const definitions = []
  const defineTool = d => d
  registerTools({ ctx, cu, desktopMode, config: { desktopMode }, defineTool,
    ensureCycle: async () => { opened++ }, register: d => definitions.push(d),
    hooks: { releaseCycle: async () => { calls.push('release'); return {} } } })
  const exposure = installToolExposure({ ctx, desktopMode, enabled, definitions, defineTool,
    readSkill: () => manual, scopeOf: a => a === agent.ctx ? agent : null })
  const post = name => listeners.get('tools/post-execute')?.({ agent, name: 'skill', arguments: { name } },
    { isError: false }, async () => ({ kind: 'accept' }))
  const activate = () => ctx.tools.get(ACTIVATION_TOOL).execute({}, exec)
  const ctrl = (action, extra) => ctx.tools.get('computer_ctrl').execute({ action, ...extra }, exec)
  return { ctx, agent, definitions, post, activate, ctrl, calls, opened: () => opened, dispose: exposure.dispose }
}

for (const enabled of [true, false]) {
  const h = setup('enhanced', enabled)
  assert.deepEqual(h.definitions.map(d => d.name).sort(), ['computer_ask', 'computer_ctrl'])
  assert.deepEqual([...h.ctx.tools.map.keys()].sort(), ['computer_ask', 'computer_ctrl', ACTIVATION_TOOL])
  const parameters = h.ctx.tools.get('computer_ctrl').parameters
  assert.deepEqual(parameters.action.enum, ['backend', 'acknowledge', 'release', 'stop', 'exit'])
  assert.equal(parameters.temporary, undefined)
  for (const name of ['computer-use', EXTENSION_SKILL]) {
    await h.post(name)
    const status = h.activate()
    assert.equal(status.manual, manual)
    assert.equal(status.desktopMode, 'enhanced')
    assert.equal(h.agent.ctx.tools.map.size, 0)
  }
  for (const command of ['calibrate', 'selftest', 'indicator', 'hold', 'free', 'recover', 'resume', 'invalid', undefined]) {
    await assert.rejects(h.ctrl(command), /LOCAL_DESKTOP_DISABLED/)
  }
  assert.equal((await h.ctrl('backend')).primary, 'unavailable')
  assert.equal((await h.ctrl('acknowledge')).acknowledged, true)
  assert.equal(h.opened(), 0)
  await h.ctrl('stop', { temporary: true })
  await h.ctrl('release')
  await h.ctrl('exit')
  assert.deepEqual(h.calls, ['stop', 'release', 'exit'])
  h.dispose()
  assert.equal(h.ctx.tools.map.size, 0)
}

{
  const h = setup('standalone', true)
  await h.post('computer-use')
  assert.equal(h.agent.ctx.tools.map.size, 0, 'the official skill cannot activate the extension')
  await h.post(EXTENSION_SKILL)
  for (const name of ['computer_click', 'computer_batch', 'computer_uia', 'computer_shot']) {
    assert.ok(h.agent.ctx.tools.get(name), name)
  }
  assert.equal(h.activate().reused, true)
  assert.equal(h.activate().manual, manual, 'a previous activation must not hide the receipt')
  assert.equal(h.opened(), 0)
  h.dispose()
  assert.equal(h.agent.ctx.tools.map.size, 0)
}
console.log('ok test-desktop-modes — enhanced controls, independent skills, idle activation, standalone tools')
