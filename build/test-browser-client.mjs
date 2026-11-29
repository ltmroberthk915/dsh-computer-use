// build/test-browser-client.mjs — the client bundle must actually COMPILE and RUN.
//
// WHY THIS EXISTS (measured on the real deployment): a stray `)` inside the sidebar's row builder
// parsed nowhere — `node --check client.js` failed and the host page logged "Unexpected token ')'"
// at the same line, so the whole plugin UI (the settings page included) never mounted. A test that
// only greps the file for strings cannot see that. This one
//   1. PARSES client.js as a real script,
//   2. EXECUTES the ModuleLoader registration with a hook-capable React stand-in,
//   3. CALLS apply() with a fake client context and really renders the sidebar panel, and
//   4. drives both host surfaces through a stubbed fetch to prove each is called on the URL its
//      owner mounted: `/api/computer-use/browser/*` for pages (lib/browser/host.js) and
//      `/api/computer-use/references/*` for applications (lib/references.js).
//
// No worker, no window, no page, no network: fetch is a stub and every reply is a literal.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const root = path.resolve(import.meta.dirname, '..')
const source = fs.readFileSync(path.join(root, 'client.js'), 'utf8')

// ---- 1. it must PARSE (the exact failure the deployment hit) ----------------------------------
new vm.Script(source, { filename: 'client.js' })

// ---- 2. a React stand-in that can really render one component ---------------------------------
//
// Enough of React to run these components: elements are plain trees, hooks live in one slot array
// per mounted component, a setter marks the tree dirty, and effects run after the render that
// scheduled them.
function createRenderer () {
  const mounted = new Map()
  let current = null
  let dirty = false

  const createElement = (type, props, ...children) => {
    const flat = []
    for (const child of children) {
      if (Array.isArray(child)) flat.push(...child.flat(Infinity))
      else if (child !== null && child !== undefined && child !== false) flat.push(child)
    }
    const merged = { ...(props || {}) }
    if (flat.length === 1) merged.children = flat[0]
    else if (flat.length > 1) merged.children = flat
    return { type, props: merged }
  }

  const slotOf = initial => {
    const hooks = current.hooks
    if (hooks.length <= current.index) hooks.push(initial === undefined ? {} : initial())
    return hooks[current.index++]
  }

  const sameDeps = (left, right) => Array.isArray(left) && Array.isArray(right) &&
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]))

  const useState = initial => {
    const slot = slotOf(initial === undefined ? undefined : () => ({ value: typeof initial === 'function' ? initial() : initial }))
    if (!slot.setter) {
      slot.setter = next => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
        dirty = true
      }
    }
    return [slot.value, slot.setter]
  }
  const useRef = initial => {
    const slot = current.hooks[current.index] ?? (current.hooks[current.index] = { value: { current: initial } })
    current.index++
    return slot.value
  }
  const useCallback = (fn, deps) => {
    const slot = current.hooks[current.index]
    if (slot && sameDeps(slot.deps, deps)) { current.index++; return slot.value }
    current.hooks[current.index] = { value: fn, deps: deps ? [...deps] : undefined }
    current.index++
    return fn
  }
  const useEffect = (fn, deps) => {
    const slot = current.hooks[current.index] ?? (current.hooks[current.index] = {})
    current.index++
    if (slot.deps !== undefined && sameDeps(slot.deps, deps)) return
    slot.deps = deps ? [...deps] : undefined
    slot.pending = fn
  }
  const useSyncExternalStore = (subscribe, getSnapshot) => {
    if (typeof subscribe === 'function') {
      const slot = current.hooks[current.index] ?? (current.hooks[current.index] = {})
      if (!slot.subscribed) { slot.subscribed = true; slot.unsubscribe = subscribe(() => { dirty = true }) }
    }
    current.index++
    return getSnapshot()
  }

  const React = { createElement, useState, useRef, useCallback, useEffect, useSyncExternalStore }

  function render (component, props) {
    let tree = null
    for (let pass = 0; pass < 8; pass++) {
      dirty = false
      if (!mounted.has(component)) mounted.set(component, { hooks: [] })
      current = mounted.get(component)
      current.index = 0
      tree = component(props)
      const pending = []
      for (const slot of current.hooks) {
        if (slot && typeof slot.pending === 'function') { pending.push(slot); }
      }
      for (const slot of pending) {
        const effect = slot.pending
        delete slot.pending
        // A dep change really unmounts the old effect before installing the new one.
        if (typeof slot.cleanup === 'function') { try { slot.cleanup() } catch { /* ignore */ } slot.cleanup = undefined }
        const cleanup = effect()
        if (typeof cleanup === 'function') slot.cleanup = cleanup
      }
      if (!dirty) break
    }
    return tree
  }

  function unmount (component) {
    const entry = mounted.get(component)
    if (!entry) return
    for (const slot of [...entry.hooks].reverse()) {
      if (slot && typeof slot.cleanup === 'function') { try { slot.cleanup() } catch { /* ignore */ } }
    }
    mounted.delete(component)
  }

  return { React, render, unmount }
}

// ---- 3. execute the bundle --------------------------------------------------------------------
const renderer = createRenderer()
const registrations = []
// The document is modelled the way a real one behaves: a node lives in `head` between appendChild and
// remove. Tracking only an "appended" list would let a test pass while the node is still in the DOM,
// which is exactly what a leaked <style> is.
//
// ONE DOCUMENT PER MOUNT. Several mounts of this bundle live in this file (the main one, the unload
// fixture, the two-draft reload fixture, the profile-without-sidebar one). In a real page each of those
// is its own page/document, so sharing one `head` would make the first `dispose` responsible for the
// other instances' styles — and make the assertion say "still 2 nodes" for work it never owned.
function createDocument () {
  const mounted = new Set()
  const head = {
    appendChild (node) {
      node.parent = head
      mounted.add(node)
      return node
    },
    removeChild (node) {
      mounted.delete(node)
      node.parent = null
      return node
    },
  }
  const document = {
    createElement: tag => ({
      tag,
      parent: null,
      attributes: {},
      textContent: '',
      setAttribute (key, value) { this.attributes[key] = value },
      remove () {
        this.removed = true
        if (this.parent) { try { this.parent.removeChild?.(this) } catch { /* ignore */ } }
        this.parent = null
        mounted.delete(this)
      },
    }),
    head,
  }
  return { document, mounted }
}
// The bundle is EXECUTED once (as a page loads its scripts); the document it may later be applied
// against is swapped per mount by `withPage`.
const mainPage = createDocument()
const documentStub = mainPage.document
const windowStub = {
  __ModuleLoader__: { load: entry => registrations.push(entry) },
  addEventListener () {}, removeEventListener () {}, open () {},
}

