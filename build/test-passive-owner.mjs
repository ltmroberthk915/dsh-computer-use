// build/test-passive-owner.mjs — the passive window read must be exempt from the desktop lease,
// and NOTHING ELSE may be.
//
// THE MEASURED 3.1.0 DEFECT (real worker, isolated DSH_COMPUTER_USE_OWNER_FILE): the `@` candidate
// list called `windows` through `callPassive`, `Handle()` ran `EnsureDesktopOwnership(op)`
// unconditionally, and the query WROTE `owner=native cycle: windows` and held the handle. Another
// conversation could then be refused the machine by a read that never touched it. The JS comment
// claiming "desktop lease untouched" was therefore false.
//
// This guard pins the seam in BOTH halves so the shipped prebuilt binary and its source cannot drift:
//   1. the shape at the dispatcher (the exemption is `!IsPassiveDesktopRead(op, args)` and nothing else);
//   2. the allowlist itself (only `windows`, only in its pure enumerating form);
//   3. the JS mark (`__passiveRead` written by the host, after the user's arguments).
//
// A live-worker check lives in build/test-passive-owner-native.mjs; this file needs no worker so it
// can run in the ordinary gate.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const worker = fs.readFileSync(path.join(root, 'lib/core/worker.cs'), 'utf8')
const core = fs.readFileSync(path.join(root, 'lib/core/index.js'), 'utf8')

// ---- 1. the dispatcher consults the exemption, and the gate still runs otherwise ---------------
assert.match(worker, /if \(!IsPassiveDesktopRead\(op, args\)\) EnsureDesktopOwnership\(op\);/,
  'the ownership gate must be conditioned on the passive-read predicate')
assert.equal((worker.match(/EnsureDesktopOwnership\(op\)/g) ?? []).length, 1,
  'there must be exactly ONE ownership gate in the dispatcher, not a second unguarded copy')

// ---- 2. the allowlist is strict ---------------------------------------------------------------
const body = worker.slice(worker.indexOf('static bool IsPassiveDesktopRead'), worker.indexOf('public static void ReleaseDesktopOwnership'))
assert.ok(body.length > 100, 'IsPassiveDesktopRead must stay findable')
assert.match(body, /GetB\(a, "__passiveRead", false\)/,
  'the exemption must require the host-written mark, never a user argument')
// The cycle flag must be STRICTLY false: a request that lights a cycle is never this read.
assert.match(body, /if \(GetB\(a, "__cycle", true\)\) return false;/,
  'a passive read must require __cycle to be exactly false — defaulting to true when absent')
assert.match(body, /if \(op != "windows"\) return false;/,
  '`windows` is the only op allowed to be passive')
// Its target-carrying modes are NOT the pure enumeration and must stay gated.
for (const mode of ['feedbackHwnd', 'inspectHwnd', 'appQuery']) {
  assert.match(body, new RegExp(`!a\\.ContainsKey\\("${mode}"\\)`),
    `the ${mode} form takes a target and must keep its ownership check`)
}
// No input/capture/inspection op may appear in the allowlist.
for (const op of ['click', 'key', 'type', 'move', 'drag', 'scroll', 'uiaAct', 'windowOp', 'activate',
  'capture', 'ocr', 'uia', 'uiaFromPoint', 'uiaFocused', 'launch', 'clipWrite', 'calm', 'resume']) {
  assert.doesNotMatch(body, new RegExp(`op == "${op}"`), `${op} must never be exempt from ownership`)
}

// ---- 3. the gate itself is unchanged ----------------------------------------------------------
const gate = worker.slice(worker.indexOf('static void EnsureDesktopOwnership'), worker.indexOf('static bool IsPassiveDesktopRead'))
assert.match(gate, /DesktopLease\.TryAcquire\("native cycle: " \+ op, out occupiedBy\)/,
  'a real op must still acquire the lease with the same owner text')
assert.match(gate, /MACHINE_OWNED/, 'and a foreign owner must still refuse with MACHINE_OWNED')
// The housekeeping exemptions are the same five op names, and they are read from the gate body
// itself rather than by counting characters between two of them.
for (const op of ['ping', 'echoargs', 'keyClass', 'stuckPlan', 'probe']) {
  assert.match(gate, new RegExp(`op == "${op}"`), `the original housekeeping exemption for ${op} is untouched`)
}
assert.match(gate, /return;/, 'and the housekeeping branch still returns before acquiring')

// ---- 4. the JS side writes the mark, and CLEARS it, after the user arguments -------------------
assert.match(core, /if \(context\?\.passive === true\) signed\.__passiveRead = true\s*\n\s*else delete signed\.__passiveRead/,
  'the host must set the mark for a passive read AND delete it for every other call')
