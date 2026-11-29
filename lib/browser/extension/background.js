// lib/browser/extension/background.js — the companion extension's service worker.
//
// Derived from dsh-doyourweb 0.2.6 `extension/background.js` (MIT, see
// ../../NOTICE.md). Kept: the pairing handshake, the per-tab chrome.debugger
// attach/detach discipline, tab inventory publishing, the disconnect/reconnect
// loop, and the worker-restart reconciliation that refuses to detach a debugger
// this extension does not own. Dropped: annotations, app management, favicons,
// activity overlays, WebMCP and network capture.
//
// WHY THE URL POLICY IS DUPLICATED HERE. A Chrome extension cannot import a
// module from outside its own folder, and this plugin takes no build step, so
// the admission rules are re-stated below. `build/test-browser-bridge.mjs` runs
// BOTH implementations over the same hostile/ordinary URL table so they cannot
// drift apart without a failing test.

import { config } from './config.js'

/** Compatibility hint only; a mismatching revision never rejects a connection. */
const bridgeProtocolRevision = 1

let socket
let profile
let browserSession
let timer
let retryTimer
let ready
let cleanup = Promise.resolve()
let retry = 1000
let stopped = false
let inventoryTimer
let availableTabs = 0
let inventoryGeneration = 0
let inventoryRead = Promise.resolve()
let token = config.token || ''
let port = config.port || 43188
let pairing
let hostCompatibility
const tabRevisions = new Map()
const attached = new Set()
let attachmentWrites = Promise.resolve()
const popupRequests = new Map()
const browser = navigator.userAgent.includes('Edg/') ? 'Edge' : 'Chrome'

function send (message, connection = socket) {
  if (connection?.readyState === WebSocket.OPEN) connection.send(JSON.stringify(message))
}

// ---- the URL policy (mirrors lib/browser/protocol.js) ------------------------------------
//
// Restated, not imported: an extension cannot load a module from outside its own
// folder. `build/test-browser-bridge.mjs` drives both copies over the same table
// of hostile and ordinary URLs, so a drift between them fails a test.

/** A local document that is actually a page. */
const LOCAL_DOCUMENT = /\.(?:html?|xhtml)$/i

function isLoopbackHost (host) {
  const name = String(host ?? '').replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  return name === 'localhost' || name.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(name) ||
    name === '0.0.0.0' || name === '::1' || name === '::'
}

function isWebStore (url) {
  const host = url.hostname.replace(/\.$/, '').toLowerCase()
  if (host === 'chromewebstore.google.com') return true
  if (host === 'chrome.google.com' && /^\/webstore(?:\/|$)/i.test(url.pathname)) return true
  if (host === 'microsoftedge.microsoft.com' && /^\/addons(?:\/|$)/i.test(url.pathname)) return true
  return false
}

/** Is this a local HTML document on THIS machine (no UNC, no directory)? */
function isLocalHtml (url) {
  if (url.hostname !== '') return false
  let pathname
  try { pathname = decodeURIComponent(url.pathname) } catch { return false }
  if (!pathname || pathname.endsWith('/') || pathname.endsWith('\\')) return false
  if (pathname.includes('\0')) return false
  // A bare drive root (`file:///D:`) is a directory, not a document.
  if (/^\/?[a-z]:$/i.test(pathname)) return false
  return LOCAL_DOCUMENT.test(pathname)
}

/**
 * The normalised URL this bridge may report or open, or null.
 *
 * `file` is granted per call: an attachment or openTab never implies a local file
 * page, and listing still requires the user's own browser file-access grant.
 */
function sessionWebUrl (value, { port, file = false } = {}) {
  let url
  try { url = new URL(String(value ?? '')) } catch { return null }
  if (url.username || url.password) return null
  if (url.protocol === 'file:') return file && isLocalHtml(url) ? url : null
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (isWebStore(url)) return null
  if (url.hostname.replace(/\.$/, '').toLowerCase() === 'passwords.google.com') return null
  // The port this bridge is bound to serves the pairing page; it is never a
  // target. The host also guards its own web-server ports (protectedPorts), which
  // it re-checks on every command, so this side only needs its own port.
  const target = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  if (isLoopbackHost(url.hostname) && target === Number(port)) return null
  return url
}

