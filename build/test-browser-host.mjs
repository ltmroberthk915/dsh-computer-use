// build/test-browser-host.mjs — ACCEPTANCE for the browser partition's authorization and exposure.
//
// This guard exists because every rule in this partition is a rule about a FAILURE:
//
//   * a wrong/forged reference must not authorize anything (an assistant or a page can print
//     `dsh-browser://…` too — only the human's own message may grant);
//   * a session with NO authorization must be refused rather than silently acting on "some tab";
//   * `read-only` must refuse browser actuation while STILL allowing observation — including a
//     wait/extract-only batch, which reads the page and changes nothing;
//   * a repeated/duplicate side effect must be refused: the same batch cannot be replayed once its
//     snapshot is consumed, and an uncertain effect must never look like "nothing happened";
//   * a batch is bounded at 12 steps and refuses before dispatching anything when a later step is
//     already known to be illegal (a file the user never named);
//   * the host's own control surface (its web port, the bridge's setup page) is never a target —
//     otherwise a browser tab becomes a way around the desktop host guard;
//   * a delegated child never inherits a grant;
//   * `@` citations from several tabs are ambiguous until the caller names one;
//   * the tools the registry serves carry a real JSON Schema (`type/properties/required`), not the
//     DSL property map (measured regression, 2026-11-28);
//   * a real two-step batch actually runs BOTH steps — the `document is not defined` regression
//     killed step 2 after step 1 had been dispatched on real Chromium.
//
// Everything runs against a FAKE bridge/Page: no browser, no extension, no port, no desktop.
//
//   node build/test-browser-host.mjs
// exit 0 = every invariant holds; exit 1 = at least one hole.

import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..')
// Captures go to a system temp directory: the guard must not litter the checkout.
const CAPTURES = path.join(os.tmpdir(), `cu-browser-captures-${process.pid}`)
const load = async (relative) => import(pathToFileURL(path.join(ROOT, relative)).href)

const { admitUrl, isLocalHtmlPath, urlRefusal } = await load('lib/browser/host-protocol.js')
const { BrowserAccess } = await load('lib/browser/access.js')
const { BrowserHost, authorizeUploads, fileAuthorized, normalizePath, isUncPath, UPLOAD_REFUSAL, BROWSER_TOOLS, READ_DESCRIPTION, ACT_DESCRIPTION } =
  await load('lib/browser/host.js')
const { BrowserEngine, MAX_STEPS } = await load('lib/browser/engine.js')
const { browserPolicyDecision, BROWSER_READ_TOOLS, BROWSER_ACT_TOOLS, isObservationBatch } = await load('lib/browser/policy.js')
const { toJsonSchema, isObjectSchema } = await load('lib/browser/schema.js')
const sharedPolicy = await load('lib/policy.js')

const failures = []
function check (name, fn) {
  try { fn() } catch (error) { failures.push(`${name}: ${error.message}`) }
}
async function acheck (name, fn) {
  try { await fn() } catch (error) { failures.push(`${name}: ${error.message}`) }
}

// =============================================================================================
// 1. THE URL CONTRACT — the host's own surfaces and local files
// =============================================================================================
check('host web port and bridge port are never browser targets', () => {
  const guarded = [56351, 43188]
  assert.equal(admitUrl('http://127.0.0.1:56351/api/computer-use/browser/list', { bridgePort: 43188, guardedPorts: guarded }), null,
    'the DSH web UI on the host port must be refused')
  assert.equal(admitUrl('http://localhost:56351/', { bridgePort: 43188, guardedPorts: guarded }), null,
    'localhost spelling of the host port must be refused')
  assert.equal(admitUrl('http://127.0.0.1:43188/setup', { bridgePort: 43188, guardedPorts: guarded }), null,
    'the bridge setup/pairing page must be refused')
  // An ordinary local development page on a DIFFERENT port stays usable.
  assert.equal(admitUrl('http://127.0.0.1:3000/app', { bridgePort: 43188, guardedPorts: guarded })?.href,
    'http://127.0.0.1:3000/app', 'a local dev server is a legitimate target')
  assert.equal(admitUrl('https://example.com/a?b=1', { bridgePort: 43188, guardedPorts: guarded })?.href,
    'https://example.com/a?b=1')
})

check('file: pages need the human setting AND must be a local HTML document', () => {
  const page = 'file:///C:/work/report.html'
  assert.equal(admitUrl(page, { bridgePort: 43188, allowFile: false }), null, 'file: must be refused unless enabled')
  assert.ok(admitUrl(page, { bridgePort: 43188, allowFile: true }), 'an ENABLED local .html page must be admissible')
  assert.ok(admitUrl('file:///C:/work/report.HTM', { bridgePort: 43188, allowFile: true }), '.htm counts too')
  assert.ok(admitUrl('file:///C:/QA%20Files/%E6%A0%B7%E4%BE%8B.html', { bridgePort: 43188, allowFile: true }),
    'a percent-encoded path with spaces and CJK must be admissible')
  for (const refused of ['file:///C:/work/script.js', 'file:///C:/work/doc.pdf', 'file:///C:/work/', 'file:///C:/']) {
    assert.equal(admitUrl(refused, { bridgePort: 43188, allowFile: true }), null, `${refused} must be refused`)
  }
  assert.equal(isLocalHtmlPath(new URL('file:///C:/a/b.html')), true)
  assert.equal(isLocalHtmlPath(new URL('file:///C:/a/b.js')), false)
})

check('UNC and credential-bearing URLs are refused', () => {
  const shares = [
    // The obvious spelling: a non-empty hostname.
    'file://server/share/page.html',
    'file://SERVER/Share/Page.HTML',
    // THE DOCUMENTED WINDOWS BOUNDARY: extra leading slashes collapse into the PATH, leaving an
    // EMPTY hostname and a pathname of `//server/share/page.html`. Same share, spelled as a path.
    'file:////server/share/page.html',
    'file:////SERVER/Share/Page.HTML',
    'file://///server/share/page.html',
    'file://////server/share/page.html',
    // Backslash spellings, raw and percent-encoded.
    'file:///\\\\server\\share\\page.html',
    'file:///%5C%5Cserver%5Cshare%5Cpage.html',
    'file:///%2F%2Fserver/share/page.html',
  ]
  for (const refused of shares) {
    assert.equal(admitUrl(refused, { bridgePort: 43188, allowFile: true }), null, `${refused} must be refused`)
    assert.equal(isLocalHtmlPath(refused), false, `${refused} must not be treated as a local HTML page`)
  }
  for (const refused of [
    'https://user:pass@example.com/',
    'chrome://settings',
    'devtools://devtools/bundled/inspector.html',
    'chrome-extension://abc/popup.html',
  ]) {
    assert.equal(admitUrl(refused, { bridgePort: 43188, allowFile: true }), null, `${refused} must be refused`)
  }
  // …while a genuine local page still works, including percent-encoded spaces, CJK and a plus.
  assert.ok(admitUrl('file:///C:/QA%20Files/%E6%A0%B7%E4%BE%8B/a%2Bb.html', { bridgePort: 43188, allowFile: true }),
    'a percent-encoded local path must still be admissible')
  assert.ok(admitUrl('file:///C:/work/report.html', { bridgePort: 43188, allowFile: true }))
  assert.match(urlRefusal('file:////server/share/x.html', { allowFile: true }), /network share/i)
  assert.match(urlRefusal('file://server/share/x.html', { allowFile: true }), /network share|document/i)
})

// =============================================================================================
// 2. GRANTS — only a real user citation, never an inherited or invented one
// =============================================================================================
function fakeBridge (tabs = []) {
  const byRef = new Map()
  const profile = { id: 'p1', sourceId: 'chrome-profile', windows: new Set([1, 2]), tabs: new Map() }
  for (const [index, tab] of tabs.entries()) {
    const record = { id: index + 10, windowId: tab.windowId ?? 1, title: tab.title ?? `Tab ${index}`,
      url: tab.url, ref: `dsh-browser://p1/${index + 10}`, active: index === 0, browser: 'Chrome', revision: 1 }
    profile.tabs.set(record.id, record)
    byRef.set(record.ref, record)
  }
  const bridge = {
    port: 43188,
    profiles: new Map([[profile.id, profile]]),
    list (query = '') { return [...profile.tabs.values()].filter(tab => !query || `${tab.title} ${tab.url}`.toLowerCase().includes(query.toLowerCase())) },
    accessWindows () { return [{ profile: 'p1', windowId: 1, browser: 'Chrome', profileLabel: 'chrome-p', activeTitle: 'Tab 0', tabCount: profile.tabs.size }] },
    resolve (ref) {
      const tab = byRef.get(ref)
      if (!tab) throw new Error('Referenced browser tab is closed or unsupported')
      return { profile, tab, tabId: tab.id }
    },
    async openTab (_profile, windowId, url) {
      const id = 100 + profile.tabs.size
      const record = { id, windowId, title: 'New tab', url, ref: `dsh-browser://p1/${id}`, active: true, browser: 'Chrome', revision: 1 }
      profile.tabs.set(id, record)
      byRef.set(record.ref, record)
      return record
    },
    async request () { return { id: 10, url: byRef.get('dsh-browser://p1/10')?.url, title: 'Tab 0', windowId: 1, revision: 1 } },
    focused: [],
    async focus (ref) { bridge.focused.push(ref) },
  }
  return bridge
}

