// @dsh/computer-use-core — capability layer (stage-0)
//
// Owns the native worker lifecycle and exposes an ergonomic JS API over it.
// Both transports (MCP server, DSH Cordis plugin) are thin shells over this
// module. Zero npm dependencies by design: the plugin must survive hostile
// npm environments (offline install, hardened caches).
//
// Worker protocol: NDJSON over stdio — one {"op","args"} per line in,
// one {"id","ok","data"|"error"} per line out. First line out is the
// {"event":"ready"} announcement.

import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareNativeBinary, workerReferences, nativeRuntimeIdentity } from './native-runtime.js'
import { parseKeyCommand } from '../key-command.js'
import { verificationRegion } from '../verification-region.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))

const DEFAULT_TIMEOUT_MS = 15_000
const CAPTURE_TIMEOUT_MS = 30_000
const INPUT_CLEANUP_GRACE_MS = 1500
// A UIA tree walk can block the resident's synchronous COM thread. Bound the
// caller's wait separately from recovery of a worker that never returns.
const UIA_READS = new Set(['uia', 'uiaFromPoint', 'uiaFocused'])
function holdDuration (value) {
  if (!Number.isInteger(value) || value < 20 || value > 2000) throw new Error('durationMs must be an integer from 20 to 2000')
  return value
}
const URGENT_CONTROL = new Set(['cancelInput', 'abort', 'panic', 'exit', 'endAsk'])
const INPUT_OPS = new Set(['click', 'shiftClick', 'move', 'drag', 'scroll', 'selectRange',
  'type', 'key', 'uiaAct', 'windowOp', 'activate', 'clipWrite', 'calibrate', 'selftest', 'cuaPrepare'])
const isInputOp = (op, args = {}) => INPUT_OPS.has(op) || (op === 'focus' && args.refocus === true)
// Ops that READ the machine and never touch it. A caller outside the tool surface (the `@` menu's
// running-application inventory) may ask one of these at any time, including while no cycle exists,
// and must not light the cycle, arm the human monitors or take a desktop lease by doing so.
//
// This is an ALLOWLIST ON PURPOSE: anything that could dispatch input, focus, activate, launch or
// change a window is absent, so a future op cannot silently inherit "passive" by being forgotten
// here — it simply stays unavailable to `callPassive`.
const PASSIVE_OPS = new Set(['windows', 'screens', 'cursor', 'ping', 'probe'])
// THE CORE'S ASK DEADLINE, AND IT IS A BARE LITERAL ON PURPOSE (merge-design.md §3, §3.2).
//
// It bounds ONE thing: a wedged worker inside `beginAsk`'s raise sequence (a hung UIA provider), or
// inside `endAsk`'s two file operations. It does NOT bound the wait for a human — there is nothing
// left to bound, because the worker no longer waits at all and the client-UI card has no countdown.
//
// It must never be DERIVED from the tool's timeoutMs. The defect this replaces was exactly that
// coupling: the old call was `this.call('ask', …, (opts.timeoutMs ?? 5000) + 10_000)`, so for every
// tool timeout below 65 s the CORE killed the worker BEFORE the tool's own deadline could fire. The
// measured incident (verify4, 15.58 s and the review's 15 s): `worker timeout: ask (15000ms) —
// worker killed` while the answer was still pending, leaving the STOP file behind with nobody left
// to wait for it (ENGAGE-ASK → ENGAGE-ADOPTED, no RELEASE). Ordering that must hold:
//
//     tool deadline 3_600_000 ms  >  core ask deadline 15_000 ms  >  core endAsk deadline 5_000 ms
//
// Guard G3 asserts the ordering AND that neither number is computed from the other.
const ASK_DEADLINE_MS = 15_000
/** The release is two file operations; if it exceeds this the worker is wedged. */
const END_ASK_DEADLINE_MS = 5_000
export function workerCallError (message, code, op, requestId, outcome = 'unknown') {
  return Object.assign(new Error(`${message} [${code}; outcome=${outcome}]. ${outcome === 'unknown' ? 'Inspect current state before retrying a write.' : 'No input was dispatched by this operation.'}`),
    { code, op, requestId, outcome, detail: message })
}

/** A handoff interrupts an input operation, never the authorized task. */
export function humanContinuation (error = {}) {
  return {
    required: true,
    taskStatus: 'continuing',
    handback: 'received',
    nextAction: 'observe-current-target-then-continue-original-task',
    replayInterruptedInput: false,
    interruptedOperation: error.op || null,
    requestId: error.requestId ?? null,
    outcome: error.outcome === 'not-dispatched' ? 'not-dispatched' : 'unknown',
    instruction: 'Temporary input interruption only. Control has been handed back. You MUST immediately obtain fresh target evidence, verify any partial effect, and continue the original authorized task from its unfinished step until complete. Do not abandon the task, issue a final wrap-up, or ask for permission to continue because of this handoff. Never blindly replay an interrupted write. Explicit user cancellation, manual pause, or exit still takes precedence.',
  }
}

function humanReobserveError (error = {}) {
  const continuation = humanContinuation(error)
  return Object.assign(workerCallError(continuation.instruction, 'HUMAN_REOBSERVE',
    continuation.interruptedOperation, continuation.requestId, continuation.outcome),
  { transient: true, taskStatus: 'continuing', continuation })
}

function workerReobserveError (workerGeneration, interrupted = {}) {
  const outcome = interrupted.outcome === 'unknown' ? 'unknown' : 'not-dispatched'
  const continuation = {
    required: true, taskStatus: 'continuing', reason: 'worker-restarted',
    nextAction: 'observe-current-target-then-continue-original-task',
    replayInterruptedInput: false, outcome, workerGeneration,
    interruptedOperation: interrupted.op || null, requestId: interrupted.requestId ?? null,
    instruction: 'The native worker restarted and previous desktop evidence is invalid. Obtain fresh target evidence, inspect any interrupted operation, and continue the original authorized task. This is worker recovery, not a human handback or permission to replay a write.',
  }
  return Object.assign(workerCallError(continuation.instruction, 'WORKER_REOBSERVE', continuation.interruptedOperation, continuation.requestId, outcome),
    { transient: true, taskStatus: 'continuing', continuation })
}

/** Interactive roles that receive Set-of-Marks labels. */
const SOM_ROLES = new Set([
  'Button', 'MenuItem', 'ListItem', 'TreeItem', 'DataItem', 'TabItem',
  'Hyperlink', 'CheckBox', 'RadioButton', 'ComboBox', 'Edit', 'Spinner',
  'Slider', 'Thumb', 'ScrollBar', 'Custom', 'Pane',
])
const SOM_PATTERNS = /(Invoke|SelectionItem|Toggle|ExpandCollapse|Value|RangeValue|ScrollItem|GridItem)/

export class ComputerUse extends EventEmitter {
  static defaultMaxActionsPerMinute = 72

  /**
   * @param {object} [opts]
   * @param {string} [opts.workerExe] explicit worker path; discovered otherwise
   * @param {(msg: string) => void} [opts.log]
   * @param {number} [opts.handoffWaitLimitMs] inactivity deadline for a handoff (default 60000)
   * @param {number} [opts.handoffRecoveryMs] interval for the lost-idle ping probe (default 5000)
   */
  constructor (opts = {}) {
    super()
    this.workerExe = opts.workerExe || null
    this.log = opts.log || (() => {})
    this.proc = null
    this.retirement = null
    this.passiveReads = 0
    this.passiveWorker = null
    this.seq = 0
    this.pending = new Map() // id -> {resolve, reject, timer}
    this.ready = false
    this.lastMarks = []      // [{id, x, y, w, h, name, role, center:[cx,cy]}]
    this.lastRegion = null   // capture region the marks refer to
    this.lastScale = 1       // screenshot px per screen px (<1 when downscaled)
    // safety knobs (sandraschi SAFETY.md four-piece: HITL + kill switch +
    // rate limit + audit; see DESIGN §8)
    this.dryRun = opts.dryRun ?? false          // simulate actuations, log only
    this.strictCycle = opts.strictCycle === true
    // An internal host capability, never a model-supplied PID or permission grant.
    this.strictWindowControls = opts.strictWindowControls === true
    if (this.strictWindowControls && !this.strictCycle) throw new Error('Window controls require strictCycle')
    // Private native regression host only. No tool argument or inherited environment
    // variable may request this mode. The worker must independently prove containment.
    if (opts.isolatedNonInput !== undefined) {
      const scope = opts.isolatedNonInput
      const targets = Array.isArray(scope?.targets) && scope.targets.length <= 2
        ? Array.from(scope.targets, t => Object.freeze({hwnd:t?.hwnd,pid:t?.pid})) : []
      if (!this.strictCycle || this.dryRun || process.env.DSH_PRIVATE_TEST_ACTIVE !== '1' ||
          typeof scope?.desktop !== 'string' || scope.desktop !== process.env.DSH_PRIVATE_TEST_DESKTOP ||
          !/^DshIsolatedTest-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(scope.desktop) ||
          !targets.length || (targets.length === 2 && (scope.readOnly !== true ||
            targets[0].hwnd === targets[1].hwnd || targets[0].pid === targets[1].pid)) ||
          (scope.readOnly !== undefined && (scope.readOnly !== true || !this.strictWindowControls)) ||
          targets.some(t => typeof t.hwnd !== 'string' || !/^[1-9]\d{0,9}$/.test(t.hwnd) || Number(t.hwnd) > 0x7fffffff ||
            !Number.isSafeInteger(t.pid) || t.pid < 1 || t.pid > 0x7fffffff || t.pid === process.pid)) {
        throw new Error('Invalid private desktop test scope')
      }
      Object.defineProperty(this, 'isolatedNonInput', { value: Object.freeze({
        desktop: scope.desktop, ...(scope.readOnly && {readOnly: true}),
        targets: Object.freeze(targets),
      }) })
    }
    this.kickoffRequired = opts.kickoffRequired !== false // pure observation must not require focusing
    // ---- host-driving debug gates (lib/host-debug.js): two independent switches, both fail closed
    this.hostDebugFile = typeof opts.hostDebugFile === 'string' ? opts.hostDebugFile : ''
    this.hostGate = typeof opts.hostGate === 'function' ? opts.hostGate : null
    this.onHostBlocked = typeof opts.onHostBlocked === 'function' ? opts.onHostBlocked : null
    this.rateLimit = opts.rateLimit ?? { max: ComputerUse.defaultMaxActionsPerMinute, windowMs: 60_000 }
    this.rateWindow = []
    this.humanApproved = opts.autoApprove ?? false // gate for mutating ops
    this.stopped = false         // true while the human's brake is engaged (see 'panic' event)
    this.exited = false          // true once the human ended the session (see 'exit' event)
    this.cooperation = { phase: 'idle', active: false, revision: 0 }
    this.workerGeneration = null
    this.nativeStateSeq = -1
    this.workerStateInvalid = false
    this.runtime = null
    this.inputCleanupGraceMs = INPUT_CLEANUP_GRACE_MS
    this.shutdownGraceMs = INPUT_CLEANUP_GRACE_MS
    // A handoff must be able to end even when a worker event is lost or the native
    // poll thread is blocked. The deadline is measured from the LAST active handoff
    // event (not from the start of the wait), so a human who keeps using the machine
    // keeps the wait alive; only a silent, non-progressing handoff expires.
    this.handoffWaitLimitMs = Number.isFinite(opts.handoffWaitLimitMs) && opts.handoffWaitLimitMs >= 50
      ? opts.handoffWaitLimitMs : 60_000
    this.handoffRecoveryMs = Number.isFinite(opts.handoffRecoveryMs) && opts.handoffRecoveryMs >= 10
      ? opts.handoffRecoveryMs : 5_000
    this.activeActions = new Map()
    this.inputContext = new AsyncLocalStorage()
    // Monotonic counter of UNSOLICITED state transitions (panic/ask/resume/exit). Anything that
    // learns the machine's state asynchronously — above all the `ask` op, which can take seconds and
    // reports how it ended — captures this before the call and re-checks it after: a reply that
    // describes a state older than the newest event must never overwrite it (F2).
    this.stateSeq = 0
    this.lastMarks = []          // [{id, x, y, w, h, name, role, center:[cx,cy]}]
    this.maps = new Map()        // hwnd -> {marks, sig, ts, title} landmark cache
    this.markSequence = 0
    this.lastMarkFrame = null
    this.onWorkerExit = this.onWorkerExit.bind(this)
  }

  // ---------------- worker plumbing ----------------
  // Preparation may overlap approved discovery, but it owns no native cycle.
  // A standby has a separate pipe and is never visible to call()/ensureWorker().
  canPrewarm () {
    return this.strictWindowControls && this.strictCycle && !this.dryRun && !this.disposed &&
      !this.proc && !this._ensuring && !this.retirement && !this.workerStateInvalid &&
      !this.stopped && !this.exited && !this.secureDesktop && !this.cooperation?.active &&
      !this.activeActions.size && !this.pending.size && !this.inputContext.getStore()?.passive
  }