const sandbox = {
  window: windowStub,
  document: documentStub,
  console,
  URL,
  URLSearchParams,
  AbortController,
  Promise,
  Math,
  JSON,
  setTimeout: () => 0,
  clearTimeout: () => {},
  setInterval: () => 0,
  clearInterval: () => {},
  queueMicrotask,
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
  fetch: undefined,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
new vm.Script(source, { filename: 'client.js' }).runInContext(sandbox)

assert.equal(registrations.length, 1, 'the bundle must register exactly one ModuleLoader factory')
assert.equal(registrations[0].id, 'dsh-codex-style-computer-use')
const bundle = registrations[0].factory(id => {
  if (id === 'react') return renderer.React
  throw new Error(`client.js required an unexpected module: ${id}`)
})
assert.equal(typeof bundle.apply, 'function')
assert.equal(bundle.name, 'dsh-codex-style-computer-use')
assert.deepEqual([...bundle.inject], ['slots', 'locale'])

// ---- 4. a client context that records what apply() registers ----------------------------------
const draftShell = {
  projection: { detectText: 'hello' },
  state: { getSnapshot: () => ({ phase: 'plain', draftRev: 7 }) },
  insertReference (reference, span) { draft.inserted.push({ reference, span }); return true },
  actions: { persistDraft () { draft.persisted.push(true) } },
}
const draft = { inserted: [], persisted: [] }
const conversation = { input: { shell: () => draftShell } }

function createClientContext ({ inputTriggers = true, sidebar = true, emptySessions = false, page: providedPage } = {}) {
  const effects = []
  const slots = []
  const injections = []
  const tabTypes = []
  const openedTabs = []
  const selectedPanels = []
  // This mount's OWN page. `client.js` reaches the document through the sandbox global, so the fixture
  // installs its page for the duration of `apply` and the caller can assert on exactly its own nodes.
  const page = providedPage || createDocument()
  const withPage = run => {
    const previous = sandbox.document
    sandbox.document = page.document
    try { return run() } finally { sandbox.document = previous }
  }
  const triggers = { live: { sources: [] }, registerSource (src) { this.live.sources.push(src); return () => { const at = this.live.sources.indexOf(src); if (at >= 0) this.live.sources.splice(at, 1) } } }
  const slotService = {
    inject (name, factory) { const dispose = factory(); injections.push({ name, dispose }); return dispose },
    register (definition, component) { slots.push({ ...definition, component }); return () => {} },
  }
  const sessionList = emptySessions
    ? { byId: {} }
    : {
        byId: {
          'sess-1': { id: 'sess-1', retainedBy: { mainView: 1 }, title: 'Fixture' },
          'sess-2': { id: 'sess-2', retainedBy: { mainView: 0 }, title: 'Background' },
        },
      }
  const openTab = kind => {
    // Mirror the host: a main-panel id that has no `main` registration cannot be selected, so
    // opening a TAB is the only supported path from a panel-list row.
    if (!slots.some(definition => definition.name === 'main' && definition.key === kind)) {
      const error = new Error(`main panel "${kind}" is not registered`)
      error.code = 'UNREGISTERED_PANEL'
      throw error
    }
    openedTabs.push(kind)
  }
  const services = {
    slots: slotService,
    inputTriggers: inputTriggers ? triggers : undefined,
    sidebarRight: sidebar ? { openTab } : undefined,
    sidebarRightTabs: sidebar ? { register (definition) { tabTypes.push(definition); return () => {} } } : undefined,
    layout: sidebar
      ? {
          selectPanel (id) {
            // Reproduce the real failure the deployment hit: selecting an id with no `main` slot
            // throws. A launcher that skips that registration therefore fails LOUDLY here too.
            if (id !== null && !slots.some(definition => definition.name === 'main' && definition.key === id)) {
              throw new Error(`layout.selectPanel: main panel "${id}" is not registered`)
            }
            selectedPanels.push(id)
          },
        }
      : undefined,
    sessions: sidebar ? { list: { getSnapshot: () => sessionList } } : undefined,
    conversation,
  }
  const ctx = {
    slots: slotService,
    inject (names, callback) {
      // `ctx.inject` resolves only when EVERY named service is mounted, which is what keeps the
      // settings page alive in a profile without the trigger pipeline.
      if (names.some(name => services[name] === undefined)) return () => {}
      const scope = {
        ...services,
        effect (factory) { const dispose = factory(); effects.push(dispose); return dispose },
        get (name) { return services[name] },
      }
      callback(scope)
      // A real Cordis injection returns a disposer that ends the scope; the fixture returns one that
      // really tears the scope's effects down, so "plugin.dispose()" below is a genuine unload.
      return () => {
        for (const dispose of effects.splice(0).reverse()) { try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ } }
      }
    },
    effect (factory) { const dispose = factory(); effects.push(dispose); return dispose },
    get (name) { return services[name] },
  }
  /**
   * The REAL unload a plugin's `apply` produces: Cordis disposes every registration made through the
   * context (injections, effects, slots). Running this — rather than poking the recorded effects — is
   * what makes "the styles are gone after unload" a statement about the plugin.
   *
   * It runs with THIS mount's page installed, because the style disposer calls `style.remove()` on a
   * node the browser later detaches: the fixture must be looking at the same document the mount wrote to.
   */
  const disposePlugin = () => withPage(() => {
    for (const dispose of effects.splice(0).reverse()) { try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ } }
    for (const entry of injections.splice(0).reverse()) { try { entry.dispose?.() } catch { /* ignore */ } }
    for (const definition of slots.splice(0)) { try { definition.dispose?.() } catch { /* ignore */ } }
  })
  return { ctx, effects, slots, injections, tabTypes, triggers, openedTabs, selectedPanels, disposePlugin, page, withPage }
}

// ---- 5. the fetch stub: one literal reply per route -------------------------------------------
const PAGE = { ref: 'dsh-browser://profile/7', title: 'Example docs', url: 'https://example.com/docs', browser: 'Edge', windowId: 3, authorized: true }
const APP = {
  ref: 'dsh-app://11111111-2222-3333-4444-555555555555/0123456789abcdef01234567',
  label: 'Notepad — notes.txt', name: 'notepad', process: 'notepad', pid: 4242, hwnd: 99, identityStrength: 'strong',
}
// THE REAL PROTOCOL, as lib/browser/host.js implements it:
//   GET  /browser/list   → {connected, tabs, windows}            (NO `access` field)
//   GET  /browser/access → {enabled, profile?, windowId?, windows, refs}
//   POST /browser/access → the same shape as GET /access
// A fixture that put `access` inside `list` is what hid the "暂时无法选择窗口" bug: the panel read a
// field the real route never sends, so the window picker was always empty.
const WINDOW = { profile: 'p', windowId: 3, browser: 'Edge', profileLabel: 'main', tabCount: 1, activeTitle: 'Example docs' }
const ACCESS = { enabled: true, profile: 'p', windowId: 3, windows: [WINDOW], refs: [PAGE.ref] }
// The application resolve answer mirrors the REAL route: `ok`, `app`, and the verified context block
// the send path returns to the model. A stub without `context` cannot distinguish "verification ran"
// from "the client fell back to a bare mention", which is exactly what the send test must prove.
const APP_CONTEXT = `<computer_use_app>\n${JSON.stringify({ ref: APP.ref, hwnd: APP.hwnd, pid: APP.pid, started: '638000000000000000', identity: 'strong' })}\n</computer_use_app>`
// The access state is held by the fixture so GET reflects whatever the last POST set, exactly like the
// real per-conversation store (`BrowserAccess.set` returns the new state, and a later GET reads it).
let accessState = ACCESS
const replies = {
  '/api/computer-use/browser/list': () => ({ connected: true, tabs: [PAGE], windows: [WINDOW] }),
  '/api/computer-use/browser/access': () => accessState,
  '/api/computer-use/browser/setup': () => ({ url: 'http://127.0.0.1:43187/setup', extensionPath: 'C:/ext' }),
  '/api/computer-use/browser/focus': () => ({ ok: true }),
  '/api/computer-use/references/apps': () => ({ apps: [APP], total: 1 }),
  '/api/computer-use/references/apps/resolve': () => ({ ok: true, picked: true, app: APP, context: APP_CONTEXT }),
}
/** Apply a POST /access body the way the host does, and answer with the resulting state. */
function applyAccess (body) {
  if (body.enabled === false) {
    accessState = { enabled: false, windows: [WINDOW], refs: accessState.refs }
    return accessState
  }
  accessState = { enabled: true, profile: body.profile, windowId: body.windowId, windows: [WINDOW], refs: accessState.refs }
  return accessState
}
const calls = []
sandbox.fetch = async (url, options = {}) => {
  const parsed = new URL(url, 'http://127.0.0.1')
  const body = options.body ? JSON.parse(options.body) : undefined
  calls.push({ path: parsed.pathname, search: parsed.searchParams, method: options.method || 'GET', body })
  const reply = replies[parsed.pathname]
  if (!reply) return { ok: false, status: 404, json: async () => ({ error: 'unknown route' }) }
  // A POST to /access MUTATES the fixture state first, so a later GET sees what the human just chose.
  if (parsed.pathname === '/api/computer-use/browser/access' && (options.method || 'GET') === 'POST') {
    return { ok: true, status: 200, json: async () => applyAccess(body) }
  }
  return { ok: true, status: 200, json: async () => reply() }
}
const tick = () => new Promise(resolve => setImmediate(resolve))

// The candidate objects are built INSIDE the vm realm, so their prototypes differ from this realm's
// Object and `deepStrictEqual` would reject an equal plain object. Every cross-realm comparison goes
// through plain(), which copies own enumerable fields into a THIS-realm object, so the assertion
// compares values rather than prototypes.
const plain = value => {
  if (Array.isArray(value)) return value.map(plain)
  if (value === null || typeof value !== 'object') return value
  const copy = {}
  for (const key of Object.keys(value)) copy[key] = plain(value[key])
  return copy
}

/** Flatten a rendered element tree to its text. Used before the panel section, so it lives here. */
const flatten = node => {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flatten).join('')
  if (typeof node !== 'object') return ''
  return flatten(node.props?.children)
}

// ---- 6. apply() registers the settings page, both @ sources and the sidebar tab ----------------
const mainMount = createClientContext({ page: mainPage })
const { ctx, effects, slots, injections, tabTypes, triggers, openedTabs, selectedPanels, disposePlugin, page } = mainMount
const layout = ctx.get('layout')
// `apply` runs against THIS mount's own page, so the <style> it mounts is in `page.mounted` and nowhere
// else. Every later mount in this file installs its own page the same way.
mainMount.withPage(() => bundle.apply(ctx))
await tick()

assert.ok(slots.some(definition => definition.name === 'settings.section'), 'the settings page must still be registered')
assert.ok(injections.some(entry => entry.name === 'settings.section'))
assert.ok(injections.some(entry => entry.name === 'sidebar.right.pane.tab'), 'the sidebar body must be registered')
assert.deepEqual(tabTypes.map(type => [type.id, type.kind, type.priority]), [['computer-use-browser', 'computer-use-browser', 'extension']])
assert.deepEqual(triggers.live.sources.map(src => src.name), ['computer-use-pages', 'computer-use-apps'])
assert.ok(triggers.live.sources.every(src => src.trigger === '@'))
assert.equal(page.mounted.size, 1, 'the tab styles are mounted once, on this mount\'s own document')
assert.match([...page.mounted][0].textContent, /\.cu-ref/)

// ---- 6b. THE PANEL LIST NEEDS ITS `main` SEAT ------------------------------------------------
// The Sidebar calls `ctx.layout.selectPanel(id)` for a panel-list row; that THROWS unless the same
// key is registered in the root-scoped `main` slot (measured on the real deployment: the icon was
// visible and every click failed with `main panel "computer-use-browser" is not registered`).
const mainSlot = slots.find(definition => definition.name === 'main')
assert.ok(mainSlot, 'the panel-list row must have a matching `main` registration')
assert.equal(mainSlot.key, 'computer-use-browser', 'and it must use the SAME key as the row')
const panelListRow = slots.find(definition => definition.name === 'sidebar.panellist')
assert.ok(panelListRow, 'the navigation row must be registered')
assert.equal(panelListRow.id, mainSlot.key, 'row id and main key are one identity')

// ---- 6b2. THE ROW GLYPH: an SVG with an EXPLICIT small size --------------------------------
//
// TWO MEASURED FAILURES, IN ORDER:
//   1. The row first returned the TEXT `◎`, a full-width CJK glyph: wider than the host's 16px
//      leading cell, so "浏览器" sat further right than "插件", "自动化任务" and "Markdown".
//   2. The fix then used width/height `100%`. On the first real 3.1.0 install (DSH Desktop
//      0.2.2-rc.5) that rendered a ~270×270 pointer between Automation tasks and Markdown and pushed
//      the label out of the visible row: `100%` resolves against the parent, and this element has no
//      definite parent width, so it laid itself out at whatever the aspect box allowed.
//
// So the contract asserted here is a NUMBER. Percentages must fail this test: an SVG that sizes
// itself at 300×150 (the default replaced-element box) or stretches to the nav is the regression.
{
  const tree = renderer.render(panelListRow.component, {})
  assert.equal(tree?.type, 'svg', `the row icon must be an SVG, got ${JSON.stringify(tree?.type)}`)
  const p = tree.props
  const style = p.style || {}
  // 1. The intrinsic size is a NUMBER, and a small one — never a percentage, never absent.
  for (const [axis, value] of [['width', p.width], ['height', p.height], ['style.width', style.width], ['style.height', style.height]]) {
    assert.equal(typeof value === 'number' || (typeof value === 'string' && /^\d+px$/.test(value)), true,
      `${axis} must be a fixed size, got ${JSON.stringify(value)}`)
    assert.equal(String(value).includes('%'), false, `${axis} must never be a percentage (this is the 270px bug)`)
  }
  const numeric = value => Number(String(value).replace('px', ''))
  assert.equal(numeric(p.width), 16, 'the glyph is 16 CSS px, the same cell as neighbouring panel icons')
  assert.equal(numeric(p.height), 16)
  assert.equal(numeric(style.width), 16, 'and the inline style agrees with the attribute')
  assert.equal(numeric(style.height), 16)
  // 2. A flex row must not stretch it, and it must not fall back to the 300×150 replaced box.
  assert.equal(style.flex, 'none', 'no flex growth: a row cannot stretch the glyph')
  assert.equal(style.display, 'block', 'a definite block box, not an inline auto-sized one')
  assert.equal(p.viewBox, '0 0 16 16', 'the viewBox carries the proportions, the CSS carries the size')
  // 3. A host that offers a size is honoured — 16 or 18, nothing else.
  assert.equal(renderer.render(panelListRow.component, { size: 18 }).props.width, 18)
  assert.equal(renderer.render(panelListRow.component, { size: 16 }).props.width, 16)
  for (const bad of [undefined, null, '100%', 32, 0, NaN]) {
    assert.equal(renderer.render(panelListRow.component, { size: bad }).props.width, 16,
      `an unsupported size (${String(bad)}) must fall back to 16, never widen the row`)
  }
  assert.equal(p['aria-hidden'], 'true', 'the row label is the accessible name; a hidden glyph avoids a second one')
  // MONOCHROME, NO PLATE: the colour must come from the row so hover/selected states apply unchanged.
  assert.equal(p.fill, 'none', 'no plate or filled background box')
  assert.equal(p.stroke, 'currentColor', 'the outline follows the row colour')
  // The occupant renders NO text: the visible label (and its left layout) belong to the host.
  assert.equal(flatten(tree), '', 'the glyph must not render a label of its own')
  const paths = [].concat(tree.props.children ?? [])
  assert.ok(paths.length >= 2, 'a pointer plus its click rays')
  for (const child of paths) {
    assert.equal(child.type, 'path', 'the glyph is vector paths only')
    assert.ok(!/url\(|gradient|<image/i.test(String(child.props?.fill ?? '') + String(child.props?.stroke ?? '')),
      'no gradient or embedded image: one flat currentColor mark')
  }
  const solid = paths.filter(child => child.props.fill === 'currentColor')
  assert.equal(solid.length, 1, 'exactly one solid arrow body')
  assert.ok(paths.length - solid.length >= 4, 'and the four short rays around its tip')
  // The old text glyph must be gone, not merely supplemented.
  assert.equal(flatten(tree).includes('◎'), false, 'the text glyph must not come back')
  assert.equal(/[◎◉●]/.test(flatten(tree)), false, 'no character glyph in the row icon at all')
  // And the shipped source must not reintroduce a percentage size anywhere in this component.
  const iconSource = source.slice(source.indexOf('function BrowserPanelIcon'), source.indexOf('function BrowserPanel ('))
  assert.doesNotMatch(iconSource, /width:\s*'100%'|height:\s*'100%'/, 'the percentage size that caused the 270px pointer is gone')
}

// Selecting it must not throw, and must hand the human to THIS conversation's right-side tab.
assert.doesNotThrow(() => layout.selectPanel(mainSlot.key))
assert.deepEqual(selectedPanels, ['computer-use-browser'])

// ---- 6c. the launcher hands over to the right Sidebar ----------------------------------------
// A Session is on screen, so the launcher renders nothing in the main column and opens the tab
// instead (the Browser panel reads that Session's window authorization, so it belongs in the pane).
//
// THE MEASURED BUG THIS PINS: `selectPanel(null)` unmounts this component; a cleanup that cancelled
// the pending animation frame therefore cancelled the very `openTab` that makes the click work, and
// the deployment showed an icon whose click produced no tab. The frames belong to the PLUGIN scope,
// and the tab must open even after the component is unmounted.
{
  const frames = []
  sandbox.requestAnimationFrame = callback => { frames.push(callback); return frames.length }
  sandbox.cancelAnimationFrame = id => { frames[id - 1] = null }
  try {
    const tree = renderer.render(mainSlot.component, {})
    assert.equal(tree, null, 'with a Session on screen the main column keeps painting the Conversation')
    assert.equal(openedTabs.length, 0, 'the tab opens on a later frame, not during render')
    assert.deepEqual(selectedPanels, ['computer-use-browser', null], 'the global panel was deselected first')
    assert.equal(frames.length, 1, 'the hand-over starts with one scheduled frame')

    // The host unmounts this component the moment the global panel is deselected — that is when the
    // cancellation used to happen. Unmount FIRST, then run the frames.
    renderer.unmount(mainSlot.component)
    assert.ok(!frames.some(fn => fn === null), 'unmounting must not cancel the pending hand-over')

    frames[0]()
    assert.equal(frames.length, 2, 'a second frame lets the right Sidebar mount before the tab is placed')
    frames[1]()
    assert.deepEqual(openedTabs, ['computer-use-browser'], 'the tab opens even though the launcher is gone')
  } finally {
    sandbox.requestAnimationFrame = () => 0
    sandbox.cancelAnimationFrame = () => {}
  }
}

// Unloading the PLUGIN does cancel its frames: nothing should open into a disposed sidebar.
{
  const frames = []
  sandbox.requestAnimationFrame = callback => { frames.push(callback); return frames.length }
  sandbox.cancelAnimationFrame = id => { frames[id - 1] = null }
  const unloading = createClientContext()
  const unloadLayout = unloading.ctx.get('layout')
  unloading.withPage(() => bundle.apply(unloading.ctx))
  try {
    // Re-selecting the row here needs the same `main` seat; the layout stub enforces it.
    assert.doesNotThrow(() => unloadLayout.selectPanel('computer-use-browser'))
    const launcher = unloading.slots.find(definition => definition.name === 'main')
    renderer.render(launcher.component, {})
    assert.equal(frames.length, 1)
    // This mount owns its own page, so its style is in ITS set. A sibling mount's style is not its
    // responsibility, and this assertion proves one instance cleans up after itself.
    assert.equal(unloading.page.mounted.size, 1, 'this mount mounted its own style')
    unloading.disposePlugin()
    assert.equal(frames[0], null, 'plugin unload cancels the pending hand-over')
    assert.equal(unloading.page.mounted.size, 0, 'and this mount removes its own style')
    renderer.unmount(launcher.component)
    assert.deepEqual(unloading.openedTabs, [], 'and no tab is opened after disposal')
  } finally {
    sandbox.requestAnimationFrame = () => 0
    sandbox.cancelAnimationFrame = () => {}
  }
}

// With NO Session on screen the launcher says so instead of showing a dead icon, and it never
// claims a tab it cannot open.
{
  const sessionless = createClientContext({ emptySessions: true })
  sessionless.withPage(() => bundle.apply(sessionless.ctx))
  const lonely = sessionless.slots.find(definition => definition.name === 'main')
  assert.ok(lonely, 'the main seat is registered even with no Session')
  let frames = 0
  sandbox.requestAnimationFrame = () => { frames++; return 1 }
  sandbox.cancelAnimationFrame = () => {}
  try {
    const tree = renderer.render(lonely.component, {})
    const text = flatten(tree)
    assert.match(text, /浏览器/)
    assert.match(text, /聊天会话/, 'a Session-less host gets a plain notice, not a dead click')
    assert.deepEqual(sessionless.openedTabs, [], 'and no tab is opened for a conversation that is not there')
    assert.equal(frames, 0, 'and no frame is scheduled for a hand-over that cannot happen')
  } finally {
    sandbox.requestAnimationFrame = () => 0
  }
  renderer.unmount(lonely.component)
}

// ---- 7. the page source talks ONLY to the browser surface ------------------------------------
const pageSource = triggers.live.sources.find(src => src.name === 'computer-use-pages')
calls.length = 0
const pageRows = await pageSource.candidates({ sessionId: 'sess-1' }, { query: '', drilled: false, quoted: false, signal: undefined })
assert.deepEqual(calls.map(call => call.path), ['/api/computer-use/browser/list'],
  'a browser @ search must call the browser surface only — never enumerate desktop windows')
assert.equal(calls[0].search.get('session'), 'sess-1')
assert.equal(pageRows.length, 1)
assert.equal(pageRows[0].name, 'Example docs')
assert.match(pageRows[0].description, /example\.com/)
assert.match(pageRows[0].description, /本会话已授权/)

const pagePick = pageSource.onPick({ candidate: pageRows[0], session: { sessionId: 'sess-1' }, action: 'pick', via: 'menu' })
assert.deepEqual(plain(pagePick), {
  insert: { source: 'computer-use-pages', ref: PAGE.ref, label: 'Example docs', appearance: 'file', clipboardText: '@[Example docs](dsh-browser://profile/7)' },
})
assert.equal(draft.inserted.length, 0, 'the source never touches the draft itself; the consuming surface applies the insert')

calls.length = 0
assert.equal(pageSource.openReference({ sessionId: 'sess-1' }, { ref: PAGE.ref }), true)
await tick()
assert.deepEqual(calls.map(call => [call.method, call.path]), [['POST', '/api/computer-use/browser/focus']])
assert.equal(calls[0].body.ref, PAGE.ref)
assert.equal(calls[0].body.session, 'sess-1')
assert.equal(pageSource.openReference({ sessionId: 'sess-1' }, { ref: 'dsh-app://nope' }), false, 'a foreign ref is not revealed')

// ---- 8. the application source talks ONLY to the reference surface ---------------------------
const appSource = triggers.live.sources.find(src => src.name === 'computer-use-apps')
assert.equal(typeof appSource.candidates, 'function')
for (const query of ['', 'note', '   ']) {
  calls.length = 0
  const appRows = await appSource.candidates({ sessionId: 'sess-1' }, { query, drilled: false, quoted: false, signal: undefined })
  assert.deepEqual(calls.map(call => call.path), ['/api/computer-use/references/apps'],
    'an application @ search must reach the reference surface only — no browser call')
  // The wire contract: an EMPTY query omits `q` entirely (there is nothing to filter by), while any
  // non-empty query rides it verbatim. `URLSearchParams.get` answers '' for an absent parameter, so
  // the assertion must name null — that IS the real protocol, not a fixture detail.
  assert.equal(calls[0].search.get('q'), query === '' ? null : query)
  if (query === '') assert.equal(calls[0].search.has('q'), false, 'an empty query sends no q parameter at all')
  assert.deepEqual(appRows.map(row => row.name), ['Notepad — notes.txt'])
}

const appPick = appSource.onPick({ candidate: (await appSource.candidates({ sessionId: 'sess-1' }, { query: '', drilled: false, quoted: false }))[0], session: { sessionId: 'sess-1' }, action: 'pick', via: 'menu' })
// THE CHIP REF CARRIES ITS OWN CONVERSATION. `serialize(ref, signal)` gets no session, so the binding
// must travel with the chip — that is what lets the same window sit in two drafts and survive a reload.
assert.equal(appPick.insert.source, 'computer-use-apps')
assert.equal(appPick.insert.label, 'Notepad — notes.txt')
assert.equal(appPick.insert.appearance, 'file')
// `clipboardText` stays the PLAIN mention: it is what a human copies and what the host parses.
assert.equal(appPick.insert.clipboardText, `@[Notepad — notes.txt](${APP.ref})`)
assert.equal(appPick.insert.ref,
  `dsh-app:${encodeURIComponent('sess-1')}::${APP.ref}::${encodeURIComponent('Notepad — notes.txt')}`,
  'the chip ref encodes the picking conversation, the app ref and a cosmetic label')

// THE PICK REPORT FOR **THIS** PICK, checked before anything else touches the request log. Ordering
// matters: the awkward-id case below clears `calls`, so a search performed afterwards would find the
// wrong request (or none) and quietly stop testing the pick at all.
await tick()
{
  const pickReport = calls.find(call => call.path === '/api/computer-use/references/apps/resolve')
  assert.ok(pickReport, 'a human pick is reported to the host so only a real pick becomes a session reference')
  assert.equal(pickReport.body.pick, true)
  assert.equal(pickReport.body.session, 'sess-1')
  assert.equal(pickReport.body.ref, APP.ref, 'the host receives the app ref, not the internal carrier')
}

// ESCAPING IS A CONTRACT, SO TEST IT WITH SOMETHING THAT ACTUALLY NEEDS IT. `encodeURIComponent('sess-1')`
// is `sess-1`, so asserting "the raw id does not appear" proves nothing for a normal id. A session id
// containing the `::` separator (or a slash) is the case that would corrupt the carrier.
// This case starts with its OWN empty log, so it cannot borrow the pick report above.
{
  const awkward = 'ab::cd/1 %'
  const chip = appSource.onPick({
    candidate: (await appSource.candidates({ sessionId: awkward }, { query: '', drilled: false, quoted: false }))[0],
    session: { sessionId: awkward },
    action: 'pick',
  }).insert
  assert.ok(!chip.ref.includes('::' + awkward) && !chip.ref.includes(awkward + '::'),
    'the embedded session id never contributes a raw separator')
  const encoded = encodeURIComponent(awkward)
  assert.equal(chip.ref, `dsh-app:${encoded}::${APP.ref}::${encodeURIComponent('Notepad — notes.txt')}`,
    'the session is percent-encoded when it contains separators')
  // …and it round-trips: the send path names exactly that session back to the host.
  await tick()
  calls.length = 0
  await appSource.codec.serialize(chip.ref, new AbortController().signal)
  const roundTrip = calls.find(call => call.path === '/api/computer-use/references/apps/resolve')
  assert.equal(roundTrip.body.session, awkward, 'a session id with separators survives the round trip intact')
  assert.equal(roundTrip.body.ref, APP.ref)
}
assert.equal(appSource.openReference({ sessionId: 'sess-1' }, { ref: APP.ref }), false,
  'an application chip click must never pull a window to the front')

// ---- 8b. THE SAME WINDOW IN TWO DRAFTS -------------------------------------------------------
//
// The bug this pins: a `Map<appRef, session>` was overwritten by whichever conversation picked last,
// so "sess-2 → Add" retargeted the chip already sitting in sess-1's draft — and a reload lost the map
// entirely. Both chips now carry their own conversation, and each serializes against its own draft.
{
  const appRows = await appSource.candidates({ sessionId: 'sess-1' }, { query: '', drilled: false, quoted: false })
  const firstChip = appSource.onPick({ candidate: appRows[0], session: { sessionId: 'sess-1' }, action: 'pick' }).insert
  const secondChip = appSource.onPick({ candidate: appRows[0], session: { sessionId: 'sess-2' }, action: 'pick' }).insert
  assert.notEqual(firstChip.ref, secondChip.ref, 'the same window in two drafts produces two distinct chips')
  assert.equal(firstChip.clipboardText, secondChip.clipboardText, 'but they copy the same mention')

  // Sending from sess-1 names sess-1 even though sess-2 picked later.
  calls.length = 0
  await appSource.codec.serialize(firstChip.ref, new AbortController().signal)
  const one = calls.find(call => call.path === '/api/computer-use/references/apps/resolve')
  assert.equal(one.body.session, 'sess-1', 'the first draft still resolves against its own conversation')

  // …and sess-2 names sess-2.
  calls.length = 0
  await appSource.codec.serialize(secondChip.ref, new AbortController().signal)
  const two = calls.find(call => call.path === '/api/computer-use/references/apps/resolve')
  assert.equal(two.body.session, 'sess-2', 'the second draft resolves against ITS conversation')

  // RELOAD: nothing is kept in process memory, so a freshly applied bundle resolves the SAME chip
  // string to the same conversation. This is the property a Map could not have.
  const reloaded = createClientContext()
  reloaded.withPage(() => bundle.apply(reloaded.ctx))
  await tick()
  const reloadedSource = reloaded.triggers.live.sources.find(src => src.name === 'computer-use-apps')
  calls.length = 0
  await reloadedSource.codec.serialize(firstChip.ref, new AbortController().signal)
  const afterReload = calls.find(call => call.path === '/api/computer-use/references/apps/resolve')
  assert.equal(afterReload.body.session, 'sess-1', 'a reloaded bundle recovers the conversation from the chip itself')

  // A LEGACY bare carrier (an older draft, or a pasted mention) still resolves, using the session
  // whose list is on screen — and the host still decides whether that conversation may use it.
  calls.length = 0
  const legacyRef = `@[Notepad](${APP.ref})`
  await assert.rejects(reloadedSource.codec.serialize(legacyRef, new AbortController().signal),
    /没有所属会话/, 'a mention with no conversation is refused rather than guessed')
  assert.equal(calls.length, 0, 'and nothing is sent to the host for it')

  // The clipboard projection of a carrier is the plain mention, never the carrier.
  const copied = appSource.codec.clipboardText(firstChip.ref)
  assert.equal(copied, `@[Notepad — notes.txt](${APP.ref})`, 'clipboardText is the plain mention')
  assert.ok(!copied.includes('::'), 'the internal carrier never leaks into a copy')
}

// ---- 9. category queries belong to the native file source, not to these two -------------------
for (const query of ['文件:', '文件夹：x', 'files:', '对话:', 'session']) {
  calls.length = 0
  assert.equal((await pageSource.candidates({ sessionId: 's' }, { query, drilled: false, quoted: false })).length, 0)
  assert.equal((await appSource.candidates({ sessionId: 's' }, { query, drilled: false, quoted: false })).length, 0)
  assert.equal(calls.length, 0, 'a category query reaches no host route at all')
}
calls.length = 0
assert.equal((await pageSource.candidates({ sessionId: 's' }, { query: '', drilled: true, quoted: false })).length, 0,
  'a drilled hit is the native source\'s business')
assert.equal((await pageSource.candidates({ sessionId: 's' }, { query: '', drilled: false, quoted: true })).length, 0)
assert.equal(calls.length, 0)

// ---- 10. an unavailable service degrades, it does not throw ----------------------------------
sandbox.fetch = async () => { throw Object.assign(new Error('offline'), { status: 503 }) }
const offlinePage = await pageSource.candidates({ sessionId: 's' }, { query: '', drilled: false, quoted: false })
assert.equal(offlinePage.length, 1)
assert.equal(offlinePage[0].value, 'setup', 'an unreachable browser surface offers its connection setup instead of an error')
assert.equal((await appSource.candidates({ sessionId: 's' }, { query: '', drilled: false, quoted: false })).length, 0,
  'an unreachable application inventory contributes no rows')
sandbox.fetch = async () => ({ ok: true, status: 200, json: async () => ({ connected: false, tabs: [], windows: [] }) })
assert.equal((await pageSource.candidates({ sessionId: 's' }, { query: '', drilled: false, quoted: false }))[0].value, 'setup',
  'a disconnected browser still offers its connection setup')
sandbox.fetch = async () => ({ ok: true, status: 200, json: async () => ({ apps: [], unavailable: 'inventory down' }) })
assert.equal((await appSource.candidates({ sessionId: 's' }, { query: '', drilled: false, quoted: false })).length, 0,
  'an unavailable inventory contributes no rows rather than a fake one')
sandbox.fetch = async (url, options = {}) => {
  const parsed = new URL(url, 'http://127.0.0.1')
  calls.push({ path: parsed.pathname, search: parsed.searchParams, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : undefined })
  const reply = replies[parsed.pathname]
  return { ok: true, status: 200, json: async () => reply() }
}

// ---- 11. the sidebar panel really renders, and its control really inserts --------------------
const panelDefinition = slots.find(definition => definition.name === 'sidebar.right.pane.tab')
const BrowserPanel = panelDefinition.component
const panelProps = panelDefinition.inject('sess-1')
assert.equal(panelProps.sessionId, 'sess-1')
assert.ok(panelProps.conversation, 'the panel receives the conversation so a click can reach the draft')

const texts = []
const controls = []
const fields = []
const collect = node => {
  if (node === null || node === undefined || node === false) return
  if (typeof node === 'string' || typeof node === 'number') { texts.push(String(node)); return }
  if (Array.isArray(node)) { for (const child of node) collect(child); return }
  if (typeof node !== 'object') return
  if (node.props && typeof node.props.onClick === 'function') controls.push({ node, text: flatten(node.props.children) })
  // The authorization controls are form fields: their handlers are onChange, not onClick.
  if (node.props && typeof node.props.onChange === 'function' && (node.type === 'select' || node.type === 'input')) {
    fields.push({ node, type: node.type, options: node.props.children })
  }
  collect(node.props?.children)
}
const renderPanel = async () => {
  renderer.render(BrowserPanel, panelProps)
  await tick()
  const settled = renderer.render(BrowserPanel, panelProps)
  await tick()
  texts.length = 0
  controls.length = 0
  fields.length = 0
  collect(settled)
  return settled
}

calls.length = 0
await renderPanel()
assert.ok(calls.some(call => call.path === '/api/computer-use/browser/list'), 'the panel reads the browser surface')
assert.ok(!calls.some(call => call.path.startsWith('/api/computer-use/references')), 'the page tab must not enumerate desktop windows')
assert.ok(texts.includes('Example docs'), `the panel must list the page title; saw ${JSON.stringify(texts.slice(0, 30))}`)

// THE WINDOW PICKER. The measured bug: the picker said "暂时无法选择窗口" on a real host because the
// panel read `access` out of the LIST answer, which carries only top-level `windows`, and never read
// `/access` at all. Both halves are asserted here: the options come from the list's `windows`, and
// the pinned selection comes from `/access`.
{
  const picker = fields.find(field => field.type === 'select')
  assert.ok(picker, 'the panel must offer the window picker')
  const optionTexts = flatten(picker.node.props.children)
  assert.match(optionTexts, /Edge/, `the picker must list the connected window; saw ${JSON.stringify(optionTexts)}`)
  assert.match(optionTexts, /窗口 3/, 'and identify it the way the host does')
  assert.equal(picker.node.props.disabled, false, 'a connected window makes the picker usable')
  assert.equal(picker.node.props.value, 'p/3', 'the selected window comes from GET /access')
  // The access state is read from ITS OWN route, not from the list answer.
  assert.ok(calls.some(call => call.method === 'GET' && call.path === '/api/computer-use/browser/access'),
    'the panel must read the conversation authorization from GET /access')
  // THE REQUEST BUDGET. `renderPanel()` renders twice, but the second render reuses the same deps
  // (`sessionId`, `view`, `search`, `revision`), so the list effect must NOT run again. The honest
  // assertion is therefore ONE `/list` for the whole settled mount.
  //
  // The failure this pins was a SECOND, redundant fetch: the effect's own load PLUS the inventory
  // feed's subscribe-time poll, which doubled the request behind a single render. Counting the
  // routes — rather than the renders — is what keeps both mistakes visible.
  const listGets = calls.filter(call => call.path === '/api/computer-use/browser/list' && call.method === 'GET')
  assert.equal(listGets.length, 1, `one list request per settled mount, not one per responsibility; saw ${listGets.length}`)
  assert.equal(calls.filter(call => call.path === '/api/computer-use/browser/list' && call.method !== 'GET').length, 0)
  const toggle = fields.find(field => field.type === 'input')
  assert.ok(toggle, 'the panel must offer the authorization switch')
  assert.equal(toggle.node.props.checked, true, 'the switch reflects GET /access')
  assert.equal(toggle.node.props.disabled, false, 'a pinned window makes the switch usable')
}

const addButton = controls.find(control => control.text.includes('+') && String(control.node.props.title).includes('Example docs'))
assert.ok(addButton, 'each row must offer its add control')
assert.equal(draft.inserted.length, 0)
addButton.node.props.onClick()
assert.equal(draft.inserted.length, 1, 'clicking a row must insert exactly one draft reference')
assert.equal(draft.inserted[0].reference.source, 'computer-use-pages')
assert.equal(draft.inserted[0].reference.ref, PAGE.ref)
assert.equal(draft.inserted[0].span.draftRev, 7, 'the insert is CAS-guarded by the live draft revision')
assert.equal(draft.inserted[0].span.start, 'hello'.length)
assert.deepEqual(draft.persisted, [true], 'the draft is persisted, never submitted')

// The authorization switch posts to the browser surface with the conversation and the window.
const revoke = controls.find(control => control.text.includes('关闭本会话授权'))
assert.ok(revoke, 'an enabled conversation must expose the switch-off control')
calls.length = 0
await revoke.node.props.onClick()
await tick()
const accessCall = calls.find(call => call.path === '/api/computer-use/browser/access')
assert.ok(accessCall, 'the switch must use the browser surface')
assert.equal(accessCall.method, 'POST')
assert.equal(accessCall.body.session, 'sess-1', 'the POST names the conversation by its real key')
assert.equal(accessCall.body.enabled, false)
// The POST answer IS the new state: adopting it must not schedule a duplicate GET /access.
assert.equal(calls.filter(call => call.path === '/api/computer-use/browser/access' && call.method === 'GET').length, 0,
  'a POST already answers the new state; no second read is issued')

// A human choosing a window enables access for THAT window (the checkbox never guesses one).
{
  calls.length = 0
  const picker = fields.find(field => field.type === 'select')
  await picker.node.props.onChange({ target: { value: 'p/3' } })
  await tick()
  const chosen = calls.find(call => call.path === '/api/computer-use/browser/access' && call.method === 'POST')
  assert.ok(chosen, 'choosing a window must POST the authorization')
  assert.equal(chosen.body.enabled, true)
  assert.equal(chosen.body.profile, 'p')
  assert.equal(chosen.body.windowId, 3)
}

// The application tab renders from the reference surface and inserts an application chip.
const appTab = controls.find(control => control.text === '应用')
assert.ok(appTab, 'the panel must offer the application tab')
calls.length = 0
appTab.node.props.onClick()
await tick()
await renderPanel()
const afterSwitch = calls.slice()
assert.ok(afterSwitch.some(call => call.path === '/api/computer-use/references/apps'), 'the application tab reads the reference surface')
assert.ok(!afterSwitch.some(call => call.path === '/api/computer-use/browser/list'),
  `the application tab must not enumerate windows through the browser route; saw ${JSON.stringify(afterSwitch.map(call => call.path))}`)
assert.ok(texts.includes('Notepad — notes.txt'), `the application tab must list the window; saw ${JSON.stringify(texts.slice(0, 30))}`)
const appAdd = controls.find(control => control.text.includes('+') && String(control.node.props.title).includes('Notepad'))
assert.ok(appAdd)
appAdd.node.props.onClick()
await tick()
// THE SIDEBAR IS THE SECOND PICK ENTRY POINT: it must produce the SAME carrier the @ picker does,
// with THIS panel's conversation on it, so a window added here cannot be read as another chat's pick.
const sidebarChip = draft.inserted.at(-1).reference
assert.equal(sidebarChip.source, 'computer-use-apps')
assert.equal(sidebarChip.ref, `dsh-app:${encodeURIComponent('sess-1')}::${APP.ref}::${encodeURIComponent('Notepad — notes.txt')}`,
  'the sidebar chip carries the panel conversation, exactly like an @ pick')
assert.equal(sidebarChip.clipboardText, `@[Notepad — notes.txt](${APP.ref})`, 'and the plain mention for copying')
assert.equal(sidebarChip.appearance, 'file')
await tick()
const sidebarPick = calls.find(call => call.path === '/api/computer-use/references/apps/resolve' && call.body?.pick === true)
assert.ok(sidebarPick, 'a sidebar add is reported as a human pick too')
assert.equal(sidebarPick.body.session, 'sess-1')
assert.equal(sidebarPick.body.ref, APP.ref)

renderer.unmount(BrowserPanel)

// ---- 11b. SEND-TIME re-verification -----------------------------------------------------------
// A chip was inserted when the window was picked; by SEND the process may be gone. The codec must
// resolve again and REFUSE, so the model never receives a stale HWND.
{
  const appCodec = triggers.live.sources.find(src => src.name === 'computer-use-apps').codec
  assert.equal(typeof appCodec.serialize, 'function', 'application references must serialize at send time')

  // A live window serializes to the verified context block — driven by a REAL chip ref, the string a
  // draft actually persists (a bare appRef is the legacy path, tested separately below).
  calls.length = 0
  const serialized = await appCodec.serialize(sidebarChip.ref, new AbortController().signal)
  assert.match(String(serialized), /<computer_use_app>/, 'the send form is the verified app context, not the bare mention')
  const resolveCall = calls.find(call => call.path === '/api/computer-use/references/apps/resolve')
  assert.ok(resolveCall, 'the send path re-resolves the reference')
  assert.equal(resolveCall.body.session, 'sess-1', 'the send-time resolve names the conversation carried by the chip')
  assert.equal(resolveCall.body.ref, APP.ref, 'the host receives the app ref, not the carrier')
  assert.notEqual(resolveCall.body.pick, true, 'a send-time re-check is not a new pick')

  // An exited process: the host answers ok:false and the codec THROWS, keeping the draft.
  const before = sandbox.fetch
  sandbox.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ ok: false, code: 'APP_PROCESS_EXITED', message: '应用已退出（notepad）' }),
  })
  await assert.rejects(appCodec.serialize(sidebarChip.ref, new AbortController().signal), error => {
    assert.match(String(error.message), /APP_PROCESS_EXITED/)
    assert.match(String(error.message), /应用已退出/)
    return true
  }, 'a send-time resolution failure must refuse the send')

  // A replaced window is refused the same way.
  sandbox.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ ok: false, code: 'APP_WINDOW_REPLACED', message: '该 pid/窗口已被另一个进程复用' }),
  })
  await assert.rejects(appCodec.serialize(sidebarChip.ref, new AbortController().signal), /APP_WINDOW_REPLACED/)

  // An `ok:true` answer WITHOUT the verified context is refused too: the bare mention would carry no
  // verification at all, so it must not reach the model as if it had been checked.
  sandbox.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, picked: true }) })
  await assert.rejects(appCodec.serialize(sidebarChip.ref, new AbortController().signal), /APP_RESOLVE_INCOMPLETE/)
  sandbox.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, picked: true, context: '   ' }) })
  await assert.rejects(appCodec.serialize(sidebarChip.ref, new AbortController().signal), /APP_RESOLVE_INCOMPLETE/,
    'a whitespace-only context is not a verification')

  // An unreachable host also refuses rather than sending the mention with an unverified handle.
  sandbox.fetch = async () => { throw new Error('offline') }
  await assert.rejects(appCodec.serialize(sidebarChip.ref, new AbortController().signal), /无法核验应用引用/)

  // A reference from a conversation that never picked it is refused by the host.
  sandbox.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ ok: false, code: 'APP_REFERENCE_NOT_PICKED', message: '这个应用引用不是在本会话里选择的' }),
  })
  await assert.rejects(appCodec.serialize(sidebarChip.ref, new AbortController().signal), /APP_REFERENCE_NOT_PICKED/)

  // A malformed reference never reaches the host.
  calls.length = 0
  sandbox.fetch = before
  await assert.rejects(appCodec.serialize('dsh-app://nope', new AbortController().signal), /格式无效/)
  assert.equal(calls.length, 0, 'a malformed reference is refused without a request')

  // The send-time resolve carries the CONVERSATION, so the host can answer "did this session pick it".
  calls.length = 0
  const sendForm = await appCodec.serialize(sidebarChip.ref, new AbortController().signal)
  assert.match(String(sendForm), /<computer_use_app>|@\[/)
  const sessionResolve = calls.find(call => call.path === '/api/computer-use/references/apps/resolve')
  assert.ok(sessionResolve, 'the send path re-resolves')
  assert.equal(sessionResolve.body.session, 'sess-1', 'and names the conversation carried by the chip')
  assert.notEqual(sessionResolve.body.pick, true, 'a send-time re-check is not a new pick')
}

