// build/test-browser-bridge.mjs — the bridge's isolated acceptance test.
//
// WHAT THIS PROVES WITHOUT A BROWSER: pairing, the Origin/fetch-metadata
// defences, the URL policy (bridge AND extension copies, driven through the same
// hostile table), inventory filtering, request/response correlation and fault
// containment, protected host ports, tab reference resolution, idle release, and
// the setup routes.
//
// Requires the plugin's own `npm install` (ws, playwright-core). No browser and
// no extension are needed:
//
//   npm install && node build/test-browser-bridge.mjs

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { WebSocket } from 'ws'

const root = path.resolve(process.argv[2] || path.join(import.meta.dirname, '..'))

const { BrowserBridge } = await import(pathToFileURL(path.join(root, 'lib/browser/bridge.js')))
const { BrowserModel } = await import(pathToFileURL(path.join(root, 'lib/browser/model.js')))
const protocol = await import(pathToFileURL(path.join(root, 'lib/browser/protocol.js')))
const { extensionId } = await import(pathToFileURL(path.join(root, 'lib/browser/pairing.js')))

// ---- helpers ----------------------------------------------------------------------------

const cases = []
const test = (name, fn) => cases.push({ name, fn })

const extensionDir = path.join(root, 'lib/browser/extension')
const manifest = JSON.parse(await readFile(path.join(extensionDir, 'manifest.json'), 'utf8'))

/**
 * The origin the packaged extension actually has.
 *
 * The manifest pins a public `key`, which fixes the extension id for every
 * install path on Chrome and Edge, so this is the ONE origin the bridge will
 * trust. `EXTENSION_ORIGIN` is derived from the shipped manifest rather than
 * hard-coded, so a regenerated key cannot leave the suite asserting against a
 * stale id.
 */
const PINNED_ORIGIN = typeof manifest.key === 'string' && manifest.key
  ? `chrome-extension://${extensionId(manifest.key)}`
  : undefined
const EXTENSION_ORIGIN = PINNED_ORIGIN ?? 'chrome-extension://' + 'a'.repeat(32)
const OTHER_ORIGIN = 'chrome-extension://' + 'b'.repeat(32)

/**
 * One literal HTTP/1.1 request over a raw TCP socket.
 *
 * `fetch()` cannot be used for the Host test: the Fetch spec forbids a
 * caller-supplied `Host`, so an implementation silently substitutes the URL's
 * host and the request succeeds — a test built on it asserts nothing. Writing
 * the bytes ourselves is the only way to prove which header reached the server.
 */
function rawRequest ({ port, path: target = '/setup', method = 'GET', host, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const lines = [`${method} ${target} HTTP/1.1`]
      if (host !== undefined) lines.push(`Host: ${host}`)
      for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`)
      lines.push('Connection: close')
      if (body !== undefined) lines.push(`Content-Length: ${Buffer.byteLength(body)}`)
      socket.write(lines.join('\r\n') + '\r\n\r\n')
      if (body !== undefined) socket.write(body)
    })
    let raw = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => { raw += chunk })
    socket.on('error', reject)
    socket.on('end', () => {
      const split = raw.indexOf('\r\n\r\n')
      const head = split < 0 ? raw : raw.slice(0, split)
      const statusLine = head.split('\r\n')[0] ?? ''
      const status = Number(statusLine.split(' ')[1])
      const rest = split < 0 ? '' : raw.slice(split + 4)
      // A chunked reply is enough to tell "refused" from "served" for this test;
      // the body itself is only checked for emptiness.
      const chunked = /transfer-encoding:\s*chunked/i.test(head)
      resolve({ status, body: chunked ? dechunk(rest) : rest })
    })
  })
}

/** Minimal chunked-body decoder for the setup page's own responses. */
function dechunk (text) {
  let out = ''
  let index = 0
  while (index < text.length) {
    const end = text.indexOf('\r\n', index)
    if (end < 0) break
    const size = parseInt(text.slice(index, end), 16)
    if (!Number.isFinite(size) || size <= 0) break
    out += text.slice(end + 2, end + 2 + size)
    index = end + 4 + size
  }
  return out
}

/** How long any single awaited protocol step may take before the test fails. */
const STEP_TIMEOUT_MS = 5000

/**
 * Reject unless `promise` settles within `ms`.
 *
 * Every await in these tests goes through this. A browser socket that never
 * answers must fail in seconds with a named step, not hang the suite — that is
 * exactly the failure a listener installed too late produces.
 */
function within (promise, what, ms = STEP_TIMEOUT_MS) {
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms)
  })
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}

/**
 * Collect every `message` a socket receives, from the moment it is created.
 *
 * THIS IS THE WHOLE POINT: `ws` emits `message` as the frame arrives, and the
 * bridge answers a pairing approval *during* the approving HTTP request — sending
 * `dsh.paired` and then closing. A listener attached after that `await` misses
 * both events and waits forever. So the queue is installed synchronously here,
 * before the socket can open, and callers read from it afterwards.
 */
function watch (socket) {
  const messages = []
  const waiters = []
  let closed = false
  let closeInfo
  const flush = () => {
    while (waiters.length && (messages.length || closed)) {
      const waiter = waiters.shift()
      if (messages.length) waiter.resolve(messages.shift())
      else waiter.reject(new Error(`socket closed (${closeInfo?.[0]}) before the expected message`))
    }
  }
  socket.on('message', raw => {
    try { messages.push(JSON.parse(raw.toString())) } catch { messages.push({ raw: raw.toString() }) }
    flush()
  })
  socket.on('close', (code, reason) => {
    closed = true
    closeInfo = [code, reason?.toString?.() ?? '']
    flush()
  })
  socket.on('error', () => { /* surfaced by `within` timing out or by closed */ })
  return {
    socket,
    /** The next message, in arrival order. */
    next (what) {
      if (messages.length) return Promise.resolve(messages.shift())
      if (closed) return Promise.reject(new Error(`socket closed (${closeInfo?.[0]}) before ${what}`))
      return within(new Promise((resolve, reject) => waiters.push({ resolve, reject })), what)
    },
    /** Resolves with `[code, reason]` once the socket closes. */
    close (what = 'the socket to close') {
      if (closed) return Promise.resolve(closeInfo)
      return within(new Promise(resolve => socket.once('close', (code, reason) =>
        resolve([code, reason?.toString?.() ?? '']))), what)
    },
    get closed () { return closed },
  }
}

/** Open a socket and return it with its message queue already installed. */
function connect (url, protocols, options, what = 'the socket to open') {
  const socket = new WebSocket(url, protocols, options)
  const watcher = watch(socket)
  const opened = new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
    socket.once('close', code => reject(new Error(`closed (${code}) before opening`)))
  })
  // A caller that expects a refusal rejects `opened` on purpose, so the raw
  // promise is marked handled here; the `within` wrapper stays unhandled until a
  // caller awaits it, which is what a test failure should surface as.
  opened.catch(() => {})
  watcher.opened = within(opened, what)
  watcher.opened.catch(() => {})
  return watcher
}

/** A bridge on an OS-chosen port in a throwaway home. */
async function bridgeWith (options = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cu-bridge-'))
  const bridge = new BrowserBridge({ home, port: 0, ...options })
  await bridge.start()
  return { bridge, home, async close () { await bridge.close(); await rm(home, { recursive: true, force: true }) } }
}

/**
 * Pair for real and return the token the extension received.
 *
 * ORDERING IS THE TEST: the socket's message queue is installed by `connect()`
 * before the approving POST is sent, because the bridge hands over the token and
 * closes the socket *while that POST is in flight*. The previous version awaited
 * the POST first and then attached `once(socket,'message')`, which can never fire.
 */
async function pair (bridge, origin = EXTENSION_ORIGIN) {
  const peer = connect(`ws://127.0.0.1:${bridge.port}/extension`, ['dsh-browser-cu'], { origin },
    'the extension socket to open')
  try {
    await peer.opened
    const challenge = await peer.next('the pairing challenge')
    assert.equal(challenge.method, 'dsh.pairing', 'an unpaired socket must be asked for a code')
    const invitation = bridge.approval.exchange(bridge.approval.invite('setup'), 'setup')
    const response = await within(fetch(`http://127.0.0.1:${bridge.port}/setup/pair`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ key: invitation, id: challenge.params.id, action: 'allow' }),
    }), 'the approval POST')
    assert.equal(response.status, 303, 'approving must redirect back to the setup page')
    const granted = await peer.next('the handed-over token')
    assert.equal(granted.method, 'dsh.paired', 'approval must hand the token to that one socket')
    assert.equal(typeof granted.params.token, 'string')
    // The request-only socket is closed right after the handover.
    await peer.close('the paired socket to close')
    return { token: granted.params.token, code: challenge.params.code, port: granted.params.port, challenge, peer }
  } finally {
    try { peer.socket.terminate() } catch { /* already closed */ }
  }
}