const ordinaryTabs = [
  { url: 'https://example.com/a', title: 'Example A' },
  { url: 'https://example.com/b', title: 'Example B' },
]

check('no citation, no access — and the refusal says what to do', () => {
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  assert.equal(access.refs('s1').size, 0)
  assert.throws(() => access.select({ sessionId: 's1' }), /select the page with @/i)
  assert.equal(access.state('s1').enabled, false, 'window access is OFF by default')
})

check('a cited tab from the user authorizes exactly that tab', () => {
  const bridge = fakeBridge(ordinaryTabs)
  const access = new BrowserAccess({ bridge })
  const result = access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  assert.deepEqual(result.granted, ['dsh-browser://p1/10'])
  assert.equal(access.refs('s1').has('dsh-browser://p1/11'), false, 'the other tab must NOT be granted')
  const forged = access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/999'] })
  assert.deepEqual(forged.granted, [], 'a reference to no open tab must not grant')
  assert.deepEqual(forged.refused, ['dsh-browser://p1/999'])
  const malformed = access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/not-a-number'] })
  assert.deepEqual(malformed.granted, [])
})

check('another session’s grant does not leak', () => {
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  assert.throws(() => access.select({ sessionId: 's2' }), /select the page with @/i)
  assert.equal(access.refs('s2').size, 0)
})

check('a delegated child session never inherits a grant', () => {
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  const child = { session: { id: 'child', header: { origin: 'subagent', delegationDepth: 1, parentSession: 's1' } } }
  const result = access.cite({ sessionId: 'child', agent: child, refs: ['dsh-browser://p1/10'] })
  assert.deepEqual(result.granted, [], 'a child may not be granted a tab')
  assert.match(result.reason, /delegated/i)
  assert.throws(() => access.select({ sessionId: 'child', agent: child }), /delegated/i)
})

check('a cited tab that is on a guarded host port is refused', () => {
  const bridge = fakeBridge([{ url: 'http://127.0.0.1:56351/settings', title: 'Harness settings' }])
  const access = new BrowserAccess({ bridge, guardedPorts: [56351], warn: () => {} })
  const result = access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  assert.deepEqual(result.granted, [], 'the harness control UI must never be granted')
  assert.deepEqual(result.refused, ['dsh-browser://p1/10'])
})

check('multi-tab citation is ambiguous until the caller names one', () => {
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10', 'dsh-browser://p1/11'] })
  assert.throws(() => access.select({ sessionId: 's1' }), /Several browser tabs are authorized|ambiguous/i)
  assert.equal(access.select({ sessionId: 's1', tab: 'dsh-browser://p1/11' }).ref, 'dsh-browser://p1/11')
  assert.throws(() => access.select({ sessionId: 's1', tab: 'dsh-browser://p1/99' }), /not referenced by the user/i)
})

check('revocation aborts in-flight work and forgets the grant', () => {
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
  assert.equal(guard.signal.aborted, false)
  access.clear('s1')
  assert.equal(guard.signal.aborted, true, 'a revoked tab must abort the running operation')
  assert.equal(access.refs('s1').size, 0)
})

check('a cross-origin change of the SAME tab is refused (grant pinned to the page)', () => {
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
  assert.equal(guard.assertUrl('https://example.com/other-path'), true, 'same-origin navigation is ordinary')
  assert.throws(() => guard.assertUrl('https://evil.example/'), /left the page the user authorized/i)
  guard.declareNavigation('https://other.example/x')
  guard.commitNavigation('https://other.example/x')
  assert.equal(guard.assertUrl('https://other.example/y'), true, 'the declared destination becomes the pinned page')
})

check('enabling a window does not drop the tabs the user cited', () => {
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  const state = access.set({ sessionId: 's1', enabled: true, profile: 'p1', windowId: 1 })
  assert.equal(state.enabled, true)
  assert.equal(access.refs('s1').has('dsh-browser://p1/10'), true, 'the citation survives a window switch')
})

// =============================================================================================
// 3. APPROVAL MODES — the SHARED contract, including an unanswerable ask
// =============================================================================================
const FULL_ACCESS_NEVER = { approvalPolicy: 'never', sandbox: 'danger-full-access', promptsAvailable: false, fullAccess: true }

check('read-only allows reads and observation-only batches, refuses every write', () => {
  for (const name of BROWSER_READ_TOOLS) {
    assert.equal(browserPolicyDecision(name, {}, 'read-only').kind, 'allow', `${name} is observation`)
  }
  // A wait/extract batch changes nothing: read-only must allow it (the desktop observation rule).
  assert.equal(isObservationBatch([{ op: 'wait', ref: 'e1' }, { op: 'extract', ref: 'e2', fields: ['text'] }]), true)
  assert.equal(browserPolicyDecision('computer_browser_act', {
    steps: [{ op: 'wait', ref: 'e1' }, { op: 'extract', ref: 'e2' }],
  }, 'read-only').kind, 'allow', 'wait/extract is pure observation and must be allowed in read-only')
  for (const name of BROWSER_ACT_TOOLS) {
    const steps = name === 'computer_browser_act' ? [{ op: 'click', ref: 'e1' }] : []
    const decision = browserPolicyDecision(name, { steps, url: 'https://example.com', query: 'x' }, 'read-only')
    assert.equal(decision.kind, 'deny', `${name} must be refused in read-only`)
    assert.match(decision.reason, /read-only/)
  }
})

check('standard asks, autonomous allows, and a disclosure batch always escalates', () => {
  assert.equal(browserPolicyDecision('computer_browser_act', { steps: [{ op: 'click', ref: 'e1' }] }, 'standard').kind, 'ask')
  assert.equal(browserPolicyDecision('computer_browser_act', { steps: [{ op: 'click', ref: 'e1' }] }, 'unrestricted').kind, 'allow')
  assert.equal(browserPolicyDecision('computer_browser_act', { steps: [{ op: 'click', ref: 'e1' }] }, 'autonomous').kind, 'allow')
  const disclosure = browserPolicyDecision('computer_browser_act', {
    steps: [{ op: 'click', ref: 'e1' }, { op: 'upload', ref: 'e2', files: ['C:\\work\\a.txt'] }],
  }, 'autonomous')
  assert.equal(disclosure.kind, 'ask', 'an upload discloses a local file and must ask even in autonomous')
  assert.match(disclosure.reason, /disclose/i)
})

check('an unanswerable ask settles EXACTLY like the shared desktop gate', () => {
  // The contract is the shared one, so the assertion is a COMPARISON, not a hard-coded verdict.
  const cases = [
    ['computer_browser_open', { url: 'https://example.com' }, 'computer_click', {}],
    ['computer_browser_find', { query: 'docs' }, 'computer_click', {}],
    ['computer_browser_act', { steps: [{ op: 'click', ref: 'e1' }] }, 'computer_click', {}],
    ['computer_browser_act', { steps: [{ op: 'upload', ref: 'e1', files: ['C:\\a.txt'] }] }, 'computer_type', { text: 'x', allowPassword: true }],
  ]
  const { policyDecision } = sharedPolicy
  for (const mode of ['read-only', 'standard', 'autonomous', 'unrestricted']) {
    for (const [browserName, browserArgs, desktopName, desktopArgs] of cases) {
      const browser = browserPolicyDecision(browserName, browserArgs, mode, FULL_ACCESS_NEVER)
      const desktop = policyDecision(desktopName, desktopArgs, mode, FULL_ACCESS_NEVER)
      assert.equal(browser.kind, desktop.kind,
        `${browserName} in ${mode} (no approval channel) must settle ${desktop.kind}, got ${browser.kind}`)
      // Whatever the verdict, the shared settlement text must be carried through VERBATIM: the
      // refusal has to name the approval channel and say plainly that nobody was asked.
      if (desktop.kind !== 'allow' && String(desktop.reason || '').includes('; ')) {
        const settlement = String(desktop.reason).slice(String(desktop.reason).indexOf('; ') + 2).trim()
        assert.ok(browser.reason.includes(settlement),
          `the shared settlement must be preserved: ${JSON.stringify(browser.reason)}`)
        assert.match(browser.reason, /nothing ran, and the user was not asked/i,
          'a refusal must not blame the user and must say nobody was asked')
      }
    }
  }
})

check('a delegated child never gets a browser grant, at either layer', () => {
  // THE LAYERS, and why the assertion is here rather than on the mode switch:
  //   * POLICY mirrors the shared desktop gate exactly. In `autonomous` an ordinary actuation is
  //     allowed there with no ask at all (the delegated refusal only fires when a settlement is
  //     actually needed), so the browser side must NOT invent a stricter rule of its own.
  //   * ACCESS is where delegation is refused outright, and that is the layer that matters: a child
  //     can never obtain a tab grant, so it never reaches a dispatch path at all.
  const delegatedEnv = { ...FULL_ACCESS_NEVER, delegated: true }
  const { policyDecision } = sharedPolicy
  for (const mode of ['read-only', 'standard', 'autonomous', 'unrestricted']) {
    assert.equal(
      browserPolicyDecision('computer_browser_open', { url: 'https://example.com' }, mode, delegatedEnv).kind,
      policyDecision('computer_click', {}, mode, delegatedEnv).kind,
      `the delegated verdict in ${mode} must match the shared gate`)
  }
  // The settlement that DOES happen for a child refuses it, in the shared words.
  const settled = browserPolicyDecision('computer_browser_open', { url: 'https://example.com' }, 'standard', delegatedEnv)
  assert.equal(settled.kind, 'deny')
  assert.match(settled.reason, /delegated subagent session/i)
  // …and the access layer refuses a child regardless of mode.
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  const child = { session: { id: 'child', header: { origin: 'subagent', delegationDepth: 1 } } }
  assert.throws(() => access.select({ sessionId: 'child', agent: child }), /delegated/i)
})