  standbyIdentity () {
    const binary = resolve(this.workerExe || compileWorkerSync(this.log, true))
    const source = join(__dirname, 'worker.cs')
    const bundled = join(__dirname, 'bin', 'dsh-computer-use-worker.exe')
    const runtime = nativeRuntimeIdentity(binary)
    const shipped = nativeRuntimeIdentity(bundled)
    if (!runtime.verified || !shipped.verified || runtime.buildId !== shipped.buildId ||
        runtime.binaryHash !== shipped.binaryHash || runtime.sourceHash !== shipped.sourceHash ||
        runtime.sourceHash !== createHash('sha256').update(readFileSync(source)).digest('hex'))
      throw new Error('Standby requires a verified copy of the current bundled worker')
    const env = this.workerEnvironment(runtime)
    const keys = Object.keys(env).filter(k => /^DSH_(CU_|COMPUTER_USE_|PRIVATE_TEST_)/i.test(k)).sort()
    const stamp = createHash('sha256').update(JSON.stringify([binary, runtime, keys.map(k => [k, env[k]])]))
      .update(readFileSync(binary + '.json')).update(readFileSync(bundled + '.json')).digest('hex')
    return { binary, runtime, env, stamp }
  }

  // Give the provider a turn to start discovery before synchronous native
  // identity checks and Windows process creation. This reservation has no
  // child or desktop access. Cancellation must also work before the tick.
  deferPrewarm (signal, current) {
    const until = performance.now() + 10_000
    let stop
    const cancel = () => {
      if (this._queuedStandby === slot) {
        this._queuedStandby = null
        clearImmediate(task)
        signal.removeEventListener('abort', cancel)
      }
      stop?.()
    }
    const slot = this._queuedStandby = { signal, cancel }
    const task = setImmediate(() => {
      try {
        if (signal.aborted || !current() || this._queuedStandby !== slot ||
            performance.now() >= until) return
        cancel()
        stop = this.prewarmWorker({ signal })
        if (this._standby?.cancel === stop) this._standby.until = until
      } catch { /* ordinary startup remains available */ }
      finally { if (this._queuedStandby === slot) cancel() }
    })
    task.unref?.()
    signal.addEventListener('abort', cancel, { once: true })
    return cancel
  }

  prewarmWorker ({ signal, current } = {}) {
    const skip = () => {}
    if (!signal || signal.aborted || !this.canPrewarm()) { this.cancelPrewarm(); return skip }
    const existing = this._standby || this._queuedStandby
    if (existing) {
      if (existing.signal === signal) return existing.cancel
      this.cancelPrewarm()
    }
    if (typeof current === 'function') return this.deferPrewarm(signal, current)
    let child
    try {
      const { binary, env, stamp } = this.standbyIdentity()
      if (signal.aborted || !this.canPrewarm()) return skip
      const token = randomUUID().replaceAll('-', '')
      env.DSH_CU_STANDBY = token
      child = spawn(binary, ['--standby'], { cwd: dirname(binary), env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      const cancel = () => { if (this._standby?.child === child) this.cancelPrewarm() }
      const slot = this._standby = { child, token, signal, stamp, cancel, until: performance.now() + 10_000 }
      slot.timer = setTimeout(cancel, 10_000)
      slot.timer.unref?.()
      // No ready event, cooperation, log data or other output is legal here.
      child.once('error', cancel); child.once('exit', cancel)
      child.stdin.once('error', cancel)
      child.stdout.once('data', cancel); child.stderr.once('data', cancel)
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
      return cancel
    } catch {
      // Prewarming is optional. Never substitute an unchecked or compiled worker.
      if (child && this._standby?.child === child) this.cancelPrewarm()
      return skip
    }
  }

  detachStandby () {
    const slot = this._standby
    this._standby = null
    const { child, cancel } = slot
    clearTimeout(slot.timer)
    slot.signal.removeEventListener('abort', cancel)
    child.off('exit', cancel)
    child.stdout.off('data', cancel); child.stderr.off('data', cancel)
    return slot
  }

  cancelPrewarm () {
    this._queuedStandby?.cancel()
    if (!this._standby) return
    const { child } = this.detachStandby()
    try { child.stdin.destroy() } catch {}
    try { child.kill() } catch {}
  }

  async promoteWorker ({ signal, assertOwnership } = {}) {
    const slot = this._standby
    if (!slot) return false
    const { child } = slot
    const check = () => {
      if (!signal || signal.aborted || typeof assertOwnership !== 'function' ||
          this.disposed || this.stopped || this.exited || this.secureDesktop ||
          this.inputContext.getStore()?.passive || this.inputContext.getStore()?.internalCleanup)
        throw workerCallError('Native startup cancelled', 'INPUT_CANCELLED', null, null, 'not-dispatched')
      const grant = assertOwnership()
      if (grant === false || grant?.then || signal.aborted)
        throw workerCallError('Native startup requires current ownership', 'INPUT_CANCELLED', null, null, 'not-dispatched')
    }
    const abort = () => { if (this.proc === child && !this.ready) { try { child.kill() } catch {} } }
    try {
      check()
      if (!this.canPrewarm() || slot.signal.aborted || child.killed || child.exitCode !== null ||
          !child.stdin.writable || performance.now() >= slot.until) { slot.cancel(); return false }
      const current = this.standbyIdentity()
      if (current.stamp !== slot.stamp)
        throw workerCallError('Standby worker changed', 'WORKER_PROTOCOL_INCOMPATIBLE', null, null, 'not-dispatched')
      check()
      if (slot !== this._standby || !this.canPrewarm() || performance.now() >= slot.until) {
        slot.cancel(); return false
      }
      this.detachStandby()
      signal.addEventListener('abort', abort, { once: true })
      const p = this.spawnWorker({ ...current, child, token: slot.token }).finally(() => {
        if (this._ensuring === p) this._ensuring = null
      })
      this._ensuring = p
      await p
      check()
      return true
    } catch (error) {
      slot.cancel()
      abort()
      throw error
    } finally { signal?.removeEventListener('abort', abort) }
  }

  // Parallel inventory and cursor reads must await the same in-flight spawn.
  ensureWorker () {
    this.cancelPrewarm()
    const context = this.inputContext.getStore()
    if (this.disposed && !(context?.internalCleanup && this.proc)) return Promise.reject(new Error('computer-use plugin is unloaded'))
    if (!context?.passive) this.passiveWorker = null
    if (this.proc?.stdin?.writableEnded) return Promise.reject(new Error('worker shutdown is still in progress'))
    if (this.proc && this.ready) return Promise.resolve()
    if (this._ensuring) return this._ensuring
    const p = this.spawnWorker().finally(() => { if (this._ensuring === p) this._ensuring = null })
    this._ensuring = p
    return p
  }

  workerEnvironment (runtime) {
    // Host guard: this core runs INSIDE the DSH host process, so process.pid IS the host pid -
    // but the window a human interacts with belongs to a DIFFERENT process of the same Electron
    // app (main vs renderer/GPU), so the worker is also given the executable path, which
    // recognises every process of the app at once. The worker refuses to drive any window of
    // either; one-shot CLI runs (no env) keep the guard disabled.
    const env = { ...process.env, DSH_CU_STRICT_CYCLE: this.strictCycle ? '1' : '0', DSH_CU_HOST_PID: String(process.pid), DSH_CU_HOST_EXE: process.execPath || '',
      DSH_CU_PACKAGE_VERSION: runtime.packageVersion, DSH_CU_BUILD_ID: runtime.buildId,
      DSH_CU_SOURCE_HASH: runtime.sourceHash || '', DSH_CU_BINARY_HASH: runtime.binaryHash,
      ...(this.hostDebugFile ? { DSH_CU_HOST_DEBUG_FILE: this.hostDebugFile } : {}) }
    delete env.DSH_CU_STANDBY
    delete env.DSH_CU_ISOLATED_TEST_TARGET
    delete env.DSH_CU_ISOLATED_TEST_TARGET_2
    delete env.DSH_CU_ISOLATED_READ_ONLY
    delete env.DSH_CU_BOUND_WINDOW
    if (this.strictWindowControls) env.DSH_CU_BOUND_WINDOW = '1'
    if (this.isolatedNonInput) {
      const { desktop, targets: [target, second] } = this.isolatedNonInput
      if (env.DSH_PRIVATE_TEST_ACTIVE !== '1' || env.DSH_PRIVATE_TEST_DESKTOP !== desktop || !this.strictCycle)
        throw new Error('Private desktop test binding changed')
      env.DSH_CU_ISOLATED_TEST_TARGET = target.hwnd + ':' + target.pid
      if (second) env.DSH_CU_ISOLATED_TEST_TARGET_2 = second.hwnd + ':' + second.pid
      if (this.isolatedNonInput.readOnly) env.DSH_CU_ISOLATED_READ_ONLY = '1'
    }
    return env
  }

  spawnWorker (standby) {
    if (standby) this.workerExe = standby.binary
    else if (!this.workerExe || !existsSync(this.workerExe)) {
      // Prefer the verified prebuilt helper; source checkouts use Windows csc.
      this.workerExe = compileWorkerSync(this.log)
    }
    this.spawnRuntime = standby?.runtime || nativeRuntimeIdentity(this.workerExe)
    const env = standby?.env || this.workerEnvironment(this.spawnRuntime)
    this.log(`[core] host guard armed for pid ${process.pid} (${process.execPath})`)
    // A cached helper must never inherit a lock on the host's install directory.
    const binary = resolve(this.workerExe)
    this.proc = standby?.child || spawn(binary, [], { cwd: dirname(binary), env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    // A CHILD THAT FAILS TO START MUST NAME ITSELF (2026-09-13). Every computer_* tool died with a
    // bare `Error: spawn UNKNOWN` — no path, no syscall, no Windows code — because NOTHING listened
    // for this child's 'error' event: an unhandled 'error' on an EventEmitter is thrown, so the rich
    // error object (which names the file Windows refused) was discarded on the way out.
    const child = this.proc
    this.workerStartedAt = new Date().toISOString()
    this.passiveWorker = this.inputContext.getStore()?.passive ? child : null
    this.proc.on('error', (e) => {
      let file = '?'
      try { file = `${existsSync(this.workerExe)} exists, ${statSync(this.workerExe).size} bytes` } catch { file = 'stat failed' }
      this.log(`[core] WORKER SPAWN FAILED: code=${e.code} errno=${e.errno} syscall=${e.syscall} ` +
        `exe=${this.workerExe} (${file})`)
      this.spawnError = e
    })
    this.proc.stdin.on('error', (e) => this.log(`[worker:stdin] ${e.message}`))
    this.proc.stdout.setEncoding('utf8')
    let buf = ''
    this.proc.stdout.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        if (this.proc === child) this.onLine(line)
      }
    })
    this.proc.stderr.on('data', (d) => this.log(`[worker:stderr] ${d}`))
    this.proc.on('exit', (code) => { if (this.proc === child) this.onWorkerExit(code) })
    return new Promise((resolve, reject) => {
      const finish = (error) => {
        clearTimeout(t)
        this.off('ready', ready); this.off('dead', dead); this.off('worker-incompatible', incompatible)
        child.off('error', failed)
        if (error) reject(error); else resolve()
      }
      const ready = () => finish()
      const dead = code => finish(new Error(`worker died at startup (code ${code})`))
      const incompatible = error => finish(error)
      const failed = e => finish(new Error(`worker could not be started: code=${e.code} syscall=${e.syscall} path=${e.path || this.workerExe}`))
      const t = setTimeout(() => {
        finish(new Error('worker ready timeout'))
        try { if (this.proc === child) child.kill() } catch { /* already gone */ }
      }, 10_000)
      // surface the real reason instead of letting the raw emitter error escape
      child.once('error', failed)
      this.once('ready', ready); this.once('dead', dead); this.once('worker-incompatible', incompatible)
      if (standby) {
        try { child.stdin.write('START ' + standby.token + '\n') }
        catch (error) { finish(error) }
      }
    })
  }

  onWorkerExit (code) {
    const clean = this.retirement?.child === this.proc && this.retirement?.eof && code === 0
    this.ready = false
    this.proc = null
    this.passiveWorker = null
    this.workerStateInvalid = !clean
    if (clean) this.workerGeneration = null
    this.cooperation = { phase: 'unknown', active: false, revision: 0, valid: false, workerGeneration: this.workerGeneration }
    this.maps.clear(); this.lastMarks = []; this.lastMarkFrame = null
    this.finishUiaRead(false)
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.cleanup?.(); p.reject(Object.assign(workerCallError('worker exited', 'worker-exited', p.op, id), { workerGeneration: p.workerGeneration, cleanup: { cleanupConfirmed: false, cleanupState: 'worker-exited' } })) }
    this.pending.clear()
    this.emit('dead', code)
  }

