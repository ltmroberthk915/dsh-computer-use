// lib/browser/bridge.js — the local browser bridge.
//
// Derived from DoYourWeb 0.2.6 `src/bridge.js` (MIT, see NOTICE). Kept: pairing,
// per-tab CDP relays, idle release. Dropped: annotations, app management,
// network capture, WebMCP.
//
// Four rules this file exists to enforce:
//   1. Nothing crosses from a web page. The extension socket requires a
//      `chrome-extension://` Origin (a page cannot forge it); the CDP relay
//      requires the bearer token and no Origin at all. Pairing needs a human.
//   2. Only the referenced tab is reachable — `page(ref)` relays one tab, and
//      BrowserModel refuses `Target.createTarget`/`Target.closeTarget`.
//   3. The user's session stays in the browser: no cookie reads, no free CDP/JS
//      surface, no persistent debugger port, no arbitrary page injection.
//   4. One bad message never costs the browser session.
//
// `ws` and `playwright-core` are the only runtime dependencies and both are
// imported lazily, so the desktop toolset keeps working without them.

import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { BrowserModel } from './model.js'
import { LocalApproval } from './approval.js'
import { Pairings, isExtensionOrigin, newBridgeToken, pinnedExtensionId, validBridgeToken } from './pairing.js'
import { setupCsp, setupPage } from './setup-page.js'
import {
  DEFAULT_PORT, allowedTabUrl, bridgeProtocolRevision, normalizeBrowser,
  parseRef, sameSecret, sessionWebUrl, tabRef, urlRefusal, validProfileId,
} from './protocol.js'

const EXTENSION_DIR = new URL('./extension/', import.meta.url)

/** Generous for a local debugger command. */
const COMMAND_TIMEOUT_MS = 15_000

/**
 * How long a released tab stays attached before the debugger detaches.
 *
 * A browser shows a "DSH is debugging this tab" bar while a tab is attached, so
 * holding the attachment after the work is done costs the user something
 * visible. Release is deferred because a task normally reads, acts and re-reads
 * within seconds.
 */
const DEFAULT_IDLE_TIMEOUT_MS = 120_000

/**
 * The host version the extension is told about.
 *
 * The ONLY consumer is the extension popup's version line and its "update both
 * together" hint, so an unset version is not cosmetic: it made a freshly
 * installed host answer `dsh.pong` with `unknown`, which never equals the
 * extension's own `chrome.runtime.getManifest().version`, so a healthy install
 * reported a mismatch on first open. The extension ships FROM this package, so
 * this package's own manifest is the version it should be compared with.
 *
 * An explicit `version` still wins (tests and hosts that identify themselves);
 * a manifest that cannot be read keeps the old honest 'unknown' rather than
 * inventing a number.
 */
const PACKAGE_VERSION = (() => {
  try {
    const version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
    return typeof version === 'string' && version.length > 0 ? version : 'unknown'
  } catch { return 'unknown' }
})()