// ---- inventory ---------------------------------------------------------------------------

/**
 * Publish the tabs this bridge may control.
 *
 * A tab is offered when it is not incognito, is a regular http(s) page, or is a
 * local .html document AND the user granted file access in the extension. The
 * bridge re-filters everything it receives, so this keeps the list small rather
 * than being the gate.
 */
function supported (tab) {
  if (tab.incognito) return false
  const url = sessionWebUrl(tab.url, { port, file: fileAccess })
  return url !== null
}

let fileAccess = false

async function inventory ({ icons = true } = {}) {
  void icons
  const connection = socket
  if (!token || connection?.readyState !== WebSocket.OPEN) return
  const published = inventoryRead.then(async () => {
    if (socket !== connection) return
    const generation = ++inventoryGeneration
    fileAccess = await chrome.extension.isAllowedFileSchemeAccess()
    const [allTabs, allWindows] = await Promise.all([
      chrome.tabs.query({}),
      chrome.windows.getAll({ windowTypes: ['normal'] }),
    ])
    if (socket !== connection) return
    const windows = allWindows.filter(window => !window.incognito).map(window => ({ id: window.id }))
    // A tab must belong to a window the host may offer, or the host could be
    // handed an "open here" target it can never use.
    const known = new Set(windows.map(window => window.id))
    const tabs = allTabs.filter(tab => supported(tab) && known.has(tab.windowId))
    availableTabs = tabs.length
    const rows = tabs.map(tab => ({
      id: tab.id,
      title: tab.title,
      url: tab.url,
      windowId: tab.windowId,
      active: tab.active,
      lastAccessed: tab.lastAccessed,
      incognito: false,
      discarded: tab.discarded === true,
      frozen: tab.frozen === true,
      status: tab.status,
      revision: tabRevisions.get(tab.id) || 0,
    }))
    send({ method: 'dsh.inventory', params: { profile, browserSession, browser,
      protocolRevision: bridgeProtocolRevision, extensionVersion: chrome.runtime.getManifest().version,
      windows, tabs: rows } }, connection)
    return { generation }
  })
  inventoryRead = published.catch(() => {})
  await published
}

function scheduleInventory () {
  clearTimeout(inventoryTimer)
  inventoryTimer = setTimeout(() => void inventory().catch(console.warn), 150)
}

// ---- commands ----------------------------------------------------------------------------

