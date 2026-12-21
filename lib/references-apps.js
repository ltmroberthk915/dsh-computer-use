// references-apps.js — running-application references for the `@` menu.
//
// WHAT THIS OWNS
// A user picks a running application's WINDOW in the composer; the pick becomes one atomic
// reference in that conversation's draft, and nothing is sent, focused or driven. Later, that
// reference must resolve to the SAME window — or be refused — so an existing desktop tool
// (`computer_shot {hwnd}`, `computer_window`, `computer_uia`, `computer_ocr`) can act on it.
//
// WHY IDENTITY IS NOT JUST PID OR HWND
// Windows reuses both. A pid or handle that still "exists" after the app exited may belong to a
// completely different process, and two windows of the same app share a title and a pid. So a
// reference is bound to a TRIPLE, captured from the native worker's own window inventory
// (`cu.call('windows')`) plus the process's creation time:
//
//     runtime (this host process) + pid + process start time + hwnd
//
// The runtime id is minted per plugin install, so a reference from an earlier DSH run can never
// resolve against a fresh one. Resolution re-enumerates and refuses on ANY of:
//   * the window is gone                       -> APP_WINDOW_CLOSED
//   * the pid/hwnd pair now names another      -> APP_WINDOW_REPLACED
//     window (class or process name changed)
//     or the process start time changed
//   * the process is gone                      -> APP_PROCESS_EXITED
//   * the reference is unknown/from another    -> APP_REFERENCE_STALE
//     runtime
//   * the start time could not be read at      -> APP_IDENTITY_UNVERIFIED
//     pick time or at resolve time
//
// The TITLE is deliberately NOT part of the identity: editing and saving a document changes it,
// while the window is the same one the human picked.
//
// START TIMES come from a bounded Windows probe, not from another desktop driver. It is one
// PowerShell round trip for the whole inventory (cached per pid), it is skipped entirely when the
// runtime cannot run it, and an unreadable start time is a REFUSAL rather than a weaker identity:
// `pid + hwnd` alone cannot tell a live window from a recycled pair, and an unverified handle must
// never reach a desktop tool.
//
// WINDOW ROWS are the native worker's own `windows` shape — `{hwnd, pid, process, title, class,
// rect, active, minimized}` (lib/core/worker.cs `WinDict`). There is no image path on those rows, so
// the probe's `path` is the only source of an executable path here.
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'

/** Reference grammar shared with the client chip and with host-side mention parsers. */
export const APP_REF = /^dsh-app:\/\/([0-9a-f-]{36})\/([0-9a-f]{24})$/i

const WINDOW_TIMEOUT_MS = 4_000
const START_PROBE_TIMEOUT_MS = 4_000
const SNAPSHOT_TTL_MS = 1_500
const START_TTL_MS = 15_000
const KNOWN_LIMIT = 500

/** Shell surfaces that are "a window" to Windows but never an application to a person. */
const SHELL_PROCESSES = /^(?:shellexperiencehost|startmenuexperiencehost|searchhost|searchapp|textinputhost|widgets|widgetservice|widgetboard|lockapp|applicationframehost)$/i
const SHELL_CLASSES = /^(?:Progman|WorkerW|Shell_TrayWnd|Shell_SecondaryTrayWnd|tooltips_class32|MSCTFIME UI|IME|Windows\.UI\.CoreWindow)$/i

export function appError (code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

const clip = (value, limit) => {
  const text = String(value == null ? '' : value)
  return text.length <= limit ? text : text.slice(0, Math.max(0, limit - 1)) + '…'
}

/** The mention a chip's `ref` carries: the same shape DSH's own @ sources insert. */
export function formatAppMention (label, ref) {
  const text = clip(String(label || '应用').replace(/[\[\]\\\r\n]/g, ' '), 128)
  return `@[${text}](${ref})`
}

/** The `dsh-app://…` inside a mention (or the string itself when it is already a bare ref). */
export function appRefOf (value) {
  const match = String(value == null ? '' : value).match(/dsh-app:\/\/[0-9a-f-]{36}\/[0-9a-f]{24}/i)
  return match ? match[0] : null
}

function hashIdentity (parts) {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24)
}

