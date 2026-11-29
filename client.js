/**
 * client.js — the browser half of this plugin.
 *
 * THREE THINGS LIVE HERE, and they share one bundle because they are one page's work:
 *
 *   1. THE SETTINGS PAGE for HOST DEBUG MODE (unchanged). The worker refuses every driving op aimed
 *      at the DSH window; self-iteration needs two gates a human controls, and this page is gate 2.
 *      See lib/host-debug.js for the contract; the route is host-side and a tool cannot write it.
 *
 *   2. THE `@` REFERENCE SOURCES. The composer's own @ menu is where a human points at what they
 *      mean, so the open web pages and the running applications appear THERE instead of in a second
 *      picker. A pick inserts ONE atomic reference into that conversation's DRAFT; the pick itself
 *      sends nothing, focuses nothing and drives nothing. Only a human pick produces a session
 *      reference, which is what the host later honours.
 *
 *   3. THE NATIVE BROWSER SIDEBAR: search, live state (connected / available / authorized) and the
 *      per-conversation window authorization switch.
 *
 * TWO HOST SURFACES, EACH WITH ONE OWNER (do not merge them):
 *   * `/api/computer-use/browser/*` — list, access, setup, focus. Owned by lib/browser/host.js,
 *     which owns the bridge, the tab citations and the window access. This bundle only CONSUMES it.
 *   * `/api/computer-use/references/*` — apps, apps/resolve. Owned by lib/references.js, which
 *     answers from the native worker's window inventory. Enumerating Windows is expensive, so it
 *     happens only when the application list is actually asked for — never on a browser @ search.
 *
 * The file/folder/conversation CATEGORY search is not a new source: it decorates the native
 * reference source in place (the `cu-reference-folders` region below) so a folder flood stops hiding
 * files, `@文件:` / `@文件夹:` / `@对话:` narrow the list, and every native behaviour — atomic
 * insertion, folder drill-down, quoting, other sources — survives untouched. That region is the ONE
 * implementation: it only ever runs in the browser, so build/test-reference-folders.mjs extracts it
 * from this shipped bundle and executes it, instead of testing a server-side mirror.
 *
 * Same hand-written ModuleLoader bundle as the other DSH plugins: no build step, React comes from
 * the shell's `require('react')`, and no Harness client package is required as a module (their APIs
 * change without notice). Only React and the DOM are used.
 */
