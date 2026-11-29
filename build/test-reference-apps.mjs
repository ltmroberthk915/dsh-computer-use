// build/test-reference-apps.mjs — running-application references (issue #1, item 26).
//
// WHAT THIS PINS
//   1. A window reference binds PID **and** the process start time **and** the window handle, so a
//      reused pid or a recycled HWND cannot be mistaken for the app the human picked.
//   2. Same-titled windows are never confused: each reference carries its own handle.
//   3. An exited process, a closed window, a replaced window and a foreign runtime each get their
//      own refusal, and the refusal never pretends the window is usable.
//   4. Resolution returns the context an EXISTING desktop tool can consume — hwnd plus the tool
//      names — without focusing, activating or driving anything.
//   5. Only a human pick creates a session reference.
//   6. A failed start-time probe degrades to a documented WEAK identity, never a silent claim.
//
// No worker is started and no window is touched: the inventory, the probe and the process checks
// are all injected.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
// A Windows drive path is not a module specifier: `import('D:\\…')` fails with
// ERR_UNSUPPORTED_ESM_URL_SCHEME. `pathToFileURL` is the conversion.
const apps = await import(pathToFileURL(path.join(root, 'lib/references-apps.js')).href)
const {
  APP_REF, appRefOf, appContextText, createAppInventory, matchesAppQuery, normalizeWindowRow, ProcessStartProbe,
  parseStartProbeRows,
} = apps
const appSource = fs.readFileSync(path.join(root, 'lib/references-apps.js'), 'utf8')

// ---- 1. the reference grammar ------------------------------------------------------------------
const RUNTIME = '11111111-2222-3333-4444-555555555555'
const IDENTITY = '0123456789abcdef01234567'
const ref = `dsh-app://${RUNTIME}/${IDENTITY}`
assert.match(ref, APP_REF)
assert.equal(appRefOf(`see @[Notepad]( ${ref} ) please`), ref, 'a mention is found inside ordinary text')
assert.equal(appRefOf('no reference here'), null)
assert.equal(appRefOf(`dsh-app://not-a-runtime/${IDENTITY}`), null)

// ---- 2. window row normalization ---------------------------------------------------------------
const row = (hwnd, pid, title, extra = {}) => ({ hwnd, pid, title, process: 'notepad', class: 'Notepad', rect: { x: 10, y: 10, width: 800, height: 600 }, ...extra })
assert.equal(normalizeWindowRow(row(1, 100, 'notes.txt')).hwnd, 1)
assert.equal(normalizeWindowRow(row(0, 100, 'x')), undefined, 'hwnd 0 is not a window')
assert.equal(normalizeWindowRow(row(1, 0, 'x')), undefined, 'pid 0 is not an app')
assert.equal(normalizeWindowRow(row(1, 100, '   ')), undefined, 'an untitled window is not pickable')
assert.equal(normalizeWindowRow(row(1, 100, 'x', { process: 'SearchHost' })), undefined, 'a shell surface is not an app')
assert.equal(normalizeWindowRow(row(1, 100, 'x', { class: 'Shell_TrayWnd' })), undefined)
assert.equal(normalizeWindowRow(row(1, 100, 'x', { hwnd: 5 }), { selfPid: 100 }), undefined, 'this plugin never offers its own window')
// The two exclusion channels, each pinned against a control that must NOT be excluded:
//   * selfPid — this very process, whatever its executable is called;
//   * selfExe — the host executable's other processes, which have different pids.
// A control row with an unrelated process proves neither channel over-reaches.
assert.equal(normalizeWindowRow(row(1, 100, 'x', { process: 'DSH Desktop' }), { selfPid: 999, selfExe: 'C:\\Apps\\DSH Desktop.exe' }), undefined,
  'a DSH Desktop window is excluded by the self-executable channel even when its pid is someone else')
assert.equal(normalizeWindowRow(row(1, 100, 'x'), { selfPid: 999, selfExe: '' }).process, 'notepad',
  'with no self executable to compare, only selfPid excludes, so notepad stays pickable')
// A row whose process is NOT the host's executable stays pickable even when `selfExe` is set: the
// executable test compares basenames, and `notepad` is not `dsh desktop`. (An earlier version of
// this assertion expected `undefined` here, contradicting the three assertions below it.)
assert.equal(normalizeWindowRow(row(1, 100, 'x'), { selfExe: 'C:\\x\\DSH Desktop.exe' }).process, 'notepad',
  'an unrelated process is not excluded by selfExe alone')
assert.equal(normalizeWindowRow(row(1, 100, 'x', { exe: 'c:\\x\\dsh desktop.exe' }), { selfExe: 'C:\\x\\DSH Desktop.exe' }), undefined,
  'the host executable is excluded case-insensitively')
