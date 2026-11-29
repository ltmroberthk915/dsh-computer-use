// build/test-passive-owner-native.mjs — the `@` candidate read must not take the desktop lease.
//
// THE MEASURED 3.1.0 DEFECT (real worker, isolated DSH_COMPUTER_USE_OWNER_FILE): the `@` candidate
// list builds its inventory with `createAppInventory({cu}).list('', {refresh:true})`, which reaches
// the worker's `windows` op. `Handle()` ran `EnsureDesktopOwnership("windows")` unconditionally, so a
// query that only ENUMERATES windows CLAIMED the desktop — the owner file appeared with
// `owner=native cycle: windows` and the handle stayed held, refusing another conversation the machine.
//
// WHAT THIS PROVES WITH TWO REAL WORKERS ON ONE PRIVATE OWNER FILE:
//   1. instance B lists applications through the production inventory: the answer is NOT `unavailable`,
//      and no owner file exists afterwards, and `probe {what:"glow"}` reports cycleLit/armed false;
//   2. instance A takes the SAME private owner file with an ordinary lease-acquiring op that sends no
//      system input (so the mechanism is real, not simulated);
//   3. while A holds it, B still enumerates (the read is exempt) and A's record and file time are
//      untouched — the read neither replaces nor releases someone else's lease;
//   4. a `dryRun` input SHAPE from B is still refused MACHINE_OWNED, so only the pure read is exempt.
//
// ISOLATION: runs on the repository's private non-input desktop (requirePrivateDesktop), with the
// test-private STOP/EXITED/OWNER/AUDIT paths. No input is ever dispatched: the only driving shape is
// `dryRun`, and the worker answers it before dispatch. Windows for the listing come from whatever the
// private desktop has; the assertions never require a user window (an empty list is a valid answer).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { requirePrivateDesktop } from './private-desktop-test.mjs'
import { ComputerUse } from '../lib/core/index.js'
import { createAppInventory } from '../lib/references-apps.js'

// The launcher forwards only the script path, so a CLI --results must be converted to an ABSOLUTE
// path and handed to the child through the environment BEFORE requirePrivateDesktop re-executes us.
{
  const flag = process.argv.indexOf('--results')
  if (flag > 0 && process.argv[flag + 1]) process.env.CUA_PASSIVE_OWNER_RESULTS = path.resolve(process.argv[flag + 1])
}
const resultsPath = process.env.CUA_PASSIVE_OWNER_RESULTS || null
requirePrivateDesktop(import.meta.filename, { timeoutMs: 210000 })

const ownerFile = process.env.DSH_COMPUTER_USE_OWNER_FILE
assert.ok(ownerFile, 'requirePrivateDesktop must supply the test-private DSH_COMPUTER_USE_OWNER_FILE')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-passive-owner-'))

const record = () => { try { return fs.readFileSync(ownerFile, 'utf8') } catch { return null } }
const stamp = () => { try { return fs.statSync(ownerFile).mtimeMs } catch { return null } }
const rows = []
const log = (name, ok, detail) => {
  rows.push({ name, ok: !!ok, detail })
  console.log(JSON.stringify(rows[rows.length - 1]))
}
const workers = []

/** Start one REAL worker against the test-private owner path; it is only ever killed below. */
async function startWorker () {
  const cu = new ComputerUse({ kickoffRequired: false })
  workers.push(cu)
  await cu.call('ping', {})
  return cu
}
async function stopWorker (cu) {
  try { await cu.kill() } catch { /* already gone */ }
  if (cu.proc) await new Promise(resolve => { cu.proc.once('exit', resolve); setTimeout(resolve, 3000).unref() })
}

/** The production candidate list, exactly as the `@` menu builds it. */
async function candidateList (cu) {
  const inventory = createAppInventory({ cu, probe: { probe: async () => new Map() } })
  return inventory.list('', { refresh: true })
}