/** A promise that resolves after `ms`, unref'd so it never holds the process open. */
function after (ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Wrap a callback-style close so it always settles.
 *
 * The callback may be invoked twice (once by the resource, once by a grace
 * timer) and a second `resolve` is a no-op, so this cannot double-settle. A
 * throw from the close call itself is a settled failure, not a hang.
 */
function settleWith (start) {
  return new Promise(resolve => {
    try { start(resolve) } catch { resolve() }
  })
}

/** The one file that carries the bridge's pairing secret. */
const PAIRING_FILE = 'pairing.json'

/**
 * How long a loser of the pairing-file race keeps re-reading.
 *
 * `writeFile` is not atomic: the winner's file can be observed a moment before its bytes are
 * complete. A bounded re-read tolerates that window; it never rewrites anything.
 */
const PAIRING_READ_ATTEMPTS = 5
const PAIRING_READ_DELAY_MS = 20

/** The parsed settings, or `undefined` when the file is absent or not yet a complete record. */
async function readPairingSettings (settingsPath) {
  let raw
  try {
    raw = await readFile(settingsPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    // A partially written file from another instance looks like this for a few milliseconds.
    return undefined
  }
}

/**
 * Read the pairing token, creating it EXACTLY ONCE.
 *
 * THE RACE THIS EXISTS FOR (measured on the real 3.0.0 browser panel): the panel requests `list`
 * and `setup` together on first open, so the first `mkdir` is followed by several "no file yet"
 * reads and several exclusive creates; the losers threw `EEXIST: file already exists, open …
 * pairing.json` at a user who had done nothing wrong.
 *
 * The file IS the bridge's persisted pairing identity, so the winner's token is the same trust
 * decision this process would have made itself: a loser adopts the completed file instead of
 * failing or overwriting. Nothing is ever rewritten — an existing token, authorised extensions and
 * the user's own data stay untouched. A file that is present but unusable is still an error.
 */
async function readOrCreatePairing (settingsPath) {
  const existing = await readPairingSettings(settingsPath)
  if (existing !== undefined) return existing
  const settings = { token: newBridgeToken() }
  try {
    await writeFile(settingsPath, JSON.stringify(settings), { mode: 0o600, flag: 'wx' })
    return settings
  } catch (error) {
    // Only "someone else got there first" is recoverable; a permission or disk fault is not.
    if (error?.code !== 'EEXIST') throw error
  }
  for (let attempt = 0; attempt < PAIRING_READ_ATTEMPTS; attempt++) {
    const shared = await readPairingSettings(settingsPath)
    if (shared !== undefined) return shared
    await after(PAIRING_READ_DELAY_MS)
  }
  throw new Error(`${PAIRING_FILE} at ${settingsPath} exists but is not a usable pairing record; ` +
    'delete it and restart the plugin to pair the extension again')
}

export class BrowserBridge extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} [options.home] state directory; pairing.json lives here
   * @param {number} [options.port] 0 asks the OS for a free port (tests do this)
   * @param {string} [options.extensionSource] extension folder advertised in setup()
   * @param {number} [options.idleTimeoutMs] release delay for an attached tab
   * @param {boolean} [options.allowFile] list local file HTML pages
   * @param {string} [options.version] host version reported to the extension; defaults to this package's version
   */
  constructor ({
    home,
    port = DEFAULT_PORT,
    extensionSource,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    allowFile = true,
    version = PACKAGE_VERSION,
    protectedPorts = [],
  } = {}) {
    super()
    this.home = home || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'browser-tabs')
    this.port = port
    this.extensionSource = extensionSource || fileURLToPath(EXTENSION_DIR)
    this.extensionPath = this.extensionSource
    this.idleTimeoutMs = idleTimeoutMs
    this.allowFile = allowFile
    // Reported by dsh.pong so the popup can show a version mismatch as a hint.
    this.version = version
    // Every host port that serves DSH's own UI (the web server the host passes in).
    // A loopback page on one of these is the control surface — a model that could
    // drive it could approve its own approvals — so it is refused at list, resolve,
    // page and openTab. The bridge's own port is always included.
    this.protectedPorts = protectedPorts
    this.profiles = new Map()
    this.relays = new Map()
    this.pending = new Map()
    this.detachments = new Map()
    this.pairings = new Pairings()
    this.approval = new LocalApproval()
    this.sequence = 0
    this.started = false
    // Set while a start()/prepare() is in flight: every concurrent caller awaits THIS promise, so
    // the browser panel's simultaneous first `list` and `setup` cannot open the same listener twice.
    this.starting = undefined
    this.preparing = undefined
    this.prepared = false
    // Set while a close is in flight; a second close() shares it (see `close`).
    this.closing = undefined
    // Set by the host after construction: the real Playwright module (injected by
    // tests, lazily imported otherwise) and a per-page decoration/teardown hook.
    this.playwright = undefined
    this.decoratePage = undefined
    this.beforeRelease = undefined
  }

  // ---- lifecycle -------------------------------------------------------------------------

  /**
   * Load the pairing token and (when the manifest pins one) the extension id.
   *
   * The token is generated once and lives in `home/pairing.json` with owner-only
   * permissions. Nothing is copied into the extension folder: the user loads
   * `lib/browser/extension/` as-is and the token travels over the socket.
   *
   * Safe to call concurrently, in this process and across two of them: see
   * `readOrCreatePairing`. Repeating it on an already-prepared bridge is a no-op,
   * so it never re-reads or re-writes the token an extension has already paired with.
   */
  async prepare () {
    if (this.prepared) return this
    this.preparing ??= this.performPrepare().finally(() => { this.preparing = undefined })
    return this.preparing
  }

  async performPrepare () {
    await mkdir(this.home, { recursive: true })
    this.settings = await readOrCreatePairing(path.join(this.home, PAIRING_FILE))
    if (!validBridgeToken(this.settings.token)) {
      throw new Error(`${PAIRING_FILE} has no usable token; delete it and restart the plugin to pair the extension again`)
    }
    this.manifest = JSON.parse(await readFile(path.join(this.extensionSource, 'manifest.json'), 'utf8'))
    // The extension folder SHIPPED with this package pins its public key, so the
    // extension id is knowable in advance and the bridge accepts exactly that
    // origin. There is no "trust whatever asks first" path: a keyless folder is a
    // packaging error, not a user state, because users load the folder this
    // package ships and can never change the id it was built with.
    this.manifestId = pinnedExtensionId(this.manifest)
    if (this.manifestId === undefined) {
      throw new Error(`The bundled browser extension at ${this.extensionSource} does not pin a "key"; ` +
        'the bridge can only trust a known extension identity')
    }
    this.trustedOrigin = `chrome-extension://${this.manifestId}`
    this.prepared = true
    return this
  }

  /**
   * Start listening, EXACTLY ONCE per bridge instance.
   *
   * The browser panel issues `list` and `setup` together on first open, and the host's
   * `ensureStarted()` used to let both call through: two `start()` calls raced `prepare()` (the
   * `EEXIST` above) and then each created a server, so one instance bound the port and the other
   * reported it "already in use" — a user-visible failure for a successful start.
   *
   * Every concurrent caller now awaits ONE in-flight promise and gets the same bridge. A second
   * caller after a successful start gets the already-started bridge instead of a second listener;
   * after a FAILED start the latch is cleared, so the next call really retries and a genuine
   * `EADDRINUSE` is still reported instead of being cached as a false failure.
   */
  async start () {
    if (this.started) return this
    this.starting ??= this.performStart().finally(() => { this.starting = undefined })
    return this.starting
  }

  async performStart () {
    await this.prepare()
    const { WebSocketServer } = await import('ws')
    // Built locally and assigned only once listening: a failed listen (EADDRINUSE, EACCES) must
    // leave NO half-open server, no un-listened WebSocketServer and no dangling `upgrade` handler
    // behind, because the retry path above starts again on this same object.
    const server = http.createServer((request, response) => this.handleHttp(request, response))
    let ws
    try {
      ws = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 })
      server.on('upgrade', (request, socket, head) => this.handleUpgrade(request, socket, head))
      await new Promise((resolve, reject) => {
        // `once` handlers are removed on success: left attached, the first
        // post-startup server error would settle an already-settled promise and
        // silently detach, so the NEXT error would be unhandled and crash the host.
        const failed = error => { server.off('listening', listening); reject(error) }
        const listening = () => { server.off('error', failed); resolve() }
        server.once('error', failed)
        server.once('listening', listening)
        server.listen(this.port, '127.0.0.1')
      })
    } catch (error) {
      // Release this attempt's resources; neither is reachable from elsewhere. A server that never
      // listened must NOT be closed: `close()` on it emits `ERR_SERVER_NOT_RUNNING` as an 'error'
      // event, and with no listener attached that would throw from inside this catch — replacing a
      // clean EADDRINUSE message with an uncaught exception. Nothing was accepted, so the correct
      // release is to drop the reference and let GC take it.
      try { ws?.close(() => {}) } catch { /* no client could have connected */ }
      if (error?.code !== 'EADDRINUSE') throw error
      throw new Error(`Browser bridge port ${this.port} is already in use. Another DSH instance, another ` +
        'application or a bridge leaked by an older plugin version owns it; stop that instance or set a ' +
        'different "port" in the plugin settings.')
    }
    this.server = server
    this.ws = ws
    // A permanent listener keeps a late server error (EMFILE on accept) from
    // becoming an uncaught exception; the bridge stays usable and the failure is
    // reported. `emit('error')` is deliberately avoided: an EventEmitter with no
    // 'error' listener THROWS, which is exactly the crash this guards against.
    this.server.on('error', error => this.report(error, 'server'))
    // Port 0 answers with the port the OS chose, so tests never collide with a
    // real installation and a caller can report the actual port.
    this.port = this.server.address().port
    this.url = `http://127.0.0.1:${this.port}/setup`
    this.started = true
    return this
  }

  /**
   * Stop the bridge and release everything it created.
   *
   * SAFE IN EVERY PARTIAL STATE, which matters because `start()` can fail after
   * creating nothing (a keyless manifest, a port clash) and hosts call `close()`
   * in a `finally` regardless:
   *
   *   * never started, or `prepare()` threw → `ws` and `server` are undefined;
   *   * `start()` created the server but the listen failed → server is not
   *     listening;
   *   * `close()` called twice → the second call must RETURN, not hang;
   *   * `close()` while `start()` is still in flight → the in-flight start is
   *     awaited first, so its listener cannot come up AFTER teardown and leak.
   *
   * Nothing here awaits an optional call blindly. `this.ws?.close(resolve)`
   * with `ws` undefined short-circuits the whole expression, so `resolve` is
   * never invoked and the await never settles — which surfaces as an unsettled
   * top-level await (Node exit 13). Each resource is therefore checked for
   * existence first, and every close also carries a short timer so a peer that
   * never answers cannot hold teardown open.
   */
  async close () {
    // Re-entrancy latch: a second close() (or one racing the first) shares the
    // first one's work instead of starting a second teardown of half-gone state.
    this.closing ??= this.performClose().finally(() => { this.closing = undefined })
    return this.closing
  }

  async performClose () {
    // A start() that has not finished yet is awaited first (its own failure is already that
    // caller's answer). Without this, a teardown that raced startup could return first and leave a
    // listening socket owned by an object nobody closes any more. `started` is cleared AFTER the
    // wait so a start that completed during teardown cannot leave the flag set.
    const starting = this.starting
    if (starting !== undefined) await starting.catch(() => {})
    this.started = false
    this.approval.close()
    this.pairings.clear()
    for (const relay of [...this.relays.values()]) this.dropRelay(relay)
    // Teardown must not inherit the 15 s command timeout: a throttled MV3 worker
    // would otherwise hold plugin unload (and the bridge port) for that long.
    await Promise.race([
      Promise.all(this.detachments.values()),
      after(1500),
    ])
    for (const client of this.ws?.clients ?? []) { try { client.close() } catch { /* already gone */ } }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Bridge stopped'))
    }
    this.pending.clear()

    // Take each resource out of the instance BEFORE awaiting it, so a concurrent
    // observer cannot touch a half-closed server.
    const ws = this.ws
    this.ws = undefined
    if (ws !== undefined) await Promise.race([settleWith(cb => ws.close(cb)), after(1000)])

    const server = this.server
    this.server = undefined
    if (server !== undefined && server.listening) {
      await Promise.race([
        settleWith(cb => {
          server.close(cb)
          // Idle keep-alive connections must not keep plugin unload waiting.
          server.closeAllConnections?.()
        }),
        after(1000),
      ])
    }
  }

  // ---- setup surface ---------------------------------------------------------------------

  /**
   * Report a non-fatal fault.
   *
   * A host listens for `diagnostic` if it wants them; the bridge never uses
   * `emit('error')`, because EventEmitter throws when nothing listens, and these
   * are all cases the bridge deliberately survives.
   */
  report (error, method = 'bridge') {
    try { this.emit('diagnostic', { method, error: error?.message ?? String(error) }) } catch { /* host listener threw */ }
  }

  /** A one-time URL the host hands the user. Only `setup` exists here. */
  approvalUrl (scope = 'setup') {
    if (scope !== 'setup') throw new Error('Invalid approval scope')
    return `http://127.0.0.1:${this.port}/setup#approve=${this.approval.invite('setup')}`
  }

  /**
   * The setup contract a host calls to offer "connect a browser".
   *
   * Returns the approval URL and the extension folder to load unpacked. A host
   * that only wants to render a settings card needs nothing else.
   */
  setup () {
    return { url: this.approvalUrl('setup'), extensionPath: this.extensionPath, port: this.port }
  }

  /** The origin actually allowed to connect, once known. */
  get origin () {
    return this.trustedOrigin
  }

  // ---- HTTP ------------------------------------------------------------------------------

  handleHttp (request, response) {
    const port = this.port
    // A request addressed to another host name is DNS rebinding, not a user.
    const host = String(request.headers.host ?? '').toLowerCase()
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) { response.writeHead(403).end(); return }
    const pathname = new URL(request.url, `http://127.0.0.1:${port}`).pathname

    if (pathname === '/auth/session' && request.method === 'POST') return this.handleApproval(request, response)
    if (pathname === '/setup/pair' && request.method === 'POST') return this.handlePairPost(request, response)
    if (request.method !== 'GET') { response.writeHead(405).end(); return }
    if (pathname !== '/setup') { response.writeHead(404).end(); return }

    const nonce = randomBytes(16).toString('base64')
    const html = setupPage({
      nonce,
      state: {
        port, extensionPath: this.extensionPath, allowFile: this.allowFile,
        connected: this.profiles.size > 0, pending: this.pairings.list(),
      },
    })
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': setupCsp(nonce),
    })
    response.end(html)
  }

  /** Trade a one-time invitation for a session key. */
  handleApproval (request, response) {
    const origin = `http://127.0.0.1:${this.port}`
    if ((request.headers.origin && request.headers.origin !== origin) ||
      (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin') ||
      request.headers['content-type']?.split(';')[0] !== 'application/json') { response.writeHead(403).end(); return }
    let body = ''
    let oversized = false
    request.on('data', chunk => {
      body += chunk
      if (Buffer.byteLength(body) > 1024) { oversized = true; response.writeHead(413).end(); request.destroy() }
    })
    request.on('end', () => {
      if (oversized) return
      let value
      try { value = JSON.parse(body) } catch { response.writeHead(400).end(); return }
      const key = this.approval.exchange(value?.secret, value?.scope)
      if (!key) { response.writeHead(403).end(); return }
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(JSON.stringify({ key }))
    })
  }

  /**
   * Approve or deny one pairing request.
   *
   * Requires a live setup session: spoofing `Sec-Fetch-Site` grants nothing,
   * because the key is only obtainable by a page the HOST opened.
   */
  handlePairPost (request, response) {
    const sameOrigin = !request.headers['sec-fetch-site'] || request.headers['sec-fetch-site'] === 'same-origin'
    if (!sameOrigin) { response.writeHead(403).end(); return }
    let body = ''
    request.on('data', chunk => { body += chunk; if (body.length > 4096) request.destroy() })
    request.on('end', () => {
      const fields = new URLSearchParams(body)
      if (!this.approval.permits(fields.get('key'), 'setup')) { response.writeHead(403).end(); return }
      const id = fields.get('id') ?? ''
      if (fields.get('action') === 'allow') this.approvePairing(id)
      else this.pairings.take(id)?.socket.close(1000, 'Pairing denied')
      response.writeHead(303, { Location: '/setup', 'Cache-Control': 'no-store' }).end()
    })
  }

  // ---- upgrades --------------------------------------------------------------------------

  /**
   * Decide whether an upgrade becomes a socket — and which kind.
   *
   * Synchronous on purpose: an `await` here would let a second pairing request
   * race the caps in `Pairings`.
   */
  handleUpgrade (request, socket, head) {
    const port = this.port
    const host = String(request.headers.host ?? '').toLowerCase()
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return socket.destroy()
    const pathname = new URL(request.url, `http://127.0.0.1:${port}`).pathname
    const protocols = String(request.headers['sec-websocket-protocol'] ?? '')
      .split(',').map(value => value.trim()).filter(Boolean)
    const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined

    if (pathname === '/extension') {
      // A page can never drive this bridge: its Origin is a web origin, and the
      // extension origin is only producible by extension code.
      if (!isExtensionOrigin(origin)) return socket.destroy()
      const offered = protocols[1]
      // The bundled folder pins its key, so the trusted origin is always known;
      // anything else is refused before a pairing row exists.
      if (origin !== this.trustedOrigin) return socket.destroy()
      if (sameSecret(offered, this.settings.token)) {
        this.ws.handleUpgrade(request, socket, head, ws => this.acceptExtension(ws, origin))
      } else if (offered === undefined) {
        // No token = "pair me". A WRONG token is a stale install or a probe and
        // gets no code.
        this.ws.handleUpgrade(request, socket, head, ws => this.acceptPairing(ws, origin))
      } else socket.destroy()
      return
    }

    if (pathname.startsWith('/cdp/')) {
      const relay = this.relays.get(pathname)
      // A browser page always sends an Origin; Playwright's CDP client does not.
      if (!relay || relay.ws || origin !== undefined) return socket.destroy()
      if (!sameSecret(request.headers.authorization, `Bearer ${this.settings.token}`)) return socket.destroy()
      this.ws.handleUpgrade(request, socket, head, ws => this.acceptCDP(relay, ws))
      return
    }

    socket.destroy()
  }

  // ---- pairing ---------------------------------------------------------------------------

  acceptPairing (ws, origin) {
    const pairing = this.pairings.request(ws, origin)
    if (pairing === undefined) { ws.close(1008, 'Too many pairing requests'); return }
    ws.on('error', () => {})
    const expiry = setTimeout(() => {
      this.pairings.drop(ws)
      ws.close(1000, 'Pairing expired')
    }, this.pairings.ttlMs)
    expiry.unref?.()
    ws.on('close', () => { clearTimeout(expiry); this.pairings.drop(ws) })
    ws.send(JSON.stringify({ method: 'dsh.pairing', params: {
      id: pairing.id, code: pairing.code, expiresAt: pairing.expires, port: this.port,
    } }))
  }

  /**
   * Hand the token to the one request the human approved.
   *
   * The origin is already fixed by the manifest key, so approval cannot change
   * which extension is trusted — it only decides whether THIS install gets the
   * token.
   */
  approvePairing (id) {
    const pairing = this.pairings.take(id)
    if (pairing === undefined) return false
    if (pairing.socket.readyState !== 1) return false
    pairing.socket.send(JSON.stringify({ method: 'dsh.paired', params: { token: this.settings.token, port: this.port } }))
    // The extension stores the token and reconnects authenticated, so this
    // request-only socket never becomes a control channel.
    pairing.socket.close(1000, 'Paired')
    return true
  }

  // ---- the extension socket --------------------------------------------------------------

  acceptExtension (ws, origin) {
    let profile
    ws.on('error', () => {})
    ws.on('message', raw => {
      let data
      // A parse failure is a protocol violation from the extension and closes the
      // socket. An internal fault in one handler must NOT: closing here would
      // drop the profile, reject every pending request and tear down every relay,
      // costing the user their whole browser session over one bad message.
      try { data = JSON.parse(raw.toString()) } catch { ws.close(1003, 'Invalid bridge message'); return }
      try {
        if (data.method === 'dsh.inventory') profile = this.acceptInventory(profile, data.params, origin, ws)
        else if (data.id && this.pending.has(data.id)) this.settlePending(ws, data)
        else if (profile && data.method === 'chrome.debugger.onEvent') this.forwardDebuggerEvent(profile, data.params)
        else if (profile && data.method === 'chrome.debugger.onDetach') this.dropRelayForTab(profile, data.params?.[0]?.tabId)
        else if (data.method === 'dsh.ping') {
          ws.send(JSON.stringify({ method: 'dsh.pong', params: {
            version: this.version, protocolRevision: bridgeProtocolRevision,
          } }))
        }
      } catch (error) {
        // Keep the connection: one malformed or failing message must not end the
        // user's browser session. It is still reported.
        this.report(error, 'extension_message')
      }
    })
    ws.on('close', () => {
      if (profile && this.profiles.get(profile.id) === profile) {
        this.profiles.delete(profile.id)
        // A host listener that throws must not break the teardown of the rest of
        // this socket's state, so the emit is guarded like every other host call.
        try { this.emit('inventoryChanged', profile.id) } catch (error) { this.report(error, 'inventoryChanged') }
      }
      for (const [id, pending] of this.pending) {
        if (pending.ws !== ws) continue
        this.pending.delete(id)
        clearTimeout(pending.timer)
        // The caller may itself have gone away with the socket; a rejection
        // nothing observes is still a rejection, so it is marked handled. The
        // live caller already holds this promise and still sees the error.
        try { pending.reject(new Error('Browser extension disconnected')) } catch { /* no waiter */ }
      }
      for (const relay of [...this.relays.values()]) if (relay.profile === profile) this.dropRelay(relay)
    })
  }

  /**
   * Apply one metadata refresh from the extension.
   *
   * The profile identity is pinned for the life of the connection: a message that
   * claims a different saved profile or browser session on an established socket
   * is a protocol violation, not a new tab list. Every tab is re-filtered through
   * the URL policy here, so the bridge — not the extension — is the authority on
   * what is controllable.
   */
  acceptInventory (current, info, origin, ws) {
    const next = readInventory(this, current, info, origin)
    if (current) {
      current.tabs = next.tabs
      current.windows = next.windows
      current.browser = next.browser
      current.extensionVersion = next.extensionVersion
      current.protocolRevision = next.protocolRevision
      current.compatibilityWarning = next.compatibilityWarning
      // A relay whose tab vanished holds a debugger attachment to nothing.
      for (const relay of [...this.relays.values()]) {
        if (relay.profile === current && !current.tabs.has(relay.tabId)) void this.dropRelay(relay)
      }
      this.emit('inventoryChanged', current.id)
      return current
    }
    next.ws = ws
    // One profile per saved browser profile: a reconnect replaces the old
    // connection instead of listing the same browser twice.
    for (const old of [...this.profiles.values()]) {
      if (old.sourceId !== next.sourceId || old.id === next.id) continue
      this.profiles.delete(old.id)
      try { old.ws.close(1000, 'Reconnected') } catch { /* already closed */ }
    }
    this.profiles.set(next.id, next)
    this.emit('inventoryChanged', next.id)
    return next
  }

  settlePending (ws, data) {
    const pending = this.pending.get(data.id)
    if (pending.ws !== ws) throw new Error('Wrong connection for response')
    this.pending.delete(data.id)
    clearTimeout(pending.timer)
    if (data.error) pending.reject(new Error(data.error))
    else pending.resolve(data.result)
  }

  forwardDebuggerEvent (profile, params) {
    const [source, method, payload] = params ?? []
    if (source?.tabId === undefined) return
    try { this.emit('debuggerEvent', profile, source, method, payload) } catch (error) { this.report(error, 'debuggerEvent') }
    for (const relay of this.relays.values()) {
      // A relay without a model is skipped rather than dereferenced: this runs on
      // the extension's event path, where a throw would cost the whole session.
      if (relay.profile === profile && relay.tabId === source.tabId && relay.model?.onDebuggerEvent) {
        try { relay.model.onDebuggerEvent(source, method, payload) } catch (error) { this.report(error, 'debuggerEvent') }
      }
    }
  }

  dropRelayForTab (profile, tabId) {
    for (const relay of [...this.relays.values()]) {
      if (relay.profile === profile && relay.tabId === tabId) this.dropRelay(relay)
    }
  }

  // ---- commands --------------------------------------------------------------------------

  /**
   * Send one command to the extension and wait for its answer.
   *
   * `chrome.debugger.sendCommand` is named in the params array; every other
   * method is the bridge's own (`dsh.openTab`, `dsh.focus`, ...).
   */
  request (profile, method, params) {
    if (profile.ws.readyState !== 1) return Promise.reject(new Error('Browser extension disconnected'))
    const id = ++this.sequence
    const command = method === 'chrome.debugger.sendCommand' ? params[1] : method
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Browser command timed out: ${command} (request ${id})`))
      }, COMMAND_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer, ws: profile.ws, method: command })
      try {
        profile.ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        // A send that throws delivers nothing, so the entry must not stay
        // pending: its timer would later report a TIMEOUT for a command that was
        // never dispatched and the caller would be rejected twice.
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error)
        return
      }
      if (method === 'chrome.debugger.sendCommand') this.emit('commandSent', tabRef(profile.id, params[0].tabId), command)
    })
  }

  /**
   * Every port whose loopback pages are the control surface, never a target.
   *
   * The host passes its own web-server port; the bridge adds its own. Recomputed
   * per call because `port` is only known after the listener binds (port 0).
   */
  get guardedPorts () {
    return [...new Set([...(this.protectedPorts ?? []), this.port].map(Number)
      .filter(value => Number.isSafeInteger(value) && value > 0))]
  }

  /** The URL policy with this bridge's own settings applied. */
  urlAllowed (value, { file = this.allowFile } = {}) {
    return allowedTabUrl(value, { ports: this.guardedPorts, allowFile: file })
  }

  // ---- the host-facing surface -----------------------------------------------------------

  /**
   * Every controllable tab, best match first.
   *
   * The metadata shape is upstream's, so a host that renders
   * `{ref, title, url, windowId, active, browser, favicon, ref}` keeps working.
   */
  list (query = '') {
    const needle = String(query ?? '').toLowerCase().trim()
    return [...this.profiles.values()].flatMap(profile => [...profile.tabs.values()])
      .filter(tab => !needle || `${tab.title} ${tab.url} ${tab.browser}`.toLowerCase().includes(needle))
      .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))
      .slice(0, 50)
  }

  /**
   * Windows the host may offer for "open a new tab here".
   *
   * Only normal (non-incognito) windows with at least one controllable tab are
   * listed, so the host cannot point a new tab at a window the user cannot see.
   */
  accessWindows () {
    return [...this.profiles.values()].flatMap(profile => [...profile.windows].map(windowId => {
      const tabs = [...profile.tabs.values()].filter(tab => tab.windowId === windowId)
      return {
        profile: profile.id,
        windowId,
        browser: profile.browser,
        profileLabel: profile.sourceId.slice(0, 8),
        activeTitle: tabs.find(tab => tab.active)?.title,
        tabCount: tabs.length,
      }
    }))
  }

  /**
   * Open a URL in a window the user enabled, and return its tab.
   *
   * The URL goes through the same policy as every other: ordinary http(s) only,
   * no credentials, never this bridge's own port. The returned tab is re-checked
   * against the window, so a browser that opened something else is an error, not
   * a silently different page.
   */
  async openTab (profile, windowId, url) {
    if (profile !== undefined && this.profiles.get(profile.id) !== profile) {
      throw new Error('The selected browser is no longer connected')
    }
    if (!profile?.windows.has(windowId)) throw new Error('The selected browser window is no longer available')
    // Opening a tab never implies local-file access: an ordinary web URL only.
    const target = sessionWebUrl(url, { ports: this.guardedPorts })
    if (!target) throw new Error('A regular HTTP/HTTPS URL without credentials is required')
    const result = await this.request(profile, 'dsh.openTab', [windowId, target.href])
    const tab = profile.tabs.get(result?.tabId)
    if (!tab || tab.windowId !== windowId || !this.urlAllowed(tab.url) ||
      this.profiles.get(profile.id) !== profile) {
      throw new Error('The new tab is outside the selected window or did not load a supported web page. ' +
        'Check the browser before retrying.')
    }
    return tab
  }

  /** Resolve a reference or say plainly why it cannot be used. */
  resolve (ref) {
    const { profile: id, tabId } = parseRef(ref)
    const profile = this.profiles.get(id)
    if (!profile) {
      throw new Error('Browser extension is offline or its browser session ended. Open the browser ' +
        'connection settings to reconnect, then select the tab with @ again.')
    }
    const tab = profile.tabs.get(tabId)
    if (!tab) throw new Error('Referenced browser tab is closed or unsupported. Select a tab with @ again.')
    // Re-checked here, not only at inventory time: the protected host ports and
    // the file setting can change while a tab stays open.
    if (!this.urlAllowed(tab.url)) throw new Error(urlRefusal(tab.url, { ports: this.guardedPorts }))
    return { profile, tab, tabId }
  }

  /** Whether a reference currently resolves — the host's candidate filter. */
  canResolve (ref) {
    try { this.resolve(ref); return true } catch { return false }
  }

  /**
   * The Playwright `Page` for one referenced tab.
   *
   * Playwright speaks CDP over a WebSocket; this bridge does not own a debugger
   * port, so the relay forwards each command to the extension's debugger session
   * for that single tab. The relay is pooled per reference: a second call for the
   * same tab reuses the live connection.
   */
  async page (ref) {
    await this.detachments.get(ref)
    const { profile, tab, tabId } = this.resolve(ref)
    const existing = [...this.relays.values()].find(relay => relay.profile === profile && relay.tabId === tabId)
    if (existing) {
      clearTimeout(existing.idleTimer)
      existing.idleTimer = undefined
      return existing.ready
    }
    // The URL can have navigated since inventory (a tab the user moved onto the
    // harness is no longer a target), so it is re-read and re-admitted right
    // before a debugger session is opened on it.
    const current = await this.request(profile, 'dsh.tabState', [tabId]).catch(() => undefined)
    if (current?.url && !this.urlAllowed(current.url)) {
      throw new Error(urlRefusal(current.url, { ports: this.guardedPorts }))
    }
    const pathname = `/cdp/${randomUUID()}`
    const model = new BrowserModel((method, params) => this.request(profile, method, params))
    model.onTabCreated(tab)
    const relay = { pathname, ref, profile, tabId, model }
    this.relays.set(pathname, relay)
    relay.ready = (async () => {
      // Dynamic ESM import yields the module namespace (`chromium` on it); a host
      // or test may instead inject the CommonJS module or `{ default: … }`. All
      // three shapes are accepted so an injected fixture cannot fail on the
      // destructuring rather than on the connection itself.
      const loaded = this.playwright ?? await import('playwright-core')
      const chromium = loaded?.chromium ?? loaded?.default?.chromium
      if (chromium === undefined || typeof chromium.connectOverCDP !== 'function') {
        throw new Error('playwright-core did not expose chromium.connectOverCDP; the browser relay cannot attach')
      }
      const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${this.port}${pathname}`, {
        // The paired extension and this host share the local filesystem. Without
        // isLocal, Playwright converts upload paths into base64 payloads.
        isLocal: true,
        headers: { Authorization: `Bearer ${this.settings.token}` },
        timeout: 15_000,
      })
      relay.browser = browser
      browser.on('disconnected', () => this.dropRelay(relay))
      const page = browser.contexts()[0]?.pages()[0]
      if (!page) throw new Error('Browser did not expose the referenced tab')
      page.setDefaultTimeout(8000)
      page.setDefaultNavigationTimeout(12_000)
      // Decoration is an optional host feature and never a precondition for
      // reading a tab; a failure is reported, not propagated.
      if (this.decoratePage) {
        try { await this.decoratePage(ref, page) } catch (error) { this.report(error, 'decoratePage') }
      }
      return page
    })().catch(error => { this.dropRelay(relay); throw error })
    // `relay.ready` is retained for the pool's lifetime and may be awaited by a
    // later `page()` call, or by none at all if the host gave up. Marking it as
    // handled here keeps a failure from becoming an unhandled rejection when the
    // only waiter has gone — the ORIGINAL promise is still returned, so callers
    // that do await it still observe the error.
    relay.ready.catch(() => {})
    return relay.ready
  }

  /**
   * Keep the tab attached for `idleTimeoutMs` after the last use.
   *
   * The host calls this when a task finishes. The tab itself is never closed;
   * only the debugger attachment (and the browser's "being debugged" bar) goes.
   */
  release (ref) {
    const relay = [...this.relays.values()].find(entry => entry.ref === ref)
    if (!relay) return
    clearTimeout(relay.idleTimer)
    relay.idleTimer = setTimeout(() => void this.dropRelay(relay), this.idleTimeoutMs)
    relay.idleTimer.unref?.()
  }

  /** Drop one relay: close Playwright, forward the detach, forget the cache. */
  dropRelay (relay) {
    if (!this.relays.delete(relay.pathname)) return this.detachments.get(relay.ref)
    clearTimeout(relay.idleTimer)
    try { this.emit('release', relay.ref) } catch (error) { this.report(error, 'release') }
    const cleanup = (async () => {
      try { await this.beforeRelease?.(relay.ref) } catch { /* detach must finish even if the page is gone */ }
      try { relay.ws?.close() } catch { /* already closed */ }
      const closing = relay.browser?.close().catch(() => {})
      // The profile can be gone by now (its socket closed and the entry removed),
      // which is exactly when a relay is being torn down; asking for a detach on
      // a dead connection would only add a rejection nobody will read.
      const detached = relay.profile?.ws?.readyState === 1
        ? this.request(relay.profile, 'chrome.debugger.detach', [{ tabId: relay.tabId }]).catch(() => {})
        : undefined
      await Promise.all([closing, detached])
    })().finally(() => {
      if (this.detachments.get(relay.ref) === cleanup) this.detachments.delete(relay.ref)
    })
    this.detachments.set(relay.ref, cleanup)
    // Stored for `page()` to await before reconnecting, but nothing guarantees a
    // waiter: a release triggered by a closed socket usually has none.
    cleanup.catch(() => {})
    return cleanup
  }

  /** Activate the referenced tab and raise its window. */
  async focus (ref) {
    const { profile, tabId } = this.resolve(ref)
    await this.request(profile, 'dsh.focus', [tabId])
  }

  // ---- the per-tab CDP relay -------------------------------------------------------------

  /**
   * Accept the one Playwright CDP socket for a relay.
   *
   * NEVER THROWS. This runs inside `ws`'s `completeUpgrade` callback, which is
   * called from a `'upgrade'` event handler: an exception there is an uncaught
   * synchronous throw that kills the whole plugin host — not a promise rejection
   * something could catch. A relay without a model is a programming error, but it
   * must cost that one socket, not the process.
   */
  acceptCDP (relay, ws) {
    const model = relay.model
    if (!model || typeof model.connectOverCDP !== 'function') {
      this.report(new Error('CDP relay accepted without a tab model'), 'acceptCDP')
      try { ws.close(1011, 'Relay is not ready') } catch { /* already gone */ }
      this.dropRelay(relay)
      return
    }
    relay.ws = ws
    ws.on('error', () => {})
    const send = message => { if (ws.readyState === 1) ws.send(JSON.stringify(message)) }
    model.connectOverCDP(send)
    ws.on('message', async raw => {
      let message
      try { message = JSON.parse(raw.toString()) } catch { this.dropRelay(relay); return }
      // A CDP command without a numeric id can never be answered; dropping the
      // relay surfaces one protocol violation instead of hanging the caller.
      if (!Number.isSafeInteger(message?.id)) { this.dropRelay(relay); return }
      try {
        const result = await model.command(message.method, message.params, message.sessionId)
        send({ id: message.id, sessionId: message.sessionId, result })
      } catch (error) {
        send({ id: message.id, sessionId: message.sessionId, error: { message: error.message } })
      }
    })
    ws.on('close', () => { this.dropRelay(relay) })
  }
}