async function command (message, connection) {
  const args = message.params || []
  const target = args[0]
  switch (message.method) {
    case 'chrome.debugger.attach': {
      const tab = await chrome.tabs.get(target.tabId)
      fileAccess = await chrome.extension.isAllowedFileSchemeAccess()
      if (!supported(tab)) {
        throw new Error('Use a regular web page, or a local file page with "Allow access to file URLs" enabled')
      }
      if (tab.discarded || tab.frozen || tab.status === 'unloaded') {
        throw new Error('This tab is asleep. Open it to wake it, then reference it again.')
      }
      if (!attached.has(target.tabId)) {
        await chrome.debugger.attach(target, '1.3')
        if (socket !== connection || stopped) {
          await chrome.debugger.detach(target).catch(() => {})
          throw new Error('Browser bridge disconnected during attachment')
        }
        attached.add(target.tabId)
        await rememberAttachments()
        await chrome.action.setBadgeText({ tabId: target.tabId, text: 'DSH' })
        await chrome.action.setBadgeBackgroundColor({ tabId: target.tabId, color: '#237841' })
      }
      return {}
    }
    case 'chrome.debugger.detach':
      if (attached.delete(target.tabId)) {
        await rememberAttachments()
        await chrome.debugger.detach(target).catch(() => {})
        await chrome.action.setBadgeText({ tabId: target.tabId, text: '' }).catch(() => {})
      }
      return {}
    case 'chrome.debugger.sendCommand':
      // The host can only ever reach a tab this extension attached itself.
      if (!attached.has(target.tabId)) throw new Error('Tab is not attached')
      return chrome.debugger.sendCommand(target, args[1], args[2])
    case 'dsh.openTab': {
      // Opening a tab never grants local-file access: an ordinary web URL only.
      const url = sessionWebUrl(args[1], { port, file: false })
      if (!url) throw new Error('A regular HTTP/HTTPS URL without credentials is required')
      const window = await chrome.windows.get(target)
      if (window.incognito || window.type !== 'normal') throw new Error('Select a normal browser window')
      if (socket !== connection || stopped) throw new Error('Browser extension disconnected')
      const tab = await chrome.tabs.create({ windowId: window.id, url: url.href, active: false })
      // Chrome can report only pendingUrl on creation; publish the tab once a
      // supported URL has actually been committed by the browser.
      if (!supported(tab)) {
        await new Promise((resolve, reject) => {
          const finish = callback => value => {
            clearTimeout(deadline)
            chrome.tabs.onUpdated.removeListener(updated)
            chrome.tabs.onRemoved.removeListener(removed)
            callback(value)
          }
          const complete = finish(resolve)
          const fail = finish(reject)
          const committed = current => current.url && current.url !== 'about:blank'
          const updated = (id, _changes, current) => { if (id === tab.id && committed(current)) complete() }
          const removed = id => { if (id === tab.id) fail(new Error('The new browser tab was closed')) }
          const deadline = setTimeout(() => fail(new Error('The new tab did not become ready; it may still be open')), 10000)
          chrome.tabs.onUpdated.addListener(updated)
          chrome.tabs.onRemoved.addListener(removed)
          void chrome.tabs.get(tab.id).then(current => { if (committed(current)) complete() }, fail)
        })
      }
      await inventory()
      return { tabId: tab.id }
    }
    case 'dsh.tabState': {
      // A cheap freshness check for the host's "is this still the page?" probe.
      const tab = await chrome.tabs.get(target).catch(() => undefined)
      if (!tab || tab.incognito || tab.pendingUrl) return {}
      return { title: tab.title, url: tab.url, windowId: tab.windowId, revision: tabRevisions.get(target) || 0 }
    }
    case 'dsh.focus': {
      const tab = await chrome.tabs.get(target)
      if (!supported(tab)) throw new Error('Tab is unsupported')
      await chrome.tabs.update(tab.id, { active: true })
      await chrome.windows.update(tab.windowId, { focused: true })
      return {}
    }
    default: throw new Error('Unsupported browser bridge command')
  }
}

// ---- connection --------------------------------------------------------------------------

function rememberAttachments () {
  const ownedTabs = [...attached]
  attachmentWrites = attachmentWrites.then(() => chrome.storage.session.set({ ownedTabs }))
  return attachmentWrites
}

function disconnect () {
  const connection = socket
  socket = undefined
  pairing = undefined
  hostCompatibility = undefined
  clearInterval(timer)
  clearTimeout(retryTimer)
  clearTimeout(inventoryTimer)
  inventoryRead = Promise.resolve()
  for (const finish of popupRequests.values()) finish({ error: 'DSH 连接已断开' })
  connection?.close()
  const tabIds = [...attached]
  attached.clear()
  cleanup = cleanup.then(async () => {
    await rememberAttachments()
    await Promise.all(tabIds.map(async tabId => {
      await chrome.debugger.detach({ tabId }).catch(() => {})
      await chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {})
    }))
  })
  void updateStatus()
  return cleanup
}