/** Normalize one native window row; `undefined` when it is not a window a person can pick. */
export function normalizeWindowRow (row, { selfPid = process.pid, selfExe = process.execPath } = {}) {
  if (!row || typeof row !== 'object') return undefined
  const hwnd = Number(row.hwnd)
  const pid = Number(row.pid)
  if (!Number.isSafeInteger(hwnd) || hwnd <= 0) return undefined
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  const title = typeof row.title === 'string' ? row.title.trim() : ''
  if (!title) return undefined
  if (pid === selfPid) return undefined
  const processName = typeof row.process === 'string' ? row.process : ''
  // The native `windows` rows carry NO image path; a probe supplies one later. `exe` here is only a
  // courtesy for a caller that already joined the two, so a missing value must not exclude a row.
  const exe = typeof row.exe === 'string' && row.exe ? row.exe : ''
  // THIS PLUGIN'S OWN WINDOWS ARE NEVER CANDIDATES. The pid test above covers this process; the
  // executable test covers the other processes of the same application (Desktop's main/renderer/GPU
  // are separate pids of one exe), which is the case the host guard exists for. When the row carries
  // no image path — the production shape — the executable's BASENAME is compared against the
  // process name, which is the only identity channel such a row has.
  if (selfExe) {
    const want = String(selfExe).toLowerCase()
    if (exe && exe.toLowerCase() === want) return undefined
    const base = want.replace(/^.*[\\/]/, '').replace(/\.exe$/, '')
    if (base && processName.toLowerCase() === base) return undefined
  }
  if (SHELL_PROCESSES.test(processName)) return undefined
  if (SHELL_CLASSES.test(typeof row.class === 'string' ? row.class : '')) return undefined
  const rect = row.rect && typeof row.rect === 'object' ? row.rect : undefined
  const minimized = row.minimized === true
  if (rect && !minimized && (!(rect.width >= 64) || !(rect.height >= 32))) return undefined
  return {
    hwnd,
    pid,
    title,
    process: processName,
    exe,
    class: typeof row.class === 'string' ? row.class : '',
    minimized,
    active: row.active === true,
    rect: rect ? { x: Number(rect.x) || 0, y: Number(rect.y) || 0, width: Number(rect.width) || 0, height: Number(rect.height) || 0 } : undefined,
  }
}

/** Does a native candidate match an @ query? NFKC + case folding, every keyword must hit. */
export function matchesAppQuery (app, query) {
  const needle = String(query == null ? '' : query).normalize('NFKC').trim().toLowerCase()
  if (!needle) return true
  const haystack = `${app.title} ${app.process} ${app.exe} ${app.class}`.normalize('NFKC').toLowerCase()
  return needle.split(/\s+/).filter(Boolean).every(word => haystack.includes(word))
}

/**
 * The process creation-time probe.
 *
 * One PowerShell invocation answers for every pid in an inventory, and results are cached for
 * START_TTL_MS so a LISTING stays cheap (the sidebar refreshes often and asking Windows about every
 * process each time would be wasteful).
 *
 * THE CACHE IS FOR DISPLAY ONLY, AND `fresh` IS WHY. A pid's creation time never changes while it
 * lives — but Windows REUSES pids, so a cached entry can describe a process that has since died and
 * whose pid+handle pair now belongs to something else. A plain TTL makes that window observable: for
 * up to START_TTL_MS a recycled pid reports the OLD start time, which is exactly what an identity
 * check compares, so a stale read would let an old window reference bind to a new window.
 *
 * `probe(pids, signal, { fresh: true })` therefore BYPASSES the cache for those pids and asks the
 * OS again. Resolution uses it for the ONE pid it is about to hand to a desktop tool; listings keep
 * the cheap cached path. A fresh probe that cannot answer yields no row for that pid, which callers
 * treat as unverified and refuse.
 */
export class ProcessStartProbe {
  constructor ({ run = runPowerShell, ttlMs = START_TTL_MS, log = () => {} } = {}) {
    this.run = run
    this.ttlMs = ttlMs
    this.log = log
    this.cache = new Map()
    this.disabled = process.env.DSH_COMPUTER_USE_WINDOW_START_PROBE === '0'
  }