/** An authenticated inventory socket, as the real extension would open it. */
async function inventorySocket (bridge, { token = bridge.settings.token, origin = EXTENSION_ORIGIN, profile = 'saved-profile', session = 'browser-lifetime', tabs, extensionVersion } = {}) {
  const peer = connect(`ws://127.0.0.1:${bridge.port}/extension`, ['dsh-browser-cu', token], { origin },
    'the authenticated extension socket to open')
  await peer.opened
  publish(peer.socket, { profile, session, tabs, extensionVersion })
  await settle()
  return peer
}

function publish (socket, { profile = 'saved-profile', session = 'browser-lifetime', tabs, windows = [{ id: 1 }], extensionVersion = manifest.version, protocolRevision = protocol.bridgeProtocolRevision } = {}) {
  socket.send(JSON.stringify({ method: 'dsh.inventory', params: {
    profile, browserSession: session, browser: 'Edge', protocolRevision,
    extensionVersion, windows,
    tabs: tabs ?? [
      { id: 7, title: 'Example', url: 'https://example.com/', windowId: 1, active: true, lastAccessed: 2 },
      { id: 8, title: 'Internal', url: 'chrome://settings', windowId: 1, lastAccessed: 1 },
      { id: 9, title: 'Local', url: 'file:///D:/page.html', windowId: 1, lastAccessed: 1 },
      { id: 10, title: 'Secret', url: 'https://user:pw@example.com/', windowId: 1, lastAccessed: 1 },
      { id: 11, title: 'Store', url: 'https://chromewebstore.google.com/detail/x', windowId: 1, lastAccessed: 1 },
      { id: 12, title: 'Own page', url: null, windowId: 1, lastAccessed: 1 },
    ],
  } }))
}

/** Let the bridge's asynchronous handlers run. */
const settle = (ms = 60) => new Promise(resolve => setTimeout(resolve, ms))

// ---- URL policy -------------------------------------------------------------------------

test('URL policy: local file pages are opt-in .html documents only', () => {
  const port = 43188
  const opts = { port, allowFile: true }
  // Allowed: a local HTML document, explicitly opted in.
  for (const url of ['file:///D:/work/page.html', 'file:///C:/a/b.HTM', 'file:///D:/x.xhtml', 'file:///D:/my%20page.html']) {
    assert.ok(protocol.sessionWebUrl(url, { ...opts, file: true }), `${url} must be usable when the user opts in`)
  }
  // Refused even with file access: not documents, or not on this machine.
  for (const url of [
    'file:///D:/setup.exe',
    'file:///D:/script.ps1',
    'file:///D:/notes.txt',
    'file:///D:/folder/',
    'file:///D:/',
    'file:///D:/folder',
    'file://server/share/page.html',
    'file://server/share/secret.txt',
    'file:///',
    'file:///D:',
  ]) {
    assert.equal(protocol.sessionWebUrl(url, { ...opts, file: true }), null, `${url} must never be a browser target`)
  }
  // Refused when the plugin setting is off, even for a real HTML document.
  assert.equal(protocol.sessionWebUrl('file:///D:/page.html', { port, allowFile: false, file: true }), null,
    'allowFile=false must veto a file page even when the caller opted in')
  // The listing path derives `file` from allowFile alone.
  assert.equal(protocol.allowedTabUrl('file:///D:/page.html', opts), true)
  assert.equal(protocol.allowedTabUrl('file:///D:/page.html', { port, allowFile: false }), false)
  assert.equal(protocol.allowedTabUrl('file://server/share/page.html', opts), false)
  assert.equal(protocol.allowedTabUrl('file:///D:/setup.exe', opts), false)
})

test('URL policy: protected host ports are guarded, other localhost ports are not', () => {
  const hostPort = 63123
  const bridgePort = 43188
  const opts = { ports: [bridgePort, hostPort] }
  // The harness's own UI and the pairing page are the control surface.
  assert.equal(protocol.sessionWebUrl(`http://127.0.0.1:${hostPort}/`, opts), null)
  assert.equal(protocol.sessionWebUrl(`http://localhost:${hostPort}/session/1`, opts), null)
  assert.equal(protocol.sessionWebUrl(`http://[::1]:${hostPort}/`, opts), null)
  assert.equal(protocol.sessionWebUrl(`http://127.0.0.1:${bridgePort}/setup`, opts), null)
  // An unrelated localhost development page on another port is ordinary work.
  assert.ok(protocol.sessionWebUrl('http://127.0.0.1:8080/app', opts), 'a dev server on another port must stay usable')
  assert.ok(protocol.sessionWebUrl('http://localhost:3000/', opts))
  // A host port is only guarded on loopback: the same number on a real host is fine.
  assert.ok(protocol.sessionWebUrl(`https://example.com:${hostPort}/`, opts))
  // A caller that passes only a port still guards it (the common single-bridge call).
  assert.equal(protocol.sessionWebUrl(`http://127.0.0.1:${bridgePort}/setup`, bridgePort), null)
  assert.ok(protocol.sessionWebUrl('http://127.0.0.1:8080/app', bridgePort))
})

test('URL policy: refusals explain themselves in words a model can act on', () => {
  assert.match(protocol.urlRefusal('file:///D:/setup.exe', { file: true }), /only a local \.html/i)
  assert.match(protocol.urlRefusal('file:///D:/page.html', { file: false }), /disabled/i)
  assert.match(protocol.urlRefusal('http://127.0.0.1:63123/', { ports: [63123] }), /control surface/i)
  assert.match(protocol.urlRefusal('chrome://settings'), /HTTP\/HTTPS/i)
})