  onLine (line) {
    let msg
    try { msg = JSON.parse(line) } catch { this.log(`[worker:badline] ${line.slice(0, 200)}`); return }
    if (msg.event === 'ready') {
      const expected = this.isolatedNonInput?.targets, actual = msg.runtime?.isolatedTargets
      const listed = expected?.length === 2
        ? Array.isArray(actual) && actual.length === 2 && expected.every((t,i) =>
          actual[i]?.hwnd === Number(t.hwnd) && actual[i]?.pid === t.pid)
        : actual === undefined
      // Production spawns must speak the ordered protocol. An old custom binary
      // cannot safely participate in cancellation or generation-aware recovery.
      if (this.spawnRuntime && (!listed || msg.protocolVersion !== 2 || typeof msg.workerGeneration !== 'string' ||
          !msg.workerGeneration || !Number.isSafeInteger(msg.cooperation?.stateSeq) ||
          msg.cooperation.workerGeneration !== msg.workerGeneration ||
          (msg.runtime?.strictWindowControls === true) !== this.strictWindowControls ||
          (msg.runtime?.isolatedNonInput === true) !== !!this.isolatedNonInput ||
          (this.isolatedNonInput && (msg.runtime?.strictCycle !== true ||
            (msg.runtime?.isolatedReadOnly === true) !== !!this.isolatedNonInput.readOnly ||
            msg.runtime?.isolatedHwnd !== Number(this.isolatedNonInput.targets[0].hwnd) ||
            msg.runtime?.isolatedPid !== this.isolatedNonInput.targets[0].pid)))) {
        this.ready = false; this.workerStateInvalid = true
        this.emit('worker-incompatible', workerCallError('native worker protocol is incompatible; reinstall or rebuild the current helper',
          'WORKER_PROTOCOL_INCOMPATIBLE', null, null, 'not-dispatched'))
        try { this.proc?.kill() } catch { /* already gone */ }
        return
      }
      this.ready = true
      // COLD-START STATE SYNC (cold-start bug, 2026-09-13): the worker has already adopted any STOP
      // or EXITED record that predates this process, and it reports that state with `ready`. Without
      // this the core started from "not stopped" while the machine was stopped — measured: core
      // stopped=false/exited=false while native said engaged/stopped=true and the light was wrong.
      // This is NOT a fake key press: no event is emitted, nothing is announced and nothing is
      // released — the mirror simply starts out agreeing with the machine.
      if (typeof msg.stopped === 'boolean') this.stopped = msg.stopped
      if (typeof msg.exited === 'boolean') this.exited = msg.exited
      this.workerGeneration = msg.workerGeneration || msg.runtime?.workerGeneration || msg.cooperation?.workerGeneration || null
      this.nativeStateSeq = -1
      this.runtime = this.spawnRuntime ? { ...this.spawnRuntime, ...msg.runtime, workerGeneration: this.workerGeneration } : msg.runtime || null
      this.cooperation = { phase: 'idle', active: false, revision: 0 }
      this.workerStateInvalid = false
      if (msg.cooperation) this.syncCooperation(msg.cooperation, false)
      this.maps.clear(); this.lastMarks = []; this.lastMarkFrame = null
      this.emit('ready', msg)
      return
    }
    // stdout from a replaced child is already filtered; generation also guards
    // protocol-level delayed events and records restored by an observer.
    const generation = msg.workerGeneration || msg.cooperation?.workerGeneration || msg.data?.cooperation?.workerGeneration
    if (generation && this.workerGeneration && generation !== this.workerGeneration) return
    if (msg.event === 'handoff') {
      this.syncCooperation(msg.cooperation)
      return
    }
    // Secure-desktop transitions (UAC prompt / lock screen, human request 2026-11-04): the
    // worker refuses to dispatch while it stands and clears it the moment the normal desktop
    // returns. Mirror the state so callers can show it, and let the plugin notify the human.
    if (msg.event === 'secure') {
      this.secureDesktop = msg.why === 'active'
      this.emit('secure', msg)
      return
    }
    // Durable brake events are separate from automatic physical-input handoff.
    //   panic  — ESC: the human ABORTED. The machine is stopped; wrap up briefly, then wait.
    //   resume — Ctrl+Alt+R: work may continue (a PAUSE ends; it never ends the cycle).
    //   ask    — the agent asked a question: the machine is PAUSED inside a LIVE cycle for as long
    //            as the answer takes. It is NOT an exit, and the worker holds `_engaged`/STOP while
    //            the question is open — so the mirror is stopped=true, exited UNCHANGED. (A single
    //            shared branch used to make this `exited=true, stopped=false`: two lies at once, and
    //            both of those flags are read by the plugin's cycle gate.)
    //   exit   — Ctrl+Alt+Q: the human ENDED the session. Stop the turn outright, stop streaming.
    if (msg.event === 'panic' || msg.event === 'resume' || msg.event === 'exit' || msg.event === 'ask') {
      if (msg.event === 'panic') this.stopped = true
      else if (msg.event === 'resume') this.stopped = false
      else if (msg.event === 'ask') this.stopped = true
      else { this.stopped = false; this.exited = true }
      // MY OWN ask is not an "external" state change (2026-09-13, Codex review): the worker notifies
      // `ask` from EngageAsk, i.e. while this caller is inside its OWN `ask()` — between `beginAsk`
      // and the answer — so counting it as a change would make the core discard its own reply and
      // leave the mirror disagreeing with the machine. Only changes OTHER than the one this request
      // caused may invalidate its reply. (The merge did not change this: `beginAsk` still raises the
      // brake and still notifies once; what went away is the worker-side WAIT, not the event.)
      if (msg.event === 'ask' && this._askOpen) this._askOpen.own++
      this.stateSeq++
      this.emit(msg.event, msg)
      return
    }
    if (this.uiaRead?.id === msg.id) this.finishUiaRead(true)
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    p.cleanup?.()
    if (msg.data?.cooperation) this.syncCooperation(msg.data.cooperation)
    if (msg.ok) p.resolve(msg.data)
    else {
      const error = workerCallError(msg.error || 'worker error', msg.code || 'worker-refusal-or-error', p.op, msg.id,
        msg.outcome === 'not-dispatched' ? 'not-dispatched' : 'unknown')
      if (msg.glowHealth) error.glowHealth = msg.glowHealth
      for (const key of ['dragStarted', 'expectedCursor', 'actualCursor', 'cursorCheck']) if (msg[key] !== undefined) error[key] = msg[key]
      // A gate refusal is an ACTIONABLE state, not a crash: the settings page surfaces the last one.
      if (/HOST_DEBUG_GATE/.test(String(error.message || ''))) { try { this.onHostBlocked?.() } catch { } }
      p.reject(error.code === 'HUMAN_REOBSERVE' ? humanReobserveError(error) : error)
    }
  }

  /**
   * @param {string} op worker op
   * @param {object} [args]
   * @param {number} [timeoutMs] hard cap on this call
   * @param {boolean} [killOnTimeout] kill a wedged worker when that cap expires (default true)
   * @returns {Promise<any>} worker `data` payload
   */
  // Cleanup runs under its own explicit authority. A cancelled user context must
  // not block key release or the closing of a question; ordinary tools never use it.
  callInternal (op, args = {}, timeoutMs = DEFAULT_TIMEOUT_MS, killOnTimeout = true, beforeDispatch) {
    if (!['cancelInput', 'calm', 'endAsk', 'abort'].includes(op)) throw new Error('unsupported internal cleanup operation')
    return this.inputContext.run({ internalCleanup: true }, () => this.call(op, args, timeoutMs, killOnTimeout, beforeDispatch))
  }

  /**
   * Read the machine WITHOUT starting, lighting or arming anything.
   *
   * THE DEFECT THIS EXISTS FOR (measured on the real 3.0.0 build): typing `@` in the composer
   * listed running applications, the inventory called `cu.call('windows')`, and `call()` signs
   * EVERY request with `__cycle: true`. The worker treats a signed cycle op as "an agent cycle is
   * live" and lights the cyan breathing border plus the human monitors — off a pure read, before
   * the human had chosen anything, with no driving call behind it and no ordinary way to stop it.
   *
   * A passive read is stamped `__cycle: false`, so the worker's own cycle gate stays shut: nothing
   * is lit, nothing is armed, and the desktop lease is untouched. It is deliberately restricted to
   * `PASSIVE_OPS`, and it never sends `__inputSeries` — it cannot drive the machine even if a
   * caller passes driving-looking arguments.
   *
   * It does NOT clear a brake, resume a cycle or bypass `Panic.CheckOp`: a stopped session still
   * refuses, and an exited one still reports its record. Only the lighting is suppressed.
   */
  callPassive (op, args = {}, timeoutMs = DEFAULT_TIMEOUT_MS, killOnTimeout = false) {
    if (!PASSIVE_OPS.has(op)) throw new Error(`unsupported passive read operation: ${String(op)}`)
    if (isInputOp(op, args)) throw new Error(`unsupported passive read operation: ${String(op)}`)
    // `passive` is its own flag, NOT `internalCleanup`: cleanup is an authority for releasing input,
    // and a future change to it must not silently widen what a read may do. It has exactly two
    // readers in `call()`: the `__cycle` signature and the host-written `__passiveRead` mark.
    return this.inputContext.run({ passive: true }, async () => {
      this.passiveReads++
      try { return await this.call(op, args, timeoutMs, killOnTimeout) }
      finally {
        // Only passive reads used this worker. A real call claims it synchronously
        // in ensureWorker. Sending calm here would acquire somebody else's lease.
        if (--this.passiveReads === 0 && this.proc?.pid && this.passiveWorker === this.proc) {
          await this.retireWorker({ trigger: 'passive read' }, undefined, true)
        }
      }
    })
  }

  async cancelRequest (requestId, child, reason, killOnFailure = true) {
    const cleanup = { requestId, workerGeneration: this.workerGeneration, requested: true,
      cleanupConfirmed: false, cleanupState: 'unconfirmed', workerKilled: false }
    const sameWorker = () => {
      if (this.proc !== child) throw Object.assign(new Error('original worker exited before cleanup'), { code: 'worker-replaced' })
    }
    try {
      sameWorker()
      const ack = await this.callInternal('cancelInput', { requestId }, this.inputCleanupGraceMs, false, sameWorker)
      if (ack?.requestId !== undefined && ack.requestId !== requestId) throw new Error('cancellation acknowledgement named another request')
      if (ack?.workerGeneration && ack.workerGeneration !== cleanup.workerGeneration) throw new Error('cancellation acknowledgement named another worker')
      cleanup.cancelled = ack?.cancelled === true
      cleanup.cleanupConfirmed = ack?.cleanupConfirmed === true && ack?.ownedInputCount === 0
      cleanup.cleanupState = ack?.cleanupState || (cleanup.cleanupConfirmed ? 'released' : 'unconfirmed')
      if (Number.isInteger(ack?.ownedInputCount)) cleanup.ownedInputCount = ack.ownedInputCount
    } catch (error) {
      cleanup.cleanupState = this.proc !== child ? 'worker-exited' : 'ack-failed'
      cleanup.errorCode = error.code || 'cleanup-error'
    }
    if (!cleanup.cleanupConfirmed && killOnFailure && this.proc === child) {
      cleanup.killReason = reason
      try { cleanup.workerKilled = child.kill() !== false } catch { cleanup.workerKilled = false }
    }
    return cleanup
  }