  /**
   * @param {number[]} pids
   * @param {AbortSignal} [signal]
   * @param {{fresh?: boolean}} [options] `fresh` re-reads those pids from the OS instead of the cache
   * @returns {Promise<Map<number, {started: string, path: string}|null>>}
   */
  async probe (pids, signal, { fresh = false } = {}) {
    const unique = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0))]
    const answer = new Map()
    const missing = []
    for (const pid of unique) {
      const hit = fresh ? undefined : this.cache.get(pid)
      if (hit && Date.now() - hit.at < this.ttlMs) answer.set(pid, hit.value)
      else missing.push(pid)
    }
    if (!missing.length) return answer
    if (this.disabled || typeof this.run !== 'function') {
      // A disabled probe answers "unknown" for everything it could not answer from cache. A FRESH
      // request must NOT fall back to the cache: its whole purpose is a current reading.
      for (const pid of missing) answer.set(pid, null)
      return answer
    }
    let rows = []
    try {
      rows = await this.run(missing, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      this.log(`[computer-use] process start probe unavailable: ${error?.message ?? error}`)
      rows = []
    }
    const probed = parseStartProbeRows(rows)
    for (const pid of missing) {
      const value = probed.get(pid) ?? null
      // A FRESH read is the authoritative current answer, so it always refreshes the entry — that is
      // what keeps a recycled pid from being re-cached with a stale, still-within-TTL reading. A read
      // that could NOT answer stores `null`, which every caller treats as "unverified" and refuses;
      // it never resurrects an earlier value.
      this.cache.set(pid, { at: Date.now(), value })
      answer.set(pid, value)
    }
    if (this.cache.size > 400) for (const pid of [...this.cache.keys()].slice(0, this.cache.size - 400)) this.cache.delete(pid)
    return answer
  }

  /**
   * Read ONE pid's creation time from the OS, ignoring and refreshing that pid's cache entry.
   *
   * This is the resolution-time read: the caller is about to bind a handle to a process generation,
   * so an answer must describe the process that exists NOW. `null` means the OS could not vouch for
   * it — the caller must refuse rather than fall back to a remembered value.
   */
  async fresh (pid, signal) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return null
    const answer = await this.probe([pid], signal, { fresh: true })
    const value = answer.get(pid) ?? null
    // A MISSED fresh read also EVICTS the cached value: keeping a stale entry would let the next
    // cached listing report the dead process's start time for a pid it can no longer vouch for.
    if (!value) this.cache.delete(pid)
    return value
  }}

/**
 * Read `(pid, process start ticks, image path)` for a set of pids in ONE PowerShell call.
 *
 * THE PIPELINE BUG THIS FIXES (measured on real Windows PowerShell 5.1): `foreach (...) { ... } |
 * ConvertTo-Json` does NOT parse as a pipeline — a `foreach` STATEMENT cannot be piped, so the
 * script failed and every application came back with no start time, i.e. weak identity for all of
 * them. The results are therefore collected into a variable with `@(...)`, and a single object is
 * still emitted as a JSON ARRAY so the caller never has to guess the shape.
 *
 * `StartTime.ToUniversalTime().Ticks` is the same witness the native worker uses for its own target
 * binding, and ticks are culture- and DST-independent, so the value compares equal across calls.
 */