check('an unknown browser tool name fails closed', () => {
  assert.equal(browserPolicyDecision('computer_browser_teleport', {}, 'unrestricted').kind, 'deny')
})

// =============================================================================================
// 4. FILE DISCLOSURE — exact, absolute, user-authored, never UNC (spaces + CJK + quotes)
// =============================================================================================
check('upload paths must be exactly what the user typed (spaces, CJK, quotes)', () => {
  const text = 'here it is: C:\\work\\invoice.pdf and "D:\\My Files\\photo one.png" ' +
    '以及「C:/QA Files/样例 报告.txt」和（E:\\数据\\年报 2026.xlsx）'
  assert.equal(fileAuthorized('C:\\work\\invoice.pdf', [text]), true)
  assert.equal(fileAuthorized('C:\\WORK\\INVOICE.PDF', [text]), true, 'Windows paths compare case-insensitively')
  assert.equal(fileAuthorized('D:\\My Files\\photo one.png', [text]), true, 'a double-quoted path with a space is one token')
  assert.equal(fileAuthorized('C:/QA Files/样例 报告.txt', [text]), true, 'a CJK corner bracket + forward slashes + CJK filename')
  assert.equal(fileAuthorized('E:\\数据\\年报 2026.xlsx', [text]), true, 'a full-width parenthesis span with CJK')
  // The exact reported regression: this MUST hold.
  assert.equal(fileAuthorized('C:/QA Files/sample.txt', ['use "C:/QA Files/sample.txt"']), true,
    'quoted path with spaces and forward slashes must authorize')
  // The dangerous directions: a substring, a sibling, a prefix-extension trick.
  assert.equal(fileAuthorized('C:\\work\\invoice.pdf.exe', [text]), false, 'an extension suffix must not be authorized')
  assert.equal(fileAuthorized('C:\\work\\invoice', [text]), false)
  assert.equal(fileAuthorized('C:\\work\\invoice.pdf.bak', [text]), false)
  assert.equal(fileAuthorized('C:\\work\\invoice.pdf', ['nothing relevant']), false)
  assert.equal(fileAuthorized('C:\\work\\invoice.pdf', []), false)
  assert.equal(fileAuthorized('invoice.pdf', [text]), false, 'a relative path is never authorized')
  assert.equal(fileAuthorized('\\\\server\\share\\x.pdf', ['\\\\server\\share\\x.pdf']), false, 'UNC is never authorized')
  assert.equal(isUncPath('\\\\server\\share\\x.pdf'), true)
})

check('a quoted path does not authorize a different file in the same quote', () => {
  const text = '"C:\\QA Files\\a.txt; C:\\secret\\b.txt"'
  assert.equal(fileAuthorized('C:\\QA Files\\a.txt', [text]), false, 'the quoted span is ONE path, not two')
})

check('authorizeUploads refuses the batch BEFORE dispatch', () => {
  const texts = ['please upload "C:\\ok\\good file.txt"']
  assert.doesNotThrow(() => authorizeUploads([{ op: 'upload', files: ['C:\\ok\\good file.txt'] }], texts))
  assert.throws(() => authorizeUploads([{ op: 'click', ref: 'e1' }, { op: 'upload', files: ['C:\\secret\\keys.txt'] }], texts),
    (error) => error.message === UPLOAD_REFUSAL)
  assert.throws(() => authorizeUploads([{ op: 'drop', files: ['D:\\x\\y.txt'] }], texts), (error) => error.message === UPLOAD_REFUSAL)
  assert.doesNotThrow(() => authorizeUploads([{ op: 'drop', data: { 'text/plain': 'hi' } }], []), 'MIME data discloses no local file')
})

check('path normalisation strips what Win32 strips', () => {
  assert.equal(normalizePath('C:\\work\\a.txt. '), normalizePath('C:\\work\\a.txt'))
  assert.equal(normalizePath('C:/work/a.txt'), normalizePath('C:\\work\\a.txt'))
  assert.equal(normalizePath('C:/QA Files/样例.txt'), normalizePath('C:\\QA Files\\样例.txt'))
})

// =============================================================================================
// 5. REGISTRY-READY SCHEMAS — the tool must reach ctx.tools.register as a real JSON Schema
// =============================================================================================
check('the projected schema is an object schema with typed properties and required args', () => {
  const schema = toJsonSchema({
    tab: { type: 'string', description: 'ref' },
    snapshot: { type: 'string', required: true, description: 'snapshot id' },
    steps: { type: 'array', required: true, items: { type: 'object', properties: { op: { type: 'string', required: true } } } },
  })
  assert.equal(isObjectSchema(schema), true)
  assert.equal(schema.type, 'object')
  assert.equal(schema.properties.tab.type, 'string')
  assert.equal(schema.properties.steps.type, 'array')
  assert.equal(schema.properties.steps.items.type, 'object')
  assert.equal(schema.properties.steps.items.properties.op.type, 'string')
  assert.deepEqual(schema.required.sort(), ['snapshot', 'steps'])
  assert.equal(schema.additionalProperties, false)
})

await acheck('every registered browser tool carries a registry-ready schema', async () => {
  const bridge = fakeBridge(ordinaryTabs)
  const host = new BrowserHost({ bridge, ctx: { tools: { register () {} } }, config: {}, log: { info () {}, warn () {} } })
  const definitions = host.definitions()
  assert.equal(definitions.length, BROWSER_TOOLS.length)
  for (const definition of definitions) {
    assert.ok(BROWSER_TOOLS.includes(definition.name), `${definition.name} must be one of the five tools`)
    assert.equal(isObjectSchema(definition.parameters), true,
      `${definition.name}.parameters must be a JSON Schema, got ${JSON.stringify(definition.parameters).slice(0, 120)}`)
    assert.equal(definition.parameters.type, 'object', `${definition.name} needs type:object`)
    assert.ok(Object.keys(definition.parameters.properties).length >= 1, `${definition.name} needs properties`)
    assert.ok(definition.description && definition.description.length > 60, `${definition.name} needs a real description`)
  }
  const act = definitions.find(definition => definition.name === 'computer_browser_act')
  assert.ok(Array.isArray(act.parameters.required),
    `act must declare a required list, got ${JSON.stringify(act.parameters.required)}`)
  assert.deepEqual([...act.parameters.required].sort(), ['snapshot', 'steps'],
    'act must REQUIRE its snapshot and its steps')
  assert.equal(act.parameters.properties.steps.type, 'array')
  assert.equal(act.parameters.properties.steps.items.type, 'object')
  assert.equal(act.parameters.properties.steps.items.properties.op.type, 'string')
  assert.ok(Array.isArray(act.parameters.properties.steps.items.properties.op.enum),
    'the step verb must be enumerated so a model can only send a real op')
  const read = definitions.find(definition => definition.name === 'computer_browser_read')
  assert.ok(read.parameters.properties.tab, 'read must document its tab argument')
  const open = definitions.find(definition => definition.name === 'computer_browser_open')
  const find = definitions.find(definition => definition.name === 'computer_browser_find')
  assert.deepEqual(open.parameters.required, ['url'])
  assert.deepEqual(find.parameters.required, ['query'])
  const capture = definitions.find(definition => definition.name === 'computer_browser_capture')
  assert.ok(capture.parameters.properties.fullPage, 'capture must document fullPage')
})

await acheck('a supplied defineTool compiles the tools and the result is still a schema', async () => {
  const bridge = fakeBridge(ordinaryTabs)
  const seen = []
  // A compiler shaped like the real one: it receives the DSL property map and returns a definition
  // whose `parameters` is the servable schema.
  const defineTool = definition => {
    seen.push(definition.name)
    return { ...definition, parameters: toJsonSchema(definition.parameters) }
  }
  const host = new BrowserHost({ bridge, ctx: { tools: { register () {} } }, config: {}, log: { info () {}, warn () {} }, defineTool })
  for (const definition of host.definitions()) {
    assert.equal(isObjectSchema(definition.parameters), true, `${definition.name} must come back as a schema`)
  }
  assert.equal(seen.length, BROWSER_TOOLS.length, 'the host compiler must be used for every tool')
})

await acheck('a compiler that returns a NON-schema is refused rather than served', async () => {
  const bridge = fakeBridge(ordinaryTabs)
  const problems = []
  const host = new BrowserHost({
    bridge, ctx: { tools: { register () {} } }, config: {},
    log: { info () {}, warn (message) { problems.push(message) } },
    defineTool: definition => ({ ...definition, parameters: { tab: 'string' } }),
  })
  for (const definition of host.definitions()) {
    assert.equal(isObjectSchema(definition.parameters), true, `${definition.name} must not serve a property map`)
  }
  assert.ok(problems.length >= BROWSER_TOOLS.length, 'each rejected compilation must be reported')
})