try {
  // ---- 1. B: the candidate list is silent ----------------------------------------------------
  const b = await startWorker()
  // Start from a clean path so "no owner afterwards" is a statement about this read.
  fs.rmSync(ownerFile, { force: true })
  const before = record()
  assert.equal(before, null, 'precondition: no owner record before the candidate read')

  const listing = await candidateList(b)
  log('candidate-list-answers', Number.isFinite(listing.total), { total: listing.total })
  assert.equal(Number.isFinite(listing.total), true, 'the candidate list must answer with a total')
  assert.equal(listing.unavailable, undefined,
    `the @ candidate list must not degrade to unavailable; got ${JSON.stringify(listing.unavailable)}`)
  assert.equal(Array.isArray(listing.apps), true, 'and it must carry an apps array')

  // The state machine and the indicator, read back from the worker itself.
  const probe = await b.call('probe', { what: 'glow' })
  log('candidate-read-stays-quiet', probe.cycle.cycleLit === false && probe.cycle.armed === false,
    { cycleLit: probe.cycle.cycleLit, armed: probe.cycle.armed, want: probe.glow.want })
  assert.equal(probe.cycle.cycleLit, false, 'a pure enumeration must not light the cycle')
  assert.equal(probe.cycle.armed, false, 'and must not arm the human monitors')
  assert.equal(probe.glow.want, 0, 'and the indicator stays idle')

  assert.equal(record(), null,
    'the @ candidate read must not create the owner file at all')
  log('candidate-read-takes-no-lease', record() === null, { owner: record() })

  // ---- 2. A: a REAL lease holder, from ordinary code ------------------------------------------
  //
  // `windows` on the ORDINARY path (not callPassive) is a lease-acquiring operation that dispatches
  // no system input — so this is the real mechanism a genuine observer uses, not a hand-written file.
  const a = await startWorker()
  const ordinary = await a.call('windows', {})
  assert.equal(Array.isArray(ordinary.windows), true, 'the ordinary observation answers')
  const held = record()
  const heldStamp = stamp()
  log('ordinary-call-takes-lease', held !== null, { owner: held })
  assert.notEqual(held, null, 'an ordinary (non-passive) observation still claims the desktop lease')
  assert.match(held, /owner=native cycle: windows/, 'and records the owner text it always did')
  assert.match(held, /^pid=\d+$/m, 'the record names the holding process')

  // ---- 3. B still reads, and A's lease is untouched -------------------------------------------
  const whileHeld = await candidateList(b)
  log('candidate-read-while-owned-answers', Number.isFinite(whileHeld.total) && whileHeld.unavailable === undefined,
    { total: whileHeld.total, unavailable: whileHeld.unavailable ?? null })
  assert.equal(Number.isFinite(whileHeld.total), true,
    'the read still answers while another worker owns the desktop')
  assert.equal(whileHeld.unavailable, undefined, 'and does not degrade to unavailable')
  assert.equal(Array.isArray(whileHeld.apps), true, 'with an apps array')
  assert.equal(record(), held,
    'a passive read must neither replace nor release the owner record of the live holder')
  assert.equal(stamp(), heldStamp, 'and the record file was not even rewritten')
  log('foreign-lease-preserved', record() === held && stamp() === heldStamp, { owner: record() })

  // ---- 4. only the PURE READ is exempt: a dryRun input shape is still refused -----------------
  //
  // `dryRun` is a click with no dispatch: the worker resolves ownership FIRST, so the refusal is the
  // ownership verdict itself and nothing reaches the machine.
  let refused = null
  try { await b.call('click', { x: 1, y: 1, dryRun: true }) } catch (error) { refused = error }
  const refusedText = String(refused?.message ?? refused ?? '')
  log('dry-run-input-still-refused', /MACHINE_OWNED|Another agent owns/i.test(refusedText), { refused: refusedText.slice(0, 160) })
  assert.match(refusedText, /MACHINE_OWNED|Another agent owns/i,
    'an input shape must still be refused while another worker holds the desktop')
  assert.equal(record(), held, 'a refused input changed nothing about the holder')

  // The passive read is not a licence to release either.
  await stopWorker(a)
  assert.equal(record(), held, 'stopping the holder leaves its record for the next claim, as before')
  await stopWorker(b)

  // ---- 5. and the lease is reclaimable afterwards --------------------------------------------
  const c = await startWorker()
  const reclaimed = await c.call('windows', {})
  assert.equal(Array.isArray(reclaimed.windows), true, 'a later worker can claim the desktop again')
  log('lease-reclaimable', Array.isArray(reclaimed.windows), { windows: reclaimed.windows.length })
  await stopWorker(c)

  const summary = { ok: true, cases: rows.length, privateDesktop: true, ...Object.fromEntries(rows.map(row => [row.name, row.ok])) }
  if (resultsPath) {
    fs.mkdirSync(path.dirname(resultsPath), { recursive: true })
    fs.writeFileSync(resultsPath, JSON.stringify(summary, null, 2) + '\n')
  }
  console.log(JSON.stringify(summary))
} finally {
  for (const cu of workers) { try { await cu.kill() } catch { /* already gone */ } }
  if (!path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep)) throw Error('unsafe test cleanup')
  fs.rmSync(dir, { recursive: true, force: true })
}