function runPowerShell (pids, signal) {
  const list = '(' + pids.join(',') + ')'
  // The shape is wrapped in an OBJECT on purpose. In Windows PowerShell 5.1 an empty array serialized
  // directly produces NO output at all, and a one-element array is easy to mistake for a single
  // object — both would turn "the probe ran and found nothing" into an unreadable reply. `{"rows":[…]}` always parses.
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    '[Console]::OutputEncoding=[Text.UTF8Encoding]::new()',
    `$ids=${list}`,
    '$rows=@(foreach($p in @(Get-Process -Id $ids -ErrorAction SilentlyContinue)){',
    '  $started=$null',
    '  try{$started=$p.StartTime.ToUniversalTime().Ticks}catch{}',
    '  if($null -ne $started){',
    '    $path=$null; try{$path=$p.Path}catch{}',
    '    [pscustomobject]@{pid=[int]$p.Id;started=$started.ToString();path=$path}',
    '  }',
    '})',
    'ConvertTo-Json -InputObject @{rows=$rows} -Compress -Depth 4',
  ].join('\n')
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: START_PROBE_TIMEOUT_MS, maxBuffer: 1 << 20, signal },
    (error, stdout, stderr) => {
      if (error) {
        // A probe failure is ALWAYS reported to the caller: it degrades to "unknown identity", which
        // resolution refuses, so it must not be silent.
        reject(Object.assign(new Error(String(stderr || error.message || error).trim().slice(0, 300) || 'start-time probe failed'), { code: 'START_PROBE_FAILED' }))
        return
      }
      const text = String(stdout || '').replace(/^\uFEFF/, '').trim()
      if (!text) {
        reject(Object.assign(new Error('start-time probe produced no output'), { code: 'START_PROBE_EMPTY' }))
        return
      }
      try {
        const parsed = JSON.parse(text)
        const rows = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.rows : parsed
        resolve(Array.isArray(rows) ? rows : rows && typeof rows === 'object' ? [rows] : [])
      } catch (parseError) {
        reject(Object.assign(new Error(`start-time probe returned unparseable JSON: ${text.slice(0, 120)}`), { code: 'START_PROBE_BAD_JSON' }))
      }
    })
  })
}

/** Validate one probe row: `{pid, started, path}` with decimal FileTime ticks. Exported for tests. */
export function parseStartProbeRows (rows) {
  const probed = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    const pid = Number(row?.pid)
    if (!Number.isSafeInteger(pid) || pid <= 0) continue
    // `started` must be the SAME witness the native worker uses: .NET FileTime ticks, as a decimal
    // string. A missing, empty or non-numeric value is skipped — never stored as a truthy "present".
    const started = row?.started == null ? '' : String(row.started).trim()
    if (!/^\d{6,}$/.test(started)) continue
    probed.set(pid, { started, path: typeof row.path === 'string' ? row.path : '' })
  }
  return probed
}

/**
 * The running-application inventory.
 *
 * Window enumeration is the native worker's OWN production data (`cu.call('windows')`), not a
 * second desktop scanner: the worker already hides its own indicator overlay, its own process and
 * invisible windows. This class only adds identity and filtering.
 */