async function updateStatus () {
  const connected = !!token && socket?.readyState === WebSocket.OPEN && !pairing
  const title = stopped ? '已暂停'
    : pairing ? `配对中 · ${pairing.code}`
      : !token ? '未配对' : connected ? '已连接' : '等待 DSH'
  await chrome.action.setTitle({ title: `DSH Browser - ${title}` })
  // A badge holds about four characters, so a six-digit code is shown in the
  // popup and the tooltip; truncating it would defeat the comparison.
  await chrome.action.setBadgeText({ text: pairing ? 'PAIR' : connected || stopped ? '' : 'OFF' })
  await chrome.action.setBadgeBackgroundColor({ color: pairing ? '#b45309' : '#6b7280' })
}

async function connect () {
  await ready
  await cleanup
  if (stopped || (socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState))) return
  clearTimeout(retryTimer)
  // No token means "please pair me"; the bridge answers with a code to compare.
  const protocols = token ? ['dsh-browser-cu', token] : ['dsh-browser-cu']
  const connection = new WebSocket(`ws://127.0.0.1:${port}/extension`, protocols)
  socket = connection
  connection.onopen = () => {
    if (socket !== connection) return connection.close()
    retry = 1000
    pairing = undefined
    void updateStatus()
    if (token) void inventory().catch(console.warn)
    timer = setInterval(() => send({ method: 'dsh.ping' }, connection), 20000)
    if (token) send({ method: 'dsh.ping' }, connection)
  }
  connection.onmessage = async event => {
    if (socket !== connection) return
    let message
    try {
      message = JSON.parse(event.data)
      if (message.method === 'dsh.pong') {
        const version = typeof message.params?.version === 'string' ? message.params.version.slice(0, 40) : 'unknown'
        hostCompatibility = {
          hostVersion: version,
          compatibilityWarning: message.params?.protocolRevision !== bridgeProtocolRevision
            ? '主机与扩展的协议修订不同或主机较旧，请同步更新。'
            : version !== chrome.runtime.getManifest().version ? '主机与扩展版本不同，请同步更新。' : '',
        }
        return
      }
      if (message.method === 'dsh.pairing') {
        pairing = message.params
        void updateStatus()
        return
      }
      if (message.method === 'dsh.paired') {
        token = message.params.token
        port = message.params.port || port
        retry = 1000
        await chrome.storage.local.set({ token, port })
        connection.close()
        return
      }
      if (typeof message.id === 'string' && !message.method) {
        const finish = popupRequests.get(message.id)
        if (finish) finish(message.error ? { error: message.error } : message.result)
        return
      }
      if (!Number.isSafeInteger(message.id)) return
      const result = await command(message, connection)
      send({ id: message.id, result: result ?? {} }, connection)
    } catch (error) { if (message?.id) send({ id: message.id, error: error.message }, connection) }
  }
  connection.onerror = () => {}
  connection.onclose = async () => {
    if (socket !== connection) return
    await disconnect()
    if (!stopped && !socket) {
      retryTimer = setTimeout(() => void connect().catch(console.warn), retry)
      retry = Math.min(30000, retry * 2)
    }
  }
}