test('URL policy: the bridge and the extension agree on every case', async () => {
  // The extension cannot import the host module, so the rules are restated inline
  // there. Evaluating THAT copy and driving both over the same table is what keeps
  // the duplication honest: a drift fails here instead of in a real browser.
  const source = await readFile(path.join(root, 'lib/browser/extension/background.js'), 'utf8')
  assert.match(source, /function sessionWebUrl/, 'the extension must carry its own sessionWebUrl')
  const from = source.indexOf('const LOCAL_DOCUMENT')
  const to = source.indexOf('// ---- inventory')
  assert.ok(from > 0 && to > from, 'the extension URL policy block must stay findable; update this test')
  // The block is plain functions with no imports and no `chrome` use.
  const extensionRules = new Function(`${source.slice(from, to)}; return sessionWebUrl`)()
  assert.equal(typeof extensionRules, 'function')

  const port = 43188
  const table = [
    'https://example.com/', 'http://example.com/path?q=1#frag', 'http://127.0.0.1:8080/local',
    'https://localhost:9000/', 'chrome://settings', 'edge://settings', 'devtools://devtools/x',
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html', 'about:blank', 'javascript:alert(1)',
    'data:text/html,x', 'https://user:pw@example.com/', 'https://chromewebstore.google.com/detail/x',
    'https://chrome.google.com/webstore/detail/x', 'https://microsoftedge.microsoft.com/addons/detail/x',
    'https://passwords.google.com/', `http://127.0.0.1:${port}/setup`, `http://localhost:${port}/setup`,
    'file:///D:/page.html', 'file:///D:/x.htm', 'file:///D:/setup.exe', 'file:///D:/notes.txt',
    'file:///D:/folder/', 'file:///D:/', 'file:///D:', 'file://server/share/page.html', 'file:///',
  ]
  for (const url of table) {
    for (const file of [false, true]) {
      const host = protocol.sessionWebUrl(url, { port, file }) !== null
      const extension = extensionRules(url, { port, file }) !== null
      assert.equal(host, extension, `host and extension disagree about ${url} (file=${file})`)
    }
  }
})

// ---- references -------------------------------------------------------------------------

test('references round-trip and reject malformed values', () => {
  const ref = protocol.tabRef('runtime-1', 7)
  assert.equal(ref, 'dsh-browser://runtime-1/7')
  assert.deepEqual(protocol.parseRef(ref), { profile: 'runtime-1', tabId: 7 })
  for (const bad of ['dsh-browser://p/-1', 'dsh-browser://p/x', 'browser://p/7', 'dsh-browser://p/7/8']) {
    assert.throws(() => protocol.parseRef(bad), /Invalid browser tab reference/, bad)
  }
  assert.throws(() => protocol.tabRef('bad id', 7))
  assert.deepEqual(protocol.mentions('see dsh-browser://a/1 and dsh-browser://a/1 plus dsh-browser://b/2'),
    ['dsh-browser://a/1', 'dsh-browser://b/2'])
})

// ---- pairing ----------------------------------------------------------------------------

test('pairing: a web origin can never reach the extension socket', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    for (const origin of ['https://evil.example', `http://127.0.0.1:${bridge.port}`, 'file://', undefined]) {
      const peer = connect(`ws://127.0.0.1:${bridge.port}/extension`, ['dsh-browser-cu'], origin ? { origin } : {})
      await assert.rejects(peer.opened, err => Boolean(err), `origin ${origin} must be refused`)
      assert.equal(bridge.pairings.list().length, 0, 'a refused origin must not even get a pairing row')
      assert.equal(bridge.profiles.size, 0, 'and must never become a profile')
      try { peer.socket.terminate() } catch { /* already gone */ }
    }
  } finally { await context.close() }
})

test('pairing: only the packaged extension identity is trusted', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    assert.ok(bridge.manifestId, 'the shipped folder must pin a key; without one there is no identity to trust')
    assert.equal(bridge.trustedOrigin, PINNED_ORIGIN,
      'a pinned manifest key fixes the trusted origin before any human approves anything')
    // A different extension — including one a web page talked the user into
    // loading — cannot even ask to pair.
    const stranger = connect(`ws://127.0.0.1:${bridge.port}/extension`, ['dsh-browser-cu'], { origin: OTHER_ORIGIN })
    await assert.rejects(stranger.opened, err => Boolean(err), 'a different extension origin must be refused')
    try { stranger.socket.terminate() } catch { /* already gone */ }
    // The packaged one pairs.
    const paired = await pair(bridge)
    assert.match(paired.code, /^\d{6}$/)
    assert.equal(paired.token, bridge.settings.token)
    assert.equal(bridge.trustedOrigin, PINNED_ORIGIN, 'approval can never move a pinned origin')
  } finally { await context.close() }
})

test('pairing: a keyless extension folder is a packaging error, not a silent trust', async () => {
  const extensionSource = await mkdtemp(path.join(os.tmpdir(), 'cu-ext-'))
  try {
    const { key, ...keyless } = manifest
    await writeFile(path.join(extensionSource, 'manifest.json'), JSON.stringify(keyless, null, 2))
    const home = await mkdtemp(path.join(os.tmpdir(), 'cu-bridge-'))
    const bridge = new BrowserBridge({ home, port: 0, extensionSource })
    try {
      // Refusing to start is the honest outcome: a folder with no pinned key has
      // no identity the bridge could ever trust, so accepting it would mean
      // trusting whoever connected first.
      await assert.rejects(bridge.start(), /does not pin a "key"/)
    } finally {
      // The cleanup a host (and this suite) performs after a failed start. It must
      // settle: `.catch()` alone would hide a hang, so the close is timed too.
      await within(bridge.close().catch(() => {}), 'close() after a keyless start()')
      await rm(home, { recursive: true, force: true })
    }
  } finally { await rm(extensionSource, { recursive: true, force: true }) }
})

test('pairing: an unpaired bridge offers pairing only, never an authenticated socket', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    const peer = connect(`ws://127.0.0.1:${bridge.port}/extension`,
      ['dsh-browser-cu', bridge.settings.token], { origin: OTHER_ORIGIN })
    await assert.rejects(peer.opened, err => Boolean(err), 'an untrusted origin must not be able to authenticate')
    assert.equal(bridge.profiles.size, 0)
    try { peer.socket.terminate() } catch { /* already gone */ }
  } finally { await context.close() }
})

test('pairing: a wrong token is not a pairing request', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    const peer = connect(`ws://127.0.0.1:${bridge.port}/extension`,
      ['dsh-browser-cu', 'f'.repeat(64)], { origin: EXTENSION_ORIGIN })
    await assert.rejects(peer.opened, err => Boolean(err), 'a stale token must be refused')
    assert.equal(bridge.pairings.list().length, 0, 'a stale token must not be offered a new pairing code')
    try { peer.socket.terminate() } catch { /* already gone */ }
  } finally { await context.close() }
})

test('pairing: denying a request closes it and leaves nothing pending', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    const peer = connect(`ws://127.0.0.1:${bridge.port}/extension`, ['dsh-browser-cu'], { origin: EXTENSION_ORIGIN })
    await peer.opened
    const challenge = await peer.next('the pairing challenge')
    const invitation = bridge.approval.exchange(bridge.approval.invite('setup'), 'setup')
    // The close is expected as a RESULT of the POST, so it is awaited after it —
    // but the queue that records it was installed before the socket opened.
    const response = await within(fetch(`http://127.0.0.1:${bridge.port}/setup/pair`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ key: invitation, id: challenge.params.id, action: 'deny' }),
    }), 'the deny POST')
    assert.equal(response.status, 303)
    const [code, reason] = await peer.close('the denied socket to close')
    assert.equal(code, 1000)
    assert.match(reason, /denied/i)
    assert.equal(bridge.pairings.list().length, 0)
  } finally { await context.close() }
})

test('pairing: an approval without a real setup session is refused', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    const peer = connect(`ws://127.0.0.1:${bridge.port}/extension`, ['dsh-browser-cu'], { origin: EXTENSION_ORIGIN })
    await peer.opened
    const challenge = await peer.next('the pairing challenge')
    for (const body of [
      new URLSearchParams({ key: 'guessed', id: challenge.params.id, action: 'allow' }),
      new URLSearchParams({ id: challenge.params.id, action: 'allow' }),
    ]) {
      const response = await within(fetch(`http://127.0.0.1:${bridge.port}/setup/pair`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' }, body,
      }), 'the unauthorised approval POST')
      assert.equal(response.status, 403, 'only a key from a host-issued invitation may approve')
    }
    assert.equal(bridge.pairings.list().length, 1, 'the request must still be pending')
    assert.equal(peer.socket.readyState, WebSocket.OPEN, 'a failed approval must not close the socket')
    peer.socket.close()
  } finally { await context.close() }
})