  async call (op, args = {}, timeoutMs = DEFAULT_TIMEOUT_MS, killOnTimeout = true, beforeDispatch) {
    const running = Object.hasOwn(args || {}, 'selectionRunning') || Object.hasOwn(args || {}, 'selectionMethod')
    if (running && (op !== 'cuaPrepare' || !this.strictWindowControls || !this.strictCycle || this.dryRun ||
        args.selectionRunning !== true || args.selectionMethod !== 'getApp' || args.selection !== true ||
        args.activation !== true || args.selectionNotice !== true || Object.keys(args).length !== 5))
      throw workerCallError('Invalid running app notice', 'BACKGROUND_SCOPE', op, null, 'not-dispatched')
    const identity = op === 'windowBinding'
    const scoped = this.strictWindowControls && (identity || op === 'uia' || op === 'uiaAct')
    const documentText = Object.hasOwn(args || {}, 'documentText')
    if (documentText && (!scoped || args.documentText !== true || (!identity && (op !== 'uia' || args.targets !== false))))
      throw workerCallError('Document access requires a bound read', 'BACKGROUND_SCOPE', op, null, 'not-dispatched')
    if (identity && (documentText
      ? !((args.preview === true && !Object.hasOwn(args,'previewId')) ||
          (!Object.hasOwn(args,'preview') && typeof args.previewId === 'string' && /^[a-f0-9]{32}$/.test(args.previewId)))
      : Object.hasOwn(args,'preview') || Object.hasOwn(args,'previewId')))
      throw workerCallError('An approved document needs a single current identity preview', 'BACKGROUND_SCOPE', op, null, 'not-dispatched')
    const controlArgs = identity ? ['hwnd', 'documentText', 'preview', 'previewId'] : op === 'uia'
      ? ['hwnd', 'expectPid', 'binding', 'query', 'targets', 'depth', 'maxNodes', 'limit', 'budgetMs', 'documentText']
      : ['hwnd', 'expectPid', 'binding', 'target', 'action', 'requireUnique', 'backgroundOnly', 'value']
    if ((!scoped && (identity || Object.hasOwn(args || {}, 'binding'))) ||
        (scoped && (!this.strictCycle || this.dryRun || !args ||
          !Number.isSafeInteger(args.hwnd) || args.hwnd <= 0 || args.hwnd > 0x7fffffff ||
          Object.keys(args).some(k => !controlArgs.includes(k)) ||
          (!identity && (!Number.isSafeInteger(args.expectPid) || args.expectPid <= 0 || args.expectPid > 0x7fffffff ||
            typeof args.binding !== 'string' || !/^[0-9a-f]{32}$/.test(args.binding))) ||
          (op === 'uia' && (args.query !== true || typeof args.targets !== 'boolean')) ||
          (op === 'uiaAct' && (args.backgroundOnly !== true || args.requireUnique !== true ||
            typeof args.target !== 'string' || !args.target || !['select', 'setValue', 'invoke'].includes(args.action) ||
            (args.action === 'setValue' ? typeof args.value !== 'string' : Object.hasOwn(args, 'value')))))))
      throw workerCallError('Invalid strict window scope', 'BACKGROUND_SCOPE', op, null, 'not-dispatched')
    if (this.isolatedNonInput) {
      const target = this.isolatedNonInput.targets.find(t =>
        Number(t.hwnd) === (op === 'focus' ? args?.expectHwnd : args?.hwnd))
      if ((this.isolatedNonInput.readOnly && !documentText &&
           !['ping', 'abort', 'calm', 'panic', 'exit'].includes(op)) ||
          (!this.isolatedNonInput.readOnly && documentText))
        throw workerCallError('Wrong private fixture operation', 'BACKGROUND_SCOPE', op, null, 'not-dispatched')
      if ((!identity && !['uia', 'uiaAct', 'focus', 'cuaPrepare', 'ping', 'abort', 'cancelInput', 'calm', 'panic', 'exit'].includes(op)) ||
          ((identity || ['focus','uia','uiaAct'].includes(op)) && !target) ||
          (op === 'focus' && (args.expectHwnd !== Number(target.hwnd) || args.refocus !== false || args.strictHwnd !== true)) ||
          ((op === 'uia' || op === 'uiaAct') && (args.hwnd !== Number(target.hwnd) || args.expectPid !== target.pid)) ||
          (op === 'uia' && args.query !== true) ||
          (op === 'uiaAct' && (args.requireUnique !== true || args.backgroundOnly !== true || !args.target ||
            !['select', 'setValue', 'invoke'].includes(args.action))))
        throw workerCallError('Operation outside private desktop test scope', 'BACKGROUND_SCOPE', op, null, 'not-dispatched')
    }
    const input = isInputOp(op, args)
    const priorGeneration = this.workerGeneration
    const invalidAtStart = this.workerStateInvalid
    const context = this.inputContext.getStore()
    const signal = context?.signal
    const check = () => {
      if (this.disposed && !context?.internalCleanup) throw workerCallError('computer-use plugin is unloaded', 'worker-unavailable', op, null, 'not-dispatched')
      if (signal?.aborted) throw workerCallError('owning tool cancelled', 'INPUT_CANCELLED', op, null, 'not-dispatched')
      beforeDispatch?.()
      context?.assertOwnership?.()
    }
    check()
    let child, queueDeadline
    do {
      // An inventory read can enter outside the plugin's cycle gate. Admit it on
      // the next worker if cleanup has reserved this one. Nothing was written yet.
      while (!context?.internalCleanup && this.retirement) {
        await this.retirement.done
        check()
      }
      try { await this.ensureWorker() }
      catch (error) { throw workerCallError(error.message || String(error), 'worker-unavailable', op, null, 'not-dispatched') }
      child = this.proc
      if (!child) throw workerCallError('worker exited before dispatch', 'worker-exited', op, null, 'not-dispatched')
      queueDeadline ??= Date.now() + timeoutMs
      while (this.uiaRead && !URGENT_CONTROL.has(op)) {
        await this.waitForUiaRead(op, input, signal, queueDeadline)
        if (this.proc !== child) throw workerCallError('worker exited before dispatch', 'worker-exited', op, null, 'not-dispatched')
        if (Date.now() >= queueDeadline) throw workerCallError('deadline expired waiting for the UIA read', 'worker-uia-busy', op, null, 'not-dispatched')
      }
      check()
    } while (!context?.internalCleanup && this.retirement)
    if (input && (invalidAtStart || (priorGeneration && priorGeneration !== this.workerGeneration))) {
      if (this.stopped || this.exited) throw workerCallError('manual pause/exit remains authoritative', 'ABORTED', op, null, 'not-dispatched')
      throw workerReobserveError(this.workerGeneration, { op })
    }
    const id = ++this.seq
    const generation = this.workerGeneration
    if (input && context?.actionRecord) Object.assign(context.actionRecord, {
      requestId: id, workerGeneration: generation, runtime: this.runtime,
    })
    // __cycle is signed last. A caller cannot forge another input series or turn.
    //
    // `__cycle:false` means "this call does not light or arm the cycle", and there are exactly two
    // authorities for it: internal cleanup (which runs under its own explicit authority) and a
    // passive read (`callPassive`). Neither can dispatch input, so neither can open a cycle.
    //
    // `__passiveRead` is a SEPARATE, narrower mark and it is NOT a licence to skip checks. It exists
    // because `__cycle:false` alone still took the desktop lease: measured in 3.1.0, the `@` candidate
    // list called `windows` through `callPassive`, the worker's `Handle()` ran
    // `EnsureDesktopOwnership(op)` unconditionally and wrote `owner=native cycle: windows`, holding the
    // handle — so another conversation could be refused the machine by a read that never touched it.
    // The worker honours this mark ONLY for a strict allowlist of side-effect-free ops with no
    // arguments of consequence (see `EnsureDesktopOwnership`); every real control, screenshot,
    // inspection and input op keeps its ownership check exactly as before.
    const passive = context?.internalCleanup === true || context?.passive === true
    const signed = { ...args, __cycle: !passive, __kickoff: this.kickoffRequired }
    // THE MARK IS WRITTEN BY THE HOST, NOT MERELY DEFAULTED.
    //
    // `{ ...args }` above copies whatever the caller sent, so a plain `call('windows', {
    // __passiveRead: true })` would otherwise arrive at the worker carrying a forged exemption. Both
    // branches are therefore explicit: a passive read sets `true`, EVERY other call DELETES the key.
    // Stamping only the true case (the previous shape) left a caller-supplied value in place for
    // ordinary calls, which is exactly the contract this marker must not have.
    if (context?.passive === true) signed.__passiveRead = true
    else delete signed.__passiveRead
    if (input) signed.__inputSeries = context?.inputSeries || randomUUID()
    // The two host-driving gates travel with EVERY call so the worker can decide per request:
    // gate 1 = the calling conversation is full permission, gate 2 = debug mode was switched on by
    // hand. Both unknown/absent => false (fail closed). Tools cannot forge these: they are stamped
    // here, after the caller's args, exactly like __cycle.
    if (this.hostGate) {
      let gate = null
      try { gate = this.hostGate(context) } catch { gate = null }
      signed.__hostDebug = !!(gate && gate.debug === true)
      signed.__hostFull = !!(gate && gate.full === true)
    }
    return new Promise((resolve, reject) => {
      let written = false
      const read = UIA_READS.has(op) && killOnTimeout ? (this.uiaRead = { id, child, timedOut: false }) : null
      const cleanup = () => signal?.removeEventListener('abort', abort)
      const deferReadRecovery = () => {
        if (!read || this.uiaRead !== read) return
        read.timedOut = true
        this.emit('uia-read-settled', false)
        const grace = Math.min(timeoutMs, DEFAULT_TIMEOUT_MS)
        read.watchdog = setTimeout(() => {
          if (this.proc !== child || this.uiaRead !== read) return
          this.log(`[core] UIA read ${id} (${op}) still blocked after ${grace}ms recovery grace; stopping worker pid=${child.pid}`)
          try { child.kill() } catch { /* already gone */ }
        }, grace)
      }
      const fail = async (code, message, timeout) => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer); cleanup()
        const error = workerCallError(message, code, op, id, input && written ? 'unknown' : 'not-dispatched')
        error.operationDispatched = written
        error.workerGeneration = generation
        if (input && written) {
          // Stop the original request out of band, then allow a bounded cleanup
          // acknowledgement before killing a worker that may still own a key down.
          error.cleanup = await this.cancelRequest(id, child, timeout ? 'input-timeout' : 'caller-cancelled', killOnTimeout)
        } else if (read) {
          if (!written && this.uiaRead === read) this.finishUiaRead(false)
          else if (written) deferReadRecovery()
        } else if (timeout && killOnTimeout) {
          try { if (this.proc === child) child.kill() } catch { /* already gone */ }
        }
        reject(error)
      }
      const abort = () => {
        // beginAsk is a receipt-producing transaction: after dispatch we need
        // its askId to release the exact brake. ask() checks cancellation before
        // showing the card and always closes that receipt in its finally.
        if (op === 'beginAsk' && written) return
        void fail('INPUT_CANCELLED', 'owning tool cancelled; inspect any accepted input before retrying', false)
      }
      const timer = setTimeout(() => {
        const message = read
          ? `UIA observation timed out: ${op} (${timeoutMs}ms); worker still finishing this read. Narrow the tree or use a point query once it returns.`
          : `worker timeout: ${op} (${timeoutMs}ms)` + (input ? ' — cancellation and owned-input cleanup requested before worker recovery' : killOnTimeout ? ' — worker recovery requested' : ' — worker left alive so cleanup can finish')
        void fail('worker-timeout', message, true)
      }, Math.max(0, queueDeadline - Date.now()))
      this.pending.set(id, { resolve, reject, timer, op, input, cleanup, abort, child, workerGeneration: generation })
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) { abort(); return }
      if ((scoped || running) && (passive || this.runtime?.strictWindowControls !== true || this.runtime?.verified !== true)) {
        void fail('BACKGROUND_UNSUPPORTED', 'Worker does not confirm strict window identity checks.', false)
        return
      }
      if (this.strictCycle && !passive && ['windows', 'uia', 'uiaAct', 'capture', 'ocr', 'windowBinding'].includes(op) &&
          (this.proc !== child || !this.ready || !generation || this.workerGeneration !== generation ||
           this.runtime?.workerGeneration !== generation || this.runtime?.strictCycle !== true)) {
        void fail('BACKGROUND_UNSUPPORTED', 'Worker does not confirm foreground monitoring. Stop without switching routes.', false)
        return
      }
      // A radio selection is a separate capability. Never send a strict
      // selection to the general foreground SelectionItem implementation.
      if (op === 'uiaAct' && signed.action === 'select' && (this.strictCycle || signed.backgroundOnly === true) &&
          (!this.strictCycle || passive || signed.backgroundOnly !== true || !signed.target ||
            this.runtime?.backgroundRadioSelect !== true)) {
        void fail('BACKGROUND_UNSUPPORTED', 'Strict background selection requires a current observed radio button and a supporting worker. No input sent.', false)
        return
      }
      // A legacy worker silently ignores extra fields and can activate the target.
      // Require the live worker's capability, even for direct or batched calls.
      if (op === 'uiaAct' && signed.backgroundOnly !== undefined && signed.backgroundOnly !== false &&
          (signed.backgroundOnly !== true || this.proc !== child || !this.ready || !generation ||
            this.workerGeneration !== generation || this.runtime?.workerGeneration !== generation ||
            this.runtime?.backgroundOnly !== true)) {
        void fail('BACKGROUND_UNSUPPORTED', 'No confirmed background support in this worker. No input sent. Stop without switching routes.', false)
        return
      }
      try {
        written = true // a synchronous pipe failure still leaves dispatch uncertain
        child.stdin.write(JSON.stringify({ id, op, args: signed }) + '\r\n')
      } catch (error) {
        void fail('worker-write-failed', 'worker input pipe rejected the request: ' + error.message, false)
      }
    })
  }

  finishUiaRead (completed) {
    const read = this.uiaRead
    if (!read) return
    this.uiaRead = null
    clearTimeout(read.watchdog)
    this.emit('uia-read-settled', completed && !read.timedOut)
  }

  // Only the stdin reader's cancellation command is out of band. Preserve
  // emergency/release requests, but never queue ordinary work behind a slow
  // observation after its caller has given up. Do not replay any request.
  waitForUiaRead (op, input, signal, deadline) {
    const busy = () => workerCallError('native UIA observation still busy; this request was not sent',
      'worker-uia-busy', op, null, 'not-dispatched')
    if (this.uiaRead.timedOut || Date.now() >= deadline) return Promise.reject(busy())
    return new Promise((resolve, reject) => {
      const finish = (error) => {
        clearTimeout(timer)
        this.off('uia-read-settled', settled)
        this.off('input-cancel', cancel)
        signal?.removeEventListener('abort', cancel)
        if (error) reject(error); else resolve()
      }
      const settled = (completed) => finish(completed ? null : busy())
      const cancel = () => finish(workerCallError('cancelled before dispatch', 'INPUT_CANCELLED', op, null, 'not-dispatched'))
      const timer = setTimeout(() => finish(busy()), Math.max(0, deadline - Date.now()))
      this.once('uia-read-settled', settled)
      if (input) this.once('input-cancel', cancel)
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) cancel()
    })
  }

  async boundedShutdown (promise) {
    let timer
    try { return await Promise.race([promise.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), this.shutdownGraceMs) })]) }
    finally { clearTimeout(timer) }
  }

  async kill ({ unload } = {}) {
    this.cancelPrewarm()
    if (unload) this.disposed = true
    const ownAttempt = this.inputContext.getStore()?.actionRecord?.attemptId
    const actions = [...this.activeActions.entries()].filter(([id]) => id !== ownAttempt).map(([, settled]) => settled)
    this.emit('input-cancel')
    const child = this.proc
    const info = unload && { ...unload, ...this.workerIdentity() }
    if (unload) this.recordLifecycle(info, 'unload-requested')
    if (child) {
      let exited, detach
      const death = new Promise(resolve => {
        exited = resolve
        if (typeof child.once === 'function') {
          child.once('exit', exited); detach = () => child.off('exit', exited)
        } else {
          this.once('dead', exited); detach = () => this.off('dead', exited)
        }
      })
      try {
        const sameWorker = () => { if (this.proc !== child) throw new Error('original worker already exited') }
        try { await this.callInternal('abort', {}, 1000, false, sameWorker) } catch { /* best effort */ }
        if (this.proc === child) {
          try { child.kill() } catch { /* failure is reported as unknown below */ }
          if (!await this.boundedShutdown(death)) {
            // Termination itself is uncertain. Settle local callers honestly so
            // disposal cannot silently discard their final audit records.
            for (const [id, pending] of this.pending) if (pending.child === child) {
              this.pending.delete(id); clearTimeout(pending.timer); pending.cleanup?.()
              pending.reject(Object.assign(workerCallError('worker shutdown did not confirm process exit', 'worker-shutdown-unconfirmed', pending.op, id),
                { cleanup: { cleanupConfirmed: false, cleanupState: 'shutdown-unconfirmed' } }))
            }
          }
        }
      } finally { detach() }
    }
    // In-flight actuate() finally blocks emit the persistent settlement. Waiting
    // for process exit alone is too early; never wait for the action invoking us.
    await this.boundedShutdown(Promise.all(actions))
    if (unload) {
      const outcome = child && this.proc === child ? 'exit-unconfirmed' : 'exited'
      this.recordLifecycle(info, child ? outcome : 'no-worker', { exitCode: child?.exitCode, signal: child?.signalCode })
    }
  }

  // ---------------- screen observation ----------------
  syncCooperation (state, notify = true) {
    if (!state || this.workerStateInvalid) return false
    if (state.workerGeneration && this.workerGeneration && state.workerGeneration !== this.workerGeneration) return false
    if (Number.isSafeInteger(state.stateSeq)) {
      if (state.stateSeq <= this.nativeStateSeq) return false
    } else if (this.nativeStateSeq >= 0) return false // never downgrade an ordered worker
    if (Number(state.revision) < Number(this.cooperation.revision)) return false
    if (Number(state.revision) === Number(this.cooperation.revision) && Number.isFinite(state.inputEpoch) &&
        state.inputEpoch < (this.cooperation.inputEpoch || 0)) return false
    if (Number.isSafeInteger(state.stateSeq)) this.nativeStateSeq = state.stateSeq
    const inputChanged = Number.isFinite(state.inputEpoch) && state.inputEpoch !== (this.cooperation.inputEpoch || 0)
    this.cooperation = state
    if (state.active || inputChanged) { this.maps.clear(); this.lastMarks = []; this.lastMarkFrame = null }
    if (notify) this.emit('handoff', state)
    return true
  }

  withInputContext (context, fn) {
    return this.inputContext.run({ signal: context?.signal, assertOwnership: context?.assertOwnership,
      cycleId: context?.cycleId ?? null, sessionKey: context?.sessionKey ?? null, agentKey: context?.agentKey ?? null,
      inputSeries: randomUUID() }, fn)
  }

  waitForHuman () {
    const signal = this.inputContext.getStore()?.signal
    const started = performance.now()
    const state = () => Object.fromEntries(['phase', 'active', 'revision', 'heldCount', 'lastKind', 'quietRemainingMs', 'inputEpoch']
      .filter(key => this.cooperation[key] !== undefined).map(key => [key, this.cooperation[key]]))
    const report = (phase, extra = {}) => {
      const record = { ts: Date.now(), op: 'handoff-wait', phase, waitedMs: Math.round(performance.now() - started), cooperation: state(), ...extra }
      try { this.emit('handoff-wait', record) } catch { /* diagnostics never own the wait */ }
      return record
    }
    return new Promise((resolve, reject) => {
      let finished = false
      let limitTimer = null
      let recoveryTimer = null
      const limitMs = this.handoffWaitLimitMs
      const recoveryMs = this.handoffRecoveryMs
      const events = ['handoff', 'panic', 'ask', 'exit', 'dead', 'input-cancel']
      const cleanup = () => {
        for (const event of events) this.off(event, listeners[event])
        signal?.removeEventListener('abort', cancelled)
        clearTimeout(limitTimer)
        clearTimeout(recoveryTimer)
      }
      const finish = (error) => {
        if (finished) return
        finished = true
        cleanup()
        const record = report(error ? 'ended-with-error' : 'handback', error ? { code: error.code, cancelSource: error.cancelSource || null } : {})
        if (error) { if (!error.handoffWait) error.handoffWait = record; reject(error) } else resolve()
      }
      const cancelled = () => {
        const source = signal?.aborted ? 'host-signal' : 'core-input-cancel'
        const code = signal?.reason?.code || signal?.reason?.name
        const reasonCode = typeof code === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : 'unspecified'
        const snapshot = state()
        const error = workerCallError(`waiting for the human was cancelled; source=${source}; reasonCode=${reasonCode}; waitedMs=${Math.round(performance.now() - started)}; phase=${snapshot.phase}; heldCount=${snapshot.heldCount ?? 'unknown'}. Cancellation ended the local wait; it does not explain why handback was delayed`, 'INPUT_CANCELLED', null, null, 'not-dispatched')
        error.cancelSource = source
        finish(error)
      }
      // A silent, non-progressing handoff must not consume the whole cooperative tool
      // deadline (3,600,000 ms for cooperative tools). Every ACTIVE handoff event
      // re-arms this timer, so a human who keeps using the machine is never cut off;
      // only a lost/stuck idle event expires.
      let heldExpiries = 0
      const timeoutError = (code, reason, message) => {
        const snapshot = state()
        const error = workerCallError(message, code, null, null, 'not-dispatched')
        error.transient = true
        error.taskStatus = 'continuing'
        error.continuation = {
          required: true,
          taskStatus: 'continuing',
          reason,
          nextAction: 'observe-current-target-then-continue-original-task',
          replayInterruptedInput: false,
          outcome: 'not-dispatched',
          instruction: 'The handoff wait made no progress and was closed locally. Obtain fresh target evidence, inspect any partial effect, and continue the original authorized task; never replay a partial write.',
        }
        error.handoffWait = report('timeout', { code, limitMs, cooperation: snapshot })
        finish(error)
      }
      const expire = () => {
        if (finished) return
        // A physically held key/button is not "no progress" — the human is still
        // using the machine, and the worker intentionally waits for release + 3 s.
        // A genuinely held button gets a 5x longer cap so a STALE held counter
        // (lost key-up / blocked poll thread) cannot hold the wait for the whole
        // 3,600,000 ms cooperative deadline.
        if (Number(this.cooperation.heldCount) > 0) {
          if (++heldExpiries >= 5) {
            timeoutError('HANDOFF_HELD_TIMEOUT', 'handoff-held-timeout',
              `worker still reports heldCount=${this.cooperation.heldCount} after ${heldExpiries} inactivity windows (${limitMs}ms each); inspect the held key/button and re-observe before continuing.`)
            return
          }
          armLimit()
          return
        }
        heldExpiries = 0
        timeoutError('HANDOFF_WAIT_TIMEOUT', 'handoff-wait-timeout',
          `waiting for the human made no progress for ${limitMs}ms; worker reports phase=${state().phase}, heldCount=0, quietRemainingMs=${state().quietRemainingMs ?? 'unknown'}. Re-observe the current target and continue the authorized task; never replay a partial write.`)
      }
      const armLimit = () => {
        if (finished) return
        clearTimeout(limitTimer)
        limitTimer = setTimeout(expire, limitMs)
      }
      // A worker that lost the final idle event can still answer `ping`. This is a
      // recovery probe, not a substitute for the event path: it runs only after
      // recoveryMs and never re-arms the inactivity limit without fresh input evidence.
      const recover = async () => {
        if (finished) return
        let fresh = false
        try {
          const data = await this.call('ping', {}, 4000)
          if (finished) return
          if (data?.cooperation) {
            const beforeEpoch = this.cooperation.inputEpoch
            const accepted = this.syncCooperation(data.cooperation, false)
            if (accepted && !this.cooperation.active) { finish(); return }
            fresh = accepted && Number.isFinite(data.cooperation.inputEpoch) && data.cooperation.inputEpoch !== beforeEpoch
          }
        } catch { /* a busy worker is not evidence either way */ }
        if (finished) return
        if (fresh) armLimit()
        recoveryTimer = setTimeout(recover, recoveryMs)
      }
      const check = () => {
        if (signal?.aborted) return cancelled()
        if (this.stopped || this.exited) return finish(workerCallError('manual pause/exit remains authoritative', 'ABORTED', null, null, 'not-dispatched'))
        if (!this.cooperation.active) return finish()
        armLimit()
      }
      const listeners = Object.fromEntries(events.map(event => [event, event === 'dead' ?
        () => finish(workerCallError('worker exited while waiting', 'worker-exited', null, null, 'not-dispatched')) :
        event === 'input-cancel' ? cancelled : check]))
      for (const event of events) this.on(event, listeners[event])
      signal?.addEventListener('abort', cancelled, { once: true })
      report('started')
      check()
      if (!finished) {
        armLimit()
        recoveryTimer = setTimeout(recover, recoveryMs)
      }
    })
  }

  async waitInputReady () {
    if (this.workerStateInvalid) {
      const context = this.inputContext.getStore()
      if (context?.signal?.aborted) throw workerCallError('owning tool cancelled', 'INPUT_CANCELLED', null, null, 'not-dispatched')
      context?.assertOwnership?.()
      await this.ensureWorker()
      if (context?.signal?.aborted) throw workerCallError('owning tool cancelled', 'INPUT_CANCELLED', null, null, 'not-dispatched')
      context?.assertOwnership?.()
      if (this.workerStateInvalid) throw workerCallError('native worker has not supplied a fresh ready snapshot', 'WORKER_STATE_UNAVAILABLE', null, null, 'not-dispatched')
      if (this.stopped || this.exited) throw workerCallError('manual pause/exit remains authoritative', 'ABORTED', null, null, 'not-dispatched')
      throw workerReobserveError(this.workerGeneration)
    }
    if (!this.cooperation.active) return
    await this.waitForHuman()
    this.inputContext.getStore()?.assertOwnership?.()
    throw humanReobserveError({ outcome: 'not-dispatched' })
  }

  cancelInputs () {
    this.cancelPrewarm()
    this.emit('input-cancel')
    for (const pending of [...this.pending.values()]) if (pending.input || INPUT_OPS.has(pending.op)) pending.abort?.()
  }

  /** Raw capture; returns { image: Buffer, mime, region, cursor, settled, settleMs, ts, scaledTo }. */
  async screenshot (opts = {}) {
    const data = await this.call('capture', {
      x: opts.x, y: opts.y, width: opts.width, height: opts.height,
      preset: opts.preset,
      shotWindow: opts.hwnd, clickWitness: opts.clickWitness === true,
      format: opts.format || 'jpeg',
      quality: opts.quality ?? 75,
      // ~1280 wide ≈ Anthropic WXGA guidance: ⌈w/28⌉×⌈h/28⌉ tokens ≈ 1600; bigger
      // wastes vision tokens, smaller loses text legibility (DESIGN §6)
      maxWidth: opts.maxWidth ?? 1280,
      cursor: opts.cursor ?? false,
      // timing: wait for pixel stability before grabbing, hard-capped so it can't stall
      wait: opts.wait || 'auto',
      waitCapMs: opts.waitCapMs,
      stableMs: opts.stableMs,
    }, CAPTURE_TIMEOUT_MS)
    this.lastRegion = data.region
    this.lastScale = data.scaledTo && data.region.width ? data.scaledTo / data.region.width : 1
    return { ...data, image: Buffer.from(data.image, 'base64') }
  }

  /**
   * Text-first screen state — the grounding channel that works even for
   * models without native vision. Merges: window list + active window +
   * shallow UIA tree of the active window + cursor. This is the default
   * observation tool; screenshots are the *verification* channel.
   */
  async screenState (opts = {}) {
    const [windows, cursor] = await Promise.all([
      this.call('windows', {}),
      this.call('cursor', {}),
    ])
    const active = (windows.windows || []).find(w => w.active) || null
    // Never attach a later foreground window's controls to an earlier inventory.
    // A failed observation still leaves a useful window list and cursor.
    const generation = this.workerGeneration
    let uia = null, issue
    if (!active?.hwnd || !active.pid) issue = 'NO_ACTIVE_WINDOW'
    else {
      try {
        const read = await this.call('uia', { hwnd: active.hwnd, expectPid: active.pid, requireForeground: true,
          depth: opts.uiaDepth ?? 5, maxNodes: opts.uiaMaxNodes ?? 260 })
        if (generation !== this.workerGeneration || read.hwnd !== active.hwnd || read.pid !== active.pid)
          issue = 'STALE_SNAPSHOT'
        else uia = read
      } catch (error) {
        if (['INPUT_CANCELLED', 'ABORTED', 'HUMAN_REOBSERVE'].includes(error?.code)) throw error
        issue = /^[A-Z][A-Z0-9_]{1,63}$/.test(error?.code) ? error.code : 'UIA_UNAVAILABLE'
      }
    }
    return {
      active, windows: windows.windows, cursor,
      cooperation: windows.cooperation, indicator: windows.indicator, virtualScreen: windows.virtualScreen,
      runtime: this.runtime, workerGeneration: this.workerGeneration,
      uiaRoot: uia && uia.root, uiaFlat: (uia && uia.flat) || [],
      uiaCount: uia && uia.count, uiaTruncated: !uia || uia.truncated !== false, uiaBudget: uia?.budget,
      ...(issue ? { uiaIssue: issue } : {}), ...(uia?.hasUnreadableElements ? { hasUnreadableElements: true } : {}), ts: Date.now(),
    }
  }

  /**
   * Set-of-Marks: label interactive elements M1..Mn on the current screen.
   * Returns the annotated screenshot plus a text mark table. Clicking by
   * mark ids refer to the same observed map as the text table.
   */
  async marks (opts = {}) {
    const map = opts.landmarkMap || await this.landmarks({ hwnd: opts.hwnd, depth: opts.uiaDepth ?? 6,
      maxNodes: opts.uiaMaxNodes ?? 300, maxMarks: opts.maxMarks })
    await this.validateMarkFrame()
    const state = { active: { hwnd: map.hwnd }, cursor: await this.call('cursor', {}) }
    // capture FIRST so the visible region drives the ghost-mark filter:
    // minimized windows live at (-32000, -32000) in UIA and must never receive
    // mark ids (clicking them would throw the cursor off-screen)
    const shot = await this.screenshot({ ...opts, quality: opts.quality ?? 80 })
    await this.validateMarkFrame()
    const region = shot.region
    const onScreen = (r) => r.x + r.width >= region.x && r.x <= region.x + region.width
      && r.y + r.height >= region.y && r.y <= region.y + region.height
    const markList = map.marks.filter(m => onScreen({ x: m.x, y: m.y, width: m.w, height: m.h }))
    let annotated = null
    if (opts.annotated !== false && markList.length > 0) {
      // marks are in screen px; map into screenshot px space (screenshot px = screen px × scale)
      const scaled = markList.map(m => ({
        id: m.id,
        x: Math.round((m.x - shot.region.x) * this.lastScale),
        y: Math.round((m.y - shot.region.y) * this.lastScale),
        w: Math.round(m.w * this.lastScale), h: Math.round(m.h * this.lastScale),
      }))
      const res = await this.call('annotate', {
        image: shot.image.toString('base64'), marks: scaled, quality: 80,
      }, CAPTURE_TIMEOUT_MS)
      annotated = Buffer.from(res.image, 'base64')
    }
    return { marks: markList, annotated, raw: opts.raw || !annotated ? shot.image : undefined,
      mime: annotated ? 'image/jpeg' : shot.mime, rawMime: shot.mime,
      region: shot.region, imageSize: shot.imageSize, capturedAt: shot.capturedAt,
      cursorInImage: shot.cursorInImage, scaledTo: shot.scaledTo,
      settled: shot.settled, settleMs: shot.settleMs,
      state: { active: state.active, cursor: state.cursor }, ts: shot.ts ?? Date.now() }
  }

  // ---------------- actions (all audited) ----------------
  async move (x, y) { return this.actuate('move', { x, y }) }

  async click (target, opts = {}) {
    const witness = verificationRegion(opts.verificationRegion)
    const pt = await this.resolveTarget(target) // {x,y} | {mark:'M3'} | [x,y]
    return this.actuate('click', {
      x: pt.x, y: pt.y, button: opts.button || 'left', clicks: opts.clicks || 1,
      ...(opts.ctrl ? { ctrl: true } : {}), ...(opts.shift ? { shift: true } : {}),
      ...(opts.durationMs !== undefined ? { holdMs: holdDuration(opts.durationMs) } : {}),
      settleMs: opts.settleMs ?? 40,
      ...(witness ? { verificationRegion: witness } : {}),
      ...(opts.shotGeometry ? { shotGeometry: opts.shotGeometry } : {}),
      ...(opts.shotWitness ? { shotWitness: opts.shotWitness } : {}),
      ...(opts.strictHwnd ? { strictHwnd: true } : {}),
      // Embedded renderers (a WeChat article panel, an Electron child) belong to a DIFFERENT
      // process than the window that hosts them, so the occlusion check reads them as "covered"
      // even though the pixel is inside the app the caller activated. The worker already
      // implements the escape hatch; forward it, or a whole class of real apps is unclickable.
      ...(opts.allowCovered ? { allowCovered: true } : {}),
      ...((pt.expectHwnd || opts.expectHwnd) ? { expectHwnd: pt.expectHwnd || opts.expectHwnd } : {}),
    })
  }

  async drag (from, to, opts = {}) {
    const a = await this.resolveTarget(from)
    const b = await this.resolveTarget(to)
    return this.actuate('drag', { fromX: a.x, fromY: a.y, toX: b.x, toY: b.y, ...opts,
      ...((a.expectHwnd || opts.expectHwnd) ? { expectHwnd: a.expectHwnd || opts.expectHwnd } : {}) })
  }

  async scroll (direction, lines, opts = {}) {
    // BUG FIX (2026-09-12): the old signature took `opts` but the tool layer passed the
    // point itself, so opts.at was always undefined (x/y silently dropped — the wheel
    // always fired wherever the cursor happened to be) and a null argument crashed with
    // "Cannot read properties of null (reading 'at')". Accept both shapes now.
    const o = opts || {}
    const at = o.at || (o.x !== undefined && o.y !== undefined ? o : null)
    const pt = at ? await this.resolveTarget(at) : null
    return this.actuate('scroll', { direction, lines, ...(pt ? { x: pt.x, y: pt.y } : {}),
      ...(o.expectHwnd ? { expectHwnd: o.expectHwnd } : {}),
      ...(o.strictHwnd ? { strictHwnd: true } : {}), ...(o.shotGeometry ? { shotGeometry: o.shotGeometry } : {}) })
  }

  // Anchor-based selection: click the START, scroll freely, then shift+click the END.
  // Replaces drag-select, whose end point depends on drag duration and auto-scroll speed.
  async shiftClick (x, y, opts = {}) {
    const witness = verificationRegion(opts.verificationRegion)
    return this.actuate('shiftClick', { x, y, clicks: opts.clicks || 1, settleMs: opts.settleMs ?? 90,
      ...(witness ? { verificationRegion: witness } : {}),
      ...(opts.expectHwnd ? { expectHwnd: opts.expectHwnd } : {}) })
  }

  async selectRange (a = {}) { return this.actuate('selectRange', a) }

  // Low-level control action through the accessibility tree: press a button, SELECT A TAB,
  // expand a combo, set a field's value — one COM call, no pointer travel, no screenshot.
  async uiaAct (a = {}) { return this.actuate('uiaAct', a) }

  // Screenshot timing: wait for the frame signature to stop changing / to change at all.
  async waitStable (opts = {}) { return this.call('waitStable', opts) }
  async waitChange (opts = {}) { return this.call('waitChange', opts) }

  // Agent-activity indicator (blue border) — observations do not light it, actuations do.
  async indicator (opts = {}) { return this.call('indicator', opts) }

  /**
   * The agent has STOPPED driving: cut the border instantly (no ease-out), exactly like the
   * emergency brake. Called when the agent's turn ends, so a lingering blue border can never
   * claim the machine is still under control after control actually stopped.
   */
  async calm ({ beforeDispatch, retire } = {}) {
    this.cancelPrewarm()
    if (retire) return this.retireWorker(retire, beforeDispatch)
    return this.callInternal('calm', {}, DEFAULT_TIMEOUT_MS, true, beforeDispatch)
  }

  workerIdentity () {
    return { pid: this.proc?.pid ?? null, workerGeneration: this.proc ? this.workerGeneration : null,
      workerStartedAt: this.proc ? this.workerStartedAt : null }
  }

  recordLifecycle (info, outcome, details) {
    this.emit('worker-lifecycle', { ts: new Date().toISOString(), event: 'worker-lifecycle',
      ...info, outcome, ...details })
  }

  async retireWorker (details, beforeDispatch, passiveOnly = false) {
    this.cancelPrewarm()
    beforeDispatch?.()
    const child = this.proc
    const info = { ...details, ...this.workerIdentity() }
    const record = (outcome, extra) => this.recordLifecycle(info, outcome, extra)
    if (!child) {
      record('no-worker')
      return { released: true, worker: 'absent' }
    }
    if (this.retirement) return { released: false, reason: 'worker release already in progress' }
    const { promise, resolve } = Promise.withResolvers()
    const retirement = { child, done: promise, eof: false }
    this.retirement = retirement
    const sameOwner = () => {
      beforeDispatch?.()
      if (this.proc !== child) throw workerCallError('original worker exited before release', 'worker-replaced', 'calm', null, 'not-dispatched')
    }
    let onExit
    try {
      record('release-requested')
      let ack
      if (!passiveOnly) {
        ack = await this.callInternal('calm', {}, DEFAULT_TIMEOUT_MS, false, sameOwner)
        if (ack?.released === false || ack?.desktopOwned === true || ack?.ownedInputCount > 0) {
          const reason = ack?.reason || 'native input or lease is still held'
          record('release-unconfirmed', { reason, handoff: !!ack?.cooperation?.active,
            ownedInputCount: ack?.ownedInputCount, desktopOwned: ack?.desktopOwned })
          return { ...ack, released: false, reason }
        }
        if (ack?.released !== true || ack.desktopOwned !== false || ack.ownedInputCount !== 0) {
          // A custom older worker can return its existing release receipt. It
          // does not supply enough information to retire the process.
          record('retirement-skipped', { reason: 'worker did not report input and lease state' })
          return ack
        }
        record('released', { ownedInputCount: ack.ownedInputCount, desktopOwned: ack.desktopOwned })
        sameOwner()
        if (this.stopped || this.exited || this.cooperation.active) {
          const reason = 'control state changed during release'
          record('retirement-skipped', { reason })
          return { released: false, reason }
        }
      }
      // The native request loop drains buffered messages and returns on EOF.
      const exited = new Promise(done => { onExit = done; child.once('exit', done) })
      retirement.eof = true
      child.stdin.end()
      if (!await this.boundedShutdown(exited) && this.proc === child) {
        child.kill()
        if (!await this.boundedShutdown(exited)) throw new Error('released worker did not confirm process exit')
      }
      record('exited', { exitCode: child.exitCode, signal: child.signalCode })
      return ack
    } catch (error) {
      record('release-error', { reason: error.code || error.message })
      throw error
    } finally {
      if (onExit) child.off('exit', onExit)
      this.retirement = null
      resolve()
    }
  }

  /// **Ask the human one question, machine paused — the ONE question path.**
  ///
  /// Only for the rare case where the agent is genuinely blocked on a decision it must not make
  /// alone. This is a TRANSACTION in two worker ops and one client-UI wait:
  ///
  ///   1. `beginAsk` — the worker writes the STOP file, paints the fast-breathing red, raises the
  ///      host and puts the caret in the composer, then RETURNS AT ONCE. The worker's single-threaded
  ///      op loop is never occupied by the wait, so `abort`/`panic`/any other op is answered while a
  ///      question is open (the old one-shot `ask` op held the loop for the whole window).
  ///   2. `opts.onAsk(info)` — the ANSWER CHANNEL, required. The plugin hands the question to the
  ///      client-UI card `ask_user_question` uses; it resolves with `{answered, keepPause, …}` and
  ///      has no countdown of its own. That is the "hang until the human answers" the human asked for.
  ///   3. `endAsk` — issued from the `finally`, so EVERY ending releases: answered, dismissed,
  ///      aborted turn, tool deadline, `onAsk` throwing. `keepPause` travels from the human's own
  ///      choice on the card (①让你停 / ②放你走, D3) — never derived from how the call ended.
  ///
  /// @param {object} opts
  /// @param {string} opts.question
  /// @param {(info: {askId:number, hostRaised:boolean, caretPlaced:boolean}) => Promise<object>} opts.onAsk
  ///   resolves `{answered:boolean, keepPause?:boolean, selected?:string[], custom?:string, reason?:string}`
  /// @returns {Promise<object>} `{...answer, question, askId, stopped, exited, release}`
  async ask (opts = {}) {
    if (typeof opts.onAsk !== 'function') {
      throw new Error('ask() requires onAsk: the worker no longer waits for a human; the answer comes from the client UI')
    }
    // The ask reports state (it engages and releases a brake), so its replies are state reports, not
    // just data, and the guard counts EXTERNAL state changes only (F2): the worker's own `ask`
    // notification belongs to this very request (see onLine), so it must not invalidate anything.
    // Anything else that arrived meanwhile — above all Ctrl+Alt+Q — makes a reply history, and
    // history may not overwrite the present. The window is far longer now (a human reading a card,
    // not a 60 s clock), so that discipline matters MORE, not less: it is applied to the release.
    const before = this.stateSeq
    const tracker = { own: 0 }
    this._askOpen = tracker
    let b
    try {
      // A throw HERE means nothing was engaged (the worker verified `Panic.Engaged`, or refused for
      // NO-CYCLE) — so there is nothing to release and no `endAsk` is sent.
      b = await this.call('beginAsk', { question: opts.question }, ASK_DEADLINE_MS)
    } finally {
      this._askOpen = null
    }
    const askId = b && b.askId
    const askWorker = this.proc
    const sameAskWorker = () => {
      if (this.proc !== askWorker) throw Object.assign(new Error('question worker exited; its askId cannot release a replacement worker'), { code: 'worker-replaced' })
    }
    let answer = null
    let rel = null
    let via = 'ok'
    try {
      const context = this.inputContext.getStore()
      if (context?.signal?.aborted) throw workerCallError('owning tool cancelled after the ask brake was engaged', 'INPUT_CANCELLED', 'beginAsk', null, 'unknown')
      context?.assertOwnership?.()
      answer = await opts.onAsk({ askId, hostRaised: !!(b && b.hostRaised), caretPlaced: !!(b && b.caretPlaced) })
      // `via` is an AUDIT LABEL ONLY — it decides nothing. The pause decision is `keepPause`, and it
      // comes from the human: ①让你停 keeps the brake, and every other ending (②放你走, a typed custom
      // answer, a dismissed card, an aborted turn, the tool deadline, a missing answer) releases it.
      via = !answer ? 'ok'
        : answer.answered ? 'answered'
          : (answer.reason === 'cancelled' ? 'cancelled'
            : (answer.reason === 'aborted' || answer.reason === 'tool-timeout') ? 'aborted' : (answer.reason || 'ok'))
    } finally {
      // SOMEONE must read the answer's decision — `|| false` would turn "the channel never said" into
      // a release, which is the safe direction but would hide a broken channel. Require a boolean and
      // shout when it is missing; a channel that cannot state the pause decision must not silently
      // keep a brake up.
      const keepPause = answer && typeof answer.keepPause === 'boolean' ? answer.keepPause : false
      if (answer && typeof answer.keepPause !== 'boolean') {
        this.log('[ask] the answer channel returned no keepPause boolean — releasing the brake (the safe direction): ' +
          JSON.stringify({ answered: (answer && answer.answered) === true, reason: answer && answer.reason }))
      }
      // CAPTURE THE STATE THE RELEASE IS ALLOWED TO OVERWRITE (Codex-review discipline, kept from the
      // old ask). `endAsk`'s own audit record is not a state change, so `before` does not move for a
      // normal release; if a Ctrl+Alt+Q (or a new panic) lands while the release is in flight, the
      // reply describes a machine that no longer exists and must not be applied on top of it.
      const beforeRelease = this.stateSeq
      try {
        rel = await this.callInternal('endAsk', { askId, via, keepPause }, END_ASK_DEADLINE_MS, /* killOnTimeout */ false, sameAskWorker)
      } catch (e) {
        // ONE retry: the first attempt may have timed out against a briefly busy worker. A second
        // failure is not swallowed — the audit pair (ENGAGE-ASK with no ASK-RELEASE) is the signal,
        // and the orphan sweep is the backstop. NEVER a kill here (killOnTimeout:false above): the
        // dead worker's STOP file would outlive every waiter, which is the defect being removed.
        try {
          rel = await this.callInternal('endAsk', { askId, via: via + '+retry', keepPause }, END_ASK_DEADLINE_MS, false, sameAskWorker)
        } catch (e2) {
          this.log(`[ask] endAsk failed twice: ${e2.message} — the brake may need the orphan sweep (the next worker call sweeps it, or the human's Ctrl+Alt+R)`)
        }
      }
      if (rel) {
        if (this.stateSeq === beforeRelease) {
          this.stopped = !!rel.stopped
          if (rel.exited) this.exited = true
        } else {
          this.log('[ask] a state change arrived while the ask brake was being released — the newer state stands')
        }
      }
      const external = (this.stateSeq - before) - tracker.own
      if (external > 0) this.log(`[ask] ${external} state change(s) arrived while the question was pending`)
      // EMITTED FROM THE FINALLY, so a throwing/throttled `endAsk` still settles the plugin's
      // `asking` gate: an ask that leaves the gate stuck on `asking` locks out the owner's idle and
      // its turn/end and every other session (lifecycle bug, 2026-09-13). It is not a resume, it
      // clears no brake and it reports only how the question actually ended.
      this.emit('ask-ended', {
        answered: !!(answer && answer.answered),
        stopped: this.stopped,
        exited: this.exited,
        release: rel,
      })
    }
    return { ...(answer || {}), question: opts.question, askId, stopped: this.stopped, exited: this.exited, release: rel }
  }

  /// **End the session from the agent side** — the programmatic twin of Ctrl+Alt+Q.
  /// Only when the work genuinely cannot go on: it cancels the turn, and nothing re-opens the
  /// session (not even Ctrl+Alt+R) until an agent drives this machine again.
  async exit (why) {
    return this.call('exit', { why: why || 'could not proceed' })
  }

  /**
   * Where will synthetic keystrokes land? Returns the foreground window, whether it matched
   * the intended target, whether it had to be re-asserted, and an integrity-level warning when
   * Windows (UIPI) would silently discard our input. Text-only — no screenshot needed.
   */
  async focus (opts = {}) {
    return opts.refocus === true ? this.actuate('focus', opts) : this.call('focus', opts)
  }

  /** Sampled fingerprint plus window identity/geometry; a change invalidates cached marks. */
  async frameSig (opts = {}) { return this.call('frameSig', opts) }

  /**
   * Landmark map of a window — the "look once, then reuse" mechanism.
   *
   * The first call on a window returns named interactive elements with snapshot ids and
   * its centre (M1..Mn); a later call while the window still looks the same costs ONE cheap
   * frame hash (no image transfer, annotation or model vision) and returns the same table with
   * `reused:true`. So entering a window and reading it once is enough to keep working in it by
   * NAME, without paying for another screenshot each step.
   */
  async landmarks (opts = {}) {
    const step = opts.step ?? 16
    const insetPct = opts.insetPct ?? 10
    // UIA-ONLY MODE (test report 2026-11-04): an animated neighbour (DSH Pet) keeps flipping the
    // sampled pixel signature, so every refresh came back STALE_MARK. uiaOnly pins identity by
    // window handle / process / geometry alone — the sampled signature is read (for the report)
    // but never compared; dispatch-time occlusion checking still guards the actual click.
    const uiaOnly = opts.uiaOnly === true
    const fs = await this.frameSig({ hwnd: opts.hwnd, step, insetPct })
    if (uiaOnly) fs.sig = null
    const hwnd = fs.hwnd
    if (!hwnd || (!fs.sig && !uiaOnly)) throw staleMark('window snapshot unavailable')
    const cached = this.maps.get(String(hwnd))
    const key = JSON.stringify([opts.depth ?? 6, opts.maxNodes ?? 300, opts.maxMarks ?? 80, opts.minSize ?? 8, opts.role, opts.nameContains, uiaOnly])
    if (cached && sameMarkFrame(cached.frame, fs) && cached.key === key && !opts.refresh) {
      this.lastMarks = cached.marks
      this.lastMarkFrame = { ...fs, step, insetPct }
      return { hwnd, marks: cached.marks, count: cached.marks.length, reused: true, ageMs: Date.now() - cached.ts, sig: fs.sig, uiaOnly }
    }
    const uia = await this.call('uia', {
      hwnd: hwnd || undefined,
      depth: opts.depth ?? 6,
      maxNodes: opts.maxNodes ?? 300,
      role: opts.role,
      nameContains: opts.nameContains,
    })
    const marks = buildMarks(uia.flat || [], opts.maxMarks ?? 80, opts.minSize ?? 8)
    const after = await this.frameSig({ hwnd, step, insetPct })
    if (uiaOnly) after.sig = null
    if (!sameMarkFrame(fs, after)) {
      const changed = ['hwnd', 'pid'].filter(k => fs[k] !== after[k])
      for (const k of ['x', 'y', 'width', 'height']) if (fs.region?.[k] !== after.region?.[k]) changed.push(`region.${k}`)
      if (fs.sig !== after.sig) changed.push('sampled-frame-signature')
      throw staleMark('window changed while reading the element map (' + changed.join(', ') +
        '); this comparison does not identify the animation, occluder or other cause')
    }
    for (const mark of marks) mark.id = `M${++this.markSequence}`
    this.lastMarks = marks
    this.lastMarkFrame = { ...after, step, insetPct }
    this.maps.set(String(hwnd), { marks, frame: after, sig: after.sig, key, ts: Date.now() })
    if (this.maps.size > 16) this.maps.delete(this.maps.keys().next().value)
    return { hwnd, marks, count: marks.length, reused: false, sig: fs ? fs.sig : null, uiaOnly, elements: (uia.flat || []).length }
  }

  // The human's emergency brake, reachable from the model side too (ESC / Ctrl+Alt+Q are
  // handled inside the worker by a low-level keyboard hook).
  async panic (why, temporary = false) { return this.call('panic', { why: why || 'manual', temporary }) }

  async recover (pauseId) {
    const before = this.stateSeq
    const result = await this.call('recover', { pauseId })
    if (result.recovered && this.stateSeq === before && !this.exited) this.stopped = false
    else if (result.recovered) return { recovered: false, reason: 'a newer machine state superseded recovery' }
    return result
  }
  // Opening a NEW CYCLE is the plugin's job, from the ONE place a real call reaches the worker (the
  // plugin's ensureCycle) — never the human's: Ctrl+Alt+R releases a brake and does nothing else
  // (the worker's Clear()), while this op is the one and only thing that un-latches Ctrl+Alt+Q.
  //
  // `expectExit` is the exit record the CALLER saw when it decided to open ("" = it saw none). The
  // worker compares it against the record on disk inside the same lock it writes records in, and
  // REFUSES to clear a newer one: an exit that lands while this op is being spawned or written is
  // newer than the caller's decision, and clearing it is how a Ctrl+Alt+Q would be undone (#6).
  async resume (expectExit) {
    // The reply's MIRROR is guarded too (Codex review #2/#3): the worker's answer and a later
    // unsolicited event can arrive in the SAME stdout chunk, and the Node layer processes the chunk's
    // lines before this continuation runs — so `this.exited = false; this.stopped = false` used to
    // overwrite a panic (or a new exit) that had already been observed. A state event that landed
    // while this op was in flight is NEWER than the op's own result: the newer state stands.
    const before = this.stateSeq
    const r = await this.call('resume', typeof expectExit === 'string' ? { expectExit } : {})
    if (this.stateSeq === before) {
      this.exited = false
      this.stopped = false
    } else {
      this.log('[resume] a state event arrived while the cycle opener was in flight — the newer state stands')
    }
    return r
  }
  async selfTest () { return this.actuate('selftest', {}) }
  async calibrate (opts = {}) { return this.actuate('calibrate', opts) }

  async key (combo, opts = {}) {
    const holdMs = opts.durationMs === undefined ? opts.holdMs ?? 60 : holdDuration(opts.durationMs)
    return this.actuate('key', { combo: parseKeyCommand(combo).combo, holdMs, ...(opts.expectHwnd ? { expectHwnd: opts.expectHwnd } : {}),
      ...(opts.strictHwnd ? { strictHwnd: true } : {}) })
  }

  async type (text, opts = {}) {
    // refuse typing into password fields unless explicitly allowed — the model
    // should ask the human, never handle credentials blind (DESIGN §8.3)
    if (!opts.allowPassword) {
      const f = await this.call('uiaFocused', {}).catch(() => null)
      if (f && f.element && f.element.isPassword) {
        throw new Error('target is a password field; set allowPassword:true after explicit human consent')
      }
    }
    // paste is IME-proof and faster for CJK/long text; unicode works when the
    // clipboard must not be touched. Auto rule: non-ASCII or >80 chars → paste.
    const automatic = !opts.mode || opts.mode === 'auto'
    const mode = automatic ? (/[\u0100-\uffff]/.test(text) || text.length > 80 ? 'paste' : 'unicode') : opts.mode
    const args = {
      ...(opts.expectTarget ? { expectTarget: opts.expectTarget } : {}),
      text, mode, restoreClipboard: opts.restoreClipboard ?? true,
      ...(opts.strictHwnd ? { strictHwnd: true } : {}),
      ...(opts.expectHwnd ? { expectHwnd: opts.expectHwnd } : {}),
    }
    try {
      return await this.actuate('type', args)
    } catch (error) {
      // Only the pre-mutation format refusal proves that no text was sent. Never replay an
      // interrupted/unknown paste, a concurrent human copy, or an explicitly requested paste.
      if (!automatic || mode !== 'paste' || error.code !== 'CLIPBOARD_PRESERVATION_UNAVAILABLE' || error.outcome !== 'not-dispatched') throw error
      const result = await this.type(text, { ...opts, mode: 'unicode' })
      return { ...result, modeFallback: 'clipboard-preservation-unavailable' }
    }
  }

  async clipRead () { return this.call('clipRead', {}) }
  /** Worker-side OCR: text + per-word boxes in ABSOLUTE screen pixels (2026-11-04). */
  async ocr (region) { return this.call('ocr', region ? { ...region } : {}) }
  async clipWrite (text) { return this.actuate('clipWrite', { text }) }

  /** Open an app/URL/folder/document through ShellExecute, as a real actuation: the halo,
   *  the brake checks, the audit trail and the rate window all come from actuate() — which
   *  is exactly why this is an op and not a Node-side spawn (see worker.cs Launch). */
  async launch (target, opts = {}) {
    // `args` is an ARRAY of argument values (quoted once, in the worker). Passing a ready-made
    // command line would make the launcher parse our boundaries differently than the caller meant.
    return this.actuate('launch', {
      target,
      ...(opts.args !== undefined ? { args: opts.args } : {}),
      ...(opts.tailMs !== undefined ? { tailMs: opts.tailMs } : {}),
    })
  }

  /** Put keyboard focus on a FIELD and prove it: clicks (x,y), then reports the UIA focused
   *  element and whether a caret is provable there (OS caret, else a two-frame blink check).
   *  Refuse to type when `verified` is false — typing follows the focused control, not the
   *  window, and a document that kept focus silently swallows the text. */
  async focusField (opts = {}) {
    return this.actuate('focusField', {
      x: opts.x,
      y: opts.y,
      ...(opts.hwnd !== undefined ? { hwnd: opts.hwnd } : {}),
      ...(opts.verifyCaret !== undefined ? { verifyCaret: opts.verifyCaret } : {}),
    })
  }

  async activateWindow (sel) { return this.actuate('activate', sel) }
  async windowOp (sel, op, opts = {}) { return this.actuate('windowOp', { ...sel, op, ...opts }) }
  /** Deterministic placement (no mouse): move/resize a window to an arbitrary rect. */
  async windowMove (sel, rect) { return this.windowOp(sel, 'move', rect) }
  async waitForIdle (opts = {}) {
    return this.call('waitForIdle', { timeoutMs: opts.timeoutMs ?? 5000, stableMs: opts.stableMs ?? 350, pollMs: opts.pollMs ?? 120 })
  }

  /** Resolve {mark} | {x,y} | [x,y] | 'M12' into absolute screen px. */
  async resolveTarget (target) {
    if (typeof target === 'string') target = { mark: target }
    if (Array.isArray(target)) return { x: target[0], y: target[1] }
    if (target && typeof target.mark === 'string') {
      const m = this.lastMarks.find(k => k.id.toLowerCase() === String(target.mark).toLowerCase())
      if (!m) throw staleMark(`unknown or retired mark ${target.mark}`)
      await this.validateMarkFrame()
      return { x: m.cx, y: m.cy, mark: m, expectHwnd: this.lastMarkFrame.hwnd }
    }
    if (target && Number.isFinite(target.x) && Number.isFinite(target.y)) return target
    throw new Error('target must be {mark}, {x,y}, or [x,y]')
  }

  async validateMarkFrame () {
    const frame = this.lastMarkFrame
    if (!frame) throw staleMark('no verified landmark snapshot')
    let current
    try { current = await this.frameSig({ hwnd: frame.hwnd, step: frame.step, insetPct: frame.insetPct }) }
    catch { throw staleMark('window snapshot could not be checked') }
    if (!sameMarkFrame(frame, current)) throw staleMark('window contents, position or identity changed')
  }

  /** Every state-changing op funnels through here for the audit trail. */
  async actuate (op, args) {
    const parent = this.inputContext.getStore() || {}
    const rec = { attemptId: randomUUID(), requestId: null, op, args: redact(args),
      phase: 'started', ts: Date.now(), cycleId: parent.cycleId ?? null,
      sessionKey: parent.sessionKey ?? null, agentKey: parent.agentKey ?? null,
      workerGeneration: this.workerGeneration, runtime: this.runtime }
    this.emit('action', { ...rec })
    let settleAction
    this.activeActions.set(rec.attemptId, new Promise(resolve => { settleAction = resolve }))
    return this.inputContext.run({ ...parent, inputSeries: parent.inputSeries || randomUUID(), actionRecord: rec }, async () => {
      try {
        await this.waitInputReady()
        if (this.dryRun) {
          rec.dryRun = true; rec.outcome = 'not-dispatched'
          return { dryRun: true, op }
        }
        const now = Date.now()
        this.rateWindow = this.rateWindow.filter(t => now - t < this.rateLimit.windowMs)
        if (this.rateWindow.length >= this.rateLimit.max) {
          throw workerCallError(`rate limit: ${this.rateLimit.max} actuations/${this.rateLimit.windowMs}ms exceeded`,
            'RATE_LIMITED', op, null, 'not-dispatched')
        }
        this.rateWindow.push(now)
        const data = await this.call(op, args)
        rec.result = auditReceipt(data); rec.outcome = 'delivered'
        return data
      } catch (initial) {
        let err = initial
        if (err.code === 'HUMAN_YIELD') {
          try {
            await this.call('ping', {})
            if (rec.workerGeneration && rec.workerGeneration !== this.workerGeneration) {
              throw workerReobserveError(this.workerGeneration, { ...err, op })
            }
            await this.waitForHuman()
            this.inputContext.getStore()?.assertOwnership?.()
            err = humanReobserveError({ ...err, op })
          } catch (waitError) {
            // A bounded-handoff timeout is already a continuation-required checkpoint.
            // Rebuilding it with workerCallError() would drop continuation/transient/
            // taskStatus and turn the tool/MCP/batch result into a hard error.
            if (waitError?.continuation?.required) {
              err = Object.assign(waitError, {
                op: waitError.op ?? op,
                requestId: err.requestId ?? waitError.requestId ?? null,
                outcome: err.outcome === 'not-dispatched' ? 'not-dispatched' : (waitError.outcome || 'unknown'),
              })
            } else {
              err = waitError.code === 'WORKER_REOBSERVE' ? waitError : Object.assign(workerCallError(waitError.detail || waitError.message || String(waitError), waitError.code || 'handoff-wait-failed',
                op, err.requestId ?? null, err.outcome === 'not-dispatched' ? 'not-dispatched' : 'unknown'),
              { ...(waitError.handoffWait ? { handoffWait: waitError.handoffWait } : {}),
                ...(waitError.cancelSource ? { cancelSource: waitError.cancelSource } : {}),
                ...(waitError.cleanup ? { cleanup: waitError.cleanup } : {}) })
            }
          }
        }
        if (err.code === 'HUMAN_REOBSERVE' || err.code === 'WORKER_REOBSERVE') {
          try { this.inputContext.getStore()?.assertOwnership?.() }
          catch (ownerError) {
            err = workerCallError(ownerError.message, ownerError.code || 'COMPUTER_OWNER_CHANGED', op,
              err.requestId ?? null, err.outcome)
          }
        }
        // UIA/native errors may echo names, values or typed text. The caller gets
        // the original exception; the persistent audit records a bounded code.
        rec.code = auditCode(err.code); rec.error = rec.code
        rec.outcome = err.outcome || 'unknown'
        if (err.requestId != null) rec.requestId = err.requestId
        if (err.cleanup) rec.cleanup = err.cleanup
        if (err.handoffWait) rec.handoffWait = err.handoffWait
        throw err
      } finally {
        rec.phase = 'settled'; rec.settledAt = Date.now(); rec.elapsedMs = rec.settledAt - rec.ts
        try { this.emit('action:settled', { ...rec }) }
        finally { this.activeActions.delete(rec.attemptId); settleAction() }
      }
    })
  }

}