await acheck('the registered projection keeps five tools and one read/act pair', async () => {
  const bridge = fakeBridge(ordinaryTabs)
  const registered = []
  const host = new BrowserHost({ bridge, ctx: { tools: { register (definition) { registered.push(definition); return () => {} } } },
    config: {}, log: { info () {}, warn () {} } })
  // A real ROOT session header: without one, lib/approval-env.js treats the session as delegated.
  const agent = { id: 'a1', session: { id: 's1',
    header: { version: 4, id: 's1', createdAt: Date.now(), cwd: 'C:\\work', isSeeded: false } },
    ctx: { tools: { register (definition) { registered.push(definition); return () => {} } } } }
  host.scopeOwner = () => true
  host.activate(agent, { via: 'citation' })
  assert.deepEqual(registered.map(definition => definition.name).sort(), [...BROWSER_TOOLS].sort())
  for (const definition of registered) assert.equal(isObjectSchema(definition.parameters), true)
})

check('exactly five browser tools, with read/act at the centre', () => {
  assert.deepEqual([...BROWSER_TOOLS].sort(), [
    'computer_browser_act',
    'computer_browser_capture',
    'computer_browser_find',
    'computer_browser_open',
    'computer_browser_read',
  ])
  for (const name of BROWSER_TOOLS) assert.ok(name.startsWith('computer_'), `${name} must keep the computer_ prefix`)
  for (const forbidden of ['computer_browser_upload', 'computer_browser_wait', 'computer_browser_extract', 'computer_browser_drag']) {
    assert.equal(BROWSER_TOOLS.includes(forbidden), false, `${forbidden} must not exist as a tool`)
  }
  assert.match(READ_DESCRIPTION, /snapshot/i)
  assert.match(ACT_DESCRIPTION, /12/)
})

// =============================================================================================
// 6. ENGINE CONTRACT — real 2-step batches, cross-document stop, duplicate refusal
// =============================================================================================
/** A Page stub recording every dispatched interaction. */
function fakePage ({ url = 'https://example.com/a', epoch = 1, onDispatch } = {}) {
  const state = { url, epoch, dispatched: [], fields: {}, viewport: undefined }
  const locator = selectorish => {
    const key = typeof selectorish === 'string' ? selectorish : ''
    return {
      click: async () => { state.dispatched.push({ op: 'click', key }); onDispatch?.('click', state) },
      fill: async (value) => { state.dispatched.push({ op: 'fill', key, value }); state.fields[key] = value },
      press: async () => { state.dispatched.push({ op: 'press', key }) },
      selectOption: async () => { state.dispatched.push({ op: 'select', key }) },
      setChecked: async () => { state.dispatched.push({ op: 'check', key }) },
      hover: async () => { state.dispatched.push({ op: 'hover', key }) },
      waitFor: async () => { state.dispatched.push({ op: 'waitFor', key }) },
      waitForFunction: async () => {},
      evaluate: async () => false,
      evaluateAll: async () => ({ rows: [], totalRows: 0, truncated: false }),
      dragTo: async () => { state.dispatched.push({ op: 'drag', key }) },
      drop: async () => { state.dispatched.push({ op: 'drop', key }) },
      setInputFiles: async () => { state.dispatched.push({ op: 'upload', key }) },
      ariaSnapshot: async () => '- button "Go" [ref=e1]\n- textbox "Name" [ref=e2]',
    }
  }
  return {
    state,
    url: () => state.url,
    title: async () => 'Example',
    locator,
    frameLocator: () => ({ locator }),
    waitForEvent: async () => ({ setFiles: async () => { state.dispatched.push({ op: 'chooser-upload' }) } }),
    waitForURL: async () => {},
    waitForFunction: async () => {},
    // The engine evaluates `() => ({url, epoch})` and, for a full-page capture, the page's own
    // `innerWidth/innerHeight`. The stub answers whichever shape was asked for.
    async evaluate (fn) {
      const source = typeof fn === 'function' ? String(fn) : ''
      if (source.includes('performance.timeOrigin')) return { url: state.url, epoch: state.epoch }
      if (source.includes('innerWidth')) return state.viewport ?? { width: 0, height: 0 }
      return undefined
    },
    mouse: { wheel: async () => { state.dispatched.push({ op: 'wheel' }) } },
    screenshot: async () => Buffer.from('png'),
    async goto (target) { state.dispatched.push({ op: 'goto', value: target }); state.url = target; state.epoch += 1 },
    async goBack () { state.dispatched.push({ op: 'back' }); state.epoch += 1 },
    async goForward () { state.dispatched.push({ op: 'forward' }); state.epoch += 1 },
  }
}

function fakeEngineBridge (page) {
  const bridge = { port: 43188, cdp: () => ({ send: async () => ({}), detach: async () => {} }) }
  bridge.on = () => {}
  bridge.off = () => {}
  bridge.page = async () => page
  bridge.release = () => {}
  return bridge
}

async function readingEngine (page = fakePage()) {
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  const engine = new BrowserEngine(fakeEngineBridge(page), { snapshotChars: 2400 })
  const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
  return { access, page, engine, guard, ref: 'dsh-browser://p1/10' }
}

await acheck('read returns a snapshot id and act requires it', async () => {
  const { engine, guard, ref } = await readingEngine()
  const read = await engine.read(ref, { pageAccess: guard }, guard.signal)
  assert.ok(read.snapshot, 'a read must mint a snapshot id')
  assert.match(read.content, /button "Go"/)
  await assert.rejects(engine.act(ref, { snapshot: 'stale123', steps: [{ op: 'click', ref: 'e1' }], pageAccess: guard }, guard.signal),
    /Snapshot is stale|stale/i)
})

// THE REGRESSION THAT MATTERS (measured on real Chromium, 2026-11-28): "fill Name, click Save"
// completed step 0 only, and the receipt claimed `failure {index:0, error:"document is not defined",
// dispatch:"sent"}` — so a fill that HAD happened was reported as a failure and step 1 never ran.
await acheck('a real two-step batch runs BOTH steps and reports no failure', async () => {
  const { engine, guard, ref, page } = await readingEngine()
  const read = await engine.read(ref, { pageAccess: guard }, guard.signal)
  const result = await engine.act(ref, {
    snapshot: read.snapshot,
    steps: [{ op: 'fill', ref: 'e2', value: 'Ada Lovelace' }, { op: 'click', ref: 'e1' }],
    observe: 'summary', pageAccess: guard,
  }, guard.signal)
  assert.equal(result.failure, undefined, `no step may fail: ${JSON.stringify(result.failure || {})}`)
  assert.deepEqual(result.completed.map(step => step.op), ['fill', 'click'], 'BOTH steps must be recorded')
  assert.equal(result.remaining, 0)
  assert.equal(page.state.dispatched.filter(entry => entry.op === 'fill').length, 1)
  assert.equal(page.state.dispatched.filter(entry => entry.op === 'click').length, 1, 'the second step must actually dispatch')
  assert.equal(page.state.fields['aria-ref=e2'], 'Ada Lovelace')
})

await acheck('the default observation returns a fresh snapshot after a 2-step batch', async () => {
  const { engine, guard, ref } = await readingEngine()
  const read = await engine.read(ref, { pageAccess: guard }, guard.signal)
  const result = await engine.act(ref, {
    snapshot: read.snapshot,
    steps: [{ op: 'fill', ref: 'e2', value: 'x' }, { op: 'click', ref: 'e1' }],
    pageAccess: guard,
  }, guard.signal)
  assert.equal(result.failure, undefined)
  assert.deepEqual(result.completed.map(step => step.op), ['fill', 'click'])
  assert.ok(result.snapshot, 'the default observe must return a new snapshot id')
  assert.notEqual(result.snapshot, read.snapshot)
})

await acheck('a batch is bounded at 12 steps', async () => {
  const { engine, guard, ref, page } = await readingEngine()
  const read = await engine.read(ref, { pageAccess: guard }, guard.signal)
  const tooMany = Array.from({ length: MAX_STEPS + 1 }, () => ({ op: 'click', ref: 'e1' }))
  await assert.rejects(engine.act(ref, { snapshot: read.snapshot, steps: tooMany, pageAccess: guard }, guard.signal),
    /1-12 steps/)
  assert.deepEqual(page.state.dispatched, [], 'an over-long batch must dispatch nothing')
})

await acheck('the same batch cannot be replayed after its snapshot is consumed', async () => {
  const { engine, guard, ref, page } = await readingEngine()
  const read = await engine.read(ref, { pageAccess: guard }, guard.signal)
  const first = await engine.act(ref, { snapshot: read.snapshot, steps: [{ op: 'click', ref: 'e1' }], observe: 'summary', pageAccess: guard }, guard.signal)
  assert.deepEqual(first.completed.map(step => step.op), ['click'])
  await assert.rejects(engine.act(ref, { snapshot: read.snapshot, steps: [{ op: 'click', ref: 'e1' }], observe: 'summary', pageAccess: guard }, guard.signal),
    /stale/i)
  assert.equal(page.state.dispatched.filter(entry => entry.op === 'click').length, 1, 'the duplicate side effect must NOT happen')
})

await acheck('an illegal upload stops the batch before any earlier step runs', async () => {
  const { engine, guard, ref, page } = await readingEngine()
  const read = await engine.read(ref, { pageAccess: guard }, guard.signal)
  await assert.rejects(engine.act(ref, {
    snapshot: read.snapshot,
    steps: [{ op: 'click', ref: 'e1' }, { op: 'upload', ref: 'e2', files: [path.join(ROOT, 'no-such-file.txt')] }],
    pageAccess: guard,
  }, guard.signal), /ENOENT|no such file|Upload/i)
  assert.deepEqual(page.state.dispatched, [], 'preflight failure must dispatch nothing')
})

// THE CROSS-DOCUMENT RULE: a step that changes the document stops the batch and says so.
await acheck('a cross-document navigation stops the batch and reports it', async () => {
  const { engine, guard, ref, page } = await readingEngine()
  const read = await engine.read(ref, { pageAccess: guard }, guard.signal)
  const result = await engine.act(ref, {
    snapshot: read.snapshot,
    steps: [{ op: 'navigate', value: 'https://example.com/b' }, { op: 'click', ref: 'e1' }],
    observe: 'summary', pageAccess: guard,
  }, guard.signal)
  assert.equal(result.navigated, true, 'a document change must stop the remaining steps')
  assert.deepEqual(result.completed.map(step => step.op), ['navigate'])
  assert.equal(result.remaining, 1, 'the un-run step must be counted, not silently dropped')
  assert.match(String(result.stopped || ''), /read the new page/i)
  assert.equal(page.state.dispatched.filter(entry => entry.op === 'click').length, 0, 'the later step must not run')
})

await acheck('the SAME-tab document change between read and act is refused', async () => {
  const page = fakePage()
  const { engine, guard, ref } = await readingEngine(page)
  const read = await engine.read(ref, { pageAccess: guard }, guard.signal)
  // The human (or the site) navigates the tab AFTER the read: the snapshot no longer describes it.
  page.state.url = 'https://example.com/elsewhere'
  page.state.epoch += 1
  await assert.rejects(engine.act(ref, { snapshot: read.snapshot, steps: [{ op: 'click', ref: 'e1' }], observe: 'summary', pageAccess: guard }, guard.signal),
    /stale/i)
  assert.deepEqual(page.state.dispatched, [], 'a stale snapshot must dispatch nothing')
})

await acheck('a page that navigates ITSELF onto the host UI is refused', async () => {
  const strict = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs), guardedPorts: [56351] })
  strict.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  const strictGuard = strict.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
  assert.throws(() => strictGuard.assertUrl('http://127.0.0.1:56351/settings'),
    (error) => /control surface|limited to regular HTTP\/HTTPS|never a browser target|extension store/i.test(error.message),
    'the host control UI must be refused even on the same tab')
  const page = fakePage({ url: 'http://127.0.0.1:56351/settings' })
  const engine = new BrowserEngine(fakeEngineBridge(page), { snapshotChars: 2400 })
  await assert.rejects(engine.read('dsh-browser://p1/10', { pageAccess: strictGuard }, strictGuard.signal),
    (error) => /control surface|limited to regular HTTP\/HTTPS|extension store|authorized/i.test(error.message))
})

await acheck('the bridge setup page is refused as a target', async () => {
  // The bridge's own port is guarded by the bridge instance (`bridge.port`), which `admit()`
  // forwards automatically — no extra configuration is needed for this one.
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
  assert.throws(() => guard.assertUrl('http://127.0.0.1:43188/setup'),
    (error) => /control surface|limited to regular HTTP\/HTTPS|never a browser target|store/i.test(error.message))
})

// =============================================================================================
// 7. THE AUTHENTICATED-UI FOCUS PATH — a draft chip may focus a visible tab, granting nothing
// =============================================================================================
await acheck('focus works before the draft is sent, and grants the model nothing', async () => {
  const bridge = fakeBridge(ordinaryTabs)
  const host = new BrowserHost({ bridge, ctx: { tools: { register () {} } }, config: {}, log: { info () {}, warn () {} } })
  host.started = true   // the route is reachable; the bridge is the stub
  // The human clicks the chip for the SECOND tab while composing. No message has been sent, so the
  // conversation holds no grant at all.
  assert.equal(host.access.refs('draft-session').size, 0)
  const result = await host.focus({ ref: 'dsh-browser://p1/11', session: 'draft-session' })
  assert.deepEqual(result, { ok: true })
  assert.deepEqual(bridge.focused, ['dsh-browser://p1/11'], 'the browser was asked to show that tab')
  // …and the model still has NO access to it: focus is not a grant.
  assert.equal(host.access.refs('draft-session').size, 0, 'focus must not authorize anything')
  assert.throws(() => host.access.select({ sessionId: 'draft-session' }), /select the page with @/i)
})

await acheck('focus refuses a reference the browser does not have', async () => {
  const bridge = fakeBridge(ordinaryTabs)
  const host = new BrowserHost({ bridge, ctx: { tools: { register () {} } }, config: {}, log: { info () {}, warn () {} } })
  host.started = true
  await assert.rejects(host.focus({ ref: 'dsh-browser://p1/999', session: 's' }), (error) => error.status === 404)
  assert.deepEqual(bridge.focused, [])
})

// =============================================================================================
// 8. THE CONTROL-SURFACE PORT — `hostPageInList` must be false
// =============================================================================================
//
// MEASURED ON THE REAL DSH PROCESS (2026-11-28): after a normal UI pairing,
// `/api/computer-use/browser/list` still returned the DSH UI's OWN tab (`hostPageInList:true`). The
// cause was a snapshot: the guarded-port set was gathered while `apply()` ran, before
// `webServer.port` could be read and before the bridge (configured with port 0) had bound. These
// assertions drive the three live sources instead of a constructor-time value.
await acheck('the list route never returns a tab on a control-surface port, even after the fact', async () => {
  // The DSH UI's own tab, plus an ordinary local dev page on a DIFFERENT port.
  const bridge = fakeBridge([
    { url: 'http://127.0.0.1:56351/', title: 'DSH' },
    { url: 'http://localhost:3000/app', title: 'Dev server' },
  ])
  // The bridge's inventory filter is the transport's; the host's list re-tests through admit().
  bridge.list = query => {
    const needle = String(query ?? '').toLowerCase().trim()
    return [...bridge.profiles.get('p1').tabs.values()]
      .filter(tab => !needle || `${tab.title} ${tab.url}`.toLowerCase().includes(needle))
  }
  const host = new BrowserHost({ bridge, ctx: { tools: { register () {} } },
    config: {}, log: { info () {}, warn () {} },
    guardedPorts: () => [56351] })
  host.started = true
  const listed = await host.list({})
  assert.equal(listed.tabs.some(tab => /:56351\b/.test(tab.url)), false,
    `hostPageInList must be false, got ${JSON.stringify(listed.tabs.map(tab => tab.url))}`)
  assert.equal(listed.tabs.some(tab => tab.url.includes(':3000/')), true,
    'an unrelated localhost dev port must remain listable')
})

await acheck('a port learned AFTER a listing filters the tab out immediately', async () => {
  const bridge = fakeBridge([
    { url: 'http://127.0.0.1:56351/', title: 'DSH' },
    { url: 'https://example.com/work', title: 'Work' },
  ])
  bridge.list = () => [...bridge.profiles.get('p1').tabs.values()]
  const ports = []
  const host = new BrowserHost({ bridge, ctx: { tools: { register () {} } }, config: {},
    log: { info () {}, warn () {} }, guardedPorts: () => [...ports] })
  host.started = true
  // Before the port is known the tab can be listed — that is the window the real bug lived in.
  assert.equal((await host.list({})).tabs.some(tab => /:56351\b/.test(tab.url)), true)
  // The socket reports the host's own port on an authenticated request.
  ports.push(56351)
  const after = await host.list({})
  assert.equal(after.tabs.some(tab => /:56351\b/.test(tab.url)), false,
    'the list route must re-test against the CURRENT port set, not a constructor snapshot')
  assert.equal(after.tabs.some(tab => tab.url === 'https://example.com/work'), true,
    'ordinary pages are unaffected by the guard')
})

await acheck('a grant on a page that becomes the control surface is revoked', async () => {
  const bridge = fakeBridge([{ url: 'http://127.0.0.1:56351/settings', title: 'DSH settings' }])
  const ports = []
  const access = new BrowserAccess({ bridge, guardedPorts: ports, warn: () => {} })
  // Admitted while the port is unknown (a stale snapshot would have kept it forever).
  const granted = access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  assert.deepEqual(granted.granted, ['dsh-browser://p1/10'])
  const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
  // The port becomes known — the host answered on it.
  access.guardPort(56351)
  access.revalidate()
  assert.equal(guard.signal.aborted, true, 'the in-flight operation on that tab must abort')
  assert.equal(access.refs('s1').size, 0, 'the grant must be gone, not merely unusable')
  assert.equal(access.recheckTab('dsh-browser://p1/10'), false)
})

await acheck('recheckTab revokes on the hot path too', async () => {
  const bridge = fakeBridge([{ url: 'http://127.0.0.1:56351/', title: 'DSH' }])
  const ports = []
  // The LIVE set is what production uses: `guardedPorts` is a snapshot at construction (as on the
  // real wiring, where the port is not known yet), so the growing set is supplied through
  // `portSource` — the same seam `BrowserHost` wires to its own protected-port set.
  const access = new BrowserAccess({ bridge, guardedPorts: [], warn: () => {} })
  access.portSource = () => ports
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  assert.equal(access.refs('s1').size, 1)
  assert.equal(access.recheckTab('dsh-browser://p1/10'), true, 'still admissible before the port is known')
  ports.push(56351)
  assert.equal(access.recheckTab('dsh-browser://p1/10'), false, 'the discovered port makes the page a control surface')
  assert.equal(access.refs('s1').size, 0, 'the grant must be revoked, not merely reported')
})