/**
 * Read one metadata refresh from the extension.
 *
 * Kept as a free function because it is the single place where extension data
 * becomes bridge state, and it is worth being able to read in one screen: every
 * field is validated, every tab is filtered through the URL policy, and the
 * profile's identity is pinned for the life of the connection.
 */
export function readInventory (bridge, current, info, origin) {
  if (!validProfileId(info?.profile) || !Array.isArray(info.tabs) ||
    (info.browserSession !== undefined && !validProfileId(info.browserSession))) {
    throw new Error('Invalid inventory')
  }
  if (current && (info.profile !== current.sourceId || info.browserSession !== current.sessionId)) {
    throw new Error('Profile identity changed')
  }
  const protocolRevision = Number.isSafeInteger(info.protocolRevision) ? info.protocolRevision : undefined
  const extensionVersion = /^[\d.]{1,24}$/.test(info.extensionVersion ?? '') ? info.extensionVersion : undefined
  const profile = current ?? {
    // A persisted profile does not identify a browser lifetime: Chrome reuses tab
    // ids after a restart, so the connection id comes from the browser session
    // when the extension reports one.
    id: info.browserSession ?? randomUUID(),
    sourceId: info.profile,
    sessionId: info.browserSession,
    ws: undefined,
    origin,
    tabs: new Map(),
    windows: new Set(),
  }
  profile.browser = normalizeBrowser(info.browser)
  profile.extensionVersion = extensionVersion
  profile.protocolRevision = protocolRevision
  // A mismatch is a HINT, never a refusal: a stale extension must keep working
  // over the same messages, and refusing here would strand the user mid-upgrade.
  profile.compatibilityWarning = protocolRevision !== bridgeProtocolRevision
    ? 'The extension speaks a different protocol revision; update the host and the extension together.'
    : extensionVersion !== undefined && extensionVersion !== bridge.version
      ? 'Host and extension versions differ; update both together.'
      : ''
  profile.windows = new Set(Array.isArray(info.windows)
    ? info.windows.filter(window => Number.isSafeInteger(window?.id) && window.id >= 0).map(window => window.id)
    : [])
  profile.tabs = new Map(info.tabs
    .filter(tab => Number.isSafeInteger(tab.id) && tab.id >= 0 && !tab.incognito &&
      Number.isSafeInteger(tab.windowId) && profile.windows.has(tab.windowId) &&
      bridge.urlAllowed(tab.url))
    .map(tab => [tab.id, {
      id: tab.id,
      title: typeof tab.title === 'string' ? tab.title.slice(0, 500) : '',
      url: tab.url,
      windowId: tab.windowId,
      active: tab.active === true,
      lastAccessed: Number.isFinite(tab.lastAccessed) ? tab.lastAccessed : 0,
      status: typeof tab.status === 'string' ? tab.status : undefined,
      discarded: tab.discarded === true,
      frozen: tab.frozen === true,
      favicon: typeof tab.favicon === 'string' && tab.favicon.length <= 12_000 &&
        /^data:image\/png;base64,[a-zA-Z0-9+/=]+$/.test(tab.favicon) ? tab.favicon : undefined,
      browser: profile.browser,
      profile: profile.id,
      ref: tabRef(profile.id, tab.id),
    }]))
  return profile
}
