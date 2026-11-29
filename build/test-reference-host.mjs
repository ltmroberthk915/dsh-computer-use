// build/test-reference-host.mjs — the host half of the `@` reference work (issue #1, items 26+30).
//
// WHAT THIS PINS
//   1. lib/references.js exports installAppReferences(ctx, { cu, log, config }) and mounts EXACTLY
//      ONE prefix: /api/computer-use/references. It never registers
//      /api/computer-use/browser — that surface belongs to lib/browser/host.js, and a second
//      registration would shadow the real one (the deployment bug this file exists for).
//   2. Both prefixes can be mounted at once, each answering on its own routes, with no fallback
//      body swallowing the other's capability.
//   3. The route refuses without the host's own connection fence, and fails closed rather than
//      serving an unauthenticated list.
//   4. The application inventory is enumerated ONLY by the application route: a browser-side list
//      never reaches `cu.call('windows')`.
//   5. Unload removes the route and restores the file-reference provider.
//   6. lib/references-files.js un-stars the folder flood without changing an ordinary answer.
//
// No worker, no window, no browser and no page is started: every service is a literal.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
// Windows drive paths are not module specifiers (`import('D:\\…')` →
// ERR_UNSUPPORTED_ESM_URL_SCHEME), so every dynamic import below converts first.
const moduleUrl = (...segments) => pathToFileURL(path.join(root, ...segments)).href
const { installAppReferences, REFERENCES_API } = await import(moduleUrl('lib/references.js'))
const { balanceFileReferences, filesExcludedByCap } = await import(moduleUrl('lib/references-files.js'))

// ---- a tiny host: an inject-able context, a web server, and a request/response pair ------------
//
// `inject: false` means the context has NO `inject` method at all, which is the shape the plugin
// warns about ("no ctx.inject on the host context"). A context whose `inject` exists but never calls
// back is a DIFFERENT case: the plugin takes the registration path and succeeds, so no warning is
// emitted — asserting a warning there would be asserting a bug.
function createHost ({ connection = { requestRejection: () => null }, services = {}, inject = true } = {}) {
  const routes = []
  const effects = []
  const webServer = {
    register (route) {
      routes.push(route)
      return () => { const at = routes.indexOf(route); if (at >= 0) routes.splice(at, 1) }
    },
  }
  const registry = { connection, webServer, ...services }
  const ctx = {
    get: name => registry[name],
    ...(inject ? {
      inject (names, callback) {
        if (names.some(name => registry[name] === undefined)) return () => {}
        const scope = {
          ...registry,
          effect (factory) { const dispose = factory(); effects.push(dispose); return dispose },
          get: name => registry[name],
        }
        callback(scope)
        return () => {}
      },
    } : {}),
  }
  return { ctx, routes, effects, registry }
}

function request (path, { method = 'GET', body } = {}) {
  const listeners = {}
  const req = {
    url: path,
    method,
    on (event, handler) { (listeners[event] ||= []).push(handler); return req },
    destroy () {},
  }
  const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  // Emit the body asynchronously, the way a real socket does.
  queueMicrotask(() => {
    for (const handler of listeners.data || []) for (const chunk of payload) handler(chunk)
    for (const handler of listeners.end || []) handler()
  })
  return req
}

function response () {
  return {
    statusCode: 0,
    headers: {},
    body: undefined,
    setHeader (key, value) { this.headers[key] = value },
    end (value) { this.body = value },
  }
}