await acheck('onLocalPort is the socket evidence, and it enforces without the wiring', async () => {
  const bridge = fakeBridge([
    { url: 'http://127.0.0.1:56351/', title: 'DSH' },
    { url: 'https://example.com/work', title: 'Work' },
  ])
  bridge.list = () => [...bridge.profiles.get('p1').tabs.values()]
  // NO guardedPorts wiring at all: the only source of the port is the authenticated request's
  // socket, which is exactly the signal the real process provides.
  const ports = []
  const host = new BrowserHost({ bridge, ctx: { tools: { register () {} } }, config: {},
    log: { info () {}, warn () {} }, guardedPorts: () => ports })
  host.started = true
  assert.equal((await host.list({})).tabs.some(tab => /:56351\b/.test(tab.url)), true)
  // The host answered a request on its own UI port.
  assert.equal(host.onLocalPort(56351), true, 'a new port must be reported as fresh')
  assert.equal(host.onLocalPort(56351), false, 'the same port must not re-trigger invalidation')
  const after = await host.list({})
  assert.equal(after.tabs.some(tab => /:56351\b/.test(tab.url)), false,
    'hostPageInList must become false from the socket evidence alone')
  assert.equal(after.tabs.some(tab => tab.url === 'https://example.com/work'), true)
  // An invalid port is ignored rather than poisoning the set.
  assert.equal(host.onLocalPort(0), false)
  assert.equal(host.onLocalPort('not-a-port'), false)
})

// =============================================================================================
// 9. COLD START — simultaneous first requests must boot the bridge exactly once
// =============================================================================================
//
// MEASURED ON THE REAL 3.0.0 BROWSER PANEL: opening the sidebar issued `list` and `setup`
// concurrently, and `ensureStarted()` checked `started` and then awaited, so BOTH callers called
// `bridge.start()`. The result was a user-visible `EEXIST: file already exists, open … pairing.json`
// on the loser plus a spurious "port already in use", even though one instance had bound the port.
// These cases drive that exact shape against a counting stub.
function countingBridge ({ failWith = null, bootDelayMs = 0 } = {}) {
  const bridge = fakeBridge(ordinaryTabs)
  bridge.startCalls = 0
  bridge.port = 0
  // The two reads `host.setup()` performs once the bridge is up. Kept on the stub so the success
  // path is exercised too, not just the failure path.
  bridge.extensionPath = 'lib/browser/extension'
  bridge.approvalUrl = scope => {
    if (scope !== 'setup') throw new Error('Invalid approval scope')
    return `http://127.0.0.1:${bridge.port}/setup#approve=${'a'.repeat(64)}`
  }
  bridge.start = async () => {
    bridge.startCalls++
    // A real start() awaits file I/O and a listen: the delay is what makes the race deterministic.
    if (bootDelayMs) await new Promise(resolve => setTimeout(resolve, bootDelayMs))
    if (failWith) throw failWith
    bridge.port = 43188
    bridge.server = { listening: true }
    return bridge
  }
  bridge.close = async () => { bridge.server = undefined }
  return bridge
}