assert.doesNotMatch(core, /\.\.\.args[^\n]*__passiveRead/,
  'the mark must never be spread from user arguments')
const signedLine = core.indexOf('const signed = { ...args')
const markLine = core.indexOf('signed.__passiveRead = true')
assert.ok(signedLine > 0 && markLine > signedLine,
  'the mark is stamped after `...args`, so a tool argument cannot forge it')
// THE FORGERY CASE: a plain call cannot smuggle the mark in, because the host deletes it.
assert.match(core, /const passive = context\?\.internalCleanup === true \|\| context\?\.passive === true/,
  'only a host-side context can make a call passive')
// `__cycle:false` must NOT be the thing that skips the gate: that would exempt every call.
//
// The gate is guarded by the predicate and nothing else. Inside the predicate the cycle flag may only
// REFUSE the exemption (section 2 pins its exact strict-false form), never stand in for the gate.
assert.ok(worker.includes('if (!IsPassiveDesktopRead(op, args)) EnsureDesktopOwnership(op);'),
  'the ownership gate must be guarded by the passive predicate')
// Only `callPassive` may run a call inside the passive context, and it is allowlisted.
//
// THE BODY IS SLICED BY BRACE MATCHING, NOT BY A CHARACTER DISTANCE. The previous shape used
// `[\s\S]{0,400}` between the signature and the `inputContext.run({ passive: true })` line, so any
// ordinary growth — a clarifying comment, one more guard — moved the anchor past 400 characters and
// reported "the passive context is entered only by callPassive" for entirely correct code. A limit
// tuned to today's comment length is not a contract; the function's own boundaries are.
function methodBody (text, signature) {
  const start = text.indexOf(signature)
  if (start < 0) return null
  const open = text.indexOf('{', start + signature.length)
  if (open < 0) return null
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const char = text[i]
    if (char === '{') depth++
    else if (char === '}' && --depth === 0) return { text: text.slice(start, i + 1), body: text.slice(open, i + 1) }
  }
  return null
}
const callPassive = methodBody(core, 'callPassive (op, args = {}, timeoutMs = DEFAULT_TIMEOUT_MS, killOnTimeout = false)')
assert.ok(callPassive, 'callPassive must stay findable as a method body')
assert.match(callPassive.body, /inputContext\.run\(\{ passive: true \}/,
  'callPassive is what enters the passive context')
// And it stays an allowlisted read: a driving op is rejected before the context is entered.
assert.match(callPassive.body, /!PASSIVE_OPS\.has\(op\)/, 'the op allowlist is checked inside callPassive')
assert.match(callPassive.body, /isInputOp\(op, args\)/, 'and an input-shaped call is refused there too')
assert.equal((core.match(/run\(\{ passive: true \}/g) ?? []).length, 1,
  'exactly one place may enter the passive context')

// ---- 5. stopped/exited behaviour and the passive op list are unchanged --------------------------
assert.match(core, /const PASSIVE_OPS = new Set\(\['windows', 'screens', 'cursor', 'ping', 'probe'\]\)/,
  'the passive op list is unchanged')
assert.match(core, /Panic\.CheckOp|CheckOp\(/,
  'the shipped worker keeps its ordinary brake gate; this check guards the JS contract')

// ---- 6. the image actually contains the fix: source hash matches the bundled helper ------------
//
// `scripts/verify-package.mjs` proves the same invariant over the binary. Keeping it here too makes
// the failure legible at the moment it matters: after `worker.cs` changes, the PREBUILT exe is stale
// until the official build runs, and shipping that exe would hand users a binary without the fix.
// So this check is EXPECTED TO FAIL between the source edit and `buildNativeBundle`, and it must pass
// before packaging. It never writes to the binary or the manifest.
import { createHash } from 'node:crypto'
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const manifestPath = path.join(root, 'lib/core/bin/dsh-computer-use-worker.exe.json')
assert.ok(fs.existsSync(manifestPath), 'the prebuilt worker manifest must exist')
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
assert.equal(manifest.sourceSha256, digest(path.join(root, 'lib/core/worker.cs')),
  'lib/core/bin/dsh-computer-use-worker.exe is stale: run the official build (scripts/build-native.mjs) so the shipped binary contains this fix')
assert.equal(manifest.binarySha256, digest(path.join(root, 'lib/core/bin/dsh-computer-use-worker.exe')),
  'the prebuilt worker binary must match its own recorded hash')

console.log('ok test-passive-owner — passive window read exempt from the desktop lease; every real op, capture, inspection and input still gated; prebuilt worker matches source')