assert.equal(normalizeWindowRow(row(1, 100, 'tiny', { rect: { width: 10, height: 10 } })), undefined, 'a 10px window is not pickable')
assert.equal(normalizeWindowRow(row(1, 100, 'tiny', { rect: { width: 10, height: 10 }, minimized: true })).hwnd, 1,
  'a minimized window keeps its (meaningless) 10px rect and stays pickable')

// THE PRODUCTION ROW HAS NO IMAGE PATH (lib/core/worker.cs `WinDict`), so the host recognises its own
// OTHER processes (Desktop's main/renderer/GPU are different pids of one executable) by comparing the
// executable's basename with the row's process name. Both channels are asserted here.
assert.equal(normalizeWindowRow(row(1, 100, 'x', { process: 'DSH Desktop' }), { selfExe: 'C:\\Apps\\DSH Desktop.exe' }), undefined,
  'a row without an image path is still recognised by its process name')
assert.equal(normalizeWindowRow(row(1, 100, 'x', { process: 'dsh desktop' }), { selfExe: 'C:\\Apps\\DSH Desktop.exe' }), undefined,
  'that comparison is case-insensitive')
assert.equal(normalizeWindowRow(row(1, 100, 'x', { process: 'notepad' }), { selfExe: 'C:\\Apps\\DSH Desktop.exe' }).process, 'notepad',
  'an unrelated process is not excluded')

// ---- 3. query matching --------------------------------------------------------------------------
const sample = normalizeWindowRow(row(7, 100, 'notes.txt — Notepad'))
assert.equal(matchesAppQuery(sample, ''), true)
assert.equal(matchesAppQuery(sample, 'notes'), true)
assert.equal(matchesAppQuery(sample, 'NOTEPAD'), true, 'matching is case-insensitive')
assert.equal(matchesAppQuery(sample, '记事本'), false)
assert.equal(matchesAppQuery(sample, 'notes notepad'), true, 'every keyword must match')
assert.equal(matchesAppQuery(sample, 'notes chrome'), false)
assert.equal(matchesAppQuery({ ...sample, title: 'ＮＯＴＥＳ' }, 'notes'), true, 'NFKC folds full-width forms')

// ---- 4. the start-time probe caches, degrades and never invents ---------------------------------
//
// THE REAL-WINDOWS BUG THIS PINS: `foreach(...) { ... } | ConvertTo-Json` does not parse in Windows
// PowerShell 5.1 (a `foreach` STATEMENT cannot be piped), so the slow, silent failure mode was
// "every application is a weak identity". The script therefore collects into a variable first and
// wraps the array in an object, because 5.1 emits NOTHING for an empty array and a single-element
// array is easy to mis-read as one object.
{
  assert.match(appSource, /\$rows=@\(foreach\(/, 'the probe must collect its rows into an array first')
  assert.match(appSource, /ConvertTo-Json -InputObject @\{rows=\$rows\}/, 'and serialize a wrapping object, never a bare foreach')
  assert.ok(!/^\s*\}\s*\|\s*ConvertTo-Json/m.test(appSource), 'a piped foreach statement is the bug being fixed')
  assert.ok(!/foreach\([^)]*\)\s*\{[^}]*\}\s*\|/s.test(appSource), 'no foreach output may be piped')
  // The witness is the same one the native worker binds targets with: .NET FileTime ticks.
  assert.match(appSource, /StartTime\.ToUniversalTime\(\)\.Ticks/)
  assert.match(appSource, /-ErrorAction SilentlyContinue/, 'a vanished pid must not abort the whole probe')
}