export function createAppInventory ({
  cu, log = () => {}, probe = new ProcessStartProbe({ log }), selfPid = process.pid, selfExe = process.execPath,
  windows = undefined, now = () => Date.now(), alive = processAlive,
} = {}) {
  const runtime = randomUUID()
  const known = new Map()
  let cache = null

  const enumerate = typeof windows === 'function'
    ? windows
    : async (signal) => {
        if (!cu) throw appError('APP_INVENTORY_UNAVAILABLE', '本机窗口枚举不可用：电脑操控原生组件尚未连接')
        // PASSIVE ON PURPOSE (measured on the real 3.0.0 build): this is the `@` menu's candidate
        // list, so merely typing `@` must not start anything. `cu.call` signs every request as a
        // cycle op, which lit the cyan breathing border and armed the human monitors off a pure
        // read — before the human had picked anything and with no driving call behind it. The
        // passive read keeps the worker's cycle gate shut; picking a row still lights nothing, and
        // the real computer_* call the human then makes opens the cycle as it always did.
        if (typeof cu.callPassive === 'function') return cu.callPassive('windows', {}, WINDOW_TIMEOUT_MS, false)
        if (typeof cu.call !== 'function') throw appError('APP_INVENTORY_UNAVAILABLE', '本机窗口枚举不可用：电脑操控原生组件尚未连接')
        // An injected core (tests) predating the passive seam. The probe is still a plain read, so
        // it is served; the shipped core always offers the passive path above.
        log('[computer-use] references: passive window read unavailable in this core; using its plain read')
        return cu.call('windows', {}, WINDOW_TIMEOUT_MS, false)
      }

  /**
   * Build the window inventory.
   *
   * @param {{signal?: AbortSignal, refresh?: boolean, freshPids?: number[]}} options
   *   `refresh` re-enumerates the HWND list (the listing cache is bypassed);
   *   `freshPids` re-reads those pids' creation times from the OS, bypassing the start-time cache.
   *   The second option exists for RESOLUTION: it asks about the one pid it is about to bind, and
   *   about no other, so an ordinary listing stays a single cheap probe.
   */
  async function snapshot ({ signal, refresh = false, freshPids = null } = {}) {
    // THE CACHED VALUE IS THE SNAPSHOT ITSELF, and the hit path must return THAT OBJECT.
    // (Measured 2026-11-28: this line used to return `cache.value`, but the assignment below stores
    // `const value = {rows, at}` directly in `cache` — so every CACHE HIT returned `undefined` and
    // the very next `snap.rows` threw `TypeError: Cannot read properties of undefined (reading
    // 'rows')`. The visible symptom was the sidebar failing on the SECOND consecutive GET or on a
    // search that reused a fresh snapshot; the first call always worked because it populated the
    // cache and returned `value` directly.)
    if (!refresh && !freshPids && cache && now() - cache.at < SNAPSHOT_TTL_MS) return cache
    let raw
    try {
      raw = await enumerate(signal)
    } catch (error) {
      if (signal?.aborted) throw error
      return { rows: [], at: now(), unavailable: clip(error?.message ?? error, 300) }
    }
    const list = Array.isArray(raw?.windows) ? raw.windows : Array.isArray(raw) ? raw : []
    const base = list.map(row => normalizeWindowRow(row, { selfPid, selfExe })).filter(Boolean)
    const pids = base.map(row => row.pid)
    let starts = new Map()
    try { starts = await probe.probe(pids, signal) } catch (error) { if (signal?.aborted) throw error }
    // THE RESOLUTION RE-READ. Only the pids the caller is about to bind are asked AGAIN, without the
    // TTL, and the answer REPLACES the cached one for those pids. Everything else keeps the cheap
    // cached probe above, so a listing never pays for this and a resolve never re-reads the world.
    if (Array.isArray(freshPids) && freshPids.length) {
      const wanted = [...new Set(freshPids.filter(pid => Number.isSafeInteger(pid) && pid > 0))]
      // A pid that is not in the inventory at all must not reach the OS: it cannot be bound anyway.
      const present = wanted.filter(pid => pids.includes(pid))
      if (present.length) {
        let fresh = new Map()
        try {
          fresh = await probe.probe(present, signal, { fresh: true })
        } catch (error) {
          if (signal?.aborted) throw error
          // A failed fresh read leaves the pid UNVERIFIED rather than silently keeping the old value:
          // the caller must refuse an identity it could not re-establish.
          for (const pid of present) fresh.set(pid, null)
        }
        for (const pid of present) starts.set(pid, fresh.get(pid) ?? null)
      }
    }
    const rows = []
    const seen = new Set()
    for (const row of base) {
      const started = starts.get(row.pid) ?? null
      const exe = row.exe || started?.path || ''
      const identity = hashIdentity([row.pid, started?.started ?? '', row.hwnd, exe.toLowerCase(), row.class])
      const key = `${row.pid}:${row.hwnd}`
      if (seen.has(key)) continue
      seen.add(key)
      rows.push({
        ...row,
        exe,
        started: started?.started ?? null,
        identity,
        ref: `dsh-app://${runtime}/${identity}`,
        // A candidate with no readable start time may still be LISTED (the human should see what is
        // running), but `resolve` refuses it: an unverified handle must never reach a desktop tool.
        identityStrength: started?.started ? 'strong' : 'weak',
      })
    }
    rows.sort((a, b) => Number(b.active) - Number(a.active) || a.title.localeCompare(b.title))
    const value = { rows, at: now() }
    // A snapshot built for a RESOLUTION re-read must not become the cached listing: its start times
    // for the selected pid were obtained under a different (stricter) contract, and a later listing
    // should keep its own cheap view.
    if (!freshPids) cache = value
    return value
  }

  function remember (app) {
    known.set(app.ref, app)
    while (known.size > KNOWN_LIMIT) known.delete(known.keys().next().value)
  }

  // ---- "only a real user pick becomes a session reference" -------------------------------------
  // The pick bookkeeping lives host-side, not in the browser: the client reports the pick it made
  // (a row the human chose) and the host remembers (session, ref). Anything that resolves a ref
  // WITHOUT a pick — a chip preview, a pasted mention — is still identity-checked, but it can never
  // create a session entry on its own. Bounded by sessions and refs per session.
  const picks = new Map()
  const PICK_SESSIONS = 200
  const PICK_REFS = 64

  function recordPick (session, ref) {
    if (!session || !ref) return false
    const key = String(session)
    let set = picks.get(key)
    if (!set) { set = new Set(); picks.set(key, set) }
    set.add(String(ref))
    while (set.size > PICK_REFS) set.delete(set.values().next().value)
    while (picks.size > PICK_SESSIONS) picks.delete(picks.keys().next().value)
    return true
  }

  function pickedBy (session, ref) {
    if (!session || !ref) return false
    return picks.get(String(session))?.has(String(ref)) === true
  }

  // A scheduling hint only. Never refresh the inventory or query an app
  // here. A fresh native identity check and consent are still mandatory.
  function pickedWindow (session, ref, target) {
    const app = known.get(ref)
    return pickedBy(session, ref) && app?.identityStrength === 'strong' &&
      app.class === 'Chrome_WidgetWin_1' && app.pid === target?.pid && app.hwnd === target?.hwnd
  }

  /** @returns {Promise<{apps: object[], unavailable?: string}>} */
  async function list (query = '', { signal, refresh = false } = {}) {
    const snap = await snapshot({ signal, refresh })
    const apps = []
    for (const app of snap.rows) {
      if (!matchesAppQuery(app, query)) continue
      remember(app)
      apps.push(publicApp(app))
    }
    return { apps, ...(snap.unavailable ? { unavailable: snap.unavailable } : {}), total: snap.rows.length }
  }

  /**
   * Resolve one reference to the window it named — or refuse.
   *
   * IDENTITY IS PID + PROCESS START TIME + WINDOW HANDLE. The TITLE is deliberately NOT compared:
   * a title changes whenever the human edits or saves (an editor's `*` marker, a document name), and
   * that is the SAME window the human picked. Comparing it would refuse a window that is genuinely
   * still the target.
   *
   * A MISSING START TIME IS A REFUSAL, not a weaker proof. Without it, `pid + hwnd` alone cannot
   * distinguish the same window from a recycled pair, so handing that HWND to a desktop tool would
   * be handing it a window nobody verified. The honest answers are "read the identity or ask the
   * user to select again"; this throws instead of guessing.
   *
   * @param {string} value bare ref or a full `@[label](dsh-app://…)` mention
   */
  async function resolve (value, { signal } = {}) {
    const ref = appRefOf(value)
    if (!ref) throw appError('APP_REFERENCE_STALE', '这不是一个有效的应用引用；请重新用 @ 选择正在运行的应用')
    const match = APP_REF.exec(ref)
    if (!match) throw appError('APP_REFERENCE_STALE', '应用引用格式无效；请重新选择')
    if (match[1].toLowerCase() !== runtime) throw appError('APP_REFERENCE_STALE', '该应用引用来自另一个 DSH 运行期，已失效；请重新选择应用')
    const previous = known.get(ref)
    if (!previous) throw appError('APP_REFERENCE_STALE', '该应用引用没有被本会话选择过；请重新用 @ 选择应用')
    if (!previous.started) {
      throw appError('APP_IDENTITY_UNVERIFIED', '无法读取该应用的进程启动身份，不能安全绑定这个窗口；请重新用 @ 选择（并确认系统允许读取进程信息）')
    }
    // THE ONLY PLACE A REFERENCE IS BOUND, and therefore the only place a CURRENT process identity
    // matters. `refresh` re-enumerates the window list (so a closed or replaced HWND is visible), and
    // `freshPids` re-reads THIS pid's creation time from the OS with no TTL — because Windows reuses
    // pids: a cached reading taken before the app restarted would report the OLD start time for the
    // NEW process and make the identity comparison below pass on a window nobody verified.
    // Only the selected pid is re-read, so this costs one extra query and never re-probes the world.
    const snap = await snapshot({ signal, refresh: true, freshPids: [previous.pid] })
    if (snap.unavailable) throw appError('APP_INVENTORY_UNAVAILABLE', snap.unavailable)
    const current = snap.rows.find(row => row.hwnd === previous.hwnd && row.pid === previous.pid)
    if (!current) {
      if (!alive(previous.pid)) throw appError('APP_PROCESS_EXITED', `应用已退出（${previous.process || previous.pid}）；不会对可能被复用的窗口执行任何操作`)
      throw appError('APP_WINDOW_CLOSED', '该应用窗口已关闭；请重新用 @ 选择')
    }
    if (!current.started) {
      throw appError('APP_IDENTITY_UNVERIFIED', '这次无法重新读取该应用的进程启动身份；为免对可能被复用的窗口操作，已拒绝。请重新选择应用')
    }
    if (previous.started !== current.started) {
      throw appError('APP_WINDOW_REPLACED', '该 pid/窗口已被另一个进程复用；引用已失效，请重新选择')
    }
    if (previous.class !== current.class || previous.process !== current.process) {
      throw appError('APP_WINDOW_REPLACED', '同一个窗口句柄现在属于另一个窗口；请重新选择')
    }
    // THE LAST GATE BEFORE A HANDLE LEAVES THIS FUNCTION (measured race, 2026-11-28).
    //
    // Everything above describes what the OS reported a moment ago: the window row came back from
    // `windows`, and the creation time came back from the probe. Between those reads and this
    // `return`, the process can EXIT — and a dead process leaves its window row in the inventory we
    // already hold. In that window the identity comparison still SUCCEEDS (the row and the start
    // time both match what was picked), so `!current` is false, `alive()` is never consulted, and an
    // HWND belonging to a process that no longer exists would be handed to a desktop tool.
    //
    // `alive()` is therefore re-checked here, for the SELECTED pid only (one process, not the
    // inventory), immediately before the context is produced. It answers the narrow question "does
    // this process still exist", and `processAlive` deliberately reports EPERM as ALIVE: a process
    // we may not signal is a process that EXISTS, and turning an access-control refusal into "it
    // exited" would refuse a window the human can plainly see. A refusal here is the same
    // APP_PROCESS_EXITED the closed-window path already uses, so callers see one code for one fact.
    if (!alive(previous.pid)) {
      throw appError('APP_PROCESS_EXITED', `应用已退出（${previous.process || previous.pid}）；不会对可能被复用的窗口执行任何操作`)
    }
    // The title may differ (an edited document changes it); the CURRENT title is what the caller
    // gets, so a model never sees the title the window had when it was picked.
    return describeResolved({ ...current, strength: 'strong' })
  }

  function publicApp (app) {
    return {
      ref: app.ref,
      name: app.process || app.title,
      label: app.title || app.process || app.exe || '应用',
      title: app.title,
      process: app.process,
      exe: app.exe,
      pid: app.pid,
      hwnd: app.hwnd,
      class: app.class,
      minimized: app.minimized,
      active: app.active,
      rect: app.rect,
      started: app.started,
      identityStrength: app.identityStrength,
    }
  }

  function describeResolved (app) {
    return {
      ref: app.ref,
      hwnd: app.hwnd,
      pid: app.pid,
      started: app.started,
      identity: app.strength,
      // The CURRENT title, not the one it had when picked: an edited document changes its title,
      // and a model must never be told the old one while acting on the new window.
      title: app.title,
      process: app.process,
      exe: app.exe,
      class: app.class,
      minimized: app.minimized,
      rect: app.rect,
      // The exact context an existing desktop tool needs; no driver, no activation, no focus.
      desktop: { tool: 'computer_shot', args: { hwnd: app.hwnd }, also: ['computer_window', 'computer_uia', 'computer_uia_elements', 'computer_ocr'], focus: false },
    }
  }

  return { runtime, list, resolve, snapshot, describeResolved, publicApp, recordPick, pickedBy, pickedWindow }
}

function processAlive (pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** The short, model-visible context block a serialized app reference carries. */
export function appContextText (resolved) {
  const body = JSON.stringify({
    ref: resolved.ref,
    title: clip(resolved.title, 160),
    process: resolved.process || null,
    exe: resolved.exe || null,
    pid: resolved.pid,
    hwnd: resolved.hwnd,
    identity: resolved.identity,
    tools: resolved.desktop,
    ...(resolved.warning ? { warning: resolved.warning } : {}),
  })
  return `<computer_use_app>\n${clip(body, 1200)}\n</computer_use_app>`
}