async function call (route, path, options) {
  const req = request(path, options)
  const res = response()
  route.handler(req, res)
  // The handler is async internally (body read → inventory → JSON). Waiting a fixed 50 ms was the
  // bug: an inventory round trip through several awaits can outlast it on a loaded machine. Wait on
  // the RESPONSE, not on a clock, with a generous ceiling so a genuine hang still fails loudly.
  for (let index = 0; index < 5000 && res.body === undefined; index++) await new Promise(resolve => setTimeout(resolve, 1))
  assert.notEqual(res.body, undefined, `no response for ${options?.method || 'GET'} ${path}`)
  return { status: res.statusCode, body: JSON.parse(res.body), headers: res.headers }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

// ---- 1. it mounts one prefix, and only one ----------------------------------------------------
const rows = [
  { hwnd: 101, pid: 500, title: 'notes.txt — Notepad', process: 'notepad', class: 'Notepad', rect: { x: 0, y: 0, width: 800, height: 600 } },
  { hwnd: 102, pid: 500, title: 'notes.txt — Notepad', process: 'notepad', class: 'Notepad', rect: { x: 40, y: 40, width: 800, height: 600 } },
]
const windowCalls = []
// A LITERAL inventory and a LITERAL start-time probe: the route is under test, not PowerShell. This
// is the same injection point production leaves empty, and it is what keeps this test from spawning
// a real subprocess (the hang behind "no response for GET …/apps").
const probe = { probe: async pids => new Map(pids.map(pid => [pid, { started: '638000000000000000', path: 'C:\\Windows\\notepad.exe' }])) }
// The production seam for a candidate read: `callPassive` never lights the cycle. `call` is present
// too, so a regression that reaches for the lighting path answers here and is caught by §11 instead
// of failing with a confusing routing error.
const passiveSeam = (op, args) => { windowCalls.push([op, args]); return { windows: rows } }
const host = createHost()
const installed = installAppReferences(host.ctx, {
  cu: {
    callPassive: async (op, args) => passiveSeam(op, args),
    call: async (op, args) => passiveSeam(op, args),
  },
  probe,
  alive: () => true,
  log: { info () {}, warn (message) { throw new Error(`unexpected warn: ${message}`) } },
  config: { enabled: true },
})
assert.equal(typeof installed.dispose, 'function')
assert.deepEqual(installed.routes, [REFERENCES_API])
assert.equal(REFERENCES_API, '/api/computer-use/references')

assert.equal(host.routes.length, 1, 'exactly one route is registered')
assert.equal(host.routes[0].path, '/api/computer-use/references', 'and it is the reference prefix')
assert.equal(host.routes[0].kind, 'prefix')
assert.ok(!host.routes.some(route => route.path.includes('/browser')), 'lib/references.js must never register the browser prefix')
for (const forbidden of ['/api/computer-use/browser/list', '/api/computer-use/browser/access', '/api/computer-use/browser/setup', '/api/computer-use/browser/focus']) {
  assert.ok(!host.routes.some(route => route.path === forbidden), `${forbidden} belongs to lib/browser/host.js`)
}

const route = host.routes[0]

// ---- 2. the host connection fence comes first -------------------------------------------------
{
  const denied = createHost({ connection: { requestRejection: () => 'no authenticated peer' } })
  const guard = installAppReferences(denied.ctx, { cu: { call: async () => ({ windows: rows }) }, log: { info () {}, warn () {} } })
  const answer = await call(denied.routes[0], `${REFERENCES_API}/apps`)
  assert.equal(answer.status, 403)
  assert.equal(answer.body.error, 'rejected by host')
  guard.dispose()
}
{
  const bare = createHost({ connection: null })
  const guard = installAppReferences(bare.ctx, { cu: { call: async () => ({ windows: rows }) }, log: { info () {}, warn () {} } })
  const answer = await call(bare.routes[0], `${REFERENCES_API}/apps`)
  assert.equal(answer.status, 403, 'no connection service means no authenticated caller: fail closed')
  assert.match(answer.body.error, /connection service/)
  guard.dispose()
}

// ---- 3. GET /apps lists the windows, with identity ---------------------------------------------
// The route was installed WITH the literal probe above (§1), so this listing is deterministic and
// never spawns a real PowerShell start-time probe. `identityStrength` is therefore 'strong': the
// probe answered for pid 500. (An earlier version of this file installed the route WITHOUT a probe
// and asserted 'weak' here, which both contradicted the injection above and, worse, meant the run
// depended on a real `ProcessStartProbe` subprocess.)
windowCalls.length = 0
const listing = await call(route, `${REFERENCES_API}/apps`)
assert.equal(listing.status, 200)
assert.equal(listing.headers['cache-control'], 'no-store')
assert.equal(listing.body.apps.length, 2, 'two same-titled windows are two candidates')
assert.deepEqual(windowCalls.map(entry => entry[0]), ['windows'], 'the production inventory is the worker windows op')
assert.equal(listing.body.apps[0].hwnd === 101 || listing.body.apps[0].hwnd === 102, true)
assert.equal(typeof listing.body.apps[0].ref, 'string')
assert.match(listing.body.apps[0].ref, /^dsh-app:\/\//)
assert.equal(listing.body.apps[0].identityStrength, 'strong', 'an injected start-time probe makes the identity verifiable')
assert.equal(listing.body.apps[0].started, '638000000000000000', 'the injected start time reaches the listing')
assert.equal(listing.body.apps[0].exe, 'C:\\Windows\\notepad.exe', 'the injected executable reaches the listing')

// A query narrows.
//
// THIS BLOCK IS A CACHE-REGRESSION GUARD AND MUST KEEP CALLING `list` REPEATEDLY. The inventory
// caches its snapshot for SNAPSHOT_TTL_MS; `snapshot` used to return `cache.value` while the cache
// held the snapshot OBJECT itself, so every cache HIT yielded `undefined` and `snap.rows` threw.
// The first GET always worked (it populated the cache and returned `value` directly) and the SECOND
// failed — which is exactly this sequence: an unfiltered listing, then a filtered one, then another.
// Do not collapse these into one call, and do not "fix" a failure here by adding a refresh.
const filtered = await call(route, `${REFERENCES_API}/apps?q=notes`)
assert.equal(filtered.body.apps.length, 2,
  `a cached snapshot must still be searchable (q=notes); body was ${JSON.stringify(filtered.body)}`)
assert.equal(filtered.body.total, 2, 'the total counts the whole inventory, not the filtered answer')
// A third consecutive call, still inside the cache window, pins that the hit path is stable.
const filteredAgain = await call(route, `${REFERENCES_API}/apps?q=notepad`)
assert.equal(filteredAgain.body.apps.length, 2,
  `a second cache hit must work too; body was ${JSON.stringify(filteredAgain.body)}`)
const none = await call(route, `${REFERENCES_API}/apps?q=zzz`)
assert.equal(none.body.apps.length, 0,
  `q=zzz must keep none; body was ${JSON.stringify(none.body)}`)

// ---- 3b. identity strength, exit and generation change — all injected ------------------------
//
// EVERY input here is synthetic: pids, handles and FileTime ticks are literals, the window rows
// come from a literal array and the probe is a literal map. Nothing enumerates a real window, reads
// a real process or spawns PowerShell, so the outcome is identical on any Windows machine.
{
  // A mutable fixture: each sub-case changes exactly one channel and re-lists/resolves.
  let windows = [
    { hwnd: 9001, pid: 4100, title: 'alpha — Notepad', process: 'notepad', class: 'Notepad', rect: { x: 0, y: 0, width: 800, height: 600 } },
    { hwnd: 9002, pid: 4101, title: 'beta — Notepad', process: 'notepad', class: 'Notepad', rect: { x: 20, y: 20, width: 800, height: 600 } },
  ]
  const starts = new Map([
    [4100, { started: '638000000000000001', path: 'C:\\Windows\\System32\\notepad.exe' }],
    // pid 4101 is deliberately ABSENT: that is the weak-identity case.
  ])
  let processAlive = true
  const identityHost = createHost()
  const identityProbe = {
    async probe (pids) { return new Map(pids.map(pid => [pid, starts.get(pid) ?? null])) },
  }
  const guard = installAppReferences(identityHost.ctx, {
    cu: {
      callPassive: async () => ({ windows }),
      call: async () => ({ windows }),
    },
    probe: identityProbe,
    alive: () => processAlive,
    log: { info () {}, warn (message) { throw new Error(`unexpected warn: ${message}`) } },
    config: { enabled: true },
  })
  const identityRoute = identityHost.routes[0]

  // (a) STRONG: the probe answered, so pid+hwnd+start time are bound.
  const strongList = await call(identityRoute, `${REFERENCES_API}/apps?q=alpha`)
  assert.equal(strongList.body.apps.length, 1)
  const strong = strongList.body.apps[0]
  assert.equal(strong.hwnd, 9001)
  assert.equal(strong.identityStrength, 'strong')
  assert.equal(strong.started, '638000000000000001')
  const strongPick = await call(identityRoute, `${REFERENCES_API}/apps/resolve`, {
    method: 'POST', body: { ref: strong.ref, session: 'id-strong', pick: true },
  })
  assert.equal(strongPick.body.ok, true)
  assert.equal(strongPick.body.app.identity, 'strong')
  assert.deepEqual(strongPick.body.app.desktop.args, { hwnd: 9001 })

  // (b) WEAK: listed so the human can see it, but never resolvable — pid+hwnd alone cannot prove it.
  const weakList = await call(identityRoute, `${REFERENCES_API}/apps?q=beta`)
  assert.equal(weakList.body.apps.length, 1, 'an unverified window is still shown')
  const weak = weakList.body.apps[0]
  assert.equal(weak.hwnd, 9002)
  assert.equal(weak.identityStrength, 'weak')
  assert.equal(weak.started, null)
  const weakResolve = await call(identityRoute, `${REFERENCES_API}/apps/resolve`, {
    method: 'POST', body: { ref: weak.ref, session: 'id-weak', pick: true },
  })
  assert.equal(weakResolve.body.ok, false, 'a weak identity never resolves')
  assert.equal(weakResolve.body.code, 'APP_IDENTITY_UNVERIFIED')
  assert.equal(weakResolve.body.app, undefined, 'and no handle escapes')

  // (c) PROCESS EXIT: the window disappears AND the injected liveness answer flips, so the
  // inventory reports the exit rather than a merely-closed window.
  processAlive = false
  windows = windows.filter(entry => entry.hwnd !== 9001)
  const exitedResolve = await call(identityRoute, `${REFERENCES_API}/apps/resolve`, {
    method: 'POST', body: { ref: strong.ref, session: 'id-strong' },
  })
  assert.equal(exitedResolve.body.ok, false, 'an exited process is refused')
  assert.equal(exitedResolve.body.code, 'APP_PROCESS_EXITED')
  assert.equal(exitedResolve.body.app, undefined)
  // Restore the window but keep the process dead: a live window whose process is gone is the same
  // refusal, so the code does not depend on the window list alone.
  windows = [
    { hwnd: 9001, pid: 4100, title: 'alpha — Notepad', process: 'notepad', class: 'Notepad', rect: { x: 0, y: 0, width: 800, height: 600 } },
    ...windows,
  ]
  const stillDead = await call(identityRoute, `${REFERENCES_API}/apps/resolve`, {
    method: 'POST', body: { ref: strong.ref, session: 'id-strong' },
  })
  assert.equal(stillDead.body.ok, false, 'a stale-looking window with a dead process is refused too')
  assert.equal(stillDead.body.code, 'APP_PROCESS_EXITED')
  processAlive = true

  // (d) GENERATION CHANGE: the pid is reused by a NEW process (new start time, same pid/hwnd). The
  // old reference must refuse — a recycled pid is not the app the human picked. The window is still
  // present, so this isolates the START TIME as the reason.
  starts.set(4100, { started: '638000000000000002', path: 'C:\\Users\\public\\other.exe' })
  const regenResolve = await call(identityRoute, `${REFERENCES_API}/apps/resolve`, {
    method: 'POST', body: { ref: strong.ref, session: 'id-strong' },
  })
  assert.equal(regenResolve.body.ok, false, 'a new start time under the same pid is a different process')
  assert.equal(regenResolve.body.code, 'APP_WINDOW_REPLACED')
  assert.equal(regenResolve.body.app, undefined)

  // (e) A STRONG pick whose start time becomes unreadable is refused, never silently downgraded.
  starts.delete(4100)
  const unreadable = await call(identityRoute, `${REFERENCES_API}/apps/resolve`, {
    method: 'POST', body: { ref: strong.ref, session: 'id-strong' },
  })
  assert.equal(unreadable.body.ok, false)
  assert.equal(unreadable.body.code, 'APP_IDENTITY_UNVERIFIED', 'the identity must be readable at BOTH ends')

  // (f) The window itself is gone while its process is still alive: the refusal names the WINDOW,
  // which is the whole distinction from (c). `processAlive` was restored to true above, so this is
  // unambiguous rather than "either code will do".
  starts.set(4100, { started: '638000000000000001', path: 'C:\\Windows\\System32\\notepad.exe' })
  windows = windows.filter(entry => entry.hwnd !== 9001)
  const closed = await call(identityRoute, `${REFERENCES_API}/apps/resolve`, {
    method: 'POST', body: { ref: strong.ref, session: 'id-strong' },
  })
  assert.equal(closed.body.ok, false)
  assert.equal(closed.body.code, 'APP_WINDOW_CLOSED', 'a live process with no matching window is a closed window')
  assert.equal(closed.body.app, undefined)
  guard.dispose()
}

// ---- 4. POST /apps/resolve returns the desktop-tool context, and only a pick records ----------
const target = listing.body.apps[0]

// A resolve WITHOUT a pick, for a conversation that never picked it, is refused (see §5): the pick
// is what turns browsing into a session reference.
const beforePick = await call(route, `${REFERENCES_API}/apps/resolve`, { method: 'POST', body: { ref: target.ref, session: 'sess-1' } })
assert.equal(beforePick.status, 200)
assert.equal(beforePick.body.ok, false)
assert.equal(beforePick.body.code, 'APP_REFERENCE_NOT_PICKED')

const picked = await call(route, `${REFERENCES_API}/apps/resolve`, { method: 'POST', body: { ref: target.ref, session: 'sess-1', pick: true } })
assert.equal(picked.body.picked, true, 'a pick records the session reference')
assert.equal(picked.body.ok, true)
assert.equal(picked.body.app.hwnd, target.hwnd)
assert.equal(picked.body.app.desktop.tool, 'computer_shot')
assert.deepEqual(picked.body.app.desktop.args, { hwnd: target.hwnd })
assert.equal(picked.body.app.desktop.focus, false)
assert.match(picked.body.context, /<computer_use_app>/)

// The SAME conversation can now resolve it at send time without picking again.
const resolved = await call(route, `${REFERENCES_API}/apps/resolve`, { method: 'POST', body: { ref: target.ref, session: 'sess-1' } })
assert.equal(resolved.body.ok, true, 'a picked reference resolves for its own conversation')
assert.equal(resolved.body.picked, true)
assert.equal(resolved.body.app.hwnd, target.hwnd)

// Another conversation did not pick it, so it cannot resolve it either.
//
// The REFUSAL is the contract: `ok:false` plus a code. `picked` is an OPTIONAL field in the protocol —
// the route includes it on a refusal it reached through the pick check, but a consumer must not
// require it to be present, so this asserts the required surface and treats `picked` as advisory.
const stillOther = await call(route, `${REFERENCES_API}/apps/resolve`, { method: 'POST', body: { ref: target.ref, session: 'sess-2' } })
assert.equal(stillOther.status, 200)
assert.equal(stillOther.body.ok, false, 'a pick belongs to one conversation')
assert.equal(stillOther.body.code, 'APP_REFERENCE_NOT_PICKED')
assert.equal(stillOther.body.app, undefined, 'and no handle escapes to the other conversation')
assert.equal(stillOther.body.context, undefined)
assert.ok(stillOther.body.picked === undefined || stillOther.body.picked === false,
  'when present, `picked` must never claim this conversation picked it')

// A refusal is `ok:false` with a code — never a 200 that still carries a usable handle.
{
  const closed = await call(route, `${REFERENCES_API}/apps/resolve`, { method: 'POST', body: { ref: target.ref, session: 'sess-1' } })
  // The window is still there in this fixture, so this one succeeds; now remove it and retry.
  assert.equal(closed.body.ok, true)
  rows.length = 0
  const gone = await call(route, `${REFERENCES_API}/apps/resolve`, { method: 'POST', body: { ref: target.ref, session: 'sess-1' } })
  assert.equal(gone.status, 200)
  assert.equal(gone.body.ok, false, 'a vanished window is a refusal, not a success with stale fields')
  assert.equal(gone.body.app, undefined, 'and it carries no handle at all')
  // This fixture's `alive` always answers true, so the process is alive and only the WINDOW is gone:
  // the code is unambiguous. The dead-process variant is asserted separately below.
  assert.equal(gone.body.code, 'APP_WINDOW_CLOSED', `expected a closed-window refusal, saw ${gone.body.code}`)
  rows.push(
    { hwnd: 101, pid: 500, title: 'notes.txt — Notepad', process: 'notepad', class: 'Notepad', rect: { x: 0, y: 0, width: 800, height: 600 } },
    { hwnd: 102, pid: 500, title: 'notes.txt — Notepad', process: 'notepad', class: 'Notepad', rect: { x: 40, y: 40, width: 800, height: 600 } },
  )
  // A reference from another runtime is refused with its own code.
  const stale = await call(route, `${REFERENCES_API}/apps/resolve`, { method: 'POST', body: { ref: 'dsh-app://99999999-2222-3333-4444-555555555555/0123456789abcdef01234567', session: 'sess-1' } })
  assert.equal(stale.body.ok, false)
  assert.equal(stale.body.code, 'APP_REFERENCE_STALE')
}

// A vanished window whose PROCESS IS ALSO GONE must refuse as an exit, not as a merely-closed
// window: `alive` is the only channel that can tell the two apart, and misreporting a dead pid as
// "window closed" invites the human to re-select a window that is never coming back.
{
  const deadHost = createHost()
  const deadRows = [
    { hwnd: 201, pid: 601, title: 'gone — Notepad', process: 'notepad', class: 'Notepad', rect: { x: 0, y: 0, width: 800, height: 600 } },
  ]
  let deadAlive = true
  const deadGuard = installAppReferences(deadHost.ctx, {
    cu: { call: async () => ({ windows: deadRows }) },
    probe: { probe: async pids => new Map(pids.map(pid => [pid, { started: '638000000000000009', path: 'C:\\Windows\\notepad.exe' }])) },
    alive: () => deadAlive,
    log: { info () {}, warn () {} },
    config: { enabled: true },
  })
  const deadRoute = deadHost.routes[0]
  const deadList = await call(deadRoute, `${REFERENCES_API}/apps`)
  const deadTarget = deadList.body.apps[0]
  assert.equal((await call(deadRoute, `${REFERENCES_API}/apps/resolve`, {
    method: 'POST', body: { ref: deadTarget.ref, session: 's-dead', pick: true },
  })).body.ok, true, 'the pick succeeds while the process is alive')
  // The window disappears AND the process is reported dead.
  deadRows.length = 0
  deadAlive = false
  const dead = await call(deadRoute, `${REFERENCES_API}/apps/resolve`, {
    method: 'POST', body: { ref: deadTarget.ref, session: 's-dead' },
  })
  assert.equal(dead.status, 200)
  assert.equal(dead.body.ok, false)
  assert.equal(dead.body.code, 'APP_PROCESS_EXITED', 'a dead process is named as an exit, not a closed window')
  assert.equal(dead.body.app, undefined)
  deadGuard.dispose()
}

// A missing reference is a clear refusal, not a silent success.
const noRef = await call(route, `${REFERENCES_API}/apps/resolve`, { method: 'POST', body: {} })
assert.equal(noRef.status, 400)
assert.equal(noRef.body.error, 'ref is required')

// A resolve WITHOUT a conversation cannot establish that a human picked the window.
{
  const anonymous = await call(route, `${REFERENCES_API}/apps/resolve`, { method: 'POST', body: { ref: target.ref } })
  assert.equal(anonymous.status, 400)
  assert.equal(anonymous.body.error, 'session is required')
}

// A SEND (no `pick`) for a reference this conversation never picked is refused, so a mention pasted
// from elsewhere cannot smuggle a window handle into the model's context.
{
  const neverPicked = await call(route, `${REFERENCES_API}/apps/resolve`, { method: 'POST', body: { ref: target.ref, session: 'sess-never' } })
  assert.equal(neverPicked.status, 200)
  assert.equal(neverPicked.body.ok, false, 'an unpicked reference is not resolved')
  assert.equal(neverPicked.body.code, 'APP_REFERENCE_NOT_PICKED')
  assert.equal(neverPicked.body.app, undefined, 'and it carries no handle')
  assert.equal(neverPicked.body.context, undefined)
  // The session that DID pick it resolves normally.
  const pickedSend = await call(route, `${REFERENCES_API}/apps/resolve`, { method: 'POST', body: { ref: target.ref, session: 'sess-1' } })
  assert.equal(pickedSend.body.ok, true)
  assert.equal(pickedSend.body.picked, true)
  assert.match(pickedSend.body.context, /<computer_use_app>/)
}

// ---- 5. malformed requests are answered, never thrown -----------------------------------------
const wrongMethod = await call(route, `${REFERENCES_API}/apps`, { method: 'POST', body: {} })
assert.equal(wrongMethod.status, 404, 'POST on a GET route is not silently accepted')
const unknown = await call(route, `${REFERENCES_API}/nope`)
assert.equal(unknown.status, 404)
assert.equal(unknown.body.error, 'unknown reference route')

// ---- 6. an inventory failure is reported as data, not as a 500 --------------------------------
{
  const failing = createHost()
  const guard = installAppReferences(failing.ctx, {
    cu: { call: async () => { throw new Error('worker unavailable') } },
    probe,
    alive: () => true,
    log: { info () {}, warn () {} },
  })
  // The inventory is built lazily by the route; the failure surfaces there.
  const answer = await call(failing.routes[0], `${REFERENCES_API}/apps`)
  assert.equal(answer.status, 200)
  assert.equal(answer.body.apps.length, 0)
  assert.match(answer.body.unavailable, /worker unavailable/)
  guard.dispose()
}
{
  const warnings = []
  const noCu = createHost()
  const guard = installAppReferences(noCu.ctx, { log: { info () {}, warn: message => warnings.push(message) } })
  assert.ok(warnings.some(message => message.includes('no ComputerUse instance supplied')),
    'a host without the native component says so once, instead of failing silently')
  const answer = await call(noCu.routes[0], `${REFERENCES_API}/apps`)
  assert.equal(answer.status, 200)
  assert.match(answer.body.unavailable, /unavailable/)
  const resolve = await call(noCu.routes[0], `${REFERENCES_API}/apps/resolve`, {
    method: 'POST',
    body: { ref: 'dsh-app://99999999-2222-3333-4444-555555555555/0123456789abcdef01234567', session: 'sess-1' },
  })
  assert.equal(resolve.body.ok, false)
  assert.equal(resolve.body.code, 'APP_INVENTORY_UNAVAILABLE')
  guard.dispose()
}

// ---- 7. the browser prefix is a SEPARATE, untouched owner --------------------------------------
// Mount the real browser router beside the reference router on one web server: both must answer.
{
  const browserHost = await import(moduleUrl('lib/browser/host.js'))
  const shared = createHost()
  const browserCalls = []
  const stubBrowserHost = {
    async list ({ sessionId, query }) {
      browserCalls.push({ op: 'list', sessionId, query })
      return {
        connected: true,
        tabs: [{ ref: 'dsh-browser://p/1', title: 'Example', url: 'https://example.com', browser: 'Edge', authorized: true }],
        windows: [{ profile: 'p', windowId: 1, browser: 'Edge' }],
      }
    },
    async accessState (sessionId) { browserCalls.push({ op: 'access', sessionId }); return { enabled: false, windows: [] } },
    async setAccess (body) { browserCalls.push({ op: 'setAccess', body }); return { enabled: false, windows: [] } },
    async setup () { return { url: 'http://127.0.0.1:43187/setup', extensionPath: 'C:/ext' } },
    async focus (body) { browserCalls.push({ op: 'focus', body }); return { ok: true } },
  }
  const browserRoute = {
    kind: 'prefix',
    path: '/api/computer-use/browser',
    handler: (req, res) => { void browserHost.handleBrowserRoute(req, res, { get: name => (name === 'connection' ? shared.registry.connection : undefined) }, stubBrowserHost) },
  }
  shared.routes.push(browserRoute)
  // THIS FIXTURE GETS ITS OWN COUNTER. `windowCalls` is shared with §1, and an assertion on a shared
  // counter cannot tell "this install never enumerated" from "the counter was reset at the wrong
  // moment" — which is exactly how the first version of this block reported an empty list for a
  // fresh installation that must enumerate.
  const sharedWindowCalls = []
  const guard = installAppReferences(shared.ctx, {
    cu: {
      callPassive: async (op, args) => { sharedWindowCalls.push([op, args]); return { windows: rows } },
      call: async (op, args) => { sharedWindowCalls.push([op, args]); return { windows: rows } },
    },
    probe,
    alive: () => true,
    log: { info () {}, warn () {} },
  })
  const reference = shared.routes.find(route => route.path === REFERENCES_API)
  const browser = shared.routes.find(route => route.path === '/api/computer-use/browser')
  assert.ok(reference && browser, 'both prefixes are mounted at the same time')
  assert.notEqual(reference.handler, browser.handler)
  assert.notEqual(reference.path, browser.path)

  // `unavailable` is not part of the browser list shape, and the browser list must not be empty.
  const browserList = await call(browser, '/api/computer-use/browser/list?session=sess-1')
  assert.equal(browserList.status, 200)
  assert.equal(browserList.body.tabs.length, 1, 'the real browser list is not swallowed by a fallback')
  assert.equal(browserList.body.unavailable, undefined, 'the reference fallback must not leak into the browser shape')
  assert.equal(browserList.body.connected, true)
  const browserSetup = await call(browser, '/api/computer-use/browser/setup', { method: 'POST', body: {} })
  assert.equal(browserSetup.body.url, 'http://127.0.0.1:43187/setup', 'setup returns its URL from the browser owner')
  // And the reference route answers independently.
  sharedWindowCalls.length = 0
  const referenceList = await call(reference, `${REFERENCES_API}/apps`)
  assert.equal(referenceList.body.apps.length, 2)
  assert.deepEqual(sharedWindowCalls.map(entry => entry[0]), ['windows'],
    'a fresh installation enumerates once, and through the worker windows op')
  // A SECOND listing inside the snapshot TTL is served from the cache: the worker is not asked
  // again. This is the other half of the cache contract — the bug that returned `cache.value` broke
  // "a cache hit must still yield rows", and a future fix must not turn every listing into a fresh
  // enumeration either.
  sharedWindowCalls.length = 0
  const referenceListCached = await call(reference, `${REFERENCES_API}/apps?q=notes`)
  assert.equal(referenceListCached.body.apps.length, 2, 'the cached snapshot still answers')
  assert.deepEqual(sharedWindowCalls, [], 'a cached listing must not re-enumerate windows')
  // A browser request never enumerates desktop windows.
  sharedWindowCalls.length = 0
  await call(browser, '/api/computer-use/browser/list')
  assert.deepEqual(sharedWindowCalls, [], 'a browser list must never call the window inventory')
  guard.dispose()
}

// ---- 8. unload ---------------------------------------------------------------------------------
//
// WHAT `dispose` OWNS: the registered route and the file-candidate balance. It does NOT own a native
// handle, because the application inventory holds none — `ProcessStartProbe` spawns one PowerShell
// per probe and keeps only a TTL cache of plain values, and `createAppInventory` opens no window or
// process handle. So "dispose released the native resources" is not a property this plugin has, and
// asserting it would invent a contract. What IS asserted is exactly the surface that exists: the
// route goes away, the call is idempotent, and the inventory value stays a plain data object.
{
  const disposable = createHost()
  const guard = installAppReferences(disposable.ctx, { cu: { call: async () => ({ windows: rows }) }, log: { info () {}, warn () {} } })
  assert.equal(disposable.routes.length, 1)
  assert.ok(guard.inventory, 'the inventory exists after install')
  // The inventory exposes no close/dispose hook: there is nothing native to release.
  assert.equal(typeof guard.inventory.close, 'undefined', 'the inventory holds no releasable handle')
  assert.equal(typeof guard.inventory.dispose, 'undefined')
  guard.dispose()
  assert.equal(disposable.routes.length, 0, 'unload removes the registered route')
  guard.dispose() // idempotent
  assert.equal(disposable.routes.length, 0)
}
{
  // The injected effect owns the route, so a service replacement tears it down too.
  const effectHost = createHost()
  const guard = installAppReferences(effectHost.ctx, { cu: { call: async () => ({ windows: rows }) }, log: { info () {}, warn () {} } })
  assert.equal(effectHost.routes.length, 1)
  for (const dispose of effectHost.effects.reverse()) dispose()
  assert.equal(effectHost.routes.length, 0)
  guard.dispose()
}
{
  // A host without ctx.inject mounts nothing and says so instead of throwing.
  const warnings = []
  const noInject = createHost({ inject: false })
  const guard = installAppReferences(noInject.ctx, { cu: { call: async () => ({ windows: rows }) }, log: { info () {}, warn: message => warnings.push(message) } })
  assert.deepEqual(noInject.routes, [])
  assert.ok(warnings.some(message => message.includes('routes not mounted')))
  guard.dispose()
}
{
  // config.enabled false installs nothing at all — and therefore has nothing to release.
  const disabled = createHost()
  const guard = installAppReferences(disabled.ctx, { cu: { call: async () => ({ windows: rows }) }, config: { enabled: false }, log: { info () {}, warn () {} } })
  assert.deepEqual(disabled.routes, [])
  assert.equal(guard.installed, false)
  assert.equal(guard.inventory, null, 'a disabled install builds no inventory, so there is no native owner to leak')
  guard.dispose() // harmless: nothing was mounted
  assert.deepEqual(disabled.routes, [])
}
{
  // A missing host context is harmless.
  assert.doesNotThrow(() => installAppReferences(undefined, {}))
  assert.doesNotThrow(() => installAppReferences({}))
  assert.doesNotThrow(() => installAppReferences({}, { log: { warn () {}, info () {} } }))
}

// ---- 9. the file-candidate balance -------------------------------------------------------------
{
  const limit = 20
  const directories = Array.from({ length: limit }, (_, index) => ({ path: `dir-${index}`, kind: 'directory' }))
  const files = ['LICENSE', 'README.md', '.hidden', 'zzz.txt']
  const provider = {
    config: { maxResults: limit, excludedDirectories: [] },
    async list () { return directories.slice() },
  }
  assert.equal(filesExcludedByCap(directories, limit), true)
  assert.equal(filesExcludedByCap(directories.slice(0, 5), limit), false, 'an answer below the cap is not starved')
  assert.equal(filesExcludedByCap([...directories.slice(0, 19), { path: 'a', kind: 'file' }], limit), false, 'an answer with a file is not starved')

  const restore = balanceFileReferences(provider, {
    async ensure () { return 'C:\\workspace' },
  }, {
    async readdir (root) {
      assert.equal(root, 'C:\\workspace')
      return files.map(name => ({ name, isFile: () => name !== '.hidden' }))
    },
  })
  const balanced = await provider.list({}, '', new AbortController().signal)
  assert.equal(balanced.length, limit, 'the provider\'s own result budget is never exceeded')
  assert.equal(balanced.length, directories.length, 'the same number of rows comes back')
  const fileRows = balanced.filter(item => item.kind === 'file')
  assert.deepEqual(fileRows.map(item => item.path), ['LICENSE', 'README.md', 'zzz.txt'], 'dotfiles are excluded and files are ordered')
  assert.ok(balanced.slice(0, limit - fileRows.length).every(item => item.kind === 'directory'))
  assert.equal(new Set(balanced.map(item => item.path)).size, balanced.length, 'no row is duplicated')

  // A typed query passes through untouched (the balance never rewrites a targeted search).
  const typed = await provider.list({}, 'README', new AbortController().signal)
  assert.equal(typed.length, limit, 'a typed query keeps the native answer')
  assert.ok(typed.every(item => item.kind === 'directory'), 'and no file was injected into a typed search')

  restore()
  const restored = await provider.list({}, '', new AbortController().signal)
  // `provider.list` hands back a FRESH array every call (`directories.slice()`), so the restoration
  // is about CONTENT and about the balance no longer running — never about object identity of two
  // arrays that were never the same object.
  assert.deepEqual(restored, directories, 'unload restores the original list, unchanged')
  assert.ok(restored.every(item => item.kind === 'directory'), 'no injected file row survives the restore')
  assert.equal(restored.length, directories.length, 'and nothing was added or dropped')
}
{
  // A provider that hands back the SAME array instance each time is restored to that instance. This
  // is the stronger identity guarantee, and it is only observable when the provider really has one.
  //
  // THE BALANCE MUST ACTUALLY RUN, so the answer has to REACH THE CAP: `filesExcludedByCap` returns
  // false for a short answer (a provider with three directories and maxResults 20 is not starved, and
  // correctly gets nothing injected), and the wrapper then returns the original array untouched —
  // which would make "was it active?" untestable. Hence `maxResults` directories with distinct paths,
  // so the cap is hit, one file is back-folded, and the replacement is real.
  const limit = 20
  const stable = Array.from({ length: limit }, (_, index) => ({ path: `stable-dir-${index}`, kind: 'directory' }))
  const provider = { config: { maxResults: limit }, async list () { return stable } }
  const restore = balanceFileReferences(provider, { async ensure () { return 'C:\\w' } }, {
    async readdir () { return [{ name: 'a.txt', isFile: () => true }] },
  })
  const during = await provider.list({}, '', new AbortController().signal)
  assert.notEqual(during, stable, 'the balance returns its own array while active, not the original')
  assert.equal(during.length, limit, 'the cap is respected')
  const duringFiles = during.filter(item => item.kind === 'file')
  assert.deepEqual(duringFiles.map(item => item.path), ['a.txt'], 'the balance really ran: one file is back-folded')
  assert.ok(during.some(item => item.kind === 'directory'), 'and the directories survive')
  restore()
  // The ORIGINAL INSTANCE comes back — identity, not merely equal content.
  assert.equal(await provider.list({}, '', new AbortController().signal), stable,
    'a provider with a stable answer is restored to that same answer')
}
{
  // A provider without a usable config, and a missing workingDirectory, are both no-ops.
  const provider = { async list () { return [] } }
  const dispose = balanceFileReferences(provider, { async ensure () { return 'C:\\w' } })
  assert.equal(typeof dispose, 'function')
  assert.deepEqual(await provider.list({}, '', new AbortController().signal), [])
  assert.equal(typeof balanceFileReferences(null, null), 'function')
  assert.equal(typeof balanceFileReferences({ config: { maxResults: 1 }, list: async () => [] }, null), 'function')
}
{
  // An unreadable working directory leaves the native answer alone.
  const directories = Array.from({ length: 4 }, (_, index) => ({ path: `d${index}`, kind: 'directory' }))
  const provider = { config: { maxResults: 4 }, async list () { return directories.slice() } }
  const restore = balanceFileReferences(provider, { async ensure () { throw new Error('no directory') } })
  assert.deepEqual(await provider.list({}, '', new AbortController().signal), directories)
  restore()
}
{
  // A readdir failure is swallowed (an aborted call is NOT).
  const directories = Array.from({ length: 3 }, (_, index) => ({ path: `d${index}`, kind: 'directory' }))
  const provider = { config: { maxResults: 3 }, async list () { return directories.slice() } }
  const restore = balanceFileReferences(provider, { async ensure () { return 'C:\\w' } }, { async readdir () { throw new Error('permission denied') } })
  assert.deepEqual(await provider.list({}, '', new AbortController().signal), directories)
  const controller = new AbortController()
  controller.abort(new Error('cancelled'))
  const aborted = balanceFileReferences(provider, { async ensure () { return 'C:\\w' } }, { async readdir () { throw new Error('ignored') } })
  await assert.rejects(provider.list({}, '', controller.signal))
  aborted()
  restore()
}

// ---- 10. the module wires the balance through the host, and restores it -----------------------
{
  const services = {
    fileReferences: { config: { maxResults: 2 }, async list () { return [{ path: 'a', kind: 'directory' }, { path: 'b', kind: 'directory' }] } },
    workingDirectory: { async ensure () { return 'C:\\w' } },
  }
  const fileHost = createHost({ services })
  const balance = installAppReferences(fileHost.ctx, { log: { info () {}, warn () {} } })
  assert.ok(fileHost.effects.length >= 1)
  balance.dispose()
  for (const dispose of fileHost.effects.reverse()) dispose()
}

// ---- 11. THE `@` LISTING IS A PASSIVE READ: it must not light or arm the machine ---------------
//
// MEASURED ON THE REAL 3.0.0 BUILD: typing `@` in the composer listed running applications, and the
// inventory called `cu.call('windows')` — which signs EVERY request `__cycle:true`. The worker reads
// that flag as "an agent cycle is live" and lights the cyan breathing border plus the human monitors.
// Merely browsing candidates therefore started a native cycle that only Ctrl+Alt+Q could end, with
// no driving call behind it. The passive read is the fix, and this case pins it at the seam the
// inventory actually uses: which method it calls, on every path, including the pick and the send
// re-check.
{
  const calls = []
  const passiveRows = [
    { hwnd: 3001, pid: 6100, title: 'draft — Notepad', process: 'notepad', class: 'Notepad', rect: { x: 0, y: 0, width: 800, height: 600 } },
  ]
  const passiveCu = {
    // The seam the fix relies on. Any use of the lighting path is recorded as a failure below.
    callPassive: async (op, args) => { calls.push({ via: 'passive', op }); return { windows: passiveRows } },
    call: async (op) => { calls.push({ via: 'cycle', op }); return { windows: passiveRows } },
  }
  const passiveHost = createHost()
  const passiveProbe = { probe: async pids => new Map(pids.map(pid => [pid, { started: '638000000000000000', path: 'C:\\Windows\\notepad.exe' }])) }
  const guard = installAppReferences(passiveHost.ctx, {
    cu: passiveCu, probe: passiveProbe, alive: () => true,
    log: { info () {}, warn () {} }, config: { enabled: true },
  })
  try {
    const passiveRoute = passiveHost.routes[0]
    // 1. The bare `@` listing — the exact action that lit the machine.
    const listed = await call(passiveRoute, `${REFERENCES_API}/apps`)
    assert.equal(listed.status, 200)
    assert.equal(listed.body.apps.length, 1)
    assert.deepEqual(calls.filter(entry => entry.via === 'cycle'), [],
      'browsing the @ candidates must never use the cycle-signing call')
    assert.deepEqual(calls.map(entry => `${entry.via}:${entry.op}`), ['passive:windows'],
      'the listing reads windows through the passive seam and nothing else')
    // 2. A fresh search (cache bypassed by a query) is still passive.
    calls.length = 0
    const searched = await call(passiveRoute, `${REFERENCES_API}/apps?q=draft`)
    assert.equal(searched.body.apps.length, 1)
    assert.deepEqual(calls.filter(entry => entry.via === 'cycle'), [], 'a search must not light the machine either')
    // 3. Picking a row, and the SEND-time re-check, are also reads: they verify identity, they do
    //    not drive. Lighting happens on the real computer_* call, never here.
    calls.length = 0
    const picked = await call(passiveRoute, `${REFERENCES_API}/apps/resolve`, {
      method: 'POST', body: { ref: listed.body.apps[0].ref, session: 'sess-passive', pick: true },
    })
    assert.equal(picked.body.ok, true, `picking must succeed; body was ${JSON.stringify(picked.body)}`)
    const rechecked = await call(passiveRoute, `${REFERENCES_API}/apps/resolve`, {
      method: 'POST', body: { ref: listed.body.apps[0].ref, session: 'sess-passive' },
    })
    assert.equal(rechecked.body.ok, true)
    assert.deepEqual(calls.filter(entry => entry.via === 'cycle'), [],
      'a pick and its send-time re-check must not start a control cycle')
  } finally { guard.dispose() }
}

// ---- 12. the passive seam is required, not optional: a core that only lights must be told ------
//
// An injected core without `callPassive` (a test double, or a core older than the fix) still reads
// windows through its plain call, but the inventory reports that it fell back rather than pretending
// the read was passive. Production always takes the seam above.
{
  const fallbackCalls = []
  const warnings = []
  const fallbackHost = createHost()
  const fallbackProbe = { probe: async pids => new Map(pids.map(pid => [pid, { started: '638000000000000000', path: 'C:\\Windows\\notepad.exe' }])) }
  const guard = installAppReferences(fallbackHost.ctx, {
    cu: { call: async op => { fallbackCalls.push(op); return { windows: rows } } },
    probe: fallbackProbe, alive: () => true,
    log: { info () {}, warn: message => warnings.push(message) }, config: { enabled: true },
  })
  try {
    const answer = await call(fallbackHost.routes[0], `${REFERENCES_API}/apps`)
    assert.equal(answer.body.apps.length, 2, 'the read still answers')
    assert.deepEqual(fallbackCalls, ['windows'])
    assert.ok(warnings.some(message => /passive window read unavailable/.test(message)),
      `the fallback must be reported, got ${JSON.stringify(warnings)}`)
  } finally { guard.dispose() }
}

console.log('ok test-reference-host — one owner per prefix (references vs browser), both mounted together, host fence, lazy window inventory, pick-only session references, file-candidate balance, and unload')