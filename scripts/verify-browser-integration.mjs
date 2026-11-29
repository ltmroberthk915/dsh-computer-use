// scripts/verify-browser-integration.mjs — the end-to-end acceptance run for browser control.
//
// WHAT THIS IS. One script, one path: it launches its own headless Chromium with the REAL
// unpacked extension from this checkout, pairs the extension the way a human does, and then
// drives the user's existing tab through the real engine over the real relay. Nothing is
// mocked — no stub bridge, no stub page, no stub browser. If a dependency or a browser build
// is missing, the run FAILS and names it; it never skips and never substitutes something else.
//
// ISOLATION. Everything it touches is disposable and its own:
//   * a brand-new Chrome profile inside a scratch directory this script creates, so the
//     user's profile, cookies, history and running browser are never reached;
//   * only this extension is loaded (`--disable-extensions-except` + `--load-extension`);
//     no system extension is installed and nothing is sent off the machine;
//   * the test site is a throwaway server on 127.0.0.1 with an OS-chosen port, and the
//     "login" is a synthetic HttpOnly cookie with a value regenerated every run;
//   * the bridge listens on port 0 (an OS-chosen port) unless --port pins one.
//
// PAIRING IS A HUMAN STEP, SIMULATED — NEVER FORGED. The extension is never handed a token by
// this script: it asks to pair, the script reads the six-digit code out of the extension's own
// popup, waits until the host setup page shows that SAME code in exactly one row, and clicks the
// real allow button of that row. The one browser setting it changes is the port, through the
// extension's own popup — the same control a user would use — and it never injects a token,
// never hand-writes `pairing.json`, and never writes `chrome.storage` directly.
//
// USAGE (the coordinator runs commands; this file never runs itself):
//
//   node scripts/verify-browser-integration.mjs
//   node scripts/verify-browser-integration.mjs --work-dir D:\tmp\e2e --chrome "C:\...\chrome.exe"
//   node scripts/verify-browser-integration.mjs --preflight
//
// OPTIONS
//   --chrome <absolute path>   Chrome/Chromium to drive. Default: playwright-core's own build,
//                              or DSH_BROWSER_E2E_CHROME. Must be a full Chromium build: the
//                              headless shell cannot load extensions.
//   --work-dir <path>          scratch root. Default: DSH_BROWSER_E2E_WORKDIR, else os.tmpdir().
//                              This script still creates a fresh random subdirectory inside it,
//                              because on Windows a profile directly under the default temp
//                              path can trip Chromium's ProcessSingleton.
//   --port <n>                 bridge port. Default 0 (OS-chosen).
//   --timeout <ms>             watchdog for the whole run. Default 300000.
//   --keep                     keep the scratch directory, for inspecting a failure.
//   --preflight                check Node, the runtime and the extension, then exit.
//
// EXIT: 0 only when every assertion below held.
//
// Authorization is exercised, not assumed: every engine call carries a real `pageAccess` guard from
// `lib/browser/access.js`, obtained by citing the tab the way a user's @ does, and the run asserts
// that an uncited reference yields no guard and that the guard refuses the DSH control surface.
//
// WHAT THIS RUN DOES **NOT** COVER — stated here so a green run is never read as more than it is:
//   * The real DSH host process. Loading the package into a profile, the same-origin HTTP route
//     (`/api/computer-use/browser/…`), per-session authorization scoping and the settings client
//     all need a running DSH with its own services. Those are exercised in the coordinator's
//     separate host harness, and their pure logic is unit-tested in build/test-browser-host.mjs
//     (in the reviewed gate). Here the host layer is only checked for being constructible and
//     wired to this bridge.
//   * Annotation, WebMCP, network capture and app management: this partition does not implement
//     them, so there is nothing to verify.
//   * A visible (headed) window. The run asserts it is headless instead, because a verifier must
//     not put a window on the user's screen.

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXTENSION_DIR = path.join(ROOT, 'lib/browser/extension')
const { BrowserBridge } = await import(pathToFileURL(path.join(ROOT, 'lib/browser/bridge.js')).href)
const { BrowserEngine } = await import(pathToFileURL(path.join(ROOT, 'lib/browser/engine.js')).href)
const { BrowserAccess } = await import(pathToFileURL(path.join(ROOT, 'lib/browser/access.js')).href)

const argv = process.argv.slice(2)
const option = name => {
  const index = argv.indexOf(`--${name}`)
  return index < 0 ? undefined : argv[index + 1]
}
const KEEP = argv.includes('--keep')
const PREFLIGHT_ONLY = argv.includes('--preflight')
const RUN_TIMEOUT_MS = Number(option('timeout') ?? 300_000)
const BRIDGE_PORT = Number(option('port') ?? 0)
const WORK_ROOT = path.resolve(option('work-dir') ?? process.env.DSH_BROWSER_E2E_WORKDIR ?? os.tmpdir())

// One run, one synthetic identity. The cookie value is the only secret here, and the point of
// the cookie check below is that it never reaches a tool result.
const RUN_ID = randomBytes(6).toString('hex')
const SESSION_SECRET = randomBytes(18).toString('hex')
const ACCOUNT = 'qa-user'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * The phase currently running.
 *
 * WHY THIS EXISTS: the run has a hard watchdog, and when it fired the log said only "the run
 * exceeded 300000 ms" — nothing about WHICH phase was stuck, so a sporadic hang could not be
 * attributed from the log. Every major phase now announces itself, and both the watchdog and the
 * failure path report the phase they died in.
 */
let STAGE = 'startup'
function stage (name) {
  STAGE = name
  console.log(`INFO stage ${name}`)
}

// Per-phase ceilings. Each is well inside the global watchdog, so a stuck phase fails with its own
// name instead of consuming the whole budget and reporting "exceeded 300000 ms".
const STARTUP_TIMEOUT_MS = Math.min(120_000, Math.floor(RUN_TIMEOUT_MS / 2))
const TOOL_TIMEOUT_MS = Math.min(90_000, Math.floor(RUN_TIMEOUT_MS / 3))
const PAIR_TIMEOUT_MS = Math.min(60_000, Math.floor(RUN_TIMEOUT_MS / 4))

/**
 * Await `promise`, but never longer than `ms`.
 *
 * THE POINT: a verifier must FAIL with a diagnosis, not vanish behind a global watchdog. Several
 * awaits in a run like this have no useful default ceiling — `context.newPage()` and
 * `context.close()` on a wedged browser, a server `close()` waiting for live keep-alive sockets,
 * `page.evaluate()` on an unresponsive renderer — and each of them can hold the process open until
 * the watchdog fires with no idea of where it stopped.
 */
async function bounded (promise, ms, what) {
  let timer
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms during "${STAGE}": ${what}`)), ms)
  })
  try {
    return await Promise.race([promise, expiry])
  } finally {
    clearTimeout(timer)
  }
}

async function waitFor (probe, what, timeout = 30_000) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value) return value
    } catch (error) { last = error }
    await delay(100)
  }
  throw new Error(`timed out after ${timeout} ms during "${STAGE}" waiting for ${what}${last ? `: ${last.message}` : ''}`)
}

/**
 * Run a direct browser-page interaction under a ceiling.
 *
 * The assertions in this run read the page itself (`evaluate`, `locator(...).textContent()`) as the
 * independent witness for what a tool did. Every one of those awaits the renderer, and a wedged
 * renderer — the exact failure a watchdog is supposed to report — leaves them pending for ever.
 * They are not retried or softened; they simply may not outlive the phase budget.
 */
function ui (operation, what) {
  return bounded(Promise.resolve().then(operation), TOOL_TIMEOUT_MS, what)
}

const escapeRegExp = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The CDP commands that actually DRIVE a page.
 *
 * A refusal check must not demand "no CDP at all": detecting a stale snapshot legitimately reads
 * the live document first (`Runtime.evaluate` / `Runtime.callFunctionOn`), and a stray
 * `Runtime.releaseObject` is bookkeeping, not an effect. What must never happen is an INPUT
 * command — a click, a keystroke, a file attach or a navigation. This list mirrors the engine's
 * own `commandSent` filter, so a real dispatch cannot slip past it.
 *
 * ONLY EXISTENCE IS EVER ASSERTED FROM THIS, never a count. One user-level Playwright click
 * becomes several `Input.dispatchMouseEvent` commands (mouseMoved, mousePressed, mouseReleased),
 * and `commandSent` forwards only the method name without params, so the packets cannot be
 * regrouped back into gestures. How many times the user's action really ran is measured in the
 * page (`#save` listener) and on the fixture server, which are the only honest witnesses.
 */
const DRIVING = /^(?:Input\.(?:dispatchMouseEvent|dispatchKeyEvent|insertText|dispatchTouchEvent|dispatchDragEvent)|DOM\.setFileInputFiles|Page\.(?:navigate|navigateToHistoryEntry))$/

const drivingCommands = entries => entries.filter(entry => DRIVING.test(entry.command))

/** The `[ref=eN]` an accessible snapshot prints for one role/name pair. */
function refFor (content, role, name) {
  const pattern = new RegExp(`${escapeRegExp(role)} "${escapeRegExp(name)}" \\[ref=(e\\d+)\\]`)
  return pattern.exec(String(content ?? ''))?.[1]
}

/** The `[ref=fNeN]` a snapshot prints for a control inside an iframe. */
function frameRefFor (content, role, name) {
  const pattern = new RegExp(`${escapeRegExp(role)} "${escapeRegExp(name)}" \\[ref=(f\\d+e\\d+)\\]`)
  return pattern.exec(String(content ?? ''))?.[1]
}

function pngSize (buffer) {
  assert.equal(buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'a capture must be a PNG')
  assert.equal(buffer.subarray(12, 16).toString('ascii'), 'IHDR', 'the PNG must start with an IHDR chunk')
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

// ---------------------------------------------------------------------------------------------
// the throwaway site: synthetic login, a real form, an iframe, a long page and a second page
// ---------------------------------------------------------------------------------------------

const html = (title, body, script = '') =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  '<style>body{font:15px/1.6 system-ui,sans-serif;margin:24px}' +
  'button{font:inherit;padding:6px 12px}</style>' +
  `${body}${script ? `<script>${script}</script>` : ''}`

function buildSite () {
  const state = { signedIn: 0, mutations: 0 }
  const isSignedIn = request => String(request.headers.cookie ?? '').split(/;\s*/)
    .some(pair => pair === `e2e_session=${SESSION_SECRET}`)

  const routes = {
    '/': () => html('DSH Browser E2E',
      `<h1>Browser integration fixture</h1>
       <p id="account">__ACCOUNT__</p>
       <label>Name <input id="name" autocomplete="off"></label>
       <button id="save">Save</button> <output id="out"></output>
       <p id="live"></p>
       <iframe id="frame" src="/frame" width="420" height="120"></iframe>`,
      `window.saveClicks = 0;
       document.querySelector('#save').onclick = () => {
         // The page and the server each count the effect, so "nothing happened" can be proved
         // outside the tool result.
         window.saveClicks += 1;
         document.querySelector('#out').textContent = 'Saved ' + document.querySelector('#name').value;
         fetch('/mutate?via=save').catch(() => {});
       };
       document.querySelector('#live').textContent = 'LIVE-' + Math.random().toString(16).slice(2, 12);`),
    '/second': () => html('Second fixture page',
      `<h1>Unrelated tab</h1><label>Note <input id="note" autocomplete="off"></label>
       <button id="mark">Mark</button> <output id="marked"></output>`,
      `document.querySelector('#mark').onclick = () => {
         document.querySelector('#marked').textContent = 'Marked ' + document.querySelector('#note').value;
       };`),
    '/frame': () => html('Frame fixture',
      `<button id="frame-btn" onclick="this.textContent='Frame clicked'">Frame button</button>`),
    '/long': () => html('Long fixture page',
      `<h1>Long list</h1><ul>${Array.from({ length: 200 },
        (_, index) => `<li>Row ${String(index + 1).padStart(3, '0')} — pagination line ${RUN_ID}</li>`).join('')}</ul>`),
  }

  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://127.0.0.1')
    // The synthetic login: the site issues its own HttpOnly cookie and renders from it.
    // Page script cannot read the value, and neither can any tool.
    if (!String(request.headers.cookie ?? '').includes('e2e_session=')) {
      response.setHeader('Set-Cookie', `e2e_session=${SESSION_SECRET}; HttpOnly; Path=/; SameSite=Lax`)
    }
    // A server-side counter of real mutations: a click that landed cannot hide here.
    if (pathname === '/mutate') {
      state.mutations += 1
      response.writeHead(204).end()
      return
    }
    const authenticated = isSignedIn(request)
    if (authenticated) state.signedIn += 1
    const render = routes[pathname]
    if (!render) { response.writeHead(404).end('not found'); return }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    response.end(render().replace('__ACCOUNT__',
      authenticated ? `Signed in as ${ACCOUNT}` : 'Not signed in'))
  })
  return { server, state }
}

// ---------------------------------------------------------------------------------------------
// extension plumbing
// ---------------------------------------------------------------------------------------------

/** The id of the extension the browser actually loaded. */
async function extensionId (context) {
  // A browser that launched without our extension never emits the event, so the wait is bounded
  // rather than relying on Playwright's own default.
  const worker = context.serviceWorkers()[0] ??
    await bounded(context.waitForEvent('serviceworker', { timeout: 30_000 }), 35_000,
      'the extension service worker to register')
  return new URL(worker.url()).host
}

/** Point the extension at this run's bridge port through its own popup, as a user would. */
async function setExtensionPort (context, id, port) {
  const popup = await bounded(context.newPage(), 30_000, 'the extension popup page')
  try {
    await bounded(popup.goto(`chrome-extension://${id}/popup.html`, { waitUntil: 'domcontentloaded' }), 30_000,
      'the extension popup to open')
    await bounded(popup.locator('details > summary').first().click(), 30_000, 'the popup connection settings to expand')
    await bounded(popup.fill('#port', String(port)), 30_000, 'the popup port field')
    await bounded(popup.click('#save-port'), 30_000, 'the popup port save button')
    await bounded(popup.waitForFunction(value => document.querySelector('#port')?.value === String(value), port),
      30_000, 'the popup to store the port')
  } finally {
    // Closing the popup is itself unbounded by default; a control page that hangs must not stop the
    // run from reporting.
    await bounded(popup.close(), 15_000, 'the extension popup to close').catch(() => {})
  }
}

/**
 * The six-digit code the extension is currently showing.
 *
 * The popup refreshes its status on load and only keeps polling while it is visible; a
 * background tab may therefore never update. Reopening it until the code appears is what a
 * user glancing at the toolbar repeatedly would do, and it cannot fabricate a code.
 */
async function readExtensionCode (context, id) {
  const deadline = Date.now() + 30_000
  let last
  while (Date.now() < deadline) {
    const popup = await bounded(context.newPage(), 30_000, 'a popup page to read the pairing code')
    try {
      await bounded(popup.goto(`chrome-extension://${id}/popup.html`, { waitUntil: 'domcontentloaded' }), 30_000,
        'the popup to open while reading the code')
      const value = ((await bounded(popup.locator('#code').textContent().catch(() => ''), 15_000,
        'the pairing code to be readable')) ?? '').trim()
      if (/^\d{6}$/.test(value)) return value
      last = `the popup showed "${value}"`
    } finally {
      await bounded(popup.close(), 15_000, 'the popup to close').catch(() => {})
    }
    await delay(300)
  }
  throw new Error(`the extension never displayed a six-digit pairing code (${last}) during "${STAGE}". ` +
    'It never reached this bridge — check that the popup port was saved and that the bridge is listening.')
}

/**
 * Approve the pending request the way a human does: find the setup row that shows the code the
 * extension is displaying, then click that row's allow button.
 */
async function approve (context, bridge, code) {
  const page = await bounded(context.newPage(), 30_000, 'the setup page')
  try {
    await bounded(page.goto(bridge.approvalUrl('setup'), { waitUntil: 'domcontentloaded' }), 30_000,
      'the setup page to open')
    const row = page.locator('li').filter({ hasText: code })
    await waitFor(async () => (await row.count()) === 1, `exactly one setup row showing code ${code}`, 20_000)
    const allow = row.first().locator('button[value="allow"]')
    // The page enables it after exchanging its one-time invitation; clicking a disabled button
    // would silently do nothing.
    await waitFor(async () => allow.isEnabled().catch(() => false), 'the setup allow button to enable', 20_000)
    await bounded(Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
      allow.click(),
    ]), 30_000, 'the approval to be submitted')
  } finally {
    await bounded(page.close(), 15_000, 'the setup page to close').catch(() => {})
  }
}

// ---------------------------------------------------------------------------------------------
// the run
// ---------------------------------------------------------------------------------------------

let scratch, site, bridge, context
const toolOutputs = []
const sent = []

const watchdog = setTimeout(() => {
  console.error(`FAIL the run exceeded ${RUN_TIMEOUT_MS} ms during stage "${STAGE}"`)
  console.log(JSON.stringify({ suite: 'verify-browser-integration', ok: false, stage: STAGE,
    error: `watchdog: the run exceeded ${RUN_TIMEOUT_MS} ms` }))
  process.exit(2)
}, RUN_TIMEOUT_MS)
watchdog.unref?.()

try {
  stage('preflight')
  const manifest = JSON.parse(await readFile(path.join(EXTENSION_DIR, 'manifest.json'), 'utf8'))
  assert.equal(manifest.manifest_version, 3, 'the companion extension must be Manifest V3')
  for (const permission of ['debugger', 'tabs', 'storage']) {
    assert.ok(manifest.permissions.includes(permission), `the extension must request "${permission}"`)
  }
  const configuredChrome = option('chrome') ?? process.env.DSH_BROWSER_E2E_CHROME
  if (configuredChrome !== undefined) {
    assert.ok(path.isAbsolute(configuredChrome),
      `--chrome / DSH_BROWSER_E2E_CHROME must be an absolute path, got "${configuredChrome}"`)
    assert.ok(existsSync(configuredChrome), `the configured Chrome executable does not exist: ${configuredChrome}`)
  }
  // Playwright's registry is the fallback; a runtime with no browser installed throws here, so
  // the message below (not Playwright's) is what the operator reads.
  let registered
  try { registered = chromium.executablePath() } catch { registered = undefined }
  const chrome = configuredChrome ?? registered
  assert.ok(chrome && existsSync(chrome),
    'no Chrome/Chromium build was found. Pass --chrome "<absolute path to chrome.exe>" (or set ' +
    'DSH_BROWSER_E2E_CHROME). The bundled headless shell cannot load an extension, so a full ' +
    `Chromium or Chrome for Testing build is required.${registered ? ` Playwright reported ${registered}, which does not exist.` : ''}`)
  assert.ok((await stat(chrome)).size > 1_000_000, `the Chrome executable looks truncated: ${chrome}`)
  console.log(`INFO chrome ${chrome}`)
  console.log(`INFO extension ${EXTENSION_DIR}`)

  if (PREFLIGHT_ONLY) {
    console.log('PREFLIGHT OK: Node, playwright-core, the extension and Chrome are all present.')
    console.log(JSON.stringify({ suite: 'verify-browser-integration', mode: 'preflight', ok: true, chrome }))
    process.exitCode = 0
  } else {
    stage('fixture')
    const fixture = buildSite()
    site = fixture.server
    const sitePort = await bounded(
      new Promise(resolve => site.listen(0, '127.0.0.1', () => resolve(site.address().port))),
      10_000, 'the fixture server to bind a loopback port')
    const siteUrl = `http://127.0.0.1:${sitePort}`

    await mkdir(WORK_ROOT, { recursive: true })
    scratch = await mkdtemp(path.join(WORK_ROOT, 'dsh-browser-e2e-'))

    stage('bridge-start')
    bridge = new BrowserBridge({
      home: path.join(scratch, 'bridge'),
      port: BRIDGE_PORT,
      extensionSource: EXTENSION_DIR,
      idleTimeoutMs: 5_000,
    })
    bridge.playwright = { chromium }
    await bounded(bridge.start(), STARTUP_TIMEOUT_MS, 'the bridge to start listening')
    console.log(`INFO bridge 127.0.0.1:${bridge.port}`)

    const profile = path.join(scratch, 'profile')
    await mkdir(profile)

    stage('browser-launch')
    context = await bounded(chromium.launchPersistentContext(profile, {
      headless: true,
      executablePath: chrome,
      // Playwright disables extensions by default; the unpacked extension needs them back on.
      ignoreDefaultArgs: ['--disable-extensions'],
      viewport: { width: 1280, height: 720 },
      args: [
        '--headless=new',
        `--disable-extensions-except=${EXTENSION_DIR}`,
        `--load-extension=${EXTENSION_DIR}`,
        `--explicitly-allowed-ports=${sitePort},${bridge.port}`,
      ],
    }), STARTUP_TIMEOUT_MS, 'the browser to launch')
    const browserVersion = await bounded(
      (context.pages()[0] ?? await bounded(context.newPage(), STARTUP_TIMEOUT_MS, 'an initial page'))
        .evaluate(() => navigator.userAgent),
      STARTUP_TIMEOUT_MS, 'the browser to answer about itself')
    assert.match(browserVersion, /HeadlessChrome/, `the run must be headless so no window appears: ${browserVersion}`)

    stage('extension-load')
    const id = await extensionId(context)
    console.log(`INFO extension id ${id}`)

    // Two ordinary tabs already exist, as they would in the user's browser.
    stage('tabs')
    const page = context.pages()[0] ?? await bounded(context.newPage(), STARTUP_TIMEOUT_MS, 'the fixture tab')
    await bounded(page.goto(`${siteUrl}/`, { waitUntil: 'domcontentloaded' }), STARTUP_TIMEOUT_MS, 'the fixture page to load')
    const anonymous = await ui(() => page.locator('#account').textContent(), 'the fixture page to render')
    // The first request is what issues the HttpOnly cookie; the next one presents it.
    await bounded(page.reload({ waitUntil: 'domcontentloaded' }), STARTUP_TIMEOUT_MS, 'the fixture page to reload')
    assert.equal(anonymous, 'Not signed in', 'the first visit must be anonymous before the cookie exists')
    assert.equal(await ui(() => page.locator('#account').textContent(), 'the authenticated page to render'),
      `Signed in as ${ACCOUNT}`,
      'presenting the synthetic HttpOnly cookie must authenticate the fixture page')
    const second = await bounded(context.newPage(), STARTUP_TIMEOUT_MS, 'the second fixture tab')
    await bounded(second.goto(`${siteUrl}/second`, { waitUntil: 'domcontentloaded' }), STARTUP_TIMEOUT_MS,
      'the second fixture page to load')
    const marker = await ui(() => page.locator('#live').textContent(), 'the per-load marker to render')
    assert.match(marker, /^LIVE-/, 'the fixture must generate a per-load marker')

    // ---- pairing: code from the extension popup, matched on the host setup page ------------
    stage('pair')
    await setExtensionPort(context, id, bridge.port)
    await waitFor(() => bridge.pairings.list()[0], 'the extension to ask this bridge to pair', PAIR_TIMEOUT_MS)
    const shown = await readExtensionCode(context, id)
    // Compare against the CURRENT pending set, not a captured snapshot: the extension may drop and
    // re-request pairing, which mints a new code and is not a failure.
    const pending = bridge.pairings.list().find(entry => entry.code === shown)
    assert.ok(pending, `the code the extension shows (${shown}) must be pending on this bridge; ` +
      `pending now: ${JSON.stringify(bridge.pairings.list())}`)
    await approve(context, bridge, shown)
    await waitFor(() => bridge.profiles.size === 1, 'the extension to connect after approval', PAIR_TIMEOUT_MS)
    assert.equal(bridge.pairings.list().length, 0, 'an approved request must be consumed, not left pending')

    // ---- discovery: the user's own tabs, exactly once each ---------------------------------
    stage('discovery')
    const tabs = await waitFor(() => {
      const rows = bridge.list()
      return rows.some(row => row.url === `${siteUrl}/`) && rows.some(row => row.url === `${siteUrl}/second`)
        ? rows : undefined
    }, 'the open fixture tabs to appear in the inventory', PAIR_TIMEOUT_MS)
    const [mainTab] = tabs.filter(row => row.url === `${siteUrl}/`)
    const [secondTab] = tabs.filter(row => row.url === `${siteUrl}/second`)
    assert.ok(mainTab && secondTab, `both fixture tabs must be listed: ${JSON.stringify(tabs)}`)
    assert.match(mainTab.ref, /^dsh-browser:\/\/[a-z0-9-]+\/\d+$/i, 'inventory rows carry dsh-browser refs')
    assert.equal(tabs.filter(row => row.url === `${siteUrl}/`).length, 1, 'each tab is listed exactly once')
    assert.equal(tabs.some(row => row.url.includes(`:${bridge.port}/`)), false,
      'the bridge\'s own setup page must never be offered as a tab')
    const ref = mainTab.ref
    const tabId = mainTab.id
    const windowId = mainTab.windowId

    // ---- the engine, over the real relay ---------------------------------------------------
    stage('engine')
    const engine = new BrowserEngine(bridge, { artifactDir: path.join(scratch, 'captures') })
    bridge.on('commandSent', (target, command) => sent.push({ target, command }))

    // AUTHORIZATION IS PART OF THE RUN, NOT SKIPPED. The engine only enforces the conversation's
    // grant when it is handed a `pageAccess` guard (engine.js uses `pageAccess?.` everywhere), so a
    // run that omits it would prove the transport but silently skip the authorization path. This
    // uses the partition's real BrowserAccess: the human "cites" the tab with @, and every read/act
    // then carries the guard that pins the page, the origin and the abort signal.
    const access = new BrowserAccess({ bridge, guardedPorts: [bridge.port] })
    const sessionId = `verify-${RUN_ID}`
    const cited = access.cite({ sessionId, refs: [ref, secondTab.ref],
      text: `@[fixture](${ref}) @[second](${secondTab.ref})` })
    assert.deepEqual([...cited.granted].sort(), [ref, secondTab.ref].sort(), 'both cited tabs must be granted')
    assert.deepEqual(cited.refused, [])
    const guard = access.pageAccess({ sessionId, ref })
    const secondGuard = access.pageAccess({ sessionId, ref: secondTab.ref })
    assert.equal(guard.ref, ref)
    assert.equal(guard.signal.aborted, false)
    // A reference that was never cited has no guard, which is what makes an omission detectable.
    assert.throws(() => access.pageAccess({ sessionId, ref: `${ref}9` }), /revoked/i,
      'an uncited reference must not produce a usable guard')
    // The guard itself refuses the DSH control surface: a tab sitting on this bridge's own port is
    // never a browser target, and the engine would be driving it through this exact guard.
    assert.throws(() => guard.assertUrl(`http://127.0.0.1:${bridge.port}/setup`),
      /DSH control surface|never a browser target/i,
      'the bridge\'s own setup page must be refused by the granted guard')
    assert.equal(guard.assertUrl(`${siteUrl}/`), true, 'the cited fixture page must remain admissible')

    const tool = async run => {
      // Every engine call goes through a real relay to a real browser, so a wedged renderer or a
      // dropped socket can leave one pending forever. Bound it to the phase budget and name the
      // stage in the error.
      const result = await bounded(run(), TOOL_TIMEOUT_MS, 'an engine tool call')
      toolOutputs.push(JSON.stringify(result ?? null))
      return result
    }

    // read: real live DOM, not a cached fixture
    stage('read')
    const read = await tool(() => engine.read(ref, { limit: 8000, pageAccess: guard }, guard.signal))
    assert.equal(read.tab, ref)
    assert.equal(read.url, `${siteUrl}/`)
    assert.match(read.content, new RegExp(marker), 'the read must contain the live per-load marker')
    assert.match(read.content, /Browser integration fixture/)

    // the HttpOnly login cookie works for the site and never shows up in a tool value
    assert.ok(fixture.state.signedIn > 0, 'the fixture must have authenticated a request by cookie')
    assert.equal(await ui(() => page.evaluate(() => document.cookie), 'the page cookie store to be readable'), '',
      'the session cookie is HttpOnly, so page script must not be able to read it')
    for (const value of toolOutputs) {
      assert.equal(value.includes(SESSION_SECRET), false, 'no tool value may contain the cookie value')
      assert.equal(value.includes('e2e_session'), false, 'no tool value may contain the cookie name')
    }

    // act: fill + click, dispatched to the browser, then verified in the page and by a re-read
    stage('act')
    const nameRef = refFor(read.content, 'textbox', 'Name')
    const saveRef = refFor(read.content, 'button', 'Save')
    assert.ok(nameRef && saveRef, `the snapshot must expose the form controls: ${read.content}`)
    const acted = await tool(() => engine.act(ref, { snapshot: read.snapshot, pageAccess: guard, steps: [
      { op: 'fill', ref: nameRef, value: 'E2E' },
      { op: 'click', ref: saveRef },
    ] }))
    assert.equal(acted.completed.length, 2)
    assert.equal(await ui(() => page.locator('#out').textContent(), 'the click to reach the page handler'), 'Saved E2E',
      'the click must run the page handler')
    // The page's own listener and the fixture server are the authorities on "one click happened";
    // the CDP stream is only checked for the existence of a mouse dispatch, never its packet count.
    assert.equal(await ui(() => page.evaluate(() => window.saveClicks), 'the page click counter'), 1,
      'the handler must run exactly once')
    await waitFor(() => fixture.state.mutations >= 1, 'the page\'s handler to reach the fixture server')
    assert.match((await tool(() => engine.read(ref, { limit: 4000, pageAccess: guard }))).content, /Saved E2E/)
    assert.equal(drivingCommands(sent).some(entry => entry.command === 'Input.dispatchMouseEvent'), true,
      'the click must have been dispatched to the browser, not simulated in-process')

    // iframe
    stage('iframe')
    const framed = await tool(() => engine.read(ref, { limit: 8000, pageAccess: guard }))
    assert.match(framed.content, /Frame button/, 'the read must include iframe content')
    const framedRef = frameRefFor(framed.content, 'button', 'Frame button')
    const framedStep = framedRef ? { op: 'click', ref: framedRef } : { op: 'click', frame: '#frame', selector: '#frame-btn' }
    assert.equal((await tool(() => engine.act(ref, { snapshot: framed.snapshot, pageAccess: guard, steps: [framedStep] }))).completed.length, 1)
    await waitFor(async () => (await page.frameLocator('#frame').locator('#frame-btn').textContent()) === 'Frame clicked',
      'the iframe handler to run', TOOL_TIMEOUT_MS)

    // identity: same tab, same window, no tab created or closed
    const after = bridge.list()
    const nowMain = after.find(row => row.url === `${siteUrl}/`)
    const nowSecond = after.find(row => row.url === `${siteUrl}/second`)
    assert.ok(nowMain && nowSecond, `both tabs must still be listed: ${JSON.stringify(after)}`)
    assert.equal(nowMain.id, tabId, 'the tab id must not change')
    assert.equal(nowMain.windowId, windowId, 'the window must not change')
    assert.equal(nowSecond.id, secondTab.id, 'the other tab keeps its id')
    assert.equal(drivingCommands(sent).every(entry => entry.target === ref), true,
      'only the referenced tab may be driven')
    assert.equal(sent.some(entry => /Target\.(createTarget|closeTarget)/.test(entry.command)), false,
      'the bridge may never open or close a tab')
    assert.equal(page.isClosed(), false)

    // state that must be preserved: an unsubmitted form and a second tab's own state
    stage('state')
    await ui(() => page.locator('#name').fill(`draft-${RUN_ID}`), 'the draft field to accept input')
    await ui(() => second.locator('#note').fill(`second-${RUN_ID}`), 'the second tab field to accept input')
    await tool(() => engine.read(ref, { limit: 4000, pageAccess: guard }))
    await tool(() => engine.capture(ref, { pageAccess: guard }))
    assert.match((await tool(() => engine.read(secondTab.ref, { limit: 4000, pageAccess: secondGuard }))).content, /Unrelated tab/)
    assert.equal(await ui(() => page.locator('#name').inputValue(), 'the draft field value'),
      `draft-${RUN_ID}`,
      'reading a tab must not reset an unsubmitted form field')
    // `#out` still shows the result of the one click above: reading must not re-run the handler.
    assert.equal(await ui(() => page.locator('#out').textContent(), 'the earlier click result'), 'Saved E2E',
      'reading a tab must not re-submit or re-run the page handler')
    assert.equal(await ui(() => second.locator('#note').inputValue(), 'the second tab field value'),
      `second-${RUN_ID}`,
      'working on one tab must not disturb another tab')
    assert.equal(await ui(() => second.locator('#marked').textContent(), 'the second tab result area'), '',
      'the second form must stay unsubmitted')

    // pagination through a cursor, without duplicating content
    stage('pagination')
    const before = await tool(() => engine.read(ref, { limit: 4000, pageAccess: guard }))
    await tool(() => engine.act(ref, { snapshot: before.snapshot, pageAccess: guard,
      steps: [{ op: 'navigate', value: `${siteUrl}/long` }] }))
    const first = await tool(() => engine.read(ref, { limit: 600, pageAccess: guard }))
    assert.ok(first.cursor, 'a 600-character read of a long page must return a cursor')
    const chunks = [first.content]
    let pages = 0
    for (let cursor = first.cursor; cursor;) {
      assert.ok(pages++ < 100, 'pagination must terminate')
      const next = await tool(() => engine.read(ref, { cursor, pageAccess: guard }))
      assert.equal(next.snapshot, first.snapshot, 'a cursor page must continue the same snapshot')
      chunks.push(next.content)
      cursor = next.cursor
    }
    const whole = chunks.join('')
    assert.match(whole, /Row 001/)
    assert.match(whole, /Row 200/, 'pagination must reach the end of the list')
    assert.equal((whole.match(/Row 200/g) ?? []).length, 1, 'pagination must not repeat content')

    // full-page PNG on disk
    stage('capture')
    const capture = await tool(() => engine.capture(ref, { fullPage: true, pageAccess: guard }))
    assert.ok(path.isAbsolute(capture.path) && capture.path.endsWith('.png'))
    const image = pngSize(await readFile(capture.path))
    const viewport = await ui(() => page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
      'the viewport size')
    assert.equal(image.width, viewport.width)
    assert.ok(image.height > viewport.height, `a full-page PNG must be taller than ${viewport.height} px, got ${image.height}`)

    // a stale snapshot is refused, and nothing is DRIVEN (read-only CDP is expected)
    stage('stale')
    await bounded(page.goto(`${siteUrl}/`, { waitUntil: 'domcontentloaded' }), TOOL_TIMEOUT_MS, 'the fixture page to reset')
    const stale = await tool(() => engine.read(ref, { limit: 4000, pageAccess: guard }))
    await bounded(page.reload({ waitUntil: 'domcontentloaded' }), TOOL_TIMEOUT_MS, 'the fixture page to reload for the stale check')
    const mutationsBefore = fixture.state.mutations
    const clicksBefore = await ui(() => page.evaluate(() => window.saveClicks ?? 0), 'the pre-refusal click counter')
    const sentBefore = sent.length
    await assert.rejects(() => engine.act(ref, { snapshot: stale.snapshot, pageAccess: guard,
      steps: [{ op: 'click', selector: '#save' }] }),
      /stale/i, 'acting on a snapshot taken before the reload must be refused')
    // 1. no INPUT command was dispatched. Reading the live document to detect staleness is not a
    //    side effect, so only driving commands are filtered out of this check.
    assert.deepEqual(drivingCommands(sent.slice(sentBefore)), [],
      'a refused action must dispatch no input, file or navigation command')
    // 2. the page itself is untouched: the handler did not run and the field kept its value.
    assert.equal(await ui(() => page.locator('#out').textContent(), 'the result area after a refusal'), '',
      'a refused action must not have clicked anything')
    assert.equal(await ui(() => page.locator('#name').inputValue(), 'the field value after a refusal'), '',
      'a refused action must not have typed anything')
    assert.equal(await ui(() => page.evaluate(() => window.saveClicks ?? 0), 'the post-refusal click counter'),
      clicksBefore,
      'the button handler must not have run for a refused action')
    // 3. the server saw no mutation, which a click could not hide from.
    await delay(200)
    assert.equal(fixture.state.mutations, mutationsBefore,
      'a refused action must not reach the server')

    // disconnect: in-flight work fails, the tab stays usable, the port is released
    stage('disconnect')
    const bridgePort = bridge.port
    await bounded(bridge.close(), TOOL_TIMEOUT_MS, 'the bridge to close')
    assert.equal(bridge.relays.size, 0, 'closing the bridge must drop every relay')
    // The listener is gone, so the relay cannot be opened again: the read must fail rather than
    // hand back a stale page. Which of the three real paths reports it depends on how far the
    // teardown got (profile already dropped, socket closed, or connect refused), so all are accepted.
    await assert.rejects(() => engine.read(ref, { limit: 2000, pageAccess: guard }),
      /ECONNREFUSED|ECONNRESET|disconnect|offline|not connected|closed|stopped|WebSocket|socket hang up|authorized window|revoked/i,
      'a read after the bridge closes must fail instead of returning a page')
    // Losing the browser profile revokes the conversation's grant, exactly as it does for a user who
    // closes the browser window: the OLD guard must be dead, not merely unusable by luck.
    await waitFor(() => guard.signal.aborted, 'the old conversation grant to be revoked on disconnect', TOOL_TIMEOUT_MS)
    assert.equal(guard.signal.reason?.code, 'BROWSER_ACCESS_CHANGED',
      'a dropped browser profile must revoke with BROWSER_ACCESS_CHANGED')
    assert.throws(() => guard.assertUrl(`${siteUrl}/`),
      error => error?.code === 'BROWSER_ACCESS_CHANGED',
      'a revoked guard must refuse its own page rather than keep authorising it')
    assert.equal(access.refs(sessionId).has(ref), false, 'the revoked tab must leave the session\'s grant set')
    // An unsubmitted form field set BEFORE the disconnect must still be there afterwards: this is the
    // user's own page and nothing in a reconnect may reload, reset or re-submit it.
    const draftAcrossReconnect = `kept-${RUN_ID}`
    await bounded(page.locator('#name').fill(draftAcrossReconnect), TOOL_TIMEOUT_MS, 'the draft field to accept input')
    assert.equal(await ui(() => page.locator('#name').inputValue(), 'the pre-disconnect draft value'),
      draftAcrossReconnect,
      'closing the bridge must leave the user\'s tab open and usable')
    // The port probe is bounded: `listen` on a port still held never calls back, and an unbounded
    // await there would burn the whole watchdog with no diagnosis.
    const rebound = await bounded(new Promise(resolve => {
      const probe = createNetServer()
      probe.once('error', () => resolve(false))
      probe.listen(bridgePort, '127.0.0.1', () => probe.close(() => resolve(true)))
    }), TOOL_TIMEOUT_MS, 'the released bridge port to be re-bindable')
    assert.equal(rebound, true, 'the bridge must release its port on close')

    // reconnect: the already-paired extension comes back without pairing again
    stage('reconnect')
    bridge = new BrowserBridge({ home: path.join(scratch, 'bridge'), port: bridgePort,
      extensionSource: EXTENSION_DIR, idleTimeoutMs: 5_000 })
    bridge.playwright = { chromium }
    bridge.on('commandSent', (target, command) => sent.push({ target, command }))
    await bounded(bridge.start(), STARTUP_TIMEOUT_MS, 'the restarted bridge to listen')
    // The extension retries with exponential backoff (up to 30 s), so give it room to come back.
    await waitFor(() => bridge.list().some(row => row.ref === ref), 'the paired extension to reconnect', 75_000)
    assert.equal(bridge.pairings.list().length, 0, 'an already-paired browser must not ask to pair again')

    // The user cites the SAME tab again in the new conversation state. This is not a workaround for
    // the revoked guard: authorization belongs to a live session bound to a live profile, so a new
    // bridge (new profile, new AbortSignal) legitimately needs a new citation.
    const nextAccess = new BrowserAccess({ bridge, guardedPorts: [bridge.port] })
    const nextSession = `verify-${RUN_ID}-re`
    const recitation = nextAccess.cite({ sessionId: nextSession, refs: [ref], text: `@[fixture](${ref})` })
    assert.deepEqual(recitation.granted, [ref], 're-citing the same tab on the new bridge must grant it')
    const nextGuard = nextAccess.pageAccess({ sessionId: nextSession, ref })
    assert.equal(nextGuard.signal.aborted, false, 'the new grant must be live')

    // A fresh engine for the new bridge: the previous one still names the closed one.
    stage('reconnect-read')
    const reconnected = new BrowserEngine(bridge, { artifactDir: path.join(scratch, 'captures') })
    assert.match((await tool(() => reconnected.read(ref, { limit: 4000, pageAccess: nextGuard }))).content, /Browser integration fixture/,
      'the same tab reference must resolve after the bridge restarts')
    assert.equal(await ui(() => page.locator('#name').inputValue(), 'the post-reconnect draft value'),
      draftAcrossReconnect,
      'reconnecting must not reload or reset the page; the pre-disconnect draft must survive')

    // The host layer this partition exposes to the plugin entry (lib/index.js): constructible and
    // wired to a bridge. Route dispatch, DSH same-origin enforcement and per-session scoping need a
    // real DSH process and its services, so they are NOT covered here — see the coverage note at
    // the top of this file. A bridge of its own keeps this check independent of the live run, whose
    // engine and relay must stay untouched until cleanup.
    stage('host-wiring')
    const { BrowserHost } = await import(pathToFileURL(path.join(ROOT, 'lib/browser/host.js')).href)
    assert.equal(typeof BrowserHost, 'function', 'lib/browser/host.js must export the BrowserHost class')
    const hostBridge = new BrowserBridge({ home: path.join(scratch, 'host-bridge'), port: 0,
      extensionSource: EXTENSION_DIR })
    const host = new BrowserHost({ bridge: hostBridge, ctx: {}, config: {}, log: null,
      artifacts: path.join(scratch, 'captures') })
    assert.equal(host.bridge, hostBridge, 'the host must drive the bridge it was given')
    assert.equal(typeof host.list, 'function', 'the host must expose the tab list the sidebar shows')
    assert.equal(typeof host.accessState, 'function', 'the host must expose per-session access state')
    assert.equal(typeof host.close, 'function', 'the host must expose a shutdown entry')
    host.close()

    stage('done')
    console.log(`\nPASS real browser: headless Chromium with the unpacked extension, human pairing, ` +
      'inventory discovery, read, DOM actions with verified results, iframe, pagination, full-page PNG, ' +
      'cookie isolation, form/tab state preserved, stale rejection, disconnect and reconnect.')
    console.log(JSON.stringify({ suite: 'verify-browser-integration', ok: true, chrome, extension: EXTENSION_DIR }))
  }
} catch (error) {
  console.error(`\nFAILED during stage "${STAGE}": ${error?.message ?? error}`)
  if (typeof error?.stack === 'string') console.error(error.stack.split('\n').slice(0, 6).join('\n'))
  console.log(JSON.stringify({ suite: 'verify-browser-integration', ok: false, stage: STAGE,
    error: String(error?.message ?? error) }))
  process.exitCode = 1
} finally {
  // CLEANUP IS BOUNDED PER STEP. A wedged browser or a keep-alive socket still held by the fixture
  // server can make any of these never call back, and the whole point of this block is to leave the
  // process able to report its own result — an unbounded `await` here is exactly how a run that
  // already decided to fail dies at the watchdog with no output.
  stage('cleanup')
  try { if (bridge?.started) await bounded(bridge.close(), 20_000, 'the bridge to close') } catch { /* already closed */ }
  try { if (context) await bounded(context.close(), 30_000, 'the browser to close') } catch { /* already closed */ }
  try {
    if (site?.listening) {
      // `server.close` only stops accepting and waits for live sockets. The fixture page may still
      // hold a keep-alive connection, so the callback can be postponed indefinitely; close idle
      // connections first and give the rest a hard deadline.
      site.closeIdleConnections?.()
      site.closeAllConnections?.()
      await bounded(new Promise(resolve => site.close(resolve)), 10_000, 'the fixture server to close')
    }
  } catch { /* already closed */ }
  if (scratch) {
    if (KEEP) console.log(`INFO kept ${scratch}`)
    // Only the directory this run created, and only after proving where it is.
    else if (path.dirname(path.resolve(scratch)) === path.resolve(WORK_ROOT) &&
      path.basename(scratch).startsWith('dsh-browser-e2e-')) {
      // Chromium can still hold its profile briefly after close(); that must not mask the result.
      try { await bounded(rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }),
        60_000, 'the scratch directory to be removed') } catch (error) {
        console.error(`WARN could not remove ${scratch}: ${error.message}`)
      }
    } else console.error(`WARN not removing an unexpected directory: ${scratch}`)
  }
  clearTimeout(watchdog)
}