// A page reference serializes to its own mention (browsers re-authorize per message on the host).
{
  const pageCodec = triggers.live.sources.find(src => src.name === 'computer-use-pages').codec
  assert.equal(await pageCodec.serialize(PAGE.ref, new AbortController().signal), PAGE.ref)
  assert.equal(pageCodec.clipboardText(PAGE.ref), PAGE.ref)
}
// The application clipboard form is the READABLE mention — the same bytes a human copies out of the
// composer and pastes back, and the same form the host parses. It is never the internal carrier.
{
  const appCodec = triggers.live.sources.find(src => src.name === 'computer-use-apps').codec
  assert.equal(appCodec.clipboardText(sidebarChip.ref), `@[Notepad — notes.txt](${APP.ref})`,
    'copying an application chip yields the standard markdown mention')
  assert.ok(!appCodec.clipboardText(sidebarChip.ref).includes('::'), 'the carrier never reaches the clipboard')
  // A legacy bare appRef has no label to rebuild, so the fallback is still a valid mention.
  assert.equal(appCodec.clipboardText(APP.ref), '@[应用](' + APP.ref + ')',
    'a label-less reference still copies a well-formed mention')
}

// ---- 12. unload restores everything ----------------------------------------------------------
// A REAL plugin unload, through the disposers the host would call — not a hand-rolled loop over an
// internal list. After it, nothing THIS MOUNT mounted may still be in ITS document. Other mounts in
// this file have their own pages, so this assertion is about one instance's own cleanup.
assert.equal(page.mounted.size, 1, 'the plugin mounted its styles before unload')
disposePlugin()
await tick()
assert.equal(page.mounted.size, 0, 'plugin.dispose() removes this mount\'s style from its document')
assert.ok([...page.mounted].length === 0, 'no style node survives that unload')
assert.equal(triggers.live.sources.length, 0, 'and the @ sources are unregistered')