window.__ModuleLoader__.load({
  id: 'dsh-codex-style-computer-use',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { createElement: h, useState, useEffect, useCallback, useRef, useSyncExternalStore } = React

    // ============================================================================================
    // 1. SETTINGS → 电脑操控（调试）
    // ============================================================================================
    const API = '/api/computer-use/host-debug'
    const TEXT = {
      nav: '电脑操控（调试）',
      title: '电脑操控（调试）',
      sub: '允许 AI 驱动它自己所在的 Harness 窗口。平时必须保持关闭：那个窗口里有审批卡、提问卡和停止键。',
      loading: '读取中…',
      reload: '重新读取',
      save: '保存',
      on: '已开启',
      off: '已关闭',
      gate1: '门禁 1 · 本对话完全权限',
      gate2: '门禁 2 · 调试模式',
      gateHint: '两项都满足，AI 才能点击/输入 Harness 自身的窗口。',
      fullYes: '完全权限（danger-full-access）',
      fullNo: '不是完全权限',
      fullUnknown: '无法读取会话权限',
      warnOff: '调试模式关闭：AI 只能看 Harness，不能驱动它。',
      warnGate1: '本对话不是完全权限，即使打开调试模式，驱动宿主仍会被拒绝。',
      warnBlocked: '上一次有驱动 Harness 的请求被门禁拒绝。',
      blockedAt: '最近一次被拒绝',
      since: '开启于',
      saveHint: '保存后立即生效，无需重启。',
      danger: '开启后，AI 可以点击、输入、滚动 Harness 窗口。除关闭/最小化/隐藏窗口永远禁止外，其余动作仅受门禁约束。',
      pinTitle: '在侧栏显示浏览器',
      pinOn: '已在侧栏显示',
      pinOff: '已从侧栏移除',
      pinUnknown: '无法读取',
      pinHint: '取消固定后，可在这里把「浏览器」加回侧栏。',
      pinUnavailable: '侧栏还没加载出来，暂时无法切换。',
      pinUnsupported: '当前宿主没有提供侧栏固定接口，这一项无法从这里切换；请在侧栏的「更多」菜单里固定。',
      pinFailed: '切换没有生效，请稍后在侧栏里重试。',
    }

    function row (label, value, ok) {
      return h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderBottom: '1px solid rgba(127,127,127,.18)' } },
        h('span', { style: { opacity: .85 } }, label),
        h('b', { style: { color: ok ? 'inherit' : '#c0392b' } }, value))
    }

    const subscribeToNothing = () => () => {}
    const selectedId = current => current?.getSnapshot().key ?? null

    async function requestStatus (sessionId, options) {
      const url = sessionId ? API + '?session=' + encodeURIComponent(sessionId) : API
      const r = await fetch(url, options)
      const status = await r.json()
      if (!r.ok) throw new Error(status.error || ('HTTP ' + r.status))
      return status
    }

    function SettingsPage ({ current, panelPin }) {
      const sessionId = useSyncExternalStore(current?.subscribe ?? subscribeToNothing, () => selectedId(current))
      const [state, setState] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const lastRead = useRef(0)
      // The sidebar owns the pinned set, so this component only mirrors it. Reading through the same
      // subscription the sidebar writes keeps "cancelled in the sidebar → shown as off here" true
      // without any second store, and without a poll.
      const pin = panelPin
        ? useSyncExternalStore(panelPin.subscribe, panelPin.getSnapshot)
        : null
      const [pinBusy, setPinBusy] = useState(false)
      const [pinNote, setPinNote] = useState('')

      /**
       * Flip the sidebar row through the HOST's own pin control.
       *
       * NOTHING IS REMEMBERED HERE. The sidebar re-renders after the host handles the click, the
       * observer republishes, and this component paints whatever actually happened — so a pin the
       * human changed in the sidebar is never contradicted by a local copy.
       */
      async function togglePin () {
        if (!panelPin || pinBusy) return
        setPinBusy(true)
        setPinNote('')
        try {
          const outcome = await panelPin.toggle()
          if (!outcome.ok) setPinNote(
            outcome.reason === 'host-unsupported' ? TEXT.pinUnsupported
              : outcome.reason === 'host-rejected' ? TEXT.pinFailed
                : TEXT.pinFailed)
        } catch (e) { setPinNote(String(e?.message ?? e) || TEXT.pinFailed) } finally { setPinBusy(false) }
      }

      const load = useCallback(async () => {
        const read = ++lastRead.current
        setError(null)
        try {
          const status = await requestStatus(selectedId(current), { cache: 'no-store' })
          if (read === lastRead.current) setState(status)
        } catch (e) { if (read === lastRead.current) setError(String(e?.message ?? e)) }
      }, [current])

      useEffect(() => {
        load()
        return () => { lastRead.current++ }
      }, [load, sessionId])

      async function save (enabled) {
        setBusy(true)
        setError(null)
        try {
          const saved = await requestStatus(sessionId, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }) })
          if (saved.session.id === selectedId(current)) {
            lastRead.current++
            setState(saved)
          } else {
            // The switch is shared. Refresh the conversation selected during the save.
            await load()
          }
        } catch (e) { setError(String(e?.message ?? e)) } finally { setBusy(false) }
      }

      const permission = state?.session?.id === sessionId ? state.session : null
      const sandbox = permission?.sandbox ?? null
      const full = permission?.fullAccess === true
      const enabled = state?.enabled === true

      return h('div', { style: { padding: '18px 22px', lineHeight: 1.55, maxWidth: 760 } },
        h('h2', { style: { margin: '0 0 6px', fontSize: 18 } }, TEXT.title),
        h('p', { style: { margin: '0 0 14px', opacity: .8 } }, TEXT.sub),
        error ? h('div', { style: { margin: '0 0 12px', padding: '8px 10px', border: '1px solid #c0392b', borderRadius: 6, color: '#c0392b' } }, '出错：', error) : null,
        state ? h('div', { style: { margin: '0 0 14px' } },
          row(TEXT.gate1, full ? TEXT.fullYes : (sandbox ? (TEXT.fullNo + '：' + sandbox) : TEXT.fullUnknown), full),
          row(TEXT.gate2, enabled ? TEXT.on : TEXT.off, enabled),
          h('p', { style: { margin: '10px 0 0', opacity: .75, fontSize: 13 } }, TEXT.gateHint),
          sandbox && !full ? h('p', { style: { margin: '6px 0 0', color: '#c0392b', fontSize: 13 } }, TEXT.warnGate1) : null,
          !enabled ? h('p', { style: { margin: '6px 0 0', opacity: .75, fontSize: 13 } }, TEXT.warnOff) : null,
          state.lastBlockedAt ? h('p', { style: { margin: '6px 0 0', fontSize: 13 } }, TEXT.warnBlocked + '（' + TEXT.blockedAt + '：' + state.lastBlockedAt + '）') : null,
          h('p', { style: { margin: '6px 0 0', fontSize: 13, opacity: .6 } },
            (enabled ? (TEXT.since + '：' + (state.since || '-') + '；') : '') + TEXT.saveHint)
        ) : h('p', { style: { opacity: .7 } }, TEXT.loading),
        h('div', { style: { display: 'flex', gap: 10, margin: '16px 0 14px' } },
          h('button', {
            disabled: busy || !state,
            onClick: () => save(!enabled),
            style: { padding: '7px 16px', borderRadius: 6, border: '1px solid rgba(127,127,127,.4)', cursor: 'pointer', fontWeight: 600, background: enabled ? 'transparent' : '#1f6feb', color: enabled ? 'inherit' : '#fff' },
          }, busy ? '…' : (enabled ? '关闭调试模式' : '开启调试模式')),
          h('button', { disabled: busy, onClick: load, style: { padding: '7px 14px', borderRadius: 6, border: '1px solid rgba(127,127,127,.3)', cursor: 'pointer', background: 'transparent' } }, TEXT.reload)
        ),
        // The debug warning belongs to the debug switch above it: it stays IMMEDIATELY after the
        // buttons, before any other block, so it cannot read as a caption for the sidebar switch.
        h('p', { style: { margin: '0 0 14px', fontSize: 13, lineHeight: 1.5, padding: '10px 12px', border: '1px solid rgba(200,120,0,.5)', borderRadius: 6, background: 'rgba(200,120,0,.08)' } }, '⚠ ' + TEXT.danger),
        panelPin ? h('div', { style: { margin: 0, paddingTop: 12, borderTop: '1px solid rgba(127,127,127,.18)' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 12 } },
            h('label', { style: { display: 'flex', alignItems: 'center', gap: 7, cursor: pin?.available ? 'pointer' : 'default', flex: 1 } },
              h('input', {
                type: 'checkbox',
                // Checked means "the sidebar row is showing". Unknown (sidebar not mounted) leaves it
                // unchecked and disabled rather than guessing a state this component cannot see.
                checked: pin?.pinned === true,
                disabled: pinBusy || !pin?.available,
                onChange: () => { void togglePin() },
              }),
              h('span', null, TEXT.pinTitle)),
            h('span', { style: { opacity: .7, fontSize: 13 } },
              pin?.available ? (pin.pinned ? TEXT.pinOn : TEXT.pinOff) : TEXT.pinUnknown)),
          h('p', { style: { margin: '8px 0 0', opacity: .7, fontSize: 13 } },
            pin?.available ? TEXT.pinHint : TEXT.pinUnavailable),
          pinNote ? h('p', { style: { margin: '6px 0 0', fontSize: 13, color: '#c0392b' } }, pinNote) : null
        ) : null
      )
    }

    // ============================================================================================
    // 2. THE PINNED-STATE BRIDGE
    //    Delimited so the regression test can extract THIS EXACT CODE from the shipped bundle.
    // ============================================================================================
    /* <cu-panel-pin> */
    //
    // THE HOST'S OFFICIAL SEAM (confirmed against the host source the coordinator supplied): the
    // root-scoped `sidebar.panellist.actions` slot passes every registration
    // `{ entries, onOpen, onPinnedChange, onDismiss }`. That is the real pin API — the sidebar's own
    // pinned set stays private, but `onPinnedChange(id, pinned)` reads and writes it.
    //
    // So this module registers ONE occupant that renders `null` and only CAPTURES those callbacks.
    // It never adds a menu row, never duplicates an entry, and disappears with the menu it belongs to.
    //
    // THE HARD CASE, AND WHY THIS FILE IS SHAPED THIS WAY: when the human cancels our pin, the sidebar
    // row UNMOUNTS. There is then NO icon of ours anywhere in the DOM — the More menu is closed and the
    // glyph simply does not exist. "No icon" is therefore the NORMAL cancelled state, not "unavailable",
    // and it is exactly the state this switch must be able to escape. So absence reads as
    // `pinned:false`, and the write path needs no glyph either: it calls the official
    // `onPinnedChange`, opening the native More menu only to obtain that callback.
    //
    // READING is ONE scoped DOM query inside the sidebar's navigation landmark. The More popup is not
    // inside `nav`, so the menu's copy of our icon can never answer for the row — no tree walk needed.
    const PIN_ATTR = 'data-cu-glyph'
    const PIN_MARK = 'browser'
    /** Where our row can legitimately live: the sidebar's own navigation landmark. */
    const PIN_SCOPE = 'nav'
    /** What the host's "More" trigger is called, in the spellings this package ships. */
    const MORE_TOKENS = ['more', '更多']

    // NOTE: this block is SELF-CONTAINED on purpose (the regression test extracts it from the shipped
    // bundle and runs it alone), so it carries its own text normaliser rather than reaching into the
    // reference-group section further down.
    const pinNormalize = text => String(text == null ? '' : text).replace(/\uFF1A/g, ':').toLowerCase()

    /** Is this node the host's "More" trigger? */
    function isMoreControlLabel (text) {
      const value = pinNormalize(text).trim()
      if (!value) return false
      return MORE_TOKENS.some(token => {
        // `more` as a word (never inside "anymore"…), the CJK spelling directly.
        if (/^[a-z]/.test(token)) return new RegExp(`(?:^|[^a-z])${token}(?:[^a-z]|$)`).test(value)
        return value.includes(token)
      })
    }

    /** Is this element a menu/modal surface? */
    function isMenuSurface (element) {
      if (!element || typeof element.getAttribute !== 'function') return false
      const role = element.getAttribute('role')
      if (role === 'menu' || role === 'menubar' || role === 'dialog' || role === 'listbox') return true
      return element.getAttribute('aria-modal') === 'true'
    }

    /**
     * Is our row currently on the sidebar?
     *
     * ONE scoped query and nothing else. The selector runs inside `nav` — the sidebar's own navigation
     * landmark — which does NOT contain the More popup, so the menu's copy of our icon can never be
     * mistaken for the row without examining any ancestor.
     *
     * A MOUNTED sidebar with no icon of ours means the human cancelled the pin: the row truly is gone.
     * That is a real, reportable state (not "unknown"), which is what makes the switch able to undo it.
     *
     * @param {Document|Element|null} root
     * @returns {{present: boolean, scopeFound: boolean}}
     */
    function readPinnedRow (root) {
      if (!root || typeof root.querySelector !== 'function') return { present: false, scopeFound: false }
      let scope = null
      try { scope = root.querySelector(PIN_SCOPE) } catch { scope = null }
      if (!scope) return { present: false, scopeFound: false }
      let glyph = null
      try { glyph = scope.querySelector(`[${PIN_ATTR}="${PIN_MARK}"]`) } catch { glyph = null }
      return { present: !!glyph, scopeFound: true }
    }

    /** The host's "More" trigger inside the sidebar, if it is offered. */
    function findMoreControl (root) {
      if (!root || typeof root.querySelectorAll !== 'function') return null
      let scope = root
      try { scope = root.querySelector(PIN_SCOPE) ?? root } catch { scope = root }
      let candidates = []
      try { candidates = [...scope.querySelectorAll('button, [role="button"]')] } catch { candidates = [] }
      for (const element of candidates) {
        if (isMenuSurface(element)) continue
        const label = [element.getAttribute?.('aria-label'), element.getAttribute?.('title'),
          element.getAttribute?.('data-tooltip'), element.textContent]
          .filter(value => typeof value === 'string').join(' ')
        if (isMoreControlLabel(label)) return element
      }
      return null
    }

    /** Poll `test` until it passes or the deadline expires. */
    const pinWaitFor = (test, timeoutMs, stepMs = 25) => new Promise(resolve => {
      const started = Date.now()
      const tick = () => {
        let ok = false
        try { ok = test() } catch { ok = false }
        if (ok) return resolve(true)
        if (Date.now() - started >= timeoutMs) return resolve(false)
        setTimeout(tick, stepMs)
      }
      tick()
    })

    /**
     * The live mirror of the sidebar's pinned state, shared by Settings and the observer.
     *
     * `read()` answers "is our row on the sidebar?" from the DOM, excluding menu copies.
     * `toggle()` prefers the host's official `onPinnedChange`, captured from our null-rendering
     * `sidebar.panellist.actions` occupant; when that callback is not captured yet it opens the native
     * More menu the way a human would, waits for the occupant to mount, uses the callback ONCE, then
     * dismisses and restores focus — and only closes a menu this module opened.
     */
    function createPanelPin ({
      root = null, subscribeRoot = null,
      slotApi = null, openMenu = null, closeMenu = null, restoreFocus = null,
      entryId = null, menuTimeoutMs = 800,
    } = {}) {
      const listeners = new Set()
      let snapshot = { pinned: false, available: false, action: null }
      const publish = next => {
        const changed = next.pinned !== snapshot.pinned || next.available !== snapshot.available ||
          next.action !== snapshot.action
        snapshot = next
        if (changed) for (const listener of [...listeners]) { try { listener() } catch { /* a listener never breaks the others */ } }
        return snapshot
      }
      const rootNow = () => {
        try { return typeof root === 'function' ? root() : root } catch { return null }
      }
      const read = () => {
        const found = readPinnedRow(rootNow())
        // ONLY "the sidebar is not mounted" is unknown. A mounted sidebar with no icon of ours means
        // the human cancelled the pin — the row genuinely is not there — so it reads as off and stays
        // operable, which is the whole point of this switch.
        if (!found.scopeFound) return publish({ pinned: false, available: false, action: null })
        return publish({ pinned: found.present, available: true, action: found.present ? 'hide' : 'show' })
      }
      read()
      const stop = typeof subscribeRoot === 'function' ? subscribeRoot(() => { read() }) : null
      const captured = () => {
        try { return slotApi?.current?.() ?? null } catch { return null }
      }
      return {
        getSnapshot: () => snapshot,
        subscribe (listener) {
          listeners.add(listener)
          // A new subscriber gets a fresh read, so a panel opened later is never stale.
          if (listeners.size === 1) read()
          return () => { listeners.delete(listener) }
        },
        refresh: read,
        dispose () { try { stop?.() } catch { /* already gone */ } listeners.clear() },
        /** Is the host's official pin callback reachable right now? */
        hasOfficialSeam: () => captured() !== null,
        /**
         * Set the pin through the host, ONCE.
         *
         * @param {boolean} desired true = show the row on the sidebar
         * @returns {Promise<{ok: boolean, reason?: string, closedMenu?: boolean}>}
         */
        async setPinned (desired) {
          read()
          // 1. The official callback, when the menu (or our occupant) already supplied it.
          let api = captured()
          let opened = false
          if (!api) {
            if (typeof openMenu !== 'function') return { ok: false, reason: 'host-unsupported' }
            opened = await openMenu()
            if (!opened) return { ok: false, reason: 'host-unsupported' }
            // THE SLOT MOUNTS ASYNCHRONOUSLY. Opening is not the same as having our occupant mounted,
            // so wait for the callback rather than reading it once and declaring the host unsupported.
            await pinWaitFor(() => captured() !== null, menuTimeoutMs)
            api = captured()
            if (!api) {
              try { closeMenu?.() } catch { /* already gone */ }
              return { ok: false, reason: 'host-unsupported' }
            }
          }
          try {
            const id = entryId ?? null
            if (id === null || typeof api.onPinnedChange !== 'function') return { ok: false, reason: 'host-unsupported' }
            await api.onPinnedChange(id, desired)
          } catch { return { ok: false, reason: 'host-rejected' } }
          finally {
            // Leave the menu exactly as we found it: only the one WE opened is dismissed.
            if (opened) {
              try { api.onDismiss?.() } catch { /* the host may already be closing */ }
              try { closeMenu?.() } catch { /* idem */ }
              try { restoreFocus?.() } catch { /* the old focus target may be gone */ }
            }
          }
          read()
          return { ok: true, closedMenu: opened }
        },
        /**
         * Flip the current state.
         *
         * There is deliberately NO glyph-pressing path: when the row is cancelled the glyph does not
         * exist at all, which is exactly the case that must work. Both directions use `setPinned`.
         */
        async toggle () {
          read()
          return this.setPinned(!snapshot.pinned)
        },
      }
    }
    /* </cu-panel-pin> */

    // ============================================================================================
    // 2. THE FILE / FOLDER / CONVERSATION CATEGORY REGION
    //    Delimited so the regression test can extract THIS EXACT CODE from the shipped bundle and run
    //    it. It is the only implementation — the plugin has no build step and a browser bundle cannot
    //    import a server module, so there is no second copy to keep in step.
    // ============================================================================================
    /* <cu-reference-folders> */
    // The KEY of each entry IS the category's `kind`: the native candidates classify as
    // '文件' / '文件夹' / '对话' (see referenceKindOf), so resolving a query must hand back that same
    // string. Deriving it here — instead of repeating `kind:` inside every entry — is what keeps the
    // two sides from drifting apart, and it is why `referenceQuery` returns `{kind: key, ...}`.
    const REFERENCE_GROUPS = {
      文件夹: { prefix: '文件夹:', label: '文件夹', icon: 'folder', aliases: ['文件夹', '目录', 'folder', 'folders', 'directory', 'directories'] },
      文件: { prefix: '文件:', label: '文件', icon: 'file', aliases: ['文件', 'file', 'files'] },
      对话: { prefix: '对话:', label: '对话', icon: 'session', aliases: ['对话', '会话', 'session', 'sessions'] },
    }
    const REFERENCE_TOGGLE = 'computer-use-reference-group'
    const REFERENCE_PREVIEW = 3
    const REFERENCE_ORDER = { 文件: 0, 文件夹: 1, 对话: 2 }
    const REFERENCE_MARK = '__computerUseReferenceGroups'

    // The IME produces U+FF1A; the alias itself is ASCII. Mapping ONE code unit onto ONE code unit
    // keeps every slice index below valid for the text the user actually typed.
    function referenceNormalize (text) {
      return String(text == null ? '' : text).replace(/\uFF1A/g, ':').toLowerCase()
    }

    /**
     * Resolve a typed query into a category, or `undefined` for an ordinary search.
     *
     * ACCEPTED SPELLINGS (all real, all measurable in the composer):
     *   `文件:` / `文件：` / `file:` / `file：`            → the FILE category, no filter
     *   `文件夹:` / `folder:` …                            → the FOLDER category
     *   `对话:` / `session:` …                             → the CONVERSATION category
     *   `文件: QA-Doc`, `file: QA`                          → the category AND the filter
     * A space after the colon is the filter separator, so `@file: QA` keeps filtering instead of
     * falling back to the unfiltered menu.
     *
     * THE ALIAS MUST BE THE TEXT THAT WAS TYPED, in exactly one of two shapes:
     *   normalized === alias              → the bare category
     *   normalized.startsWith(alias+':')  → the category plus its filter
     * Anything else is an ordinary search. Both tests are an IDENTITY check, not a length check:
     * `@README` is 6 characters — the same as `folder` — so a length-based slice silently turned a
     * plain file search into "the folder category".
     *
     * @returns {{kind: string, label: string, prefix: string, icon: string, query: string}|undefined}
     */
    function referenceQuery (query = '') {
      const raw = String(query == null ? '' : query)
      const normalized = referenceNormalize(raw)
      for (const [kind, group] of Object.entries(REFERENCE_GROUPS)) {
        for (const alias of group.aliases) {
          // (1) The query IS the alias: the bare category, no filter.
          if (normalized === alias) return { ...group, kind, query: '' }
          // (2) The query is the alias followed by a colon: the category AND its filter. The colon is
          //     consumed as a separator, so `file:QA` → 'QA', and the slice reads the ORIGINAL text so
          //     the filter keeps the characters the user typed. `referenceNormalize` has already mapped
          //     the IME's full-width '：' onto ':', so both spellings match here identically.
          if (normalized.startsWith(alias + ':')) {
            return { ...group, kind, query: raw.slice(alias.length + 1).replace(/^\s+/, '') }
          }
          // Anything else — a longer word, a near-miss, an unrelated term — is an ordinary search.
          // These two tests ARE the identity check: a query whose LENGTH merely equals an alias
          // (`README` vs `folder`) never matches either branch.
        }
      }
    }

    function referenceValue (candidate) {
      try {
        const value = JSON.parse(candidate && candidate.value)
        return value && typeof value === 'object' ? value : {}
      } catch { return {} }
    }

    /** The domain a native candidate belongs to: a directory is a FOLDER, not a file. */
    function referenceKindOf (candidate) {
      const value = referenceValue(candidate)
      if (value.kind === 'file') return value.fileKind === 'directory' ? '文件夹' : '文件'
      if (value.kind === 'directory' || value.kind === 'folder') return '文件夹'
      if (value.kind === 'session') return '对话'
      return undefined
    }

    function referenceToggleRow (kind, expanded, section, count) {
      const group = REFERENCE_GROUPS[kind]
      return {
        name: expanded ? ('收起' + group.label) : (count > REFERENCE_PREVIEW ? `展开${group.label}（${count}）` : `搜索${group.label}`),
        section,
        icon: group.icon,
        ...(expanded || count ? {} : { description: '暂无候选，输入名称搜索或进入文件夹' }),
        ...(expanded ? {} : { drill: true }),
        value: JSON.stringify({ kind: REFERENCE_TOGGLE, text: expanded ? '@' : '@' + group.prefix }),
      }
    }

    /**
     * Narrow one candidate list to one domain and prepend its 收起 row.
     *
     * The projection keeps each native row's own `section` and only supplies one where the native
     * row had none: the shipped source already sections its own rows (subagents vs. other sessions,
     * for example), and overwriting them would silently re-bucket rows the user is looking for.
     * @param {readonly object[]} items native candidates
     * @param {{kind: string, label: string}} category
     */
    function referenceCategorized (items, category) {
      const matches = (items || []).filter(item => referenceKindOf(item) === category.kind)
        .map(item => item.section === undefined ? { ...item, section: category.label } : item)
      return [referenceToggleRow(category.kind, true, category.label, matches.length), ...matches]
    }

    /**
     * Group the unfiltered candidate list by domain, previewing each group.
     * Native rows keep their identity; only a `section` and (for folders) `drill` are added.
     *
     * AN EMPTY GROUP IS NOT INVENTED. The shipped provider already reserves a slot for every file
     * when it can, so a file group that is simply absent from the answer means the source did not
     * report files — not that the user should be shown a "search files" row in a list where files were
     * never expected (a category view, or a workspace with no files). The one exception is the case
     * this decorator exists for: the provider's cap was consumed ENTIRELY by directories, which is
     * measurable, and only then is the file row supplied so files stay reachable.
     *
     * @param {readonly object[]} items native candidates
     * @param {number} preview rows shown per group before its 展开 row
     * @param {{filesStarved?: boolean, limit?: number}} [hints]
     */
    function referenceGrouped (items, preview, hints = {}) {
      const sections = new Map()
      const list = items || []
      for (const item of list) {
        const kind = referenceKindOf(item)
        if (!kind) {
          const key = 'other:' + (item.section || '')
          if (!sections.has(key)) sections.set(key, { kind: undefined, section: item.section, items: [] })
          sections.get(key).items.push(item)
          continue
        }
        const section = REFERENCE_GROUPS[kind].label
        const key = kind + ':' + section
        if (!sections.has(key)) sections.set(key, { kind, section, items: [] })
        sections.get(key).items.push(kind === '文件夹' ? { ...item, section, drill: true } : { ...item, section })
      }
      // Files were crowded out by directories: the provider returned a FULL list of directories only.
      // That is the measured starvation case, and the only one where a file row is useful.
      const starved = hints.filesStarved === true ||
        (Number.isSafeInteger(hints.limit) && hints.limit > 0 && list.length >= hints.limit && list.length > 0 &&
          list.every(item => referenceKindOf(item) === '文件夹'))
      if (starved && ![...sections.values()].some(section => section.kind === '文件')) {
        sections.set('文件:文件', { kind: '文件', section: '文件', items: [] })
      }
      return [...sections.values()]
        .sort((a, b) => sectionRank(a) - sectionRank(b))
        .flatMap(({ kind, section, items }) => !kind ? items : [
          ...items.slice(0, preview),
          ...(items.length > preview || !items.length ? [referenceToggleRow(kind, false, section, items.length)] : []),
        ])
    }

    function sectionRank (section) {
      const rank = REFERENCE_ORDER[section.kind]
      return rank === undefined ? 3 : rank
    }

    /**
     * The live source roster of an installed `inputTriggers` service, or null when this host does not
     * expose it. A host that keeps the roster private still gets newly registered sources decorated
     * through the `registerSource` wrapper below; only the sources registered BEFORE this plugin would
     * stay untouched, which is a documented degradation rather than a failure.
     */
    function referenceSourceList (service) {
      try {
        const live = service && service.live
        const raw = live && live.sources
        if (Array.isArray(raw)) return raw
        if (raw && typeof raw.values === 'function') return [...raw.values()]
        if (raw && typeof raw[Symbol.iterator] === 'function' && typeof raw !== 'string') return [...raw]
      } catch { /* a frozen or proxied service: degrade */ }
      return null
    }

    /**
     * Decorate the native reference source in place and restore it on dispose.
     *
     * @param {{live?: {sources?: object[]}, registerSource?: Function, config?: {maxResults?: number}}} service
     *   `ctx.inputTriggers`
     * @param {{preview?: number, limit?: number}} [options]
     *   `limit` is the native provider's result cap. When it is known, "the cap was consumed by
     *   directories" becomes measurable, which is the only condition under which an empty file group
     *   is worth adding. Without it the decorator never invents one.
     * @returns {() => void} idempotent restore
     */
    function installReferenceGroups (service, options = {}) {
      if (!service || typeof service !== 'object') return () => {}
      const preview = Number.isSafeInteger(options.preview) && options.preview > 0 ? options.preview : REFERENCE_PREVIEW
      // The cap may be configured on the trigger service or on the file-reference provider it wraps;
      // either declaration is the same budget, so the first readable one is used.
      const limit = Number.isSafeInteger(options.limit) && options.limit > 0
        ? options.limit
        : Number.isSafeInteger(service.config?.maxResults) && service.config.maxResults > 0
          ? service.config.maxResults
          : undefined
      const wrapped = new Map()

      function decorate (source) {
        if (!source || wrapped.has(source) || source[REFERENCE_MARK] === true) return
        if (source.trigger !== '@' || source.name !== 'reference') return
        const original = { candidates: source.candidates, onPick: source.onPick, header: source.header, order: source.order }
        if (typeof original.candidates !== 'function' || typeof original.onPick !== 'function') return
        // The provider's own cap, when the source carries one, wins over the service-level default.
        const sourceLimit = Number.isSafeInteger(source.config?.maxResults) && source.config.maxResults > 0
          ? source.config.maxResults
          : limit
        const patched = {
          order: Math.min(Number.isFinite(original.order) ? original.order : 0, -100),
          async candidates (session, request) {
            const live = request || {}
            const category = live.quoted ? undefined : referenceQuery(live.query)
            const items = await original.candidates.call(source, session,
              category ? { ...live, query: category.query } : live)
            if (category) return referenceCategorized(items, category)
            if (live.query || live.quoted || live.drilled) return items
            return referenceGrouped(items, preview, { limit: sourceLimit })
          },
          onPick (pick) {
            const value = referenceValue(pick && pick.candidate)
            if (value.kind === REFERENCE_TOGGLE) return { text: value.text, continue: true }
            return original.onPick.call(source, pick)
          },
          header (session, request) {
            const category = request && !request.quoted ? referenceQuery(request.query) : undefined
            if (!category) return typeof original.header === 'function' ? original.header.call(source, session, request) : undefined
            return [{ label: category.label, current: true, value: '' }]
          },
        }
        for (const key of Object.keys(patched)) source[key] = patched[key]
        source[REFERENCE_MARK] = true
        wrapped.set(source, { original, patched })
      }

      for (const source of referenceSourceList(service) || []) decorate(source)
      const descriptor = Object.getOwnPropertyDescriptor(service, 'registerSource')
      const register = service.registerSource
      const registerSource = typeof register === 'function'
        ? function (source) { decorate(source); return register.call(this, source) }
        : undefined
      if (registerSource) {
        try { Object.defineProperty(service, 'registerSource', { configurable: true, writable: true, value: registerSource }) } catch { /* frozen service: decorate what exists */ }
      }
      return () => {
        for (const [source, { original, patched }] of wrapped) {
          for (const key of Object.keys(patched)) {
            if (source[key] !== patched[key]) continue
            if (original[key] === undefined) delete source[key]
            else source[key] = original[key]
          }
          delete source[REFERENCE_MARK]
        }
        wrapped.clear()
        if (registerSource && Object.getOwnPropertyDescriptor(service, 'registerSource')?.value === registerSource) {
          if (descriptor) Object.defineProperty(service, 'registerSource', descriptor)
          else delete service.registerSource
        }
      }
    }
    /* </cu-reference-folders> */

    // ============================================================================================
    // 3. THE TWO HOST SURFACES, AND THE CANDIDATES BUILT FROM THEM
    // ============================================================================================
    /** Browser routes: owned by lib/browser/host.js. This bundle only consumes them. */
    const BROWSER_API = '/api/computer-use/browser'
    /** Reference routes: owned by lib/references.js (running applications only). */
    const REFERENCES_API = '/api/computer-use/references'

    const PAGE_SOURCE = 'computer-use-pages'
    const APP_SOURCE = 'computer-use-apps'
    const PANEL_TAB = 'computer-use-browser'
    const PAGE_REF = /dsh-browser:\/\/[a-z0-9-]+\/\d+/i
    const APP_REF = /^dsh-app:\/\/[0-9a-f-]{36}\/[0-9a-f]{24}$/i
    /**
     * A CHIP'S REF CARRIES ITS OWN OWNING CONVERSATION.
     *
     * `codec.serialize(ref, signal)` receives no session (verified against the installed
     * `ReferenceCodec`), yet a reference belongs to exactly one conversation. A `Map<appRef, session>`
     * cannot express that: the same window may be added to two different drafts, and the second pick
     * overwrote the first; reloading the page lost the map entirely.
     *
     * So the identity travels WITH the chip, inside the ref this source owns:
     *
     *     dsh-app:<sessionId>::<appRef>::<label>
     *
     * The persisted draft keeps that string, so the binding survives reload; the same ref can sit in
     * two drafts at once; and nothing is remembered in process memory that a reload could lose. The
     * trailing label is what lets copy/cut rebuild the plain mention without a lookup table (and it is
     * cosmetic — a missing or altered label changes nothing the host verifies).
     *
     * `clipboardText` stays the plain `@[label](dsh-app://…)` mention, so copy/cut and the model still
     * see the reference the host understands. The host re-verifies the pick AND the process on every
     * resolve, so this encoding is a binder, not a permission.
     */
    const appChipRef = (sessionId, appRef, label) =>
      `dsh-app:${encodeURIComponent(String(sessionId || ''))}::${appRef}::${encodeURIComponent(String(label || ''))}`

    /** Split a chip ref back into `{sessionId, appRef, label}`; a bare appRef yields no session. */
    function splitAppChipRef (value) {
      const text = String(value == null ? '' : value)
      const separator = text.indexOf('::')
      if (text.startsWith('dsh-app:') && separator > 8) {
        const sessionId = decodeURIComponent(text.slice('dsh-app:'.length, separator))
        const rest = text.slice(separator + 2)
        const tail = rest.indexOf('::')
        const appRef = tail < 0 ? rest : rest.slice(0, tail)
        const label = tail < 0 ? '' : decodeURIComponent(rest.slice(tail + 2))
        if (APP_REF.test(appRef)) return { sessionId: sessionId || null, appRef, label }
      }
      const bare = text.match(/dsh-app:\/\/[0-9a-f-]{36}\/[0-9a-f]{24}/i)
      // A legacy bare mention, or a chip written by an older version: the app ref is known, the
      // conversation is not (the send path then falls back to the listing session, or refuses).
      return bare ? { sessionId: null, appRef: bare[0], label: '' } : null
    }

    const UI = {
      nav: '浏览器',
      pages: '网页',
      apps: '应用',
      add: '加入草稿',
      added: '已加入当前会话草稿',
      noSession: '打开一个聊天会话后可加入草稿。',
      sessionThenTab: '先在左侧打开一个聊天会话，再从右侧栏的「浏览器」页签查看网页与应用。',
      search: '搜索网页标题、地址或应用',
      loading: '正在读取…',
      disconnected: '浏览器尚未连接',
      authorized: '本会话已授权',
      unauthorized: '本会话未授权',
      authUnknown: '授权状态未知',
      sleeping: '休眠，打开后可用',
      weakIdentity: '窗口身份较弱',
      setup: '连接设置',
      refresh: '刷新',
      window: '目标浏览器窗口',
      pickWindow: '请选择窗口',
      noWindow: '没有已连接的窗口',
      windowUnknown: '暂时无法选择窗口',
      allow: '允许 Agent 无需 @ 使用浏览器',
      allowHint: '仅限当前会话和选定窗口。Agent 使用已有网页前会请你选定。',
      emptyPages: '暂无可引用网页',
      emptyApps: '暂无可引用应用',
      emptySearch: '没有找到匹配结果',
      emptyPagesHint: '在已连接的浏览器中打开一个网页。',
      emptyAppsHint: '打开一个应用窗口后刷新。',
      noService: '浏览器扩展服务未连接，暂不能列出网页。',
      appsUnavailable: '暂时读不到正在运行的应用窗口。',
      revoke: '关闭本会话授权',
      revoked: '已关闭本会话授权',
      focusHint: '点击草稿里的网页引用会在浏览器中定位该网页。',
      appsHint: '应用引用绑定到具体窗口；进程退出或窗口被替换后会被拒绝执行。',
    }

    /** One authenticated same-origin GET/POST. Never sends credentials; the browser carries them. */
    async function requestJson (base, path, options) {
      const response = await fetch(base + path, { cache: 'no-store', ...options })
      let body = {}
      try { body = await response.json() } catch { body = {} }
      if (!response.ok) {
        const error = new Error(body?.error || ('HTTP ' + response.status))
        error.status = response.status
        throw error
      }
      return body
    }

    const browserApi = (path, options) => requestJson(BROWSER_API, path, options)
    const referencesApi = (path, options) => requestJson(REFERENCES_API, path, options)

    function queryString (params) {
      const search = new URLSearchParams()
      for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null || value === '') continue
        search.set(key, String(value))
      }
      const text = search.toString()
      return text ? '?' + text : ''
    }

    const mentionLabel = (value, fallback) => String(value || fallback).replace(/[\[\]\\\r\n]/g, ' ').trim().slice(0, 128) || fallback
    const pageMention = page => `@[${mentionLabel(page.title || page.url, '网页')}](${page.ref})`
    const appMention = app => `@[${mentionLabel(app.label || app.name, '应用')}](${app.ref})`

    function hostOf (url) {
      try {
        const parsed = new URL(url)
        return parsed.protocol === 'file:' ? '本地 HTML' : parsed.hostname
      } catch { return '' }
    }

    function pageRow (page) {
      const parts = [hostOf(page.url), page.browser].filter(Boolean)
      parts.push(page.authorized === true ? UI.authorized : page.authorized === false ? UI.unauthorized : UI.authUnknown)
      if (page.sleeping) parts.push(UI.sleeping)
      return {
        name: page.title || page.url || page.ref,
        description: parts.join(' · '),
        icon: 'file',
        section: UI.pages,
        value: JSON.stringify({ kind: 'page', ref: page.ref, label: page.title || page.url || page.ref }),
      }
    }

    function appRow (app) {
      const parts = [app.process || '', app.identityStrength === 'weak' ? UI.weakIdentity : ''].filter(Boolean)
      return {
        name: app.label || app.name || app.ref,
        ...(parts.length ? { description: parts.join(' · ') } : {}),
        icon: 'file',
        section: UI.apps,
        value: JSON.stringify({ kind: 'app', ref: app.ref, label: app.label || app.name || app.ref }),
      }
    }

    const pageReference = page => ({ source: PAGE_SOURCE, ref: page.ref, label: page.title || page.url || page.ref, appearance: 'file', clipboardText: pageMention(page) })

    /**
     * THE ONE WAY AN APPLICATION CHIP IS BUILT — used by the `@` picker AND by the sidebar, so both
     * entry points produce the same carrier and neither can forget the conversation.
     *
     * `ref` is the session-bearing chip ref (see `appChipRef`); `clipboardText` is the plain mention a
     * human copies and the host parses.
     */
    const appReference = (app, sessionId) => ({
      source: APP_SOURCE,
      ref: appChipRef(sessionId, app.ref, app.label || app.name),
      label: app.label || app.name,
      appearance: 'file',
      clipboardText: appMention(app),
    })

    /**
     * Insert one reference chip into the conversation's OWN draft.
     *
     * This is the same draft the human is editing: existing text, chips, quotes and attachments
     * survive, and nothing is submitted. The shell's own revision guard decides, so a draft that is
     * already submitting refuses instead of corrupting.
     */
    function insertDraftReference (conversation, sessionId, reference) {
      if (!conversation || !sessionId || !reference) return false
      let shell = null
      try { shell = conversation.input?.shell?.(sessionId) ?? null } catch { shell = null }
      if (!shell || typeof shell.insertReference !== 'function') return false
      const state = shell.state?.getSnapshot?.()
      if (!state || state.phase === 'submitting' || state.phase === 'adjudicating') return false
      const end = shell.projection.detectText.length
      const inserted = shell.insertReference(reference, { start: end, end, draftRev: state.draftRev })
      if (!inserted) return false
      try { shell.actions?.persistDraft?.() } catch { /* the chip is already in the editor */ }
      return true
    }

    /**
     * Report a HUMAN pick to the host, so a session reference is created only by a pick.
     *
     * The promise is RETURNED, not discarded: a human can pick a row and press Enter before the
     * report lands, and the send-time resolve would then be refused as "never picked". The send path
     * awaits the one outstanding report for its own chip (see `pendingPicks`), so that race is closed
     * without making a failed report fatal — a failure still degrades to a stricter host.
     */
    const pendingPicks = new Map()   // `${session}\u0000${appRef}` → Promise
    function reportPick (sessionId, appRef, value) {
      if (!sessionId || !appRef) return Promise.resolve(false)
      const key = `${sessionId}\u0000${appRef}`
      const promise = referencesApi('/apps/resolve', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: sessionId, ref: appRef, pick: true }),
      }).then(() => true, () => false).finally(() => {
        if (pendingPicks.get(key) === promise) pendingPicks.delete(key)
      })
      pendingPicks.set(key, promise)
      return promise
    }

    /** Wait for this chip's own pick report, if one is still in flight. */
    async function settlePick (sessionId, appRef) {
      const pending = pendingPicks.get(`${sessionId}\u0000${appRef}`)
      if (pending) { try { await pending } catch { /* the resolve below reports the true state */ } }
    }

    /**
     * One live inventory feed, shared by the open @ menu and the mounted sidebar tab. It polls only
     * while something is listening, and it reads the bridge's in-memory inventory (never a page).
     * A change in connection, tab set or authorization re-polls the open menu.
     *
     * IT DOES NOT FETCH ON SUBSCRIBE. Every consumer already performs its own first read (the menu
     * through `candidates`, the panel through its list effect), so polling here as well would put a
     * SECOND `/list` behind the same render. The feed's job is change detection afterwards — the
     * interval, the window-focus event, and nothing else.
     */
    function createPageFeed (intervalMs = 1200) {
      const listeners = new Set()
      let timer = null
      let controller = null
      let busy = false
      let snapshot = ''

      const signature = value => JSON.stringify([
        value?.connected !== false,
        value?.error || '',
        (value?.tabs || []).map(tab => [tab.ref, tab.title, tab.url, tab.browser, tab.authorized]),
        value?.access ? [value.access.enabled, value.access.profile, value.access.windowId] : null,
      ])

      async function poll (sessionId) {
        if (busy || !listeners.size) return
        const current = controller
        busy = true
        let next = ''
        try {
          next = signature(await browserApi('/list' + queryString({ session: sessionId }), { signal: current?.signal }))
        } catch { next = 'unavailable' } finally { busy = false }
        if (!current || current.signal.aborted || next === snapshot) return
        snapshot = next
        for (const listener of [...listeners]) { try { listener() } catch { /* one listener must not stop the rest */ } }
      }

      function watch (sessionId, listener, signal) {
        if (signal?.aborted) return () => {}
        const notify = () => listener()
        listeners.add(notify)
        const refresh = () => { void poll(sessionId) }
        const stop = () => {
          try { signal?.removeEventListener?.('abort', stop) } catch { /* already gone */ }
          if (!listeners.delete(notify)) return
          if (listeners.size) return
          clearInterval(timer); timer = null
          controller?.abort(); controller = null
          globalThis.window?.removeEventListener?.('focus', refresh)
        }
        try { signal?.addEventListener?.('abort', stop, { once: true }) } catch { /* a plain object signal in tests */ }
        // Start observing, not fetching: see the note above.
        if (listeners.size === 1) {
          controller = new AbortController()
          timer = setInterval(refresh, intervalMs)
          globalThis.window?.addEventListener?.('focus', refresh)
        }
        return stop
      }

      return { watch }
    }

    async function openSetupPage () {
      const value = await browserApi('/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      if (value?.url) globalThis.window?.open?.(value.url, '_blank', 'noopener')
    }

    /**
     * The two @ sources.
     *
     * A browser @ search reads ONLY the browser route: enumerating desktop windows for every
     * keystroke would be both slow and beside the point. The application source asks its own route.
     * Both decline a quoted path, a drilled hit and a category query — those belong to the native file
     * source, which owns quoting and navigation.
     */
    function registerReferenceSources (scope, feed) {
      const invalidations = new Set()
      const lexicon = () => []
      const subscribeLexicon = (_session, listener) => { invalidations.add(listener); return () => { invalidations.delete(listener) } }
      const repoll = () => { for (const listener of [...invalidations]) { try { listener() } catch { /* the controller owns its failures */ } } }
      const decline = request => Boolean(request?.quoted || request?.drilled || referenceQuery(request?.query || ''))
      const setupRow = description => ({ name: UI.setup, label: UI.setup, description, icon: 'file', section: UI.pages, value: 'setup' })
      /**
       * WHICH CONVERSATION A REFERENCE BELONGS TO.
       *
       * The real codec is `serialize(ref, signal)` — the host passes NO session (see
       * `ReferenceCodec` in dsh-client-ui-input-trigger). The conversation therefore travels inside the
       * CHIP's own ref (`appChipRef`): each draft carries its own binding, two drafts can hold the same
       * window at once, and a reload restores it because the ref is persisted with the draft. Nothing
       * here is kept in process memory any more, which is what the old `Map` got wrong.
       *
       * It is a BINDING, not an authorization: the host re-verifies the pick AND the process on every
       * resolve, so a wrong or stale carrier can only ever cause a refusal.
       */
      // The session whose candidate list is currently on screen. Used only as the FALLBACK for a
      // legacy bare-appRef carrier that predates `appChipRef`; a session-bearing carrier never needs it.
      let currentSession = null

      async function pageCandidates (sessionId, request) {
        if (decline(request)) return []
        if (request?.signal) feed.watch(sessionId, repoll, request.signal)
        let value
        try {
          value = await browserApi('/list' + queryString({ session: sessionId, q: request?.query || '' }), { signal: request?.signal })
        } catch (error) {
          if (request?.signal?.aborted) return []
          return [setupRow(String(error?.message ?? error))]
        }
        if (value?.connected === false) return [setupRow(value.error ? String(value.error) : UI.disconnected)]
        const rows = (value?.tabs || []).map(pageRow)
        if (!rows.length && !request?.query) return [setupRow(UI.emptyPages)]
        return rows
      }

      async function appCandidates (sessionId, request) {
        if (decline(request)) return []
        // NOTE: no page feed here. An application search must reach ONLY its own route — watching
        // the browser inventory here would put a `/browser/list` behind every application keystroke.
        if (sessionId) currentSession = sessionId
        let value
        try {
          value = await referencesApi('/apps' + queryString({ session: sessionId, q: request?.query || '' }), { signal: request?.signal })
        } catch (error) {
          if (request?.signal?.aborted) return []
          return []
        }
        if (value?.unavailable) return []
        return (value?.apps || []).map(appRow)
      }

      /**
       * The owner of one chip ref, and the app ref it names.
       *
       * A session-bearing carrier answers its own session; a legacy bare mention has none, so the
       * session whose list is on screen is used and the host still decides. This is the ONLY place the
       * two are combined, so both entry points (`@` and the sidebar) behave identically.
       */
      const ownerOfChip = ref => {
        const split = splitAppChipRef(ref)
        if (!split) return null
        return { sessionId: split.sessionId || currentSession, appRef: split.appRef, label: split.label }
      }

      scope.effect(() => scope.inputTriggers.registerSource({
        trigger: '@', name: PAGE_SOURCE, showGroupTitle: false, lexicon, subscribeLexicon,
        candidates: (session, request) => pageCandidates(session?.sessionId, request),
        onPick (pick) {
          if (pick?.candidate?.value === 'setup') {
            void openSetupPage().catch(error => console.warn('dsh-computer-use: setup page unavailable', error))
            return { text: '' }
          }
          const value = referenceValue(pick?.candidate)
          if (value.kind !== 'page' || !value.ref) return { text: '' }
          return {
            insert: {
              source: PAGE_SOURCE, ref: value.ref, label: value.label, appearance: 'file',
              clipboardText: `@[${mentionLabel(value.label, '网页')}](${value.ref})`,
            },
          }
        },
        // Clicking the chip reveals the page in the human's browser. That is a navigation in THEIR
        // browser, never an automation act, and the browser route refuses a tab this conversation
        // never authorized.
        openReference (session, reference) {
          const ref = String(reference?.ref || '')
          if (!PAGE_REF.test(ref)) return false
          void browserApi('/focus', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ref, session: session?.sessionId }),
          }).catch(error => console.warn('dsh-computer-use: browser focus failed', error))
          return true
        },
        codec: { clipboardText: ref => ref, serialize: async ref => ref },
      }))

      /**
       * Serialize ONE application reference at SEND time.
       *
       * The chip was inserted when the window was picked; by the time the message is sent the process
       * may have exited or been replaced. Re-checking here is the difference between a model reading a
       * verified window and a model being handed a stale HWND, so a refusal THROWS: the composer keeps
       * the draft and shows the reason instead of sending a dead handle.
       *
       * The session comes from the CHIP's own ref, so the host can answer "did THIS conversation pick
       * it": an unverified mention pasted from elsewhere must not smuggle a window handle into the
       * model. A pick report still in flight is awaited first, so "pick, then press Enter" cannot be
       * refused for a race.
       */
      async function serializeAppReference (chipRef) {
        const owner = ownerOfChip(chipRef)
        if (!owner) throw new Error('应用引用格式无效；请重新用 @ 选择正在运行的应用')
        const { sessionId, appRef } = owner
        if (!sessionId) throw new Error('这个应用引用没有所属会话；请在聊天里重新用 @ 选择应用')
        await settlePick(sessionId, appRef)
        let answer
        try {
          answer = await referencesApi('/apps/resolve', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ session: sessionId, ref: appRef }),
          })
        } catch (error) {
          throw new Error(`无法核验应用引用：${error?.message ?? error}。请重新用 @ 选择应用`)
        }
        if (!answer?.ok) throw new Error(`${answer?.message || '应用窗口已不可用'}（${answer?.code || 'APP_RESOLVE_FAILED'}）`)
        // The verified context IS the send payload: it names the window (hwnd/pid/start time) the
        // model may act on. A host answer without it means the verification did not actually run, so
        // sending the bare mention would hand the model an UNVERIFIED handle — refuse instead.
        const context = typeof answer.context === 'string' ? answer.context.trim() : ''
        if (!context) throw new Error('应用窗口核验没有返回可用的目标信息（APP_RESOLVE_INCOMPLETE）；请重新用 @ 选择应用')
        return context
      }

      scope.effect(() => scope.inputTriggers.registerSource({
        trigger: '@', name: APP_SOURCE, showGroupTitle: false, lexicon, subscribeLexicon,
        candidates: (session, request) => appCandidates(session?.sessionId, request),
        onPick (pick) {
          const value = referenceValue(pick?.candidate)
          if (value.kind !== 'app' || !APP_REF.test(String(value.ref || ''))) return { text: '' }
          // The conversation that actually picked it — carried ON the chip from here on, because
          // `serialize(ref, signal)` gets no session later.
          const pickSession = pick?.session?.sessionId ?? currentSession
          if (pickSession) void reportPick(pickSession, value.ref)
          return { insert: appReference({ ...value }, pickSession) }
        },
        // An application reference is a POINTER, not a command: clicking its chip must not pull a
        // window to the front. Answering false leaves the editor gesture exactly as it was.
        openReference () { return false },
        codec: {
          // Copy/cut put the PLAIN mention back, never the session-bearing carrier: the carrier is an
          // internal binding, and a pasted mention is re-verified by the host like any other.
          clipboardText: ref => {
            const owner = ownerOfChip(ref)
            return owner ? `@[${mentionLabel(owner.label, '应用')}](${owner.appRef})` : String(ref ?? '')
          },
          // Resolution happens HERE, at send, against the live inventory.
          serialize: async (ref, _signal) => serializeAppReference(ref),
        },
      }))
    }

    // ---- the sidebar tab ------------------------------------------------------------------------
    const STYLES = `
.cu-ref{--cu-ink:var(--dsw-alias-label-primary,#242424);--cu-muted:var(--dsw-alias-label-secondary,#666);--cu-ground:var(--dsw-alias-bg-base,#fff);--cu-hover:var(--dsw-alias-interactive-bg-hover,#f3f3f3);--cu-line:var(--dsw-alias-border-l3,#e5e5e5);--cu-focus:var(--dsw-focus-ring-color,#06c);--cu-radius:8px;box-sizing:border-box;height:100%;min-width:0;overflow:auto;padding:12px 16px;color:var(--cu-ink);background:var(--cu-ground);font-size:14px;line-height:1.5;container-type:inline-size}
.cu-ref *{box-sizing:border-box}.cu-ref header,.cu-ref .cu-head,.cu-ref .cu-tabs,.cu-ref .cu-tools{display:flex;align-items:center;gap:8px}
.cu-ref header{justify-content:space-between;flex-wrap:wrap;margin-bottom:8px}.cu-ref h2{margin:0;font-size:18px;font-weight:600}
.cu-ref button,.cu-ref input,.cu-ref select{font:inherit;color:inherit;border:1px solid var(--cu-line);border-radius:var(--cu-radius);background:transparent;padding:5px 8px;min-height:32px}
.cu-ref button{cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px}
.cu-ref button:hover{background:var(--cu-hover)}.cu-ref button:disabled{cursor:default;opacity:.5}
.cu-ref :is(button,input,select):focus-visible{outline:2px solid var(--cu-focus);outline-offset:1px}
.cu-ref .cu-icon{width:32px;padding:0;border-color:transparent}
.cu-ref .cu-tabs{gap:16px;border-bottom:1px solid var(--cu-line);margin-bottom:8px}
.cu-ref .cu-tabs button{border:0;border-radius:0;background:none;color:var(--cu-muted);padding:0 0 4px;min-height:32px}
.cu-ref .cu-tabs button[aria-selected=true]{color:var(--cu-ink);font-weight:600}
.cu-ref .cu-search{margin-bottom:8px}.cu-ref .cu-search input{width:100%;min-height:34px;background:var(--cu-hover);border-color:transparent}
.cu-ref .cu-access{padding:8px 0 12px;display:grid;gap:6px}.cu-ref .cu-access select{width:100%;min-height:32px;background:var(--cu-ground);text-overflow:ellipsis}
.cu-ref .cu-muted{color:var(--cu-muted);font-size:12px}.cu-ref p{margin:4px 0}
.cu-ref ul{list-style:none;padding:0;margin:0}.cu-ref li+li{border-top:1px solid var(--cu-line)}
.cu-ref .cu-object{display:flex;align-items:center;gap:8px;width:100%;min-height:48px;text-align:left;border:0;padding:4px 6px;justify-content:flex-start}
.cu-ref .cu-object>span{min-width:0;flex:1;display:block}.cu-ref .cu-object strong,.cu-ref .cu-object small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cu-ref .cu-object strong{font-weight:500}
.cu-ref .cu-empty{margin-top:8px;padding:12px;background:var(--cu-hover);border-radius:var(--cu-radius)}
.cu-ref .cu-empty strong{display:block;font-weight:500}
.cu-ref label.cu-check{display:flex;align-items:center;gap:7px}.cu-ref input[type=checkbox]{min-height:0;accent-color:var(--cu-ink)}
.cu-ref .cu-status{margin:0 0 8px;overflow-wrap:anywhere}
`

    /**
     * The sidebar row glyph: a solid pointer that leans from its tip at the upper left down to the
     * lower right, with four short click rays around the tip.
     *
     * THE SIZE MUST BE A NUMBER, NEVER A PERCENTAGE. Measured on the first real 3.1.0 install
     * (DSH Desktop 0.2.2-rc.5): `width:"100%" height:"100%"` rendered a ~270×270 pointer between
     * Automation tasks and Markdown and pushed the "浏览器" label out of the visible row. The cause is
     * that `100%` resolves against the parent, and the host's leading cell does not give this element
     * a definite width — so the SVG fell back to an unresolvable percentage and laid itself out at the
     * largest size its own aspect box allowed. No parent constraint may be assumed here.
     *
     * So the glyph is 16 CSS px square — the same as the neighbouring panel icons and the host's own
     * 16px leading cell — with `flex: none` and fixed `style` dimensions so a flex row cannot stretch
     * it either. A host that passes a `size` (16 or 18) is honoured; anything else falls back to 16.
     * Colour stays `currentColor`, so normal/hover/selected all still come from the row.
     *
     * `aria-hidden` because the row already supplies the accessible name from its `label`; a second
     * naming node would make screen readers announce the row twice. This element deliberately renders
     * NO text: the visible label belongs to the host, which is what keeps the row's left layout and
     * its unpin button in place.
     */
    function BrowserPanelIcon (props) {
      const requested = Number(props && props.size)
      const size = requested === 18 || requested === 16 ? requested : 16
      return h('svg', {
        viewBox: '0 0 16 16', width: size, height: size,
        // Explicit, non-shrinking box: a percentage here is what produced the giant pointer, and a
        // bare width/height attribute alone can still be stretched by a flex parent.
        style: { width: `${size}px`, height: `${size}px`, flex: 'none', display: 'block' },
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.5,
        strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true', focusable: 'false', 'data-cu-glyph': 'browser',
      },
      // The solid pointer: the TIP is the upper-left vertex, and the body opens toward the lower
      // right — the silhouette of the macOS Computer Use mark, not a symmetric cursor glyph.
      h('path', { d: 'M5.6 4.3 L5.6 13.4 L8.1 10.9 L9.9 13.7 L11.7 12.6 L9.95 9.95 L13.4 9.95 Z', fill: 'currentColor', stroke: 'currentColor', strokeWidth: 1 }),
      // The four click rays around the tip, each short and clear of the arrow so both read at 16px.
      h('path', { d: 'M4.5 2.9 L4.5 0.9' }),
      h('path', { d: 'M2.6 4.4 L1.2 3.0' }),
      h('path', { d: 'M7.6 2.7 L8.2 1.1' }),
      h('path', { d: 'M2.4 6.4 L0.8 6.6' }))
    }

    function BrowserPanel ({ sessionId, conversation }) {
      const feed = useRef(null)
      if (!feed.current) feed.current = createPageFeed()
      const [view, setView] = useState('pages')
      const [query, setQuery] = useState('')
      const [search, setSearch] = useState('')
      const [pages, setPages] = useState(null)
      const [apps, setApps] = useState(null)
      const [access, setAccess] = useState(null)
      // Which conversation the `access` value describes. A state read for conversation A must never be
      // painted onto conversation B, so the picker says "unknown" until its own read lands.
      const [accessSession, setAccessSession] = useState(null)
      const [busy, setBusy] = useState(true)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [revision, setRevision] = useState(0)
      const [saving, setSaving] = useState(false)

      useEffect(() => {
        const timer = setTimeout(() => setSearch(query.trim()), 200)
        return () => clearTimeout(timer)
      }, [query])

      // One effect per (view, query): a browser list never enumerates desktop windows, and the
      // application list never touches the bridge.
      //
      // THE TWO ROUTES CARRY DIFFERENT THINGS, and mixing them is what left the window picker empty:
      //   * `GET /browser/list`  → `{connected, tabs, windows}` — the TABS and the WINDOW INVENTORY.
      //     It does NOT carry the conversation's access state (there is no `access` field).
      //   * `GET /browser/access` → `{enabled, profile?, windowId?, windows, refs}` — the conversation's
      //     AUTHORIZATION. Separate because it is per-conversation state, not an inventory.
      // So the picker takes its candidates from the list, and its selected value from the access
      // state; the authorization itself is refreshed on its own cadence (see the effect below).
      useEffect(() => {
        if (!sessionId) { setBusy(false); return undefined }
        const controller = new AbortController()
        let alive = true
        setBusy(true)
        setError('')
        const load = async () => {
          try {
            if (view === 'pages') {
              const value = await browserApi('/list' + queryString({ session: sessionId, q: search }), { signal: controller.signal })
              if (!alive) return
              setPages(value)
            } else {
              const value = await referencesApi('/apps' + queryString({ session: sessionId, q: search }), { signal: controller.signal })
              if (!alive) return
              setApps(value)
            }
            setBusy(false)
          } catch (failure) {
            if (!alive || controller.signal.aborted) return
            setBusy(false)
            setError(String(failure?.message ?? failure))
          }
        }
        void load()
        const stop = view === 'pages' ? feed.current.watch(sessionId, () => setRevision(value => value + 1), controller.signal) : () => {}
        return () => { alive = false; stop(); controller.abort() }
      }, [sessionId, view, search, revision])

      // The authorization is read ONCE per conversation (and again after a write), never on every
      // list refresh: it only changes when the human flips the switch, and the POST answer carries the
      // new state inline. That keeps a polling panel from doubling its requests.
      useEffect(() => {
        if (!sessionId) { setAccess(null); setAccessSession(null); return undefined }
        const controller = new AbortController()
        let alive = true
        const load = async () => {
          try {
            const value = await browserApi('/access' + queryString({ session: sessionId }), { signal: controller.signal })
            if (!alive) return
            setAccess(value)
            setAccessSession(sessionId)
          } catch (failure) {
            if (!alive || controller.signal.aborted) return
            // A refused/unavailable access read is NOT "enabled": show the picker, disabled.
            setAccess(null)
            setError(String(failure?.message ?? failure))
          }
        }
        void load()
        return () => { alive = false; controller.abort() }
      }, [sessionId, revision])

      const add = useCallback((reference, label) => {
        const ok = insertDraftReference(conversation, sessionId, reference)
        setNotice(ok ? `${UI.added} · ${label}` : UI.noSession)
      }, [conversation, sessionId])

      const saveAccess = useCallback(async (enabled, window) => {
        if (!sessionId) return
        setSaving(true)
        setError('')
        try {
          const body = { session: sessionId, enabled, ...(window ? { profile: window.profile, windowId: window.windowId } : {}) }
          // The POST answer IS the new state (the browser host returns the same shape as GET /access),
          // so it is adopted directly: a refresh request here would be a second round trip for a value
          // we just received, and it would race the switch the human just flipped.
          setAccess(await browserApi('/access', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
          setAccessSession(sessionId)
          setNotice(enabled ? '' : UI.revoked)
        } catch (failure) { setError(String(failure?.message ?? failure)) } finally { setSaving(false) }
      }, [sessionId])

      // The WINDOW INVENTORY comes from `list` (top-level `windows`); the SELECTED window and the
      // switch come from `access`. A GET /access answer also carries `windows`, so it is used as a
      // fallback when the list has not arrived yet — either source is the real protocol, and neither
      // is invented here.
      const windows = (() => {
        const fromList = Array.isArray(pages?.windows) ? pages.windows : []
        if (fromList.length) return fromList
        return Array.isArray(access?.windows) ? access.windows : []
      })()
      const windowKey = window => `${window.profile}/${window.windowId}`
      // The picker only shows a SELECTION the host would accept: a remembered window that is no longer
      // offered is not a selection (`setAccess` refuses it), so it is reported as "no window".
      const selectedKey = access?.profile === undefined ? '' : windowKey(access)
      const selected = windows.some(window => windowKey(window) === selectedKey) ? selectedKey : ''
      const accessLoaded = accessSession === sessionId
      const items = view === 'pages' ? (pages?.tabs || []) : (apps?.apps || [])
      const unavailable = view === 'pages' ? (pages?.error || pages?.unavailable) : apps?.unavailable

      const title = item => view === 'pages' ? (item.title || item.url) : (item.label || item.name)
      const subtitle = item => view === 'pages'
        ? [hostOf(item.url), item.browser,
            item.authorized === true ? UI.authorized : item.authorized === false ? UI.unauthorized : UI.authUnknown,
            item.sleeping ? UI.sleeping : ''].filter(Boolean).join(' · ')
        : [item.process || '', item.identityStrength === 'weak' ? UI.weakIdentity : ''].filter(Boolean).join(' · ')

      // Rows are built in their own pass: one element per object, each with one add control.
      //
      // THE SIDEBAR IS THE SECOND PICK ENTRY POINT, so it goes through the SAME carrier: an application
      // row builds `appReference(item, sessionId)` (the chip ref carries this conversation) and reports
      // the pick, exactly as the `@` source does. Letting the sidebar insert a bare appRef was the other
      // half of the "same window in two drafts" bug.
      const rows = items.map((item, index) => {
        const label = title(item)
        const detail = subtitle(item)
        const reference = view === 'pages' ? pageReference(item) : appReference(item, sessionId)
        const insert = () => {
          if (view !== 'pages') void reportPick(sessionId, item.ref)
          add(reference, label)
        }
        return h('li', { key: item.ref || index },
          h('button', {
            className: 'cu-object',
            title: `${label}\n${detail}\n${UI.add}`,
            disabled: !sessionId,
            onClick: insert,
          },
          h('span', null, h('strong', null, label), h('small', null, detail)),
          '+'))
      })

      return h('section', { className: 'cu-ref', 'aria-label': UI.nav },
        h('header', null,
          h('div', { className: 'cu-head' }, h('h2', null, UI.nav)),
          h('div', { className: 'cu-tools' },
            h('button', {
              className: 'cu-icon', title: UI.refresh, 'aria-label': UI.refresh, disabled: busy,
              onClick: () => setRevision(value => value + 1),
            }, '↻'))),
        h('div', { className: 'cu-tabs', role: 'tablist', 'aria-label': '引用内容' },
          ...['pages', 'apps'].map(key => h('button', {
            key, role: 'tab', 'aria-selected': view === key, tabIndex: view === key ? 0 : -1,
            onClick: () => { setView(key); setQuery('') },
          }, key === 'pages' ? UI.pages : UI.apps))),
        view === 'pages' && sessionId ? h('div', { className: 'cu-access' },
          h('label', null,
            h('span', { className: 'cu-muted' }, UI.window),
            h('select', {
              value: selected, disabled: saving || !windows.length,
              onChange: event => {
                const window = windows.find(item => windowKey(item) === event.target.value)
                // Choosing a window is an explicit human act: it enables access for THAT window. The
                // checkbox alone never guesses one.
                if (window) void saveAccess(true, window)
              },
            },
            h('option', { value: '' }, !accessLoaded ? UI.windowUnknown : (windows.length ? UI.pickWindow : UI.noWindow)),
            ...windows.map(window => h('option', { key: windowKey(window), value: windowKey(window) },
              `${window.browser || '浏览器'} · ${window.profileLabel || window.profile} · ${window.activeTitle || `${window.tabCount || 0} 个可用网页`} · 窗口 ${window.windowId}`)))),
          h('label', { className: 'cu-check' },
            h('input', {
              type: 'checkbox', checked: access?.enabled === true, disabled: saving || !selected,
              onChange: event => {
                // Turning the switch ON requires a selected window (the human's explicit choice);
                // turning it OFF always works and drops the scope.
                if (event.target.checked) {
                  const window = windows.find(item => windowKey(item) === selected)
                  if (window) void saveAccess(true, window)
                  return
                }
                void saveAccess(false, access)
              },
            }), UI.allow),
          h('p', { className: 'cu-muted' }, UI.allowHint),
          access?.enabled === true
            ? h('div', null, h('button', { disabled: saving, onClick: () => void saveAccess(false, access) }, UI.revoke))
            : null)
          : null,
        h('div', { className: 'cu-search' },
          h('input', {
            type: 'search', 'aria-label': UI.search, placeholder: UI.search, value: query,
            onChange: event => setQuery(event.target.value),
          })),
        h('p', { className: 'cu-muted cu-status', role: 'status' },
          busy ? UI.loading : (error || notice || (!sessionId ? UI.noSession : ''))),
        view === 'pages' && pages && pages.connected === false
          ? h('p', { className: 'cu-muted' }, pages.error ? String(pages.error) : UI.disconnected)
          : null,
        h('ul', null, ...rows),
        !busy && !items.length
          ? h('div', { className: 'cu-empty' },
            h('strong', null, unavailable
              ? (view === 'pages' ? UI.noService : UI.appsUnavailable)
              : (search ? UI.emptySearch : (view === 'pages' ? UI.emptyPages : UI.emptyApps))),
            h('p', null, view === 'pages' ? UI.emptyPagesHint : UI.emptyAppsHint),
            view === 'pages'
              ? h('button', { onClick: () => void openSetupPage().catch(failure => setError(String(failure?.message ?? failure))) }, UI.setup)
              : null)
          : null,
        h('p', { className: 'cu-muted' }, view === 'pages' ? UI.focusHint : UI.appsHint))
    }

    // ============================================================================================
    // apply
    // ============================================================================================
    function apply (ctx) {
      // ---- THE OFFICIAL PIN SEAM: our null-rendering `sidebar.panellist.actions` occupant ----
      //
      // The host passes `{ entries, onOpen, onPinnedChange, onDismiss }` to every registration of that
      // slot. Registering an occupant that returns null adds NO menu row and NO button; it exists only
      // so this plugin can hold the real callbacks. `captured` is the single handoff point the pin
      // logic reads, and it goes back to null whenever the host unmounts the menu.
      const slotHandoff = { api: null }
      const PANEL_ID = 'computer-use-browser'
      function PinBridge (props) {
        // The props ARE the API: `{ entries, onOpen, onPinnedChange, onDismiss }`. Nothing is
        // rendered, so this occupant cannot duplicate a menu entry or add a button.
        const api = props && typeof props === 'object' ? props : null
        slotHandoff.api = api
        useEffect(() => () => {
          // The menu closed: those callbacks belong to that mounted menu, so stop handing them out.
          if (slotHandoff.api === api) slotHandoff.api = null
        }, [])
        return null
      }

      // The sidebar row's pinned state, shared with the settings page.
      //
      // THE HOST HAS NO STANDALONE PIN SERVICE: the pinned set is private sidebar state whose only
      // public access is the callbacks above. Presence is read with ONE scoped query inside the
      // sidebar's navigation landmark (never the whole page), and every write goes through the
      // captured `onPinnedChange` — so a cancelled row needs no icon to come back.
      let restoreFocusTarget = null
      const panelPin = createPanelPin({
        entryId: PANEL_ID,
        slotApi: { current: () => slotHandoff.api },
        root: () => (typeof document === 'undefined' ? null : document),
        subscribeRoot: notify => {
          if (typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document.body) return () => {}
          const observer = new MutationObserver(() => notify())
          observer.observe(document.body, { childList: true, subtree: true, attributes: true,
            attributeFilter: ['aria-label', 'title', 'data-tooltip', 'aria-hidden', 'role', 'aria-modal'] })
          return () => { try { observer.disconnect() } catch { /* already gone */ } }
        },
        // Open the native More menu exactly as a human does, remembering where focus was. This is the
        // ONLY way to obtain `onPinnedChange` while our row is cancelled — and the row being cancelled
        // is precisely the state we must be able to leave.
        openMenu: async () => {
          if (typeof document === 'undefined' || !document.body) return false
          const previous = typeof document.activeElement === 'object' ? document.activeElement : null
          const trigger = findMoreControl(document)
          if (!trigger) return false
          restoreFocusTarget = () => { try { previous?.focus?.() } catch { /* gone */ } }
          try {
            if (typeof trigger.click === 'function') trigger.click()
            else return false
          } catch { return false }
          return true
        },
        // Close only what this module opened, through the host's own dismiss when we have it.
        closeMenu: () => {
          const api = slotHandoff.api
          try { api?.onDismiss?.() } catch { /* the host may already be closing */ }
        },
        restoreFocus: () => { try { restoreFocusTarget?.() } catch { /* gone */ } },
      })
      // The observer is a plugin-scoped resource: unloading must stop watching the document.
      if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { panelPin.dispose() } catch { /* already gone */ } })

      // Registered through `inject` so the occupant follows the slot's own lifetime. It renders null.
      ctx.slots.inject('sidebar.panellist.actions', () => ctx.slots.register({
        name: 'sidebar.panellist.actions', id: 'computer-use-browser-pin',
      }, PinBridge))

      // ---- settings page: gate 2 of the host-driving debug switch ----
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'computer-use-debug',
        order: 52,
        label: () => TEXT.nav,
        locale: 'settings.computerUseDebug',
      }, () => h(SettingsPage, { current: ctx.get('uiSession')?.adapter?.current, panelPin })))

      // ---- @ 网页 / @ 应用, and the native file/folder/conversation grouping ----
      // `inject` waits for the trigger pipeline: a profile that does not mount it keeps the settings
      // page working and gets no reference sources, which is the honest degradation.
      ctx.inject(['inputTriggers'], scope => {
        scope.effect(() => installReferenceGroups(scope.inputTriggers))
        registerReferenceSources(scope, createPageFeed())
      })

      // ---- the native Browser sidebar tab ----
      // `sessions` and `layout` are OPTIONAL here: the tab and its body work without them, and the
      // launcher hand-over degrades to a plain "no conversation" notice. Requiring all five would
      // make the whole surface disappear on a host that renames either one.
      ctx.inject(['slots', 'sidebarRight', 'sidebarRightTabs'], scope => {
        const style = document.createElement('style')
        style.setAttribute('data-plugin', 'dsh-codex-style-computer-use')
        style.textContent = STYLES
        document.head.appendChild(style)
        scope.effect(() => () => style.remove())

        scope.effect(() => scope.sidebarRightTabs.register({
          id: PANEL_TAB, kind: PANEL_TAB, priority: 'extension', title: () => UI.nav,
        }))

        scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
          name: 'sidebar.right.pane.tab',
          key: PANEL_TAB,
          inject: sessionId => ({ sessionId, conversation: scope.get('conversation') }),
        }, BrowserPanel))

        scope.slots.inject('sidebar.right.pane.tab.title', () => scope.slots.register({
          name: 'sidebar.right.pane.tab.title', key: PANEL_TAB,
        }, () => h('span', null, UI.nav)))

        // THE MAIN SEAT AND THE PANEL LIST GO TOGETHER. `sidebar.panellist` is a global navigation
        // row: the Sidebar calls `ctx.layout.selectPanel(id)`, and that throws
        // `main panel "<id>" is not registered` — rendering nothing at all — unless the SAME key is
        // registered in the root-scoped `main` slot. So the row and this launcher are one unit.
        //
        // HOW THE HAND-OVER WORKS, AND WHY THE FRAME IS NOT CANCELLED ON UNMOUNT
        // The Browser panel belongs to a Session (it reads that Session's window authorization), so the
        // main column is the wrong home for it: selecting the row deselects the global panel, which
        // UNMOUNTS this component, and then the right Sidebar only exists once the Conversation is back
        // on screen. Opening the tab must therefore survive this component's own unmount — cancelling
        // the frame in the effect cleanup (the obvious React reflex) cancels the very open that makes
        // the click do anything, which is exactly the measured "click does nothing" bug. The frame is
        // owned by the PLUGIN scope instead and cancelled only when the plugin unloads.
        const pendingFrames = new Set()
        scope.effect(() => () => {
          for (const frame of pendingFrames) { try { cancelAnimationFrame(frame) } catch { /* already gone */ } }
          pendingFrames.clear()
        })

        function openSidebarTab () {
          try {
            scope.sidebarRight.openTab(PANEL_TAB)
            return true
          } catch (error) {
            console.warn('dsh-computer-use: sidebar tab unavailable', error)
            return false
          }
        }

        function handOverToSidebar () {
          try { scope.get('layout')?.selectPanel?.(null) } catch (error) {
            // Deselecting the global panel failed. The panel list would keep showing this seat, so
            // opening the tab is still the best available outcome.
            console.warn('dsh-computer-use: layout hand-over failed', error)
          }
          // Two frames: the Conversation must be committed (and the right Sidebar mounted) before a
          // tab can be placed in it. One frame is enough on a warm layout; two is safe either way.
          let frame = 0
          frame = requestAnimationFrame(() => {
            pendingFrames.delete(frame)
            frame = requestAnimationFrame(() => {
              pendingFrames.delete(frame)
              openSidebarTab()
            })
            pendingFrames.add(frame)
          })
          pendingFrames.add(frame)
        }

        function LaunchReferencePanel () {
          const sessions = scope.get('sessions')
          const current = Object.values(sessions?.list?.getSnapshot?.()?.byId ?? {})
            .find(session => (session?.retainedBy?.mainView ?? 0) > 0)
          useEffect(() => {
            if (!current) return
            handOverToSidebar()
            // NO cleanup cancelling the frames: selecting the panel unmounts this component, and the
            // open must outlive that. The plugin-scope effect above is the only owner.
          }, [])
          // A Session is on screen: the effect is moving the human to its right-side tab, so the main
          // column keeps painting the Conversation and this renders nothing.
          if (current) return null
          // No Session: state it plainly instead of showing an empty column with a dead icon. The
          // Browser panel is session-scoped, so there is nothing honest to open here.
          return h('div', { className: 'cu-ref' },
            h('header', null, h('div', { className: 'cu-head' }, h('h2', null, UI.nav))),
            h('p', { className: 'cu-muted' }, UI.noSession),
            h('p', { className: 'cu-muted' }, UI.sessionThenTab))
        }

        scope.slots.inject('main', () => scope.slots.register({ name: 'main', key: PANEL_TAB }, LaunchReferencePanel))

        // The row is metadata only (id, order, a resolved label) plus the occupant that draws its
        // icon; this plugin draws its own glyph rather than importing a client package.
        //
        // THE HOST OWNS THE ROW GEOMETRY, SO THE OCCUPANT MUST NOT. `sidebar.panellist` renders this
        // component inside the row's own 16px leading cell with a 6px label gap (sidebar README,
        // "Expanded navigation uses … a 16px leading cell with a 6px label gap"). The old version
        // returned the TEXT `◎`, a full-width CJK glyph: it rendered wider than 16px, pushed the
        // label right of every neighbouring row, and drew a small ring inside that oversized box.
        // This returns an SVG that fills exactly the cell it is given, so the label baseline, the
        // hover/selected fill and the collapsed tooltip all come from the host, unchanged.
        scope.slots.inject('sidebar.panellist', () => scope.slots.register({
          name: 'sidebar.panellist', id: PANEL_TAB, order: 25, label: UI.nav,
        }, BrowserPanelIcon))
      })
    }

    exports.apply = apply
    exports.inject = ['slots', 'locale']
    exports.name = 'dsh-codex-style-computer-use'
    return module.exports
  },
})