// The three layers of the probe reply, each with its own contract.
//
//   1. PowerShell STDOUT — a JSON string. `runPowerShell` parses it.
//   2. the PARSED value — `{rows: …}` (the envelope `ConvertTo-Json -InputObject @{rows=$rows}`
//      emits), a bare array, or a lone object. Only here may an envelope be unwrapped.
//   3. `parseStartProbeRows(rows)` — the validator, and its input is ALWAYS an ARRAY.
//
// A copy of the unwrapping rule does not belong in this file: duplicating it would let the two drift,
// and it is not the thing under test. What IS asserted is the validator's own contract, plus the
// fact that the envelope handling lives in `runPowerShell` (source-level, since that function is
// private and spawning PowerShell is exactly what this suite must not do).
{
  const ticks = '638000000000000000'
  // Layer 3: the validator takes an array of rows and nothing else.
  assert.deepEqual([...parseStartProbeRows([{ pid: 4, started: ticks, path: 'C:\\a.exe' }])],
    [[4, { started: ticks, path: 'C:\\a.exe' }]], 'the array production hands the validator parses')
  assert.deepEqual([...parseStartProbeRows([{ pid: 4, started: ticks }])].map(([pid]) => pid), [4], 'a bare array still parses')
  assert.deepEqual([...parseStartProbeRows([{ pid: 4, started: '   ' }])], [], 'an empty start time is not an identity')
  assert.deepEqual([...parseStartProbeRows([{ pid: 4, started: 'not-ticks' }])], [], 'a non-numeric witness is refused')
  assert.deepEqual([...parseStartProbeRows([{ pid: 0, started: ticks }])], [], 'pid 0 is not a process')
  assert.deepEqual([...parseStartProbeRows([{ started: ticks }])], [], 'a row without a pid is dropped')
  assert.deepEqual([...parseStartProbeRows(null)], [], 'null is an empty answer, not a crash')
  assert.deepEqual([...parseStartProbeRows(undefined)], [], 'undefined is an empty answer too')
  // An envelope reaching the VALIDATOR is a layer error, and the validator's honest answer is "no
  // rows" — it must never half-understand a shape that is not its input.
  assert.deepEqual([...parseStartProbeRows({ rows: [{ pid: 4, started: ticks }] })], [],
    'the validator does not unwrap an envelope; that happens one layer up')
  // Layer 2 lives in `runPowerShell`, which is private. Its contract is asserted at the source: the
  // parsed reply is unwrapped to an array BEFORE the validator sees it, so the validator's
  // array-only rule above is consistent with production rather than contradicted by it.
  assert.match(appSource, /parsed\.rows/,
    'runPowerShell must read the `rows` envelope field from the parsed stdout')
  assert.match(appSource, /resolve\(Array\.isArray\(rows\) \? rows :/,
    'and must resolve it to an ARRAY before validating')
}
{
  const asked = []
  // The run answers for pid 10 only, even when asked for both: that is how a REAL probe behaves when
  // a pid dies between enumeration and the PowerShell call.
  const probe = new ProcessStartProbe({ ttlMs: 50, run: async pids => {
    asked.push([...pids])
    return pids.filter(pid => pid === 10).map(pid => ({ pid, started: `63800000000000${pid}`, path: `C:\\p\\${pid}.exe` }))
  } })
  const first = await probe.probe([10, 11, 10])
  assert.deepEqual(asked, [[10, 11]], 'one round trip for the whole inventory, duplicates collapsed')
  assert.equal(first.get(10).started, '6380000000000010')
  // pid 11 was ASKED but not ANSWERED: the probe must report null for it in the SAME call, not omit
  // the key. (`Map.get` on a missing key and a stored null are indistinguishable at the call site,
  // which is why the explicit null is the contract: callers can rely on the key existing.)
  assert.equal(first.get(11), null, 'a pid the probe did not answer for is explicitly null, not guessed')
  assert.equal(first.has(11), true, 'and the key EXISTS, so a caller cannot confuse it with "never asked"')
  const second = await probe.probe([10])
  assert.deepEqual(asked, [[10, 11]], 'a cached pid is not asked again')
  assert.equal(second.get(10).started, '6380000000000010', 'the cached answer is still served')
  // A pid never requested before is asked now. pid 12 — NOT 11 — because 11 was already asked in the
  // first round and its "unanswered" result is itself cached; asking for 11 again is a cache hit and
  // proves nothing about requesting a new pid.
  const third = await probe.probe([12])
  assert.deepEqual(asked, [[10, 11], [12]], 'an uncached pid IS requested')
  assert.equal(third.get(12), null, 'and answered as unknown when the run omits it')
}
{
  const probe = new ProcessStartProbe({ run: async () => { throw new Error('no powershell') } })
  const value = await probe.probe([5])
  assert.equal(value.get(5), null, 'a failed probe reports "unknown", never a fabricated start time')
}
{
  const probe = new ProcessStartProbe({ run: async () => [] })
  probe.disabled = true
  assert.equal((await probe.probe([5])).get(5), null, 'DSH_COMPUTER_USE_WINDOW_START_PROBE=0 disables the probe')
}

// ---- 4b. the REAL production row shape ---------------------------------------------------------
// `cu.call('windows')` answers with the worker's `WinDict`: hwnd/pid/process/title/class/rect/
// active/minimized. No image path, no `exe` — a row that arrived with one would be a different
// producer, and the inventory must work with the real one.
{
  const production = {
    hwnd: 131196, pid: 8124, process: 'Code', title: 'notes.md — Visual Studio Code',
    class: 'Chrome_WidgetWin_1', rect: { x: 0, y: 0, width: 1600, height: 900 },
    active: true, minimized: false,
  }
  const normalized = normalizeWindowRow(production, { selfPid: 1, selfExe: 'C:\\DSH\\DSH Desktop.exe' })
  assert.equal(normalized.hwnd, 131196)
  assert.equal(normalized.process, 'Code')
  assert.equal(normalized.exe, '', 'the production row carries no image path')
  const found = createAppInventory({
    windows: async () => ({ windows: [production], virtualScreen: {}, cooperation: {}, indicator: {} }),
    probe: { probe: async () => new Map([[8124, { started: '638000000000000000', path: 'C:\\App\\Code.exe' }]]) },
    selfPid: 1, selfExe: 'C:\\DSH\\DSH Desktop.exe', now: () => 0, alive: () => true,
  })
  const answer = await found.list('')
  assert.equal(answer.apps.length, 1, 'a production row is a candidate')
  assert.equal(answer.apps[0].exe, 'C:\\App\\Code.exe', 'the executable comes from the probe, not the row')
  assert.equal(answer.apps[0].identityStrength, 'strong')
  const resolved = await found.resolve(answer.apps[0].ref)
  assert.equal(resolved.hwnd, 131196)
  assert.equal(resolved.identity, 'strong')
}

// ---- 5. the inventory: identity, same-title windows, and every refusal -------------------------
const windowsNow = []
const starts = new Map()
let aliveAnswer = () => true
const inventory = createAppInventory({
  windows: async () => ({ windows: windowsNow }),
  probe: { probe: async pids => new Map(pids.map(pid => [pid, starts.get(pid) ?? null])) },
  selfPid: 1, selfExe: 'C:\\x\\DSH Desktop.exe', now: () => 0,
  alive: pid => aliveAnswer(pid),
})
assert.match(inventory.runtime, /^[0-9a-f-]{36}$/)

// Two DIFFERENT windows of the SAME app, same title, same pid.
windowsNow.push(row(101, 500, 'Untitled — Notepad'), row(102, 500, 'Untitled — Notepad'))
starts.set(500, { started: '1000', path: 'C:\\Windows\\notepad.exe' })
const listed = await inventory.list('')
assert.equal(listed.apps.length, 2, 'two same-titled windows are two candidates, never one')
assert.notEqual(listed.apps[0].ref, listed.apps[1].ref, 'the two windows get different references')
assert.equal(listed.apps[0].identityStrength, 'strong')
const first = listed.apps.find(app => app.hwnd === 101)
const second = listed.apps.find(app => app.hwnd === 102)
assert.equal(first.started, '1000')
assert.equal(first.process, 'notepad')

// A pick, then a resolve of the SAME window.
assert.equal(inventory.recordPick('sess-1', first.ref), true)
const resolved = await inventory.resolve(first.ref)
assert.equal(resolved.hwnd, 101)
assert.equal(resolved.pid, 500)
assert.equal(resolved.started, '1000')
assert.equal(resolved.identity, 'strong')
assert.equal(resolved.desktop.tool, 'computer_shot', 'resolution names the EXISTING desktop tool')
assert.deepEqual(resolved.desktop.args, { hwnd: 101 }, 'and hands it the handle it needs')
assert.equal(resolved.desktop.focus, false, 'resolution never asks for focus')
assert.ok(resolved.desktop.also.includes('computer_window'))
assert.equal(inventory.pickedBy('sess-1', first.ref), true)
assert.equal(inventory.pickedBy('sess-2', first.ref), false, 'a pick belongs to one conversation')
assert.match(appContextText(resolved), /<computer_use_app>/)
assert.match(appContextText(resolved), /"hwnd":101/)

// The second window still resolves to ITSELF, never to the first one.
const resolvedSecond = await inventory.resolve(second.ref)
assert.equal(resolvedSecond.hwnd, 102)

// THE TITLE IS NOT IDENTITY. Editing or saving a document changes the title of the SAME window;
// that window must keep resolving, and the resolution must report the CURRENT title.
windowsNow.length = 0
windowsNow.push(row(101, 500, 'notes.txt * — Notepad'), row(102, 500, 'Untitled — Notepad'))
const retitled = await inventory.resolve(first.ref)
assert.equal(retitled.hwnd, 101, 'a renamed/edited document is still the same window')
assert.equal(retitled.title, 'notes.txt * — Notepad', 'and the resolution carries the title it has NOW')
assert.equal(retitled.started, '1000')
assert.equal(retitled.identity, 'strong')

// ---- 6. the refusals ---------------------------------------------------------------------------
// The window closed but the process is alive.
windowsNow.length = 0
windowsNow.push(row(102, 500, 'Untitled — Notepad'))
aliveAnswer = () => true
await assert.rejects(inventory.resolve(first.ref), error => {
  assert.equal(error.code, 'APP_WINDOW_CLOSED', 'a closed window is named as such')
  return true
})
// The PID was reused by a different process: a NEW start time and a different class/process.
starts.set(500, { started: '2000', path: 'C:\\evil.exe' })
windowsNow.length = 0
windowsNow.push(row(102, 500, 'Something else entirely', { process: 'evil', class: 'EvilWindow' }))
await assert.rejects(inventory.resolve(second.ref), error => {
  assert.equal(error.code, 'APP_WINDOW_REPLACED', 'a reused pid is refused, not resolved')
  return true
})
// Even with an identical class, process and title, a different start time is a different process.
starts.set(500, { started: '3000', path: 'C:\\Windows\\notepad.exe' })
windowsNow.length = 0
windowsNow.push(row(102, 500, 'Untitled — Notepad'))
await assert.rejects(inventory.resolve(second.ref), error => {
  assert.equal(error.code, 'APP_WINDOW_REPLACED', 'the start time alone is enough to refuse')
  return true
})
// The process is gone entirely (injected, so the assertion does not depend on the test's own pid).
starts.delete(500)
windowsNow.length = 0
aliveAnswer = () => false
await assert.rejects(inventory.resolve(second.ref), error => {
  assert.equal(error.code, 'APP_PROCESS_EXITED', 'a dead process is named as such')
  return true
})
// THE STALE-OS-WINDOW RACE: the window row is STILL in the inventory and every identity field still
// matches what was picked, but the process has exited between the reads and the return. `!current`
// is false here, so the closed-window branch is NOT taken — only the last `alive()` gate can catch
// it. Without that gate an HWND belonging to a dead process would be handed to a desktop tool.
//
// THE PROCESS GENERATION IS A VARIABLE, NOT A CALL COUNT. Resolution performs a FRESH read of the
// selected pid, so if the fixture's start time differed between listing and resolving, the
// `started` mismatch would fire APP_WINDOW_REPLACED and mask the gate under test. This block
// therefore keeps ONE generation while proving the healthy path and only flips liveness; the
// generation is changed in a separate, explicitly-labelled case below.
{
  windowsNow.length = 0
  windowsNow.push(row(102, 500, 'Untitled — Notepad'))
  // One generation, used for BOTH the listing and the resolve.
  const GENERATION = { started: '3000', path: 'C:\\Windows\\notepad.exe' }
  starts.set(500, GENERATION)
  aliveAnswer = () => true
  // `refresh` because this inventory's clock is pinned (`now: () => 0`), so an earlier snapshot would
  // otherwise stay cached forever and describe a previous generation.
  const refreshed = await inventory.list('', { refresh: true })
  const stillListed = refreshed.apps.find(app => app.hwnd === 102)
  assert.ok(stillListed, 'the window is still listed')
  assert.equal(stillListed.identityStrength, 'strong')
  assert.equal(stillListed.started, '3000', 'the listing carries this generation')
  assert.equal(inventory.recordPick('sess-race', stillListed.ref), true)
  // Healthy: same generation, process alive.
  assert.equal((await inventory.resolve(stillListed.ref)).hwnd, 102, 'while alive it resolves')
  // The ONLY change is liveness; the generation is untouched, so a mismatch cannot be the cause.
  aliveAnswer = () => false
  await assert.rejects(inventory.resolve(stillListed.ref), error => {
    assert.equal(error.code, 'APP_PROCESS_EXITED',
      'a row that still matches must not be trusted when its process is gone')
    return true
  })
  aliveAnswer = () => true
}
// A GENERATION CHANGE is its own case, stated as such: the pid is reused by a different process, so
// the start time differs even though pid, hwnd, class and process name all still match.
{
  windowsNow.length = 0
  windowsNow.push(row(102, 500, 'Untitled — Notepad'))
  starts.set(500, { started: '4000', path: 'C:\\Windows\\notepad.exe' })
  aliveAnswer = () => true
  const before = (await inventory.list('', { refresh: true })).apps.find(app => app.hwnd === 102)
  assert.ok(before)
  assert.equal(inventory.recordPick('sess-gen', before.ref), true)
  assert.equal((await inventory.resolve(before.ref)).started, '4000')
  // The SAME pid now belongs to a new process generation.
  starts.set(500, { started: '4001', path: 'C:\\Windows\\notepad.exe' })
  await assert.rejects(inventory.resolve(before.ref), error => {
    assert.equal(error.code, 'APP_WINDOW_REPLACED', 'a new generation under the same pid is a different process')
    return true
  })
}
// A reference from another runtime, an unknown reference, and garbage.
await assert.rejects(inventory.resolve(`dsh-app://99999999-2222-3333-4444-555555555555/${IDENTITY}`), error => {
  assert.equal(error.code, 'APP_REFERENCE_STALE', 'a reference from another DSH run cannot resolve')
  return true
})
await assert.rejects(inventory.resolve(`dsh-app://${RUNTIME}/${'f'.repeat(24)}`), error => {
  assert.equal(error.code, 'APP_REFERENCE_STALE', 'a reference nobody picked cannot resolve')
  return true
})
await assert.rejects(inventory.resolve('not a reference'), error => {
  assert.equal(error.code, 'APP_REFERENCE_STALE')
  return true
})

// ---- 7. an UNVERIFIABLE start time is a REFUSAL, not a weaker proof ---------------------------
//
// pid + hwnd alone cannot tell a live window from a recycled pair, so handing that HWND to a desktop
// tool would hand it a window nobody verified. The candidate may still be LISTED (so the human sees
// what is running), but it must never RESOLVE.
{
  const weakWindows = [row(200, 600, 'Untitled — Notepad')]
  const weak = createAppInventory({
    windows: async () => ({ windows: weakWindows }),
    probe: { probe: async () => new Map() },
    selfPid: 1, selfExe: '', now: () => 0,
    alive: () => true,
  })
  const weakListed = await weak.list('')
  assert.equal(weakListed.apps.length, 1)
  assert.equal(weakListed.apps[0].identityStrength, 'weak', 'a missing start time is reported as a weak identity')
  assert.equal(weakListed.apps[0].started, null)
  await assert.rejects(weak.resolve(weakListed.apps[0].ref), error => {
    assert.equal(error.code, 'APP_IDENTITY_UNVERIFIED', 'an unverified pid+hwnd pair is refused')
    assert.match(error.message, /重新用 @ 选择/, 'and the human is told what to do')
    return true
  })
}
{
  // A STRONG pick whose re-read fails is refused too: the identity must be readable at BOTH ends.
  const drifting = [row(201, 601, 'Untitled — Notepad')]
  let start = { started: '4000', path: 'C:\\Windows\\notepad.exe' }
  const shaky = createAppInventory({
    windows: async () => ({ windows: drifting }),
    probe: { probe: async pids => new Map(pids.map(pid => [pid, start])) },
    selfPid: 1, selfExe: '', now: () => 0,
    alive: () => true,
  })
  const strong = (await shaky.list('')).apps[0]
  assert.equal(strong.identityStrength, 'strong')
  start = null
  await assert.rejects(shaky.resolve(strong.ref), error => {
    assert.equal(error.code, 'APP_IDENTITY_UNVERIFIED', 'a re-read that fails is a refusal, never a downgrade')
    return true
  })
}

// ---- 8. the inventory degrades when the desktop component is absent ----------------------------
//
// AN UNAVAILABLE INVENTORY IS DATA, NOT AN EXCEPTION. `snapshot` catches the enumeration failure and
// reports `unavailable`, because the route's job is to answer the sidebar with "applications are
// unavailable" rather than to break the page. `list` therefore RESOLVES with an empty answer plus
// the reason; only `resolve` refuses with a code, since a reference cannot be checked at all.
{
  const offline = createAppInventory({ cu: null, windows: undefined, probe: { probe: async () => new Map() } })
  const answer = await offline.list('')
  assert.deepEqual(answer.apps, [], 'no candidates can be listed without a desktop component')
  assert.equal(answer.total, 0)
  assert.match(answer.unavailable ?? '', /unavailable|not available|不可用/i,
    'and the reason travels with the answer instead of being swallowed')
}

// ---- 9. a real ComputerUse-shaped call is what enumerates windows ------------------------------
{
  const calls = []
  const viaCu = createAppInventory({
    cu: {
      callPassive: async (op, args) => { calls.push([op, args]); return { windows: [row(300, 700, 'Untitled — Notepad')] } },
      call: async (op, args) => { calls.push([`CYCLE:${op}`, args]); return { windows: [row(300, 700, 'Untitled — Notepad')] } },
    },
    probe: { probe: async () => new Map([[700, { started: '9000', path: 'C:\\Windows\\notepad.exe' }]]) },
    selfPid: 1, selfExe: '', now: () => 0,
  })
  const result = await viaCu.list('')
  assert.deepEqual(calls.map(entry => entry[0]), ['windows'],
    'the production inventory reads windows through the PASSIVE seam; a cycle-signing call would appear as "CYCLE:windows" and light the machine')
  assert.equal(result.apps.length, 1)
  assert.equal(result.apps[0].identityStrength, 'strong')
}

// ---- 10. THE PID-REUSE WINDOW: resolution re-reads the SELECTED pid, with no TTL ---------------
//
// MEASURED BUG (2026-11-28): `snapshot({refresh:true})` re-enumerated the HWND list, but the start
// time still came from `probe.probe(pids)` — which answers from a 15 s TTL cache. If a same-named
// app exited and Windows REUSED the pid+HWND, the cached reading reported the OLD creation time for
// the NEW process, so `previous.started === current.started` and an OLD reference bound to a window
// nobody verified.
//
// This case models exactly that: the CACHED probe keeps returning the old start time while the
// FRESH probe returns the new one. The listing must stay cheap (cached), the resolve must be
// strict (fresh), and the old reference must be REFUSED.
{
  const reuseWindows = [row(400, 800, 'Untitled — Notepad')]
  // The app the human picked.
  let cachedStart = { started: '5000', path: 'C:\\Windows\\notepad.exe' }
  // The OS truth after the app restarted on the SAME pid and a window was created at the SAME hwnd.
  let osStart = { started: '5000', path: 'C:\\Windows\\notepad.exe' }
  let cachedReads = 0
  let freshReads = 0
  const probe = {
    async probe (pids, _signal, options = {}) {
      const value = options?.fresh ? osStart : cachedStart
      if (options?.fresh) freshReads += pids.length
      else cachedReads += pids.length
      return new Map(pids.map(pid => [pid, value]))
    },
  }
  const reuse = createAppInventory({
    windows: async () => ({ windows: reuseWindows }),
    probe, selfPid: 1, selfExe: '', now: () => 0, alive: () => true,
  })
  const picked = (await reuse.list('')).apps[0]
  assert.equal(picked.started, '5000', 'the pick read the old process')
  assert.equal(reuse.recordPick('sess-reuse', picked.ref), true)

  // THE APP RESTARTS ON THE SAME PID, and a window reappears at the SAME handle. The OS now reports
  // a different creation time; the TTL cache still holds the old one.
  osStart = { started: '9000', path: 'C:\\Windows\\notepad.exe' }
  cachedStart = { started: '5000', path: 'C:\\Windows\\notepad.exe' }   // the stale cached value

  // The LISTING keeps using the cached probe: it is display-only and must stay cheap.
  cachedReads = 0; freshReads = 0
  const relisted = await reuse.list('', { refresh: true })
  assert.equal(relisted.apps[0].started, '5000', 'a listing may show the cached start time')
  assert.equal(freshReads, 0, 'a listing must NOT pay for a fresh read')
  assert.ok(cachedReads >= 1, 'a listing still probes (through the cache)')

  // THE RESOLVE must re-read the SELECTED pid from the OS and refuse the stale reference.
  freshReads = 0
  await assert.rejects(reuse.resolve(picked.ref), error => {
    assert.equal(error.code, 'APP_WINDOW_REPLACED',
      'a reused pid with a different creation time must be refused, not bound to the new window')
    return true
  })
  assert.equal(freshReads, 1, 'resolution re-reads exactly the ONE selected pid')

  // And a NEW pick of the same-looking window is a DIFFERENT reference: the old token is dead.
  // The listing must OBSERVE the new identity for a re-pick to mint a new token, so the cached
  // value is advanced to the OS truth (a real listing would do so once its TTL expired).
  cachedStart = osStart
  const freshList = (await reuse.list('', { refresh: true })).apps[0]
  assert.notEqual(freshList.ref, picked.ref, 'the recycled pid/hwnd pair yields a different reference')
  const resolvedNew = await reuse.resolve(freshList.ref)
  assert.equal(resolvedNew.started, '9000', 'the new pick resolves to the process that exists NOW')
  assert.equal(resolvedNew.hwnd, 400)
  // The OLD token stays dead even after the new one is minted.
  await assert.rejects(reuse.resolve(picked.ref), error => {
    assert.equal(error.code, 'APP_WINDOW_REPLACED')
    return true
  })
}

// ---- 12. CONSECUTIVE LISTINGS: a cache HIT must return the same snapshot object -----------------
//
// MEASURED BUG (2026-11-28): `snapshot()` stored `{rows, at}` directly in `cache`, but its fast path
// returned `cache.value` — which is `undefined`. The first GET populated the cache and worked; the
// SECOND consecutive GET (or a search reusing a fresh snapshot) threw
// `TypeError: Cannot read properties of undefined (reading 'rows')`, which is what made the sidebar
// column fail on repeat/query.
{
  const stableWindows = [row(500, 900, 'Untitled — Notepad'), row(501, 900, 'Untitled — Notepad')]
  let enumerations = 0
  const inventory = createAppInventory({
    windows: async () => { enumerations++; return { windows: stableWindows } },
    probe: { probe: async pids => new Map(pids.map(pid => [pid, { started: '7000', path: 'C:\\Windows\\notepad.exe' }])) },
    selfPid: 1, selfExe: '', now: () => 0, alive: () => true,
  })
  // FIRST call populates the cache.
  const firstList = await inventory.list('')
  assert.equal(firstList.apps.length, 2)
  // SECOND call must be a CACHE HIT and must return a real snapshot, not `undefined`.
  const secondList = await inventory.list('')
  assert.equal(secondList.apps.length, 2, 'the second consecutive GET must not throw or lose rows')
  assert.equal(enumerations, 1, 'the second GET is served from the listing cache')
  // A THIRD call with a query also hits the cache and must still work.
  const searched = await inventory.list('notepad')
  assert.equal(searched.apps.length, 2, 'a search over a cached snapshot must return its rows')
  assert.equal(searched.total, 2, 'total comes from the same snapshot')
  assert.equal(enumerations, 1)
  // A query that matches nothing returns an empty list, still without throwing.
  const emptySearch = await inventory.list('zzz-no-such-app')
  assert.deepEqual(emptySearch.apps, [])
  assert.equal(emptySearch.total, 2)
  // `snapshot()` called directly twice must also return the SAME object identity on a hit.
  const s1 = await inventory.snapshot({})
  const s2 = await inventory.snapshot({})
  assert.equal(s1, s2, 'a cache hit returns the very snapshot that was stored')
  assert.ok(Array.isArray(s1.rows))
}

// ---- 13. an UNVERIFIED pick is never dispatched ------------------------------------------------
//
// The desktop-tool context (`desktop.args.hwnd`) is what a caller would send. A reference that could
// not be identity-checked must never produce it, even when the row was picked and is listed.
{
  const weakWindows = [row(600, 1000, 'Untitled — Notepad')]
  const weakOnly = createAppInventory({
    windows: async () => ({ windows: weakWindows }),
    probe: { probe: async () => new Map() },     // the OS cannot vouch for the creation time
    selfPid: 1, selfExe: '', now: () => 0, alive: () => true,
  })
  const listedWeak = await weakOnly.list('')
  const weakApp = listedWeak.apps[0]
  assert.equal(weakApp.identityStrength, 'weak', 'listed, but marked weak')
  assert.equal(weakOnly.recordPick('sess-weak', weakApp.ref), true, 'the human may still pick it')
  // It resolves to NOTHING: no hwnd context, no ref, no error carrying a usable handle.
  await assert.rejects(weakOnly.resolve(weakApp.ref), error => {
    assert.equal(error.code, 'APP_IDENTITY_UNVERIFIED')
    assert.equal(error.hwnd, undefined, 'the refusal carries no handle to dispatch')
    assert.doesNotMatch(String(error.message), /computer_shot|"hwnd"/, 'and no tool context')
    return true
  })
}

// ---- 14. a FRESH read that fails must refuse, never fall back to the cached value ---------------
{
  const windowsFresh = [row(401, 801, 'Untitled — Notepad')]
  let osStart = { started: '6000', path: 'C:\\Windows\\notepad.exe' }
  let failFresh = false
  const probed = createAppInventory({
    windows: async () => ({ windows: windowsFresh }),
    probe: {
      async probe (pids, _signal, options = {}) {
        if (options?.fresh && failFresh) return new Map(pids.map(pid => [pid, null]))
        return new Map(pids.map(pid => [pid, osStart]))
      },
    },
    selfPid: 1, selfExe: '', now: () => 0, alive: () => true,
  })
  const pick = (await probed.list('')).apps[0]
  assert.equal(pick.identityStrength, 'strong')
  // The OS can no longer vouch for the pid at resolve time: the stale cached value must not be used.
  failFresh = true
  await assert.rejects(probed.resolve(pick.ref), error => {
    assert.equal(error.code, 'APP_IDENTITY_UNVERIFIED', 'an unreadable fresh identity is a refusal')
    return true
  })
}

console.log('ok test-reference-apps — pid+start-time+hwnd binding, same-title windows, exited/replaced/stale refusals, ' +
  'desktop-tool context, pick bookkeeping, weak-identity labelling, a resolution-time fresh re-read of the selected ' +
  'pid only, consecutive cached listings/searches, and an unverified pick that never yields a dispatch handle')