// ---- browser events ----------------------------------------------------------------------

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (attached.has(source.tabId)) send({ method: 'chrome.debugger.onEvent', params: [source, method, params] })
})
chrome.debugger.onDetach.addListener((source, reason) => {
  const controlled = attached.delete(source.tabId)
  if (controlled) void rememberAttachments().catch(console.warn)
  void chrome.action.setBadgeText({ tabId: source.tabId, text: '' }).catch(() => {})
  if (controlled) send({ method: 'chrome.debugger.onDetach', params: [source, reason] })
})
chrome.tabs.onUpdated.addListener((tabId, change = {}) => {
  if (change.status === 'loading' || change.url) tabRevisions.set(tabId, (tabRevisions.get(tabId) || 0) + 1)
  scheduleInventory()
})
chrome.tabs.onCreated.addListener(scheduleInventory)
chrome.tabs.onRemoved.addListener(tabId => { tabRevisions.delete(tabId); scheduleInventory() })
chrome.tabs.onActivated.addListener(scheduleInventory)
chrome.tabs.onAttached.addListener(scheduleInventory)
chrome.tabs.onDetached.addListener(scheduleInventory)
chrome.windows.onCreated.addListener(scheduleInventory)
chrome.windows.onRemoved.addListener(scheduleInventory)
const reconnect = () => { void connect().catch(console.warn) }
chrome.runtime.onStartup.addListener(reconnect)
chrome.runtime.onInstalled.addListener(reconnect)
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'reconnect') reconnect() })

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || (sender.url && sender.url !== chrome.runtime.getURL('popup.html'))) return
  if (!['status', 'toggle', 'unpair', 'port', 'setup'].includes(message.type)) return
  void (async () => {
    await ready
    const connected = !!token && socket?.readyState === WebSocket.OPEN && !pairing
    if (message.type === 'setup') {
      await chrome.tabs.create({ url: `http://127.0.0.1:${port}/setup` })
      respond({ ok: true })
      return
    }
    if (message.type === 'status') {
      respond({ connected, availableTabs, controlledTabs: attached.size, stopped, paired: !!token,
        extensionVersion: chrome.runtime.getManifest().version,
        ...(connected ? hostCompatibility : {}),
        pairing: pairing === undefined ? undefined : { code: pairing.code, expiresAt: pairing.expiresAt }, port })
      return
    }
    if (message.type === 'unpair') {
      token = ''
      pairing = undefined
      await chrome.storage.local.remove(['token'])
      await disconnect()
      await connect()
      await updateStatus()
      respond({ ok: true })
      return
    }
    if (message.type === 'port') {
      const next = Number(message.port)
      if (!Number.isSafeInteger(next) || next < 1 || next > 65535) throw new Error('端口必须是 1-65535 之间的整数')
      port = next
      await chrome.storage.local.set({ port })
      await disconnect()
      await connect()
      respond({ ok: true })
      return
    }
    stopped = message.stopped === true
    await chrome.storage.local.set({ stopped })
    if (stopped) await disconnect()
    else await connect()
    await updateStatus()
    respond({ ok: true })
  })().catch(error => respond({ error: error.message }))
  return true
})

// ---- startup -----------------------------------------------------------------------------

// MV3 service workers register listeners synchronously and cannot use top-level
// await, so initialisation is a promise every entry point awaits.
ready = (async () => {
  const stored = await chrome.storage.local.get(['profile', 'stopped', 'token', 'port'])
  profile = stored.profile || crypto.randomUUID()
  // Session storage survives worker suspension but never a full browser restart.
  const session = await chrome.storage.session.get(['browserSession', 'ownedTabs'])
  browserSession = session.browserSession || crypto.randomUUID()
  await chrome.storage.session.set({ browserSession })
  // A worker restart loses its relay and event consumers. Release only sessions
  // this extension recorded AND still owns; `attached` alone would include
  // DevTools and other extensions. sendCommand fails when this extension has no
  // session, which is how ownership is proven rather than assumed.
  const targets = await chrome.debugger.getTargets()
  const previouslyOwned = new Set(Array.isArray(session.ownedTabs) ? session.ownedTabs.filter(Number.isSafeInteger) : [])
  for (const target of targets) {
    if (!target.attached || !previouslyOwned.has(target.tabId)) continue
    const ours = await chrome.debugger.sendCommand({ tabId: target.tabId }, 'Target.getTargetInfo').then(() => true, () => false)
    if (ours) await chrome.debugger.detach({ tabId: target.tabId })
    await chrome.action.setBadgeText({ tabId: target.tabId, text: '' })
  }
  await rememberAttachments()
  stopped = stored.stopped === true
  token = stored.token || config.token || ''
  port = stored.port || config.port || 43188
  await chrome.storage.local.set({ profile })
  if (!await chrome.alarms.get('reconnect')) await chrome.alarms.create('reconnect', { periodInMinutes: 0.5 })
  await updateStatus()
})()
reconnect()
