// references.js — the HOST half of the `@` reference work (issue #1, item 26).
//
// WHAT THIS MODULE OWNS, AND WHAT IT DELIBERATELY DOES NOT
//
//   * RUNNING-APPLICATION REFERENCES. The composer's @ menu can offer a running application's
//     window. The browser cannot enumerate windows, so this module mounts one authenticated
//     same-origin prefix and answers from the SAME ComputerUse instance the computer_* tools use:
//     the worker's own filtered window inventory (it already hides its own indicator overlay,
//     invisible windows and its own process). No second desktop driver exists here, and nothing in
//     this file focuses, activates or clicks a window.
//
//     THE READ IS PASSIVE (`cu.callPassive('windows')`, see lib/references-apps.js). `cu.call`
//     signs every request as a cycle op, which made merely typing `@` light the native breathing
//     border and arm the human monitors — a control cycle off a read, before the human had picked
//     anything. Browsing, searching, picking and the send-time re-check are all reads and light
//     nothing; the real computer_* call the human then makes is what opens the cycle.
//
//   * THE FILE-CANDIDATE BALANCE. A workspace with more directories than the provider's result cap
//     answered a bare `@` with nothing but folders; lib/references-files.js fixes that on the
//     shipped `ctx.fileReferences` provider. No parallel search implementation is introduced.
//
//   IT DOES NOT OWN THE BROWSER ROUTES. `/api/computer-use/browser/*` (list, access, setup, focus)
//   belongs to lib/browser/host.js, which owns the bridge, the per-conversation window access and
//   the tab citations. Registering the same prefix here would shadow that surface with a second,
//   weaker implementation — so this module never mounts it and the client talks to exactly one
//   owner per capability.
//
// ROUTES (same-origin, host-authenticated by `connection.requestRejection`):
//
//   GET  /api/computer-use/references/apps?q=<text>      -> {apps[], total?, unavailable?}
//   POST /api/computer-use/references/apps/resolve       -> {ok, app, context} or {ok:false, code}
//
// Nothing here is model-visible: the routes feed the composer menu and the sidebar, and a pick
// only ever inserts a draft chip.
import { appContextText, createAppInventory } from './references-apps.js'
import { balanceFileReferences } from './references-files.js'

/** The one prefix this module owns. */
export const REFERENCES_API = '/api/computer-use/references'

const MAX_QUERY = 200
const MAX_BODY = 64 * 1024
const CANDIDATE_LIMIT = 40

const send = (res, code, body) => {
  try {
    res.statusCode = code
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(body))
  } catch { /* the socket may already be gone */ }
}

const text = (value, limit = MAX_QUERY) => (typeof value === 'string' ? value.slice(0, limit) : '')

const readable = error => text(error && (error.message || String(error)), 300)

function readBody (req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) { reject(new Error('request body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) { resolve({}); return }
      try { resolve(JSON.parse(raw)) } catch (error) { reject(new Error('request body must be JSON')) }
    })
    req.on('error', reject)
  })
}

/**
 * Mount the reference routes and the file-candidate balance.
 *
 * @param {object} ctx the host plugin context (the same one `apply()` received)
 * @param {{cu?: object, log?: object, config?: object, probe?: object, windows?: Function, alive?: Function}} deps
 *   `cu` is the live ComputerUse instance, `log` the plugin logger, `config` the validated plugin
 *   configuration (only `enabled` is read). `probe`/`windows`/`alive` exist ONLY so a regression test
 *   can drive the route with literals; production omits them and gets the real worker and PowerShell.
 * @returns {{installed: boolean, routes: string[], inventory: object|null, dispose: () => void}}
 */