test('pairing: the setup page posts JSON with same-origin content type only', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    const invitation = bridge.approval.invite('setup')
    const wrongType = await fetch(`http://127.0.0.1:${bridge.port}/auth/session`, {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ secret: invitation, scope: 'setup' }),
    })
    assert.equal(wrongType.status, 403, 'a non-JSON content type must be refused')
    const wrongSite = await fetch(`http://127.0.0.1:${bridge.port}/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ secret: invitation, scope: 'setup' }),
    })
    assert.equal(wrongSite.status, 403, 'a cross-site fetch must be refused')
    const accepted = await fetch(`http://127.0.0.1:${bridge.port}/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ secret: invitation, scope: 'setup' }),
    })
    assert.equal(accepted.status, 200)
    const { key } = await accepted.json()
    assert.equal(typeof key, 'string')
    assert.equal(bridge.approval.permits(key, 'setup'), true)
    // An invitation is single use.
    const replay = await fetch(`http://127.0.0.1:${bridge.port}/auth/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: invitation, scope: 'setup' }),
    })
    assert.equal(replay.status, 403, 'an invitation must not be exchangeable twice')
  } finally { await context.close() }
})

// ---- inventory --------------------------------------------------------------------------

test('inventory: only ordinary web pages and granted local HTML are listed', async () => {
  const hostPort = 63123
  const context = await bridgeWith({ protectedPorts: [hostPort] })
  try {
    const { bridge } = context
    await pair(bridge)
    const peer = await inventorySocket(bridge, { tabs: [
      { id: 7, title: 'Example', url: 'https://example.com/', windowId: 1, active: true, lastAccessed: 2 },
      { id: 8, title: 'Internal', url: 'chrome://settings', windowId: 1, lastAccessed: 1 },
      { id: 9, title: 'Local', url: 'file:///D:/page.html', windowId: 1, lastAccessed: 1 },
      { id: 10, title: 'Secret', url: 'https://user:pw@example.com/', windowId: 1, lastAccessed: 1 },
      { id: 11, title: 'Store', url: 'https://chromewebstore.google.com/detail/x', windowId: 1, lastAccessed: 1 },
      { id: 12, title: 'No URL', url: null, windowId: 1, lastAccessed: 1 },
      { id: 13, title: 'Harness', url: `http://127.0.0.1:${hostPort}/session/1`, windowId: 1, lastAccessed: 9 },
      { id: 14, title: 'Pairing', url: `http://127.0.0.1:${bridge.port}/setup`, windowId: 1, lastAccessed: 9 },
      { id: 15, title: 'Dev server', url: 'http://127.0.0.1:8080/app', windowId: 1, lastAccessed: 3 },
      { id: 16, title: 'Executable', url: 'file:///D:/setup.exe', windowId: 1, lastAccessed: 1 },
      { id: 17, title: 'UNC', url: 'file://server/share/page.html', windowId: 1, lastAccessed: 1 },
    ] })
    try {
      const ids = bridge.list().map(tab => tab.id).sort((a, b) => a - b)
      assert.deepEqual(ids, [7, 9, 15],
        'only a web page, a local HTML document and an unrelated localhost dev page may be listed')
      const example = bridge.list().find(tab => tab.id === 7)
      assert.equal(example.browser, 'Edge')
      assert.equal(example.active, true)
      assert.ok(example.ref.startsWith('dsh-browser://'))
      assert.deepEqual(bridge.accessWindows(), [{
        profile: example.profile, windowId: 1, browser: 'Edge',
        profileLabel: 'saved-pr', activeTitle: 'Example', tabCount: 3,
      }])
      assert.equal(bridge.list('example').length, 1, 'search matches title, url and browser')
      assert.equal(bridge.list('dev server').length, 1)
    } finally { peer.socket.close() }
  } finally { await context.close() }
})

test('protected ports: a host page is refused even if inventory slips it through', async () => {
  const hostPort = 63123
  const context = await bridgeWith({ protectedPorts: [hostPort] })
  try {
    const { bridge } = context
    await pair(bridge)
    const peer = await inventorySocket(bridge)
    try {
      const profile = [...bridge.profiles.values()][0]
      // Simulate a stale inventory entry surviving from before the port was
      // protected: resolve() must refuse it, because the check runs per use.
      const tab = { id: 99, title: 'Harness', url: `http://127.0.0.1:${hostPort}/session/1`, windowId: 1,
        ref: protocol.tabRef(profile.id, 99), browser: 'Edge', profile: profile.id }
      profile.tabs.set(99, tab)
      assert.equal(bridge.canResolve(tab.ref), false, 'the control surface must never resolve')
      assert.throws(() => bridge.resolve(tab.ref), /control surface/)
      await assert.rejects(bridge.page(tab.ref), /control surface/)
      // A dev server on another port is still reachable.
      profile.tabs.set(100, { ...tab, id: 100, url: 'http://127.0.0.1:8080/app', ref: protocol.tabRef(profile.id, 100) })
      assert.equal(bridge.canResolve(protocol.tabRef(profile.id, 100)), true)
    } finally { peer.socket.close() }
  } finally { await context.close() }
})

test('inventory: a disabled file setting removes local pages', async () => {
  const context = await bridgeWith({ allowFile: false })
  try {
    const { bridge } = context
    await pair(bridge)
    const peer = await inventorySocket(bridge)
    try {
      assert.deepEqual(bridge.list().map(tab => tab.id), [7], 'file pages must not be listed when disabled')
    } finally { peer.socket.close() }
  } finally { await context.close() }
})
test('inventory: identity is pinned and a lie about it is rejected', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    await pair(bridge)
    const peer = await inventorySocket(bridge)
    try {
      const before = bridge.list().map(tab => tab.ref)
      // A second message claiming a different saved profile on the same socket is
      // a protocol violation, not a new tab list.
      publish(peer.socket, { profile: 'other-profile', session: 'browser-lifetime' })
      await settle()
      assert.deepEqual(bridge.list().map(tab => tab.ref), before, 'the identity must not change mid-connection')
      assert.equal(peer.socket.readyState, WebSocket.OPEN, 'one bad message must not end the session')
    } finally { peer.socket.close() }
  } finally { await context.close() }
})

test('inventory: reconnecting the same profile replaces it instead of duplicating', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    await pair(bridge)
    const first = await inventorySocket(bridge)
    assert.equal(bridge.profiles.size, 1)
    const second = await inventorySocket(bridge)
    assert.equal(bridge.profiles.size, 1, 'the same saved profile must not be listed twice')
    assert.equal(bridge.list().length, 2)
    first.socket.close(); second.socket.close()
  } finally { await context.close() }
})

// ---- version sync between the host and the extension it ships ----------------

/**
 * THE FIRST OPEN IS THE WHOLE RISK. The extension popup compares the version the
 * host reports in `dsh.pong` with its own `chrome.runtime.getManifest().version`
 * and shows "update both together" when they differ. The bridge used to default
 * to `'unknown'` while `lib/index.js` never passed a version, so a healthy
 * install reported a mismatch the moment the popup opened, and the shipped
 * manifest still said 1.0.0 besides. Both halves ship from THIS package, so both
 * must carry its version; these assertions fail if either drifts.
 */
test('version: the default host version is this package version, not "unknown"', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  const context = await bridgeWith()
  try {
    assert.equal(context.bridge.version, pkg.version,
      'a bridge built without an explicit version must report the package version')
    assert.notEqual(context.bridge.version, 'unknown',
      'an "unknown" host version is exactly what made a healthy install warn')
  } finally { await context.close() }
})