function staleMark (reason) {
  return Object.assign(new Error(`STALE_MARK: ${reason}; no input sent. Refresh computer_marks and choose the target again, or use a current UIA selector.`),
    { code: 'STALE_MARK', outcome: 'not-dispatched' })
}

function sameMarkFrame (a, b) {
  const identity = a?.hwnd === b?.hwnd && a?.pid === b?.pid &&
    ['x', 'y', 'width', 'height'].every(k => Number.isFinite(a.region?.[k]) && a.region[k] === b.region[k])
  if (!identity) return false
  // A uiaOnly landmark frame (sig === null, test report 2026-11-04) deliberately carries no
  // pixel signature: identity is geometry alone, and the click path's occlusion check remains.
  if (a.sig === null) return true
  return !!a?.sig && a.sig === b?.sig
}

/** Keep secrets out of the audit log. */
function redact (args) {
  if (!args || typeof args !== 'object') return {}
  const safeStrings = new Set(['combo', 'button', 'direction', 'action', 'mode', 'preset', 'property'])
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key,
    typeof value === 'string' ? safeStrings.has(key) ? value.slice(0, 128) : `<${value.length} chars>` :
      typeof value === 'number' || typeof value === 'boolean' || value === null ? value : '<structured value>']))
}

function auditCode (code) {
  return typeof code === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : 'action-error'
}