export function installAppReferences (ctx, { cu, log, config, probe, windows, alive } = {}) {
  const info = message => { try { log?.info?.(message) } catch { /* logging never breaks a route */ } }
  const warn = message => { try { log?.warn?.(message) } catch { /* idem */ } }

  let restoreFiles = () => {}
  let restoreRoutes = () => {}
  const result = { installed: false, routes: [REFERENCES_API], inventory: null, dispose: () => {} }

  if (config && config.enabled === false) {
    info('[computer-use] references: disabled by configuration')
    return result
  }

  // ---- the shipped file-reference provider ---------------------------------------------------
  try {
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['fileReferences', 'workingDirectory'], sctx => {
        restoreFiles = balanceFileReferences(sctx.fileReferences, sctx.workingDirectory)
        if (typeof sctx.effect === 'function') sctx.effect(() => restoreFiles)
      })
    }
  } catch (error) {
    warn(`[computer-use] references: file-candidate balance not installed: ${readable(error)}`)
  }

  // ---- running applications -------------------------------------------------------------------
  // One inventory per plugin instance: its runtime id is what every `dsh-app://` reference carries,
  // so a reference minted before a reconnect still resolves to the same process generation.
  // `probe` and `windows` are injection points: production passes neither, so the real PowerShell
  // start-time probe and `cu.call('windows')` are used, while a regression test supplies literals and
  // starts NO subprocess.
  if (typeof cu?.call === 'function') {
    try {
      result.inventory = createAppInventory({
        cu, log: warn,
        ...(probe ? { probe } : {}),
        ...(windows ? { windows } : {}),
        ...(alive ? { alive } : {}),
      })
      info(`[computer-use] references: running-application inventory ${result.inventory.runtime}`)
    } catch (error) {
      warn(`[computer-use] references: application inventory unavailable: ${readable(error)}`)
    }
  } else {
    // No native desktop component: the route still answers, with an explicit reason, so the sidebar
    // shows "applications are unavailable" instead of a broken list.
    warn('[computer-use] references: no ComputerUse instance supplied; application references will report unavailable')
  }

  async function handle (req, res) {
    // The host's own fence, the same one the settings page and the browser routes use: a plain web
    // page on the loopback address has no authenticated peer and is refused here.
    let connection = null
    try { connection = typeof ctx?.get === 'function' ? ctx.get('connection') : null } catch { connection = null }
    if (!connection || typeof connection.requestRejection !== 'function') {
      send(res, 403, { error: 'the host connection service is unavailable; reference routes need it' })
      return
    }
    let rejection = null
    try { rejection = connection.requestRejection(req) } catch { rejection = null }
    if (rejection) { send(res, 403, { error: 'rejected by host', detail: String(rejection) }); return }

    let url
    try { url = new URL(req.url, 'http://127.0.0.1') } catch { send(res, 400, { error: 'bad request url' }); return }
    const path = url.pathname.replace(/^\/api\/computer-use\/references\/?/, '').replace(/\/+$/, '')
    const session = text(url.searchParams.get('session'), 200) || null
    try {
      if (path === 'apps' && req.method === 'GET') {
        if (!result.inventory) { send(res, 200, { apps: [], unavailable: 'running-application inventory is unavailable' }); return }
        try {
          const listed = await result.inventory.list(text(url.searchParams.get('q')))
          send(res, 200, { ...listed, apps: listed.apps.slice(0, CANDIDATE_LIMIT) })
        } catch (error) {
          send(res, 200, { apps: [], unavailable: readable(error) })
        }
        return
      }
      if (path === 'apps/resolve' && req.method === 'POST') {
        const body = await readBody(req)
        const ref = text(body.ref, 512)
        if (!ref) { send(res, 400, { error: 'ref is required' }); return }
        // The conversation is REQUIRED: a reference belongs to one session, and a resolve that
        // cannot name it cannot establish, or re-check, that this human picked that window.
        const pickSession = text(body.session, 200) || session
        if (!pickSession) { send(res, 400, { error: 'session is required' }); return }
        if (!result.inventory) {
          send(res, 200, { ok: false, code: 'APP_INVENTORY_UNAVAILABLE', message: 'running-application inventory is unavailable' })
          return
        }
        try {
          const resolved = await result.inventory.resolve(ref)
          // `pick: true` is sent only by the client's PICK path — after a human chose the row. A
          // plain resolve (a chip preview, or the SEND-time re-check) still verifies identity, but it
          // cannot by itself create a session reference, so a pasted or previewed mention never
          // authorizes a window.
          if (body.pick === true) result.inventory.recordPick(pickSession, ref)
          const picked = result.inventory.pickedBy(pickSession, ref)
          // A SEND of a chip this conversation never picked is refused: an unverified mention must
          // not smuggle a window handle into the model's context.
          if (body.pick !== true && !picked) {
            send(res, 200, {
              ok: false,
              code: 'APP_REFERENCE_NOT_PICKED',
              message: '这个应用引用不是在本会话里选择的；请重新用 @ 选择正在运行的应用',
            })
            return
          }
          send(res, 200, { ok: true, app: resolved, context: appContextText(resolved), picked })
        } catch (error) {
          // A refusal is DATA with a code the client turns into a blocked send; it is never a 200
          // that carries a usable handle, and never an `ok:true` with partial fields.
          send(res, 200, { ok: false, code: error?.code || 'APP_RESOLVE_FAILED', message: readable(error) })
        }
        return
      }
      send(res, 404, { error: 'unknown reference route', path })
    } catch (error) {
      send(res, 400, { error: readable(error) })
    }
  }

  try {
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['webServer'], sctx => {
        try {
          const dispose = sctx.webServer.register({ kind: 'prefix', path: REFERENCES_API, handler: (req, res) => { void handle(req, res) } })
          restoreRoutes = () => { try { dispose?.() } catch { /* already gone */ } }
          if (typeof sctx.effect === 'function') sctx.effect(() => restoreRoutes)
        } catch (error) {
          warn(`[computer-use] references routes not mounted: ${readable(error)}`)
        }
      })
    } else {
      warn('[computer-use] references routes not mounted: no ctx.inject on the host context')
    }
  } catch (error) {
    warn(`[computer-use] references routes not mounted: ${readable(error)}`)
  }

  result.installed = true
  result.dispose = () => {
    try { restoreRoutes() } catch { /* already disposed */ }
    restoreRoutes = () => {}
    restoreFiles()
    restoreFiles = () => {}
  }
  return result
}