test('version: a caller-supplied version is still honoured', async () => {
  // The default must not become an override: a host that identifies itself, and
  // every test that fakes an older one, has to keep working.
  const context = await bridgeWith({ version: '9.9.9-test' })
  try {
    assert.equal(context.bridge.version, '9.9.9-test')
  } finally { await context.close() }
})

test('version: the shipped extension manifest matches the package version', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  assert.equal(manifest.version, pkg.version,
    'the bundled extension ships from this package; a different manifest.version makes the popup warn on first open')
  // A real Chrome manifest version is 1-4 dot-separated integers, all >= 0.
  assert.match(manifest.version, /^\d{1,5}(?:\.\d{1,5}){0,3}$/,
    'manifest.version must be a valid Chrome extension version')
})

test('version: matching host and extension produce no warning', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    await pair(bridge)
    const peer = await inventorySocket(bridge)
    try {
      const profile = [...bridge.profiles.values()][0]
      assert.equal(profile.extensionVersion, manifest.version, 'the fixture must speak as the shipped extension does')
      assert.equal(profile.compatibilityWarning, '',
        'a host and extension from the same package must not warn about each other')
    } finally { peer.socket.close() }
  } finally { await context.close() }
})

test('version: the warning still fires for a genuine mismatch', async () => {
  // The negative control. Without it, "no warning" could equally mean the
  // warning was removed; with it, the fix is provably limited to the defaults.
  const context = await bridgeWith()
  try {
    const { bridge } = context
    await pair(bridge)
    const peer = await inventorySocket(bridge)
    try {
      // 1. The extension is a different version from the host. Derived, so this
      //    stays a different version whatever the package version becomes; it
      //    must also satisfy the bridge's own extensionVersion shape filter, or
      //    the field is dropped and the assertion would pass for the wrong reason.
      const otherVersion = manifest.version === '0.0.1' ? '0.0.2' : '0.0.1'
      publish(peer.socket, { extensionVersion: otherVersion })
      await settle()
      let profile = [...bridge.profiles.values()][0]
      assert.equal(profile.extensionVersion, otherVersion,
        'the fixture must have been accepted, or the warning below proves nothing')
      assert.equal(profile.compatibilityWarning, 'Host and extension versions differ; update both together.',
        'a genuinely different extension version must still be reported')
      // 2. The extension speaks a different protocol revision.
      publish(peer.socket, { protocolRevision: protocol.bridgeProtocolRevision + 1 })
      await settle()
      profile = [...bridge.profiles.values()][0]
      assert.match(profile.compatibilityWarning, /protocol revision/,
        'a different protocol revision must still be reported')
      // 3. Recovered: a normal revision clears the hint again.
      publish(peer.socket)
      await settle()
      profile = [...bridge.profiles.values()][0]
      assert.equal(profile.compatibilityWarning, '', 'a corrected report must clear the hint')
    } finally { peer.socket.close() }
  } finally { await context.close() }
})

// ---- commands ---------------------------------------------------------------------------

/** Answer every request the bridge sends with `reply(message)`. */
function serve (peer, reply) {
  peer.received = []
  peer.socket.on('message', raw => {
    const message = JSON.parse(raw.toString())
    if (!Number.isSafeInteger(message.id)) return
    peer.received.push(message)
    peer.socket.send(JSON.stringify({ id: message.id, ...reply(message) }))
  })
  return peer
}

test('commands: a request is answered by id and a send failure leaves no pending entry', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    await pair(bridge)
    const peer = serve(await inventorySocket(bridge), message => ({ result: { ok: message.method } }))
    try {
      const profile = [...bridge.profiles.values()][0]
      assert.deepEqual(await within(bridge.request(profile, 'dsh.focus', [7]), 'the focus reply'), { ok: 'dsh.focus' })
      assert.equal(bridge.pending.size, 0, 'a completed request must not stay pending')

      // A socket that throws on send must reject once and leave nothing behind:
      // otherwise its 15 s timer reports a TIMEOUT for a command never dispatched.
      const broken = { ws: { readyState: 1, send () { throw new Error('socket closing') } } }
      await assert.rejects(bridge.request(broken, 'dsh.focus', [7]), /socket closing/)
      assert.equal(bridge.pending.size, 0)
    } finally { peer.socket.close() }
  } finally { await context.close() }
})

test('commands: focus activates the referenced tab and refuses a closed one', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    await pair(bridge)
    const peer = serve(await inventorySocket(bridge), () => ({ result: {} }))
    try {
      const [tab] = bridge.list()
      await within(bridge.focus(tab.ref), 'the focus command')
      assert.equal(peer.received[0].method, 'dsh.focus')
      assert.deepEqual(peer.received[0].params, [tab.id])
      assert.throws(() => bridge.resolve('dsh-browser://' + tab.profile + '/999'), /closed or unsupported/)
      assert.equal(bridge.canResolve(tab.ref), true)
      assert.equal(bridge.canResolve('dsh-browser://' + tab.profile + '/999'), false)
    } finally { peer.socket.close() }
  } finally { await context.close() }
})

test('commands: openTab checks the window, the URL policy and the resulting tab', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    await pair(bridge)
    const peer = serve(await inventorySocket(bridge), () => {
      // The browser opens the tab and publishes it before answering.
      publish(peer.socket, { tabs: [
        { id: 7, title: 'Example', url: 'https://example.com/', windowId: 1, lastAccessed: 2 },
        { id: 21, title: 'Opened', url: 'https://opened.example/', windowId: 1, lastAccessed: 3 },
      ] })
      return { result: { tabId: 21 } }
    })
    try {
      const profile = [...bridge.profiles.values()][0]
      assert.equal(profile.windows.has(1), true)
      await assert.rejects(bridge.openTab(profile, 99, 'https://example.com/'), /window is no longer available/)
      await assert.rejects(bridge.openTab(profile, 1, 'chrome://settings'), /HTTP\/HTTPS URL/)
      await assert.rejects(bridge.openTab(profile, 1, 'https://user:pw@example.com/'), /HTTP\/HTTPS URL/)
      const opened = await within(bridge.openTab(profile, 1, 'https://opened.example/'), 'the opened tab')
      assert.equal(opened.id, 21)
      assert.equal(opened.ref, protocol.tabRef(profile.id, 21))
    } finally { peer.socket.close() }
  } finally { await context.close() }
})

// ---- relays -----------------------------------------------------------------------------

test('relay: an idle release detaches the debugger without closing the tab', async () => {
  const context = await bridgeWith({ idleTimeoutMs: 5 })
  try {
    const { bridge } = context
    await pair(bridge)
    const peer = await inventorySocket(bridge)
    try {
      const [tab] = bridge.list()
      const detached = []
      bridge.request = async (_profile, method) => { detached.push(method); return {} }
      const page = {
        setDefaultTimeout () {}, setDefaultNavigationTimeout () {},
        title: async () => 'Example',
      }
      const relay = cdpRelay(bridge, tab, '/cdp/test')
      relay.ready = Promise.resolve(page)
      bridge.release(tab.ref)
      for (let index = 0; index < 100 && bridge.relays.size; index++) await settle(20)
      assert.equal(bridge.relays.size, 0, 'an idle relay must be released')
      assert.deepEqual(detached, ['chrome.debugger.detach'])
      assert.equal(bridge.resolve(tab.ref).tabId, tab.id, 'the tab itself must still be resolvable')
    } finally { peer.socket.close() }
  } finally { await context.close() }
})