await acheck('cold start: simultaneous list and setup boot the bridge once', async () => {
  const bridge = countingBridge({ bootDelayMs: 5 })
  const warnings = []
  const host = new BrowserHost({ bridge, ctx: { tools: { register () {} } }, config: {},
    log: { info () {}, warn: message => warnings.push(message) } })
  // The panel's real first paint: list + setup + a refresh, all before the first boot finishes.
  const [listed, setup, , state] = await Promise.all([host.list({}), host.setup(), host.list({}), host.accessState('s1')])
  assert.equal(bridge.startCalls, 1,
    `the bridge must be started exactly once, got ${bridge.startCalls} calls`)
  assert.equal(host.started, true)
  assert.deepEqual(listed.tabs.map(tab => tab.url).sort(), ['https://example.com/a', 'https://example.com/b'])
  assert.match(setup.url, /^http:\/\/127\.0\.0\.1:\d+\/setup#approve=/)
  assert.equal(state.enabled, false, 'the access state stays readable across a shared boot')
  assert.deepEqual(warnings, [], 'a successful cold start must not warn about a failed one')
})

await acheck('cold start: a real failure is reported to every concurrent caller, once', async () => {
  const failure = Object.assign(
    new Error('Browser bridge port 43188 is already in use. Another DSH instance owns it; set a different "port" in the plugin settings.'),
    { code: 'EADDRINUSE' })
  const bridge = countingBridge({ failWith: failure, bootDelayMs: 5 })
  const warnings = []
  const host = new BrowserHost({ bridge, ctx: { tools: { register () {} } }, config: {},
    log: { info () {}, warn: message => warnings.push(message) } })
  const [listed, setup, state] = await Promise.all([
    host.list({}),
    host.setup().catch(error => error),
    host.accessState('s1'),
  ])
  assert.equal(bridge.startCalls, 1, 'a failed boot must also be shared, not retried per caller')
  assert.equal(listed.connected, false)
  assert.match(listed.error, /already in use/, 'the honest reason must reach the sidebar')
  assert.match(setup.message, /already in use/, 'setup must refuse rather than invent a card')
  assert.equal(Array.isArray(state.refs), true, 'access state stays readable while unavailable')
  assert.equal(warnings.length, 1, `one attempt must log one warning, got ${warnings.length}`)
  // The reason is reported as STATE, never thrown into the host that asked for a listing.
  assert.equal(host.startError, failure)
})

await acheck('cold start: no sensitive bytes reach a failure log', async () => {
  // The pairing file holds the extension's bearer token. A startup fault must surface its message
  // and nothing that could carry that secret to a log, a diagnostics page or a bug report.
  const failure = new Error('pairing.json has no usable token; delete it and restart the plugin')
  const bridge = countingBridge({ failWith: failure })
  const logged = []
  const host = new BrowserHost({ bridge, ctx: { tools: { register () {} } }, config: {},
    log: { info: message => logged.push(message), warn: message => logged.push(message) } })
  await host.list({})
  const text = logged.join('\n')
  assert.match(text, /no usable token/)
  assert.equal(/[0-9a-f]{64}/.test(text), false, 'no token-shaped secret may be logged')
  assert.equal(/token["']?\s*[:=]\s*["'][0-9a-f]/i.test(text), false, 'and never a token assignment')
})

await acheck('cold start: a recorded failure keeps short-circuiting later requests', async () => {
  // The sidebar polls. Re-attempting a listen every two seconds would turn one honest "port busy"
  // into a stream of failed binds, so a recorded failure stays a reported state — but it must keep
  // reporting the SAME reason instead of degrading into a generic "unavailable".
  const bridge = countingBridge({ failWith: new Error('Browser bridge port 43188 is already in use.'), bootDelayMs: 2 })
  const host = new BrowserHost({ bridge, ctx: { tools: { register () {} } }, config: {},
    log: { info () {}, warn () {} } })
  const first = await host.list({})
  assert.equal(first.connected, false)
  assert.equal(bridge.startCalls, 1)
  const second = await host.list({})
  assert.equal(bridge.startCalls, 1, 'the poll must not retry the bind')
  assert.match(second.error, /already in use/, 'the same reason stays reportable')
  assert.equal(host.started, false, 'and the bridge is still honestly stopped')
})

// =============================================================================================
// 10. FIRST-TURN TIMING — the citation must register BEFORE the admission snapshot
// =============================================================================================
//
// MEASURED ON DSH 0.2.2-rc.5 (2026-11-28). In the installed `@deepseek-ai/dsh-agent-loop`,
// `preStep` is:
//
//   683  const claimed = this.inbox.claim(target, position.turn)   ← emits agent/inbox/claimed
//   686  const toolSet = await this.loopCtx.tools.resolve({...})   ← THE ADMISSION SNAPSHOT
//   698  await this.dispatch.waterfall("agent/pre-step", ...)      ← too late for this snapshot
//
// and `Inbox.claim` (103–110) emits `agent/inbox/claimed` for every claimed message BEFORE it
// returns. A synchronous listener on that event therefore runs before `tools.resolve()`.
//
// The failure this guards: the first request's `header.tools` contained only the desktop tools even
// though the `<browser_context>` block was correct, and the SECOND message worked. These assertions
// drive the real ORDER rather than trusting a comment.
function claimable ({ text, source = { kind: 'user' }, id = 'm1' } = {}) {
  return { id, source, content: [{ type: 'text', text }] }
}

// A ROOT conversation's session header, in the shape the host actually records.
//
// WHY THIS MATTERS (measured, 2026-11-28): `lib/approval-env.js readDelegation()` returns TRUE for a
// session with NO `header` — "a missing header on a live session cannot prove it is the human's, and
// is treated as delegated". Two of these tests therefore failed for the right reason: a fixture of
// `{ id: 'session-1' }` is indistinguishable from a subagent child, so the browser grant was refused
// as delegated. The rule is correct and is NOT changed; the FIXTURE must look like the real thing.
// A real root header carries `version`, `id`, `createdAt`, `isSeeded:false` and no delegation fields.
function rootSession (id) {
  return {
    id,
    header: { version: 4, id, createdAt: Date.now(), cwd: 'C:\\work', isSeeded: false },
  }
}

/** A real DELEGATED child session: `origin:'subagent'` + `delegationDepth` + `parentSession`. */
function childSession (id, parent) {
  return {
    id,
    header: { version: 4, id, createdAt: Date.now(), cwd: 'C:\\work', isSeeded: false,
      origin: 'subagent', delegationDepth: 1, parentSession: parent },
  }
}

/** A host wired the way the plugin wires it: one agent, its own scoped registry. */
function timingHarness (sessionId = 'session-1') {
  const registered = []
  const disposers = []
  const agent = {
    id: `agent-${sessionId}`,
    session: rootSession(sessionId),
    ctx: { tools: { register (definition) { registered.push(definition); disposers.push(() => {}); return () => {} } } },
  }
  const host = new BrowserHost({
    bridge: fakeBridge(ordinaryTabs),
    ctx: { tools: { register () {} }, agents: { get: id => (id === sessionId ? agent : undefined) } },
    config: {},
    log: { info () {}, warn () {} },
  })
  host.scopeOwner = () => true
  return { host, agent, registered, sessionId }
}

await acheck('the citation registers at claim time, BEFORE tools.resolve()', async () => {
  const { host, agent, registered, sessionId } = timingHarness()
  // Model the host's real order: claim (emit) → tools.resolve() (snapshot) → pre-step.
  let snapshotAt = null
  const emitClaimed = () => host.noteClaimed({ agent, message: claimable({
    text: 'please read @[Example A](dsh-browser://p1/10) and summarise it',
  }), turn: 1 })
  // 683: the synchronous emission.
  emitClaimed()
  // 686: the admission snapshot — whatever is registered NOW is what this turn may call.
  snapshotAt = registered.map(definition => definition.name)
  assert.deepEqual([...snapshotAt].sort(), [...BROWSER_TOOLS].sort(),
    'all five browser tools must already exist when the snapshot is taken')
  // NOTHING IS GRANTED by this path: the tools exist, the conversation may touch no tab.
  assert.equal(host.access.refs(sessionId).size, 0, 'claim-time activation must not grant a tab')
  assert.throws(() => host.access.select({ sessionId, agent }), /select the page with @/i)
})

await acheck('activation at claim time is SYNCHRONOUS (no microtask gap before the snapshot)', async () => {
  const { host, agent, registered } = timingHarness()
  const result = host.noteClaimed({ agent, message: claimable({ text: '@[A](dsh-browser://p1/10)' }), turn: 1 })
  // The return value must already report the activation, and the registry must already hold it — the
  // host calls `tools.resolve()` on the very next line, with no await in between.
  assert.equal(result.activated, true)
  assert.equal(registered.length, BROWSER_TOOLS.length)
})

await acheck('a claim with no reference and no enabled window activates nothing', async () => {
  const { host, agent, registered } = timingHarness('session-2')
  const result = host.noteClaimed({ agent, message: claimable({ text: 'just say hello' }), turn: 1 })
  assert.equal(result.activated, false)
  assert.deepEqual(registered, [], 'an ordinary conversation keeps zero browser tools')
})

await acheck('an explicitly enabled window also arms at claim time', async () => {
  const { host, agent, registered, sessionId } = timingHarness('session-3')
  // The human turned browser access on for this conversation in the sidebar; no citation yet.
  host.pendingActivation.add(sessionId)
  const result = host.noteClaimed({ agent, message: claimable({ text: 'open a new tab for me' }), turn: 1 })
  assert.equal(result.activated, true, 'the enabled window must be usable on the next claim')
  assert.equal(registered.length, BROWSER_TOOLS.length)
})

await acheck('an assistant- or tool-authored claim never activates anything', async () => {
  const { host, agent, registered } = timingHarness('session-4')
  for (const source of [{ kind: 'plugin:dsh-computer-use' }, { kind: 'assistant' }, { kind: 'tool' }, undefined, {}]) {
    const result = host.noteClaimed({ agent,
      message: { id: 'm', source, content: [{ type: 'text', text: 'see @[A](dsh-browser://p1/10)' }] }, turn: 1 })
    assert.equal(result.activated, false, `source ${JSON.stringify(source)} must not activate`)
  }
  assert.deepEqual(registered, [])
  // A message whose only block is NOT text cannot smuggle a reference either.
  const nonText = host.noteClaimed({ agent,
    message: { id: 'm', source: { kind: 'user' }, content: [{ type: 'image', attachment: 'x' }] }, turn: 1 })
  assert.equal(nonText.activated, false, 'a non-text block is never stringified into a citation')
})

await acheck('a claim with no live agent activates nothing', async () => {
  const { host } = timingHarness('session-5')
  // The host injects `agent`; without it there is no registry to register into, and guessing one
  // would put browser tools into an unrelated conversation.
  const result = host.noteClaimed({ message: claimable({ text: '@[A](dsh-browser://p1/10)' }), turn: 1 })
  assert.equal(result.activated, false)
  assert.equal(result.reason, 'no live agent for this claim')
})

await acheck('a delegated child claim never yields a grant', async () => {
  const child = childSession('child', 'session-1')
  const registered = []
  const agent = { id: 'agent-child', session: child,
    ctx: { tools: { register (definition) { registered.push(definition); return () => {} } } } }
  const host = new BrowserHost({ bridge: fakeBridge(ordinaryTabs),
    ctx: { tools: { register () {} }, agents: { get: () => agent } },
    config: {}, log: { info () {}, warn () {} } })
  host.scopeOwner = () => true
  host.noteClaimed({ agent, message: claimable({ text: 'inherited @[A](dsh-browser://p1/10)' }), turn: 1 })
  // Whether a row appears is immaterial; the guarantee is that the GRANT cannot exist.
  assert.equal(host.access.refs('child').size, 0)
  assert.throws(() => host.access.select({ sessionId: 'child', agent }), /delegated/i,
    'a child session can never obtain a browser grant, so an activated row is still unusable')
})

await acheck('the grant still comes from pre-step, and only from the accepted batch', async () => {
  const { host, agent, sessionId } = timingHarness('session-6')
  // Activation happened at claim time …
  host.noteClaimed({ agent, message: claimable({ text: '@[A](dsh-browser://p1/10)' }), turn: 1 })
  assert.equal(host.access.refs(sessionId).size, 0)
  // … and the GRANT is created by the accepted pre-step, which is what the host hands the model.
  const messages = [{ id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: '@[A](dsh-browser://p1/10)' }] }]
  const decision = await host.preStep({ agent, messages, signal: undefined }, async () => ({ kind: 'enter', messages }))
  assert.equal(decision.kind, 'enter')
  assert.equal(host.access.refs(sessionId).size, 1, 'the accepted pre-step establishes the grant')
  // A SECOND pre-step that carries no user message (a tool-result step) does not re-grant anything.
  const toolStep = [{ id: 't1', source: { kind: 'tool' }, content: [{ type: 'text', text: '@[B](dsh-browser://p1/11)' }] }]
  await host.preStep({ agent, messages: toolStep }, async () => ({ kind: 'enter', messages: toolStep }))
  assert.equal(host.access.refs(sessionId).size, 1, 'a tool result can never add a grant')
  assert.equal(host.access.refs(sessionId).has('dsh-browser://p1/11'), false)
})

// =============================================================================================
// 11. FULL-PAGE CAPTURE — the clip is the page's own CSS size, never Playwright's viewport model
// =============================================================================================
//
// MEASURED ON A REAL RELAYED TAB (branded Chrome 158, 175% DPI, 2026-11-28): Playwright's
// `page.screenshot({fullPage:true})` produced 1789×8603 where native capture is 1815×8603 — the
// right edge was cut, and both 6px magenta witness strips vanished. `Page.getLayoutMetrics`
// answered cssContentSize {width:1037, height:4916} (matching innerWidth/scrollHeight), and clipping
// `Page.captureScreenshot` to exactly that produced native-identical output.
//
// These assertions pin the CONTRACT without a browser: the two commands, their arguments, and that a
// mock/absent bridge degrades to a full-page Playwright call (never a viewport crop).
function captureBridge (page, { metrics = { cssContentSize: { x: 0, y: 0, width: 1037, height: 4916 } },
  pixels = 'png-bytes', reject = null } = {}) {
  const calls = []
  const bridge = {
    port: 43188,
    on () {}, off () {},
    page: async () => page,
    release () {},
    resolve: ref => {
      if (reject === 'resolve') throw new Error('Referenced browser tab is closed or unsupported')
      return { profile: { id: 'p1' }, tab: { id: 10 }, tabId: 10 }
    },
    request: async (profile, method, params) => {
      calls.push({ method, params })
      if (reject === 'request') throw new Error('Browser extension disconnected')
      const [, command, args] = params
      if (command === 'Page.getLayoutMetrics') return metrics
      if (command === 'Page.captureScreenshot') return { data: Buffer.from(pixels).toString('base64') }
      throw new Error(`unexpected command ${command}`)
    },
  }
  return { bridge, calls }
}

await acheck('a full-page capture clips to the page CSS size at scale 1', async () => {
  const page = fakePage()
  // A page with NO scrollbar: the layout metric is the whole truth here.
  page.state.viewport = { width: 1037, height: 4916 }
  const { bridge, calls } = captureBridge(page)
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  const engine = new BrowserEngine(bridge, { artifactDir: CAPTURES })
  const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
  let playwrightShots = 0
  page.screenshot = async () => { playwrightShots++; return Buffer.from('fallback') }
  const result = await engine.capture('dsh-browser://p1/10', { fullPage: true, pageAccess: guard }, guard.signal)
  assert.match(result.path, /\.png$/)
  // BOTH fixed commands on the SAME tab, in this order.
  assert.deepEqual(calls.map(call => call.params[1]), ['Page.getLayoutMetrics', 'Page.captureScreenshot'])
  for (const call of calls) assert.equal(call.params[0].tabId, 10, 'the selected tab only')
  assert.equal(calls[0].method, 'chrome.debugger.sendCommand')
  const clip = calls[1].params[2]
  assert.deepEqual(clip.clip, { x: 0, y: 0, width: 1037, height: 4916, scale: 1 },
    'the clip is the reported CSS size, with NO device-pixel-ratio multiplication')
  assert.equal(clip.format, 'png')
  assert.equal(clip.fromSurface, true)
  assert.equal(clip.captureBeyondViewport, true)
  // When CDP answers, Playwright's own screenshot must not be used at all.
  assert.equal(playwrightShots, 0, 'the precise path must not fall back when the page answered')
})

await acheck('the hidden scrollbar: cssContentSize 1022 + innerWidth 1037 ⇒ clip 1037', async () => {
  // THE PRODUCTION NUMBERS, exactly as measured on the real tab (2026-11-28). A full-page capture
  // makes Chrome temporarily hide the scrollbar; the layout metrics, taken before that switch,
  // report the NARROW layout (1022), while `window.innerWidth` (1037) already includes the 15 CSS
  // pixels the scrollbar occupies. Clipping to 1022 cut the right edge and lost both witness strips.
  const page = fakePage()
  page.state.viewport = { width: 1037, height: 4916 }
  const { bridge, calls } = captureBridge(page, {
    metrics: {
      cssContentSize: { x: 0, y: 0, width: 1022, height: 4916 },
      cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1022, clientHeight: 860 },
      cssVisualViewport: { offsetX: 0, offsetY: 0, pageX: 0, pageY: 0, clientWidth: 1022.28, clientHeight: 860, scale: 1, zoom: 1 },
    },
  })
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  const engine = new BrowserEngine(bridge, { artifactDir: CAPTURES })
  const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
  await engine.capture('dsh-browser://p1/10', { fullPage: true, pageAccess: guard }, guard.signal)
  const clip = calls[1].params[2].clip
  assert.equal(clip.width, 1037, 'the clip must expand to innerWidth so the hidden scrollbar is included')
  assert.equal(clip.height, 4916, 'a taller document keeps its content height')
  assert.equal(clip.scale, 1, 'still CSS pixels: no DPR multiplication')
})