// Explicit receipt allowlist: never persist screenshots, focus/UIA objects,
// clipboard content, passwords, arbitrary strings or provider result trees.
function auditReceipt (data) {
  if (!data || typeof data !== 'object') return {}
  const keys = ['ok', 'delivered', 'count', 'chars', 'typed', 'clicked', 'moved', 'settled',
    'elapsedMs', 'durationMs', 'hwnd', 'x', 'y', 'width', 'height', 'dryRun']
  return Object.fromEntries(keys.filter(key => typeof data[key] === 'boolean' ||
    (typeof data[key] === 'number' && Number.isFinite(data[key]))).map(key => [key, data[key]]))
}

/**
 * Turn a flat UIA dump into clickable marks — id, centre, role, name, in reading order
 * (top-to-bottom then left-to-right). Shared by `marks()` (annotated screenshot) and
 * `landmarks()` (cached, image-free map), so both produce identical ids for the same UI.
 */
function buildMarks (flat, maxMarks = 60, minSize = 8) {
  const seen = new Set()
  const interactive = []
  for (const e of flat) {
    if (interactive.length >= maxMarks) break
    if (e.isOffscreen === true || e.intersectsVirtualScreen === false) continue
    const r = e.rect || {}
    const name = (e.name || '').replace(/\s*\r\n\s*/g, ' | ').trim()
    const key = `${e.role}|${name}|${r.x},${r.y}`
    const clickable = SOM_ROLES.has(e.role) || SOM_PATTERNS.test((e.patterns || []).join(','))
    if (name && !seen.has(key) && clickable && r.width >= minSize && r.height >= minSize) {
      seen.add(key)
      interactive.push({ ...e, name })
    }
  }
  interactive.sort((a, b) => (a.rect.y - b.rect.y) || (a.rect.x - b.rect.x))
  return interactive.map((m, i) => ({
    id: `M${i + 1}`,
    x: m.rect.x, y: m.rect.y, w: m.rect.width, h: m.rect.height,
    cx: m.rect.x + Math.floor(m.rect.width / 2), cy: m.rect.y + Math.floor(m.rect.height / 2),
    name: (m.name || '').slice(0, 90), role: m.role,
  }))
}

function discoverWorker () {
  const local = join(process.env.LOCALAPPDATA || '', 'dsh-computer-use', 'worker')
  // A newer test binary is not a newer compatible implementation. Only the
  // build keyed by this package's worker source can serve its wire protocol.
  try {
    const sha = createHash('sha256').update(readFileSync(join(__dirname, 'worker.cs'))).digest('hex').slice(0, 16).toUpperCase()
    const exe = join(local, sha, 'dsh-computer-use-worker.exe')
    if (!existsSync(exe)) return null
    const out = execFileSync(exe, ['--op', 'ping'], { encoding: 'utf8', timeout: 4000, windowsHide: true })
    return /"pong"\s*:\s*true/.test(out) ? exe : null
  } catch { return null }
}

/** Use the prebuilt release worker, or Windows' own compiler in a source checkout. */
function compileWorkerSync (log, prebuiltOnly = false) {
  return prepareNativeBinary({ source: join(__dirname, 'worker.cs'), name: 'dsh-computer-use-worker.exe',
    cache: 'worker', references: workerReferences() }, { log, prebuiltOnly })
}

export { discoverWorker }