test('relay: the CDP socket needs the bearer token and must carry no Origin', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    await pair(bridge)
    // Answer extension commands so a relay teardown (the debugger detach) settles
    // immediately instead of waiting out its command timeout.
    const peer = serve(await inventorySocket(bridge), () => ({ result: {} }))
    try {
      const [tab] = bridge.list()
      const relay = cdpRelay(bridge, tab, '/cdp/probe')
      const path = `ws://127.0.0.1:${bridge.port}/cdp/probe`
      // A browser page always sends an Origin, so it can never reach a relay.
      const fromPage = connect(path, [], { origin: 'https://evil.example', headers: { authorization: `Bearer ${bridge.settings.token}` } })
      await assert.rejects(fromPage.opened, err => Boolean(err), 'a socket carrying an Origin must never reach a relay')
      const noToken = connect(path, [])
      await assert.rejects(noToken.opened, err => Boolean(err), 'a relay socket needs the bearer token')
      const wrongToken = connect(path, [], { headers: { authorization: 'Bearer nope' } })
      await assert.rejects(wrongToken.opened, err => Boolean(err), 'a wrong bearer token must be refused')
      // `relay.ws` is the SERVER-side socket; `accepted.socket` is the client end of
      // the same TCP connection. They are two objects by design, so identity cannot
      // be compared — the proof is that the accepted socket is wired into the relay
      // AND a CDP command actually round-trips through it.
      const accepted = connect(path, [], { headers: { authorization: `Bearer ${bridge.settings.token}` } })
      await accepted.opened
      assert.equal(relay.ws?.readyState, WebSocket.OPEN, 'the accepted socket becomes the relay connection')

      // Drive one real CDP command: Browser.getVersion is answered locally by the
      // tab model, so a reply proves the relay is live in BOTH directions.
      accepted.socket.send(JSON.stringify({ id: 41, method: 'Browser.getVersion' }))
      const reply = await accepted.next('the CDP reply')
      assert.equal(reply.id, 41)
      assert.equal(reply.error, undefined, `a valid CDP command must be answered, got ${JSON.stringify(reply.error)}`)
      assert.match(reply.result?.protocolVersion ?? '', /^1\./)
      accepted.socket.close()
    } finally { peer.socket.close() }
  } finally { await context.close() }
})

test('relay: a socket accepted for a relay with no tab model closes instead of crashing', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    await pair(bridge)
    // The extension answers commands, so "the bridge still works afterwards" is
    // proven by a command that can actually COMPLETE rather than by a timeout.
    const peer = serve(await inventorySocket(bridge), () => ({ result: {} }))
    try {
      const [tab] = bridge.list()
      // SPECIFICALLY what `acceptCDP` sees when it runs inside ws's
      // `completeUpgrade` callback: an exception there is an uncaught synchronous
      // throw that kills the host (measured: TypeError on `connectOverCDP`, Node
      // exiting mid-suite), so the relay must be refused, not dereferenced.
      const diagnostics = []
      bridge.on('diagnostic', event => diagnostics.push(event))
      bridge.relays.set('/cdp/headless', { pathname: '/cdp/headless', ref: tab.ref,
        profile: [...bridge.profiles.values()][0], tabId: tab.id, ready: Promise.resolve({}) })
      const socket = connect(`ws://127.0.0.1:${bridge.port}/cdp/headless`, [],
        { headers: { authorization: `Bearer ${bridge.settings.token}` } })
      // Whether it upgrades and is closed, or is refused outright, the process
      // must survive and the bridge must record the fault.
      await Promise.race([socket.opened, socket.close('the refused relay').catch(() => {})]).catch(() => {})
      socket.socket.terminate?.()
      await settle()
      assert.ok(diagnostics.some(event => /tab model/.test(event.error ?? '')),
        'a relay without a model must be reported, not thrown')
      assert.equal(bridge.relays.has('/cdp/headless'), false, 'and the broken relay is dropped')
      // The bridge is still fully usable: a real command completes through the
      // extension socket the whole time.
      await within(bridge.focus(tab.ref), 'the bridge to keep serving after the fault')
      assert.ok(peer.received.some(message => message.method === 'dsh.focus'),
        'the surviving bridge must still reach the extension')
    } finally { peer.socket.close() }
  } finally { await context.close() }
})

test('relay: an injected Playwright is accepted as a namespace or a default export', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    await pair(bridge)
    // `page()` asks the extension for the tab's current URL (`dsh.tabState`)
    // before attaching, so the peer must answer that like a real extension or the
    // call waits out its timeout. The answer keeps the tab allowed.
    const peer = serve(await inventorySocket(bridge), message => ({
      result: message.method === 'dsh.tabState'
        ? { url: 'https://example.com/', title: 'Example', windowId: 1, revision: 0 }
        : {},
    }))
    try {
      const [tab] = bridge.list()
      const page = {
        setDefaultTimeout () {}, setDefaultNavigationTimeout () {}, title: async () => 'Fake',
      }
      // What a fake `connectOverCDP` returns: a Browser whose first context has the
      // one page. It never performs CDP itself — the relay side of the socket is
      // served by `acceptCDP`, which is what this test is about.
      const attach = () => {
        const contexts = [{ pages: () => [page] }]
        return { contexts: () => contexts, on () {}, close: async () => {} }
      }
      // The shapes `page()` must accept: the ESM namespace and a `{ default }`
      // interop wrapper. A fixture supplying one but not the other used to die on
      // the destructuring rather than on the connection.
      for (const playwright of [
        { chromium: { connectOverCDP: async () => attach() } },
        { default: { chromium: { connectOverCDP: async () => attach() } } },
      ]) {
        bridge.playwright = playwright
        // A relay is left behind by the previous iteration; drop it so `page()`
        // builds a fresh one against this Playwright.
        for (const relay of [...bridge.relays.values()]) bridge.dropRelay(relay)
        await settle()
        const attached = await within(bridge.page(tab.ref), 'page() with an injected Playwright')
        assert.equal(await attached.title(), 'Fake')
        bridge.release(tab.ref)
      }
      // A Playwright object with no chromium is a clear error, not a TypeError.
      bridge.playwright = { notPlaywright: true }
      for (const relay of [...bridge.relays.values()]) bridge.dropRelay(relay)
      await settle()
      await assert.rejects(within(bridge.page(tab.ref), 'page() without chromium'),
        /did not expose chromium\.connectOverCDP/)
    } finally { peer.socket.close() }
  } finally { await context.close() }
})

/**
 * A relay wired the way `page()` builds one, for tests that never touch Playwright.
 *
 * `BrowserModel` is the real class, so this exercises the same object shape the
 * production path hands to `acceptCDP` rather than a hand-rolled stub that could
 * drift from it.
 */
function cdpRelay (bridge, tab, pathname) {
  const profile = [...bridge.profiles.values()][0]
  const model = new BrowserModel((method, params) => bridge.request(profile, method, params))
  model.onTabCreated(tab)
  const relay = { pathname, ref: tab.ref, profile, tabId: tab.id, model, ready: Promise.resolve({}) }
  bridge.relays.set(pathname, relay)
  return relay
}

// ---- setup routes ------------------------------------------------------------------------

test('setup: the page is served with a nonce CSP and shows the extension folder', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    const response = await fetch(`http://127.0.0.1:${bridge.port}/setup`)
    assert.equal(response.status, 200)
    const html = await response.text()
    const csp = response.headers.get('content-security-policy')
    assert.match(csp, /default-src 'none'/, 'the setup page must run nothing it did not inline itself')
    assert.match(csp, /frame-ancestors 'none'/)
    assert.match(html, /加载浏览器扩展/)
    assert.ok(html.includes(bridge.extensionPath.replace(/&/g, '&amp;')), 'the page must show the folder to load')
    const nonce = /script nonce="([^"]+)"/.exec(html)?.[1]
    assert.ok(nonce, 'the inline script must carry a nonce')
    assert.ok(csp.includes(`script-src 'nonce-${nonce}'`), 'the CSP must carry that same nonce')
  } finally { await context.close() }
})