// A profile with no trigger pipeline (and no right Sidebar) keeps the settings page working.
const sparse = createClientContext({ inputTriggers: false, sidebar: false })
assert.doesNotThrow(() => sparse.withPage(() => bundle.apply(sparse.ctx)))
assert.ok(sparse.slots.some(definition => definition.name === 'settings.section'))
assert.equal(sparse.triggers.live.sources.length, 0, 'a profile without the trigger pipeline registers no @ sources')

// ---- 13. each host prefix has exactly ONE owner ----------------------------------------------
const hostSource = fs.readFileSync(path.join(root, 'lib/references.js'), 'utf8')
assert.ok(hostSource.includes("export const REFERENCES_API = '/api/computer-use/references'"))
assert.doesNotMatch(hostSource, /path:\s*['"`]\/api\/computer-use\/browser/,
  'lib/references.js must never register the browser prefix — that surface has one owner')
assert.doesNotMatch(hostSource, /browser\.(?:list|access|setAccess|setup|focus)\s*\(/,
  'lib/references.js must not re-implement the browser service methods')
const browserHost = fs.readFileSync(path.join(root, 'lib/browser/host.js'), 'utf8')
assert.ok(browserHost.includes("path: '/api/computer-use/browser'"))
for (const route of ['list', 'access', 'setup', 'focus']) {
  assert.ok(browserHost.includes(`route === '${route}'`), `lib/browser/host.js owns /${route}`)
}
// The client consumes both, each on its owner's URL, and never invents a third.
assert.ok(source.includes("const BROWSER_API = '/api/computer-use/browser'"))
assert.ok(source.includes("const REFERENCES_API = '/api/computer-use/references'"))
assert.ok(!source.includes('/api/computer-use/browser/apps'), 'applications never ride the browser prefix')

// ---- 12b. THE SIDEBAR PIN SWITCH: cancelled rows must be recoverable ------------------------
//
// THE CASE THIS EXISTS FOR: when the human cancels the pin, the sidebar row UNMOUNTS. There is then
// no icon of ours anywhere in the DOM and the More menu is closed — the glyph simply does not exist.
// An implementation that reads "no glyph ⇒ unavailable" can never get out of exactly the state the
// switch is for, so these cases build a REAL DOM where that is true.
//
// The fixture is a miniature host: a `<nav>` holding the panel rows, our row only present while
// `pinned`, a "更多" trigger inside the nav, and a menu that mounts the `sidebar.panellist.actions`
// registration (handing it `onPinnedChange`) only while open. Setting `pinned` through that callback
// re-renders the nav, which is what the real sidebar does.
{
  const pinSource = source.slice(source.indexOf('/* <cu-panel-pin> */'), source.indexOf('/* </cu-panel-pin> */'))
  assert.ok(pinSource.length > 200, 'the pin module must stay extractable from the shipped bundle')
  // It runs in this realm so the assertions compare the same values the client does.
  const pinFactory = new Function(`${pinSource}
    return { createPanelPin, readPinnedRow, findMoreControl, isMenuSurface }`)()
  const { createPanelPin, readPinnedRow, findMoreControl } = pinFactory

  // ---- a tiny DOM ------------------------------------------------------------------------
  const element = (tag, attrs = {}, children = []) => {
    const node = {
      nodeType: 1, tagName: tag.toUpperCase(),
      _attrs: { ...attrs }, children: [], parentElement: null, textContent: '',
      getAttribute (name) { return Object.hasOwn(this._attrs, name) ? this._attrs[name] : null },
      setAttribute (name, value) { this._attrs[name] = String(value) },
      append (child) { child.parentElement = node; node.children.push(child); node._refresh(); return child },
      click () { node._onClick?.() },
      focus () { host.focused = node },
      _refresh () { node.textContent = node.children.map(c => c.textContent || c._attrs?.['aria-label'] || '').join(' ') || node._attrs['aria-label'] || '' },
      querySelectorAll (selector) {
        const out = []
        const tests = selector.split(',').map(part => part.trim())
        const walk = current => {
          for (const child of current.children) {
            const tag = child.tagName.toLowerCase()
            const role = child.getAttribute('role')
            if (tests.some(test => (test === 'button' && tag === 'button') || (test === '[role="button"]' && role === 'button'))) out.push(child)
            walk(child)
          }
        }
        walk(node)
        return out
      },
      querySelector (selector) {
        if (selector === 'nav') {
          const find = current => {
            for (const child of current.children) {
              if (child.tagName.toLowerCase() === 'nav') return child
              const hit = find(child)
              if (hit) return hit
            }
            return null
          }
          return find(node)
        }
        const match = /^\[([a-z-]+)="([^"]+)"\]$/.exec(selector)
        if (match) {
          const find = current => {
            for (const child of current.children) {
              if (child.getAttribute(match[1]) === match[2]) return child
              const hit = find(child)
              if (hit) return hit
            }
            return null
          }
          return find(node)
        }
        if (selector === 'button' || selector === '[role="button"]') return node.querySelectorAll(selector)[0] ?? null
        return null
      },
    }
    for (const child of children) node.append(child)
    return node
  }

  // ---- the fixture host --------------------------------------------------------------------
  const host = {
    pinned: true,
    menuOpen: false,
    pinCalls: [],
    otherEntryPinned: true,
    focused: null,
  }
  const document = element('body')
  const nav = element('nav')
  document.append(nav)

  // Our row: present ONLY while pinned — this is the whole point of the case.
  const ourRow = () => {
    const row = element('div', {})
    const button = element('button', { 'aria-label': '浏览器' })
    const glyph = element('svg', { 'data-cu-glyph': 'browser' })
    button.append(glyph)
    row.append(button)
    // The host's own unpin affordance, present on the pinned row.
    row.append(element('button', { 'aria-label': '从左侧栏取消固定' }))
    return row
  }
  // An unrelated entry that must never be touched.
  const otherRow = () => {
    const row = element('div', {})
    row.append(element('button', { 'aria-label': 'Markdown' }))
    row.append(element('button', { 'aria-label': '从左侧栏取消固定' }))
    return row
  }
  const moreButton = () => {
    const button = element('button', { 'aria-label': '更多' })
    button._onClick = () => { host.menuOpen = !host.menuOpen; render() }
    return button
  }

  let mountSlot = null
  function render () {
    // Rebuild the nav exactly as the host does on a state change.
    nav.children = []
    if (host.pinned) nav.append(ourRow())
    nav.append(otherRow())
    nav.append(moreButton())
    // The menu is a SIBLING of the nav, never inside it, exactly like the host's popup.
    document.children = [nav]
    if (host.menuOpen) {
      const menu = element('div', { role: 'menu' })
      // The host renders our icon in the menu too — and that copy must NOT count as pinned.
      const entry = element('button', { 'aria-label': '浏览器' })
      entry.append(element('svg', { 'data-cu-glyph': 'browser' }))
      menu.append(entry)
      document.append(menu)
      mountSlot?.({
        entries: [{ id: 'computer-use-browser', label: '浏览器', pinned: host.pinned, active: false }],
        onOpen () {},
        onPinnedChange (id, next) {
          host.pinCalls.push([id, next])
          if (id === 'computer-use-browser') { host.pinned = next; render() }
        },
        onDismiss () { host.menuOpen = false; render() },
      })
    } else {
      mountSlot?.(null)
    }
  }
  render()

  const digest = () => ({
    pinned: host.pinned,
    navRows: nav.children.length,
    otherStillPinned: nav.children.some(row => row.textContent.includes('Markdown')),
    menuOpen: host.menuOpen,
  })
  const before = digest()

  const state = { api: null }
  const pin = createPanelPin({
    entryId: 'computer-use-browser',
    root: () => document,
    slotApi: { current: () => state.api },
    // Opening the More menu is the ONLY way to obtain onPinnedChange while our row is gone.
    openMenu: async () => {
      findMoreControl(document)?.click()
      return host.menuOpen
    },
    closeMenu: () => { host.menuOpen = false; render() },
  })
  mountSlot = api => { state.api = api }

  // ---- 1. pinned: the row is there -----------------------------------------------------------
  assert.deepEqual(pin.getSnapshot(), { pinned: true, available: true, action: 'hide' })

  // ---- 2. THE REPORTED CASE: cancelled, NO glyph anywhere, menu closed ------------------------
  host.pinned = false
  host.menuOpen = false
  render()
  // Prove the precondition the bug was about: our icon is genuinely absent from the whole document.
  assert.equal(document.querySelector('[data-cu-glyph="browser"]'), null,
    'precondition: after a real cancellation there is NO glyph of ours in the DOM')
  assert.equal(host.menuOpen, false, 'precondition: the More menu is closed')
  pin.refresh()
  assert.deepEqual(pin.getSnapshot(), { pinned: false, available: true, action: 'show' },
    'a cancelled row reads as OFF and stays OPERABLE — this is the state the switch exists to undo')

  // ---- 3. Turning it back on from Settings really restores the row ----------------------------
  const restored = await pin.setPinned(true)
  assert.equal(restored.ok, true, `restoring must succeed; got ${JSON.stringify(restored)}`)
  assert.equal(restored.closedMenu, true, 'the menu it opened is reported closed')
  assert.equal(host.pinned, true, 'the host\'s own state was changed by onPinnedChange')
  assert.deepEqual(host.pinCalls, [['computer-use-browser', true]], 'exactly one onPinnedChange, once')
  assert.equal(host.menuOpen, false, 'and the menu it opened ended up closed')
  // The row is back in the nav, the unrelated entry was never disturbed, nothing else changed.
  assert.equal(document.querySelector('[data-cu-glyph="browser"]') !== null, true, 'our row is back')
  const after = digest()
  assert.equal(after.otherStillPinned, before.otherStillPinned, 'the other panel entry is untouched')
  assert.equal(after.navRows, before.navRows, 'the row count is unchanged: one row went, one came back')
  pin.refresh()
  assert.equal(pin.getSnapshot().pinned, true, 'and the switch now reads ON')

  // ---- 4. And off again, still without a glyph being needed --------------------------------
  pin.refresh()
  const off = await pin.setPinned(false)
  assert.equal(off.ok, true)
  assert.deepEqual(host.pinCalls, [['computer-use-browser', true], ['computer-use-browser', false]])
  assert.equal(host.pinned, false, 'cancelled again through the same official callback')
  pin.refresh()
  assert.equal(pin.getSnapshot().pinned, false)
  assert.equal(document.querySelector('[data-cu-glyph="browser"]'), null)

  // ---- 5. A host that offers no More trigger is reported, not silently ignored ---------------
  {
    const bare = element('body')
    bare.append(element('nav'))
    const unsupported = createPanelPin({
      entryId: 'computer-use-browser',
      root: () => bare,
      slotApi: { current: () => null },
      openMenu: async () => false,
    })
    assert.equal(unsupported.getSnapshot().available, true, 'the sidebar is mounted, so the row is only absent')
    const answer = await unsupported.setPinned(true)
    assert.equal(answer.ok, false)
    assert.equal(answer.reason, 'host-unsupported', 'an older host is reported, never silently ignored')
    unsupported.dispose()
  }

  // ---- 6. A sidebar that has not mounted yet is unknown, not "cancelled" ---------------------
  {
    const empty = element('body')
    const notMounted = createPanelPin({ root: () => empty, slotApi: { current: () => null } })
    assert.deepEqual(notMounted.getSnapshot(), { pinned: false, available: false, action: null },
      'no nav at all is unknown; the switch shows that as disabled')
    notMounted.dispose()
  }

  pin.dispose()
}


// The settings section really renders the switch, and it is bound to that same state (not a copy).
{
  const context = createClientContext({ page: createDocument() })
  context.withPage(() => bundle.apply(context.ctx))
  await tick()
  const section = context.slots.find(definition => definition.name === 'settings.section')
  assert.ok(section, 'the settings section is registered')
  // The registration returns an element for SettingsPage; render THAT component with the props the
  // registration supplied, so the assertions run against the real page rather than its wrapper.
  const wrapper = renderer.render(section.component, {})
  assert.equal(typeof wrapper?.type, 'function', 'the section renders the settings page component')
  const injected = wrapper.props || {}
  assert.ok(injected.panelPin, 'the page receives the shared pin state, so there is no second switch')
  const tree = renderer.render(wrapper.type, injected)
  assert.ok(tree, 'the settings page renders')
  // It renders even before the host answers /host-debug: the switch must not depend on that request.
  const serialized = flatten(tree)
  assert.match(serialized, /在侧栏显示浏览器|读取中|电脑操控/, `the page painted something; got ${JSON.stringify(serialized.slice(0, 120))}`)
  assert.match(source, /panelPin \? h\('div'/, 'the switch is rendered inside the existing settings page')
  assert.match(source, /h\(SettingsPage, \{ current: ctx\.get\('uiSession'\)\?\.adapter\?\.current, panelPin \}\)/,
    'the settings page receives the shared pin state, so it cannot be a second switch')
  assert.match(source, /createPanelPin\(\{[\s\S]{0,400}?root: \(\) =>/, 'the pin state reads one scoped DOM root')
  assert.match(source, /const found = readPinnedRow\(rootNow\(\)\)/, 'the read is a scoped query, not a page scan')
  assert.doesNotMatch(source, /document\.body[\s\S]{0,80}querySelector\('nav'\)/, 'no page-wide glyph scan')

  // ---- ORDER: the yellow debug warning must stay with the debug switch ---------------------
  //
  // MEASURED ON THE REAL 3.1.0 INSTALL: the sidebar switch was inserted between the debug buttons and
  // the amber "开启后，AI 可以点击…" warning, so the warning read as a caption for the NEW switch. The
  // warning describes the debug toggle only, so it has to sit directly after the buttons, with the
  // sidebar block after it.
  {
    const children = [].concat(tree.props?.children ?? []).filter(Boolean)
    const textOfNode = node => flatten(node)
    const indexOfWarning = children.findIndex(node => textOfNode(node).includes('开启后，AI 可以点击'))
    const indexOfButtons = children.findIndex(node => {
      const kids = [].concat(node.props?.children ?? []).filter(Boolean)
      return kids.some(kid => textOfNode(kid).includes('调试模式'))
    })
    const indexOfPin = children.findIndex(node => textOfNode(node).includes('在侧栏显示浏览器'))
    assert.ok(indexOfWarning >= 0, `the debug warning must render; got ${JSON.stringify(children.map(textOfNode))}`)
    assert.ok(indexOfButtons >= 0, 'the debug buttons must render')
    assert.ok(indexOfPin >= 0, 'the sidebar switch must render')
    assert.ok(indexOfWarning === indexOfButtons + 1,
      `the warning must IMMEDIATELY follow the debug buttons; got buttons=${indexOfButtons}, warning=${indexOfWarning}`)
    assert.ok(indexOfPin > indexOfWarning,
      `the sidebar switch must come AFTER the warning; got warning=${indexOfWarning}, pin=${indexOfPin}`)
    // Nothing may sit between the buttons and their warning.
    assert.equal(children.slice(indexOfButtons + 1, indexOfWarning).length, 0,
      'no block may be inserted between the debug buttons and their warning')
  }

  // ---- COPY: the switch explains exactly one thing ------------------------------------------
  assert.match(source, /pinHint: '取消固定后，可在这里把「浏览器」加回侧栏。'/, 'the switch keeps the short instruction')
  assert.doesNotMatch(source, /pinRestoreHint/, 'the redundant second explanation must not come back')

  // THE OFFICIAL SEAM: a null-rendering occupant on `sidebar.panellist.actions` captures the host's
  // `onPinnedChange`. It must add no row and no button of its own.
  const bridge = context.slots.find(definition => definition.name === 'sidebar.panellist.actions')
  assert.ok(bridge, 'the plugin must register the official pin-callback slot occupant')
  const bridgeTree = renderer.render(bridge.component, {
    entries: [{ id: 'computer-use-browser', label: '浏览器', pinned: false, active: false }],
    onOpen () {}, onPinnedChange () {}, onDismiss () {},
  })
  assert.equal(bridgeTree, null, 'the occupant renders nothing: no duplicate entry, no extra button')
  assert.doesNotMatch(source, /localStorage[\s\S]{0,80}pin|pin[\s\S]{0,80}localStorage/i,
    'the switch must not persist a second copy of the sidebar\'s state')
  context.disposePlugin()
}

console.log('ok test-browser-client — client.js parses, executes and renders; pages use /api/computer-use/browser/*, applications use /api/computer-use/references/*, picks insert one chip, unload restores')