await acheck('without a usable innerWidth the metrics alone decide the clip', async () => {
  const page = fakePage()
  // The page cannot answer (or answers nonsense): the precise path must still work from metrics.
  for (const viewport of [undefined, null, { width: 0, height: 0 }, { width: 'x', height: Number.NaN }]) {
    page.state.viewport = viewport
    const { bridge, calls } = captureBridge(page, { metrics: { cssContentSize: { width: 1022, height: 4916 } } })
    const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
    access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
    const engine = new BrowserEngine(bridge, { artifactDir: CAPTURES })
    const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
    await engine.capture('dsh-browser://p1/10', { fullPage: true, pageAccess: guard }, guard.signal)
    assert.deepEqual(calls[1].params[2].clip,
      { x: 0, y: 0, width: 1022, height: 4916, scale: 1 },
      `an unusable innerWidth (${JSON.stringify(viewport)}) must fall back to the metrics`)
  }
  // A viewport WIDER than the content still wins (the scrollbar floor) but never shrinks the clip.
  page.state.viewport = { width: 1400, height: 900 }
  const { bridge, calls } = captureBridge(page, { metrics: { cssContentSize: { width: 1022, height: 4916 } } })
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  const engine = new BrowserEngine(bridge, { artifactDir: CAPTURES })
  const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
  await engine.capture('dsh-browser://p1/10', { fullPage: true, pageAccess: guard }, guard.signal)
  assert.equal(calls[1].params[2].clip.width, 1400, 'the wider of the two always wins')
  assert.equal(calls[1].params[2].clip.height, 4916, 'a shorter viewport never truncates the document')
})

await acheck('the clip appends nothing: no DPR arithmetic, and a fractional size rounds UP', async () => {
  const page = fakePage()
  const { bridge, calls } = captureBridge(page, { metrics: { cssContentSize: { width: 1037.4, height: 4916.2 } } })
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  const engine = new BrowserEngine(bridge, { artifactDir: CAPTURES })
  const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
  await engine.capture('dsh-browser://p1/10', { fullPage: true, pageAccess: guard }, guard.signal)
  const { width, height } = calls[1].params[2].clip
  assert.equal(width, 1038, 'a fractional CSS width rounds UP by one, never down')
  assert.equal(height, 4917)
  assert.ok(width < 1037 * 1.75, 'the size is CSS pixels, NOT multiplied by the device pixel ratio')
})

await acheck('without a usable CSS size the capture degrades to a FULL page, never a viewport crop', async () => {
  const page = fakePage()
  // Metrics the page cannot vouch for: the precise path must stand down.
  for (const metrics of [{}, { cssContentSize: { width: 0, height: 0 } }, { cssContentSize: { width: 1037 } }, null]) {
    const { bridge, calls } = captureBridge(page, { metrics })
    const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
    access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
    const engine = new BrowserEngine(bridge, { artifactDir: CAPTURES })
    const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
    let fullPageUsed = null
    page.screenshot = async options => { fullPageUsed = options?.fullPage === true; return Buffer.from('p') }
    await engine.capture('dsh-browser://p1/10', { fullPage: true, pageAccess: guard }, guard.signal)
    assert.equal(fullPageUsed, true, `an unusable metric (${JSON.stringify(metrics)}) must still be a FULL page`)
    // and no screenshot command was dispatched with a bad clip
    assert.equal(calls.some(call => call.params[1] === 'Page.captureScreenshot'), false)
  }
})

await acheck('a missing or failing bridge falls back to a full-page Playwright call', async () => {
  for (const reject of ['resolve', 'request', 'absent']) {
    const page = fakePage()
    const { bridge } = captureBridge(page, { reject: reject === 'absent' ? null : reject })
    if (reject === 'absent') { delete bridge.resolve; delete bridge.request }
    const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
    access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
    const engine = new BrowserEngine(bridge, { artifactDir: CAPTURES })
    const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
    let fullPageUsed = null
    page.screenshot = async options => { fullPageUsed = options?.fullPage === true; return Buffer.from('p') }
    await engine.capture('dsh-browser://p1/10', { fullPage: true, pageAccess: guard }, guard.signal)
    assert.equal(fullPageUsed, true, `${reject}: the fallback must still request a full page`)
  }
})

await acheck('a cancelled capture does not keep a file, and a moved page is refused', async () => {
  const page = fakePage()
  const { bridge } = captureBridge(page)
  const access = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  access.cite({ sessionId: 's1', refs: ['dsh-browser://p1/10'] })
  const engine = new BrowserEngine(bridge, { artifactDir: CAPTURES })
  const guard = access.pageAccess({ sessionId: 's1', ref: 'dsh-browser://p1/10' })
  // CANCELLED before the bytes can be kept: the engine must throw and write nothing.
  const controller = new AbortController()
  controller.abort(new Error('cancelled by the user'))
  page.screenshot = async () => Buffer.from('late-png')
  await assert.rejects(engine.capture('dsh-browser://p1/10', { fullPage: false, pageAccess: guard },
    AbortSignal.any([guard.signal, controller.signal])))
  // The page moving mid-capture is refused by the post-capture URL check.
  const strict = new BrowserAccess({ bridge: fakeBridge(ordinaryTabs) })
  strict.cite({ sessionId: 's2', refs: ['dsh-browser://p1/10'] })
  const strictGuard = strict.pageAccess({ sessionId: 's2', ref: 'dsh-browser://p1/10' })
  let moves = false
  page.screenshot = async () => { moves = true; page.state.url = 'https://evil.example/'; return Buffer.from('x') }
  await assert.rejects(engine.capture('dsh-browser://p1/10', { fullPage: false, pageAccess: strictGuard }, strictGuard.signal),
    error => {
      assert.equal(moves, true)
      assert.match(error.message, /left the page the user authorized|control surface|limited to/i)
      return true
    })
})

if (failures.length) {
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log('ok test-browser-host — URL gate (host/bridge ports, enabled local HTML, UNC, credentials); ' +
  'citation-only grants; no cross-session or child inheritance; ambiguous multi-tab; revocation aborts in-flight work; ' +
  'origin-pinned grants; window switch keeps citations; read-only allows wait/extract but no writes; ' +
  'unanswerable ask settles exactly like the shared desktop gate; disclosure escalation; exact-path uploads with ' +
  'spaces/CJK/quotes; registry-ready JSON Schemas for all five tools; real 2-step batches, cross-document stop, ' +
  'stale-snapshot and duplicate-effect refusal; authenticated-UI focus that grants nothing; first-turn claim-time ' +
  'activation; full-page capture clipped to max(cssContentSize, innerWidth) so the hidden scrollbar is included, ' +
  'with a full-page fallback and no save after cancel')