test('setup: a request addressed to another host name is refused', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    // A DNS-rebinding host header, really on the wire (see `rawRequest`).
    for (const host of [`evil.example:${bridge.port}`, `attacker.invalid:${bridge.port}`]) {
      const response = await rawRequest({ port: bridge.port, host })
      assert.equal(response.status, 403, `a request for ${host} must not reach the setup page`)
      assert.equal(response.body, '', 'a refused request must not leak page content')
    }
    // The same route on a loopback spelling still works, so the check is not
    // simply refusing everything.
    const ok = await rawRequest({ port: bridge.port, host: `127.0.0.1:${bridge.port}` })
    assert.equal(ok.status, 200)
    const localhost = await rawRequest({ port: bridge.port, host: `localhost:${bridge.port}` })
    assert.equal(localhost.status, 200)
  } finally { await context.close() }
})

test('setup: a forged Host cannot open a WebSocket upgrade either', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    // The upgrade path applies the same host rule as HTTP. `ws` will not let a
    // caller set `Host`, so the handshake is written by hand (see `rawUpgrade`),
    // which is the only way to prove which header reached the server.
    for (const host of [`evil.example:${bridge.port}`, `attacker.invalid:${bridge.port}`]) {
      const response = await rawUpgrade({ port: bridge.port, host, origin: EXTENSION_ORIGIN })
      assert.notEqual(response.status, 101, `a Host of ${host} must not be upgraded`)
    }
    assert.equal(bridge.pairings.list().length, 0, 'a refused upgrade must not create a pairing row')
    // The same handshake on a loopback Host IS upgraded, so the check is not
    // simply refusing every upgrade. The socket stays open until asserted, so the
    // pairing row cannot be dropped by a close racing this assertion.
    const accepted = await rawUpgrade({ port: bridge.port, host: `127.0.0.1:${bridge.port}`, origin: EXTENSION_ORIGIN })
    try {
      assert.equal(accepted.status, 101, 'a loopback Host must still upgrade')
      assert.equal(bridge.pairings.list().length, 1, 'and it becomes the pending pairing request')
      assert.match(accepted.raw, /Sec-WebSocket-Protocol: dsh-browser-cu/i,
        'the negotiated subprotocol must be echoed, or a real extension would refuse the socket')
    } finally { accepted.socket.destroy() }
  } finally { await context.close() }
})

/**
 * One literal WebSocket handshake over a raw TCP socket.
 *
 * Resolves with the response status and the still-open socket, so a caller can
 * assert `101` (upgraded) versus a refusal without a WebSocket implementation
 * rewriting the headers it sends.
 */
function rawUpgrade ({ port, path: target = '/extension', host, origin, protocols = ['dsh-browser-cu'] }) {
  return new Promise((resolve, reject) => {
    const nonce = Buffer.from(Array.from({ length: 16 }, () => Math.floor(Math.random() * 256))).toString('base64')
    const socket = net.connect(port, '127.0.0.1', () => {
      const lines = [`GET ${target} HTTP/1.1`]
      if (host !== undefined) lines.push(`Host: ${host}`)
      lines.push('Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Key: ${nonce}`, 'Sec-WebSocket-Version: 13')
      if (origin !== undefined) lines.push(`Origin: ${origin}`)
      if (protocols.length) lines.push(`Sec-WebSocket-Protocol: ${protocols.join(', ')}`)
      socket.write(lines.join('\r\n') + '\r\n\r\n')
    })
    let raw = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      raw += chunk
      if (!raw.includes('\r\n\r\n')) return
      const status = Number((raw.split('\r\n')[0] ?? '').split(' ')[1])
      // A refused upgrade is closed by the server; an accepted one stays open and
      // is torn down by the caller.
      if (status !== 101) socket.destroy()
      resolve({ status, raw, socket })
    })
    socket.on('error', error => {
      // A destroyed socket on a refused upgrade is a refusal, not a test error.
      if (/ECONNRESET|EPIPE/.test(error.code ?? '')) resolve({ status: 0, raw: '', socket })
      else reject(error)
    })
    socket.on('close', () => resolve({ status: 0, raw: '', socket }))
  })
}

test('setup: approvalUrl is one-time and setup() reports the folder', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    const { url, extensionPath } = bridge.setup()
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/setup#approve=[0-9a-f]{64}$/)
    assert.equal(extensionPath, bridge.extensionSource)
    assert.throws(() => bridge.approvalUrl('manage'), /Invalid approval scope/)
    const secret = new URL(url).hash.slice('#approve='.length)
    assert.ok(bridge.approval.exchange(secret, 'setup'), 'the invitation from approvalUrl must be exchangeable')
    assert.equal(bridge.approval.exchange(secret, 'setup'), undefined, 'and only once')
  } finally { await context.close() }
})

// ---- runtime shape ------------------------------------------------------------------------

test('bridge: the pairing token is persisted owner-only and reused across restarts', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cu-bridge-home-'))
  try {
    const first = new BrowserBridge({ home, port: 0 })
    await first.start()
    const token = first.settings.token
    assert.match(token, /^[0-9a-f]{64}$/)
    await first.close()
    const stored = JSON.parse(await readFile(path.join(home, 'pairing.json'), 'utf8'))
    assert.equal(stored.token, token)
    const second = new BrowserBridge({ home, port: 0 })
    await second.start()
    try { assert.equal(second.settings.token, token, 'an existing pairing must survive a restart') } finally { await second.close() }
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('bridge: a port already in use is reported in words that say what to do', async () => {
  const context = await bridgeWith()
  try {
    const { bridge } = context
    const clash = new BrowserBridge({ home: context.home, port: bridge.port })
    await assert.rejects(clash.start(), /already in use[\s\S]*different "port"/)
    // A host cleans up in a `finally` whether or not start() succeeded, so close()
    // must return promptly on a bridge whose listen failed.
    await within(clash.close(), 'close() after a failed listen')
  } finally { await context.close() }
})

// ---- cold-start concurrency --------------------------------------------------------------
//
// MEASURED ON THE REAL 3.0.0 PANEL: opening the browser sidebar issued `list` and `setup`
// together, and the first initialisation of `pairing.json` raced itself — the loser threw
// `EEXIST: file already exists, open … pairing.json` at a user who had done nothing wrong, while
// one of the two listeners bound the port and the other reported it "already in use". These cases
// pin the parts of that failure the bridge owns.

test('cold start: concurrent prepare() creates the pairing file once and shares one token', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cu-bridge-race-'))
  try {
    // Same bridge object: the panel's two simultaneous requests both reach `prepare()`.
    const bridge = new BrowserBridge({ home, port: 0 })
    const results = await within(Promise.all([
      bridge.prepare(), bridge.prepare(), bridge.prepare(),
    ]), 'three concurrent prepare() calls on one bridge')
    assert.equal(results.length, 3)
    const token = bridge.settings.token
    assert.match(token, /^[0-9a-f]{64}$/)
    assert.equal((await readFile(path.join(home, 'pairing.json'), 'utf8')).includes(token), true,
      'the token the bridge uses must be the one on disk')
    assert.equal(bridge.settings.token, token, 'prepare() must not mint a second token')
    await within(bridge.close(), 'close() after a raced prepare()')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('cold start: a pre-existing pairing file is adopted, never overwritten', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cu-bridge-adopt-'))
  try {
    // The state a second instance (or a restart) finds: a complete, already-trusted token.
    const seated = { token: 'a'.repeat(64) }
    await writeFile(path.join(home, 'pairing.json'), JSON.stringify(seated), { mode: 0o600 })
    const before = await readFile(path.join(home, 'pairing.json'), 'utf8')
    const bridge = new BrowserBridge({ home, port: 0 })
    await within(Promise.all([bridge.prepare(), bridge.prepare()]), 'concurrent prepare() over an existing file')
    assert.equal(bridge.settings.token, seated.token, 'an existing token must be adopted as-is')
    assert.equal(await readFile(path.join(home, 'pairing.json'), 'utf8'), before,
      'no byte of a user\'s existing pairing file may change')
    await within(bridge.close(), 'close() after adopting a pairing file')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('cold start: concurrent start() opens exactly one listener', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cu-bridge-once-'))
  const bridge = new BrowserBridge({ home, port: 0 })
  try {
    // Three simultaneous starts, as `list` + `setup` + a sidebar refresh can produce.
    const started = await within(Promise.all([bridge.start(), bridge.start(), bridge.start()]),
      'three concurrent start() calls')
    for (const result of started) assert.equal(result, bridge, 'every caller must get the same bridge')
    assert.equal(bridge.started, true)
    assert.equal(typeof bridge.port, 'number')
    // ONE server exists and it is the listening one, so nothing was left bound by a loser.
    assert.ok(bridge.server?.listening, 'the one server must be listening')
    assert.equal(bridge.server.address().port, bridge.port)
    // The setup page really answers on that port; a second, orphaned listener would not be here.
    const response = await within(fetch(`http://127.0.0.1:${bridge.port}/setup`), 'the setup page')
    assert.equal(response.status, 200)
    assert.match(await response.text(), /<html/i)
    // And `list` on the same bridge works without any further start attempt.
    assert.deepEqual(bridge.list(), [])
  } finally {
    await within(bridge.close(), 'close() after a raced start()')
    await rm(home, { recursive: true, force: true })
  }
})

test('cold start: a genuine port clash still fails and leaves no listener behind', async () => {
  const context = await bridgeWith()
  const home = await mkdtemp(path.join(os.tmpdir(), 'cu-bridge-clash-'))
  try {
    // Same port as the live bridge, and BOTH callers race: the shared attempt must fail for both
    // with the real reason, not be cached as a fake success.
    const clash = new BrowserBridge({ home, port: context.bridge.port })
    const outcomes = await within(Promise.allSettled([clash.start(), clash.start()]),
      'two concurrent failing start() calls')
    assert.equal(outcomes.every(outcome => outcome.status === 'rejected'), true,
      'a real port conflict must reject every concurrent caller')
    for (const outcome of outcomes) assert.match(outcome.reason.message, /already in use/)
    assert.equal(clash.started, false, 'a failed start must never report itself as started')
    assert.equal(clash.server, undefined, 'and must not keep a server object')
    assert.equal(clash.ws, undefined, 'nor a WebSocketServer')
    await within(clash.close(), 'close() after a failed raced start')
  } finally {
    await rm(home, { recursive: true, force: true })
    await context.close()
  }
})

test('cold start: an invalid pairing file is still an error, never silently reissued', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cu-bridge-invalid-'))
  try {
    // Present but unusable: the old code only tolerated ENOENT. Replacing this file would silently
    // discard the identity an already-paired extension is holding, so it must fail instead.
    const corrupt = '{"token": "not-a-real-token"}'
    await writeFile(path.join(home, 'pairing.json'), corrupt, { mode: 0o600 })
    const bridge = new BrowserBridge({ home, port: 0 })
    await assert.rejects(within(bridge.prepare(), 'prepare() over an invalid file'),
      /no usable token/)
    assert.equal(await readFile(path.join(home, 'pairing.json'), 'utf8'), corrupt,
      'an unusable file must be reported, not rewritten')
    await within(bridge.close(), 'close() after an invalid pairing file')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('cold start: close() during startup settles and leaves nothing listening', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cu-bridge-abort-'))
  const bridge = new BrowserBridge({ home, port: 0 })
  try {
    // The teardown path a plugin unload produces while the first request is still booting.
    const starting = bridge.start()
    await within(Promise.all([bridge.close(), bridge.close()]), 'close() while start() is in flight')
    await within(starting.catch(() => {}), 'the in-flight start to settle')
    assert.equal(bridge.started, false, 'a bridge closed during startup must not report itself started')
    assert.equal(bridge.server, undefined, 'and must not keep a listening server')
    // Whatever port it did reach is free again, so a retry can bind it.
    const retry = new BrowserBridge({ home, port: 0 })
    try {
      await within(retry.start(), 'a fresh start after an aborted one')
      assert.ok(retry.server?.listening)
    } finally { await within(retry.close(), 'close() of the retry bridge') }
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('bridge: close() settles in every partial state, including never started', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cu-bridge-close-'))
  try {
    // 1. Never started: `ws` and `server` are both undefined. The old close()
    //    awaited `this.ws?.close(resolve)` — with `ws` undefined the optional call
    //    is skipped entirely, so `resolve` was never invoked and the await hung.
    const fresh = new BrowserBridge({ home, port: 0 })
    await within(fresh.close(), 'close() on a never-started bridge')
    // 2. Close is re-entrant: a second call must return, not hang. This is the
    //    shape a test's `finally` produces after a failed start.
    await within(fresh.close(), 'a second close() on the same bridge')
    await within(Promise.all([fresh.close(), fresh.close()]), 'concurrent close() calls')

    // 3. prepare() threw: no pinned key, so start() rejects before creating a
    //    server or a ws. close() must still settle.
    const keyless = await mkdtemp(path.join(os.tmpdir(), 'cu-ext-'))
    try {
      const { key, ...rest } = manifest
      await writeFile(path.join(keyless, 'manifest.json'), JSON.stringify(rest, null, 2))
      const broken = new BrowserBridge({ home, port: 0, extensionSource: keyless })
      await assert.rejects(broken.start(), /does not pin a "key"/)
      assert.equal(broken.server, undefined, 'start() must fail before creating a server')
      assert.equal(broken.ws, undefined, 'and before creating the WebSocket server')
      await within(broken.close(), 'close() after prepare() threw')
    } finally { await rm(keyless, { recursive: true, force: true }) }

    // 4. Started and then closed twice, which is the ordinary host shutdown path.
    const live = new BrowserBridge({ home: path.join(home, 'live'), port: 0 })
    await live.start()
    assert.equal(live.started, true)
    await within(live.close(), 'close() on a started bridge')
    assert.equal(live.started, false)
    await within(live.close(), 'close() again on a started bridge')
  } finally { await rm(home, { recursive: true, force: true }) }
})

// ---- run ---------------------------------------------------------------------------------

// A crash inside a socket callback is an UNCAUGHT exception, not a rejection, so
// it would kill the process mid-suite with no indication of which case was
// running (measured: a TypeError thrown from inside `ws`'s upgrade callback, Node
// exiting before the summary line). Naming the case makes that failure legible
// instead of looking like a mysterious early exit.
let current = '(none)'
process.on('uncaughtException', error => {
  console.error(`\nUNCAUGHT during "${current}":\n${error?.stack ?? error}`)
  process.exitCode = 1
  process.exit()
})
// An unhandled rejection means a promise nothing awaited failed. Report it and
// fail the run rather than letting Node exit 13 with no context.
let unhandled = 0
process.on('unhandledRejection', reason => {
  unhandled++
  console.error(`\nUNHANDLED REJECTION during "${current}":\n${reason?.stack ?? reason}`)
})

let failed = 0
for (const { name, fn } of cases) {
  current = name
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.error(`FAIL ${name}\n     ${error?.message ?? error}`)
    if (process.env.DSH_TEST_VERBOSE) console.error(error)
  }
}
current = '(teardown)'
// Let any late rejection surface before the summary, so a stray one is attributed
// rather than printed after the result line.
await settle(50)
const failedCases = failed
console.log(`\n${cases.length - failedCases}/${cases.length} browser bridge cases passed` +
  (unhandled ? ` (${unhandled} unhandled rejection${unhandled === 1 ? '' : 's'})` : ''))
if (failedCases || unhandled) process.exitCode = 1
