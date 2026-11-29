// lib/browser/access.js — WHO may touch WHICH browser tab, and why.
//
// Adapted from DoYourWeb 0.2.6 (MIT): src/grants.js (the @-citation grant store) and
// src/session-browser-access.js (per-session window access + revoke/abort). See NOTICE.md.
//
// The rules this file exists to enforce, each one measured against a failure it prevents:
//
//   1. ONLY A REAL USER CITATION GRANTS A TAB. `@[title](dsh-browser://profile/42)` arriving in a
//      user-authored message is the whole authorization. An assistant message, a tool result, a
//      page's own text or a subagent's prose can never add a grant: the citation is re-read from
//      the CLAIMED USER INPUT before any context is appended (see lib/browser/host.js), and the
//      text handed here is only ever that user text. This is the difference between "the page
//      said it may be clicked" and "the human pointed at it".
//
//   2. A DELEGATED CHILD NEVER INHERITS. `@deepseek-ai/dsh-subagent` pins every child's approval
//      policy to `never` and copies the parent sandbox, so a child that inherited a grant would
//      drive the human's authenticated session with no prompt and no human in the loop. Grants are
//      therefore keyed by session id AND refused outright for a delegated session (the same test
//      lib/approval-env.js uses for the desktop gate, so the two cannot disagree).
//
//   3. WINDOW ACCESS IS OPT-IN AND OFF BY DEFAULT. Nothing is enabled until the human picks a
//      browser window in the sidebar for THIS conversation. That switch is what allows OPENING a
//      new tab and FINDING an existing one; it is not a blanket grant over every tab in the window.
//      A found tab becomes usable only after the human confirms it on the native question card.
//
//   4. ACCESS IS REVOKED BY FACTS, NOT BY HOPE. Closing the window, disconnecting the extension,
//      the human pressing "off" in the sidebar, or the tab leaving the authorized window aborts
//      every in-flight operation on the affected tab through its own AbortSignal — the page is
//      never left half-driven because a human flipped a switch mid-batch.
//
//   5. THE GRANT IS PINNED TO THE PAGE IT WAS GIVEN FOR. A tab reference that is still valid can
//      point at a different site after the human navigates it (or a site redirects it). Same-origin
//      navigation is ordinary SPA behaviour and stays allowed; a CROSS-ORIGIN change means the
//      thing the human pointed at is gone, so the operation is refused until they cite the page
//      again — or the agent itself names the navigation in the batch (`navigate` step), which is a
//      declared intent rather than a silent target swap.

// `parseRef` and the baseline URL policy come from the transport's protocol.js (its exports, its
// signatures); `admitUrl` and the output helpers are this partition's own (host-protocol.js).
import { parseRef } from './protocol.js'
import { admitUrl, clip, hostOf, originOf, urlRefusal } from './host-protocol.js'
import { readDelegation } from '../approval-env.js'

export const MAX_SESSIONS = 200
export const REFS_PER_SESSION = 50

const EMPTY = Object.freeze(new Set())

export class BrowserAccess {
  /**
   * @param {object} options
   * @param {object} options.bridge the BrowserBridge (only `on`/`off`/`profiles`/`port` are read)
   * @param {Iterable<number>} [options.guardedPorts] local ports that serve DSH/plugin surfaces
   * @param {boolean} [options.allowFile] the human enabled local `.html`/`.htm` tabs at all
   * @param {(message: string) => void} [options.warn]
   */
  constructor ({ bridge = null, guardedPorts = [], allowFile = false, warn = () => {}, log = null } = {}) {
    this.bridge = bridge
    this.guardedPorts = new Set([...guardedPorts].map(Number).filter(Number.isSafeInteger))
    this.allowFile = allowFile === true
    this.warn = warn
    this.log = log
    this.sessions = new Map()
    this.onInventory = profileId => this.revalidate(profileId)
    try { bridge?.on?.('inventoryChanged', this.onInventory) } catch { /* a stub bridge needs no events */ }
  }

  /** Every local port that must never become a browser target (the host's own surfaces). */
  guardPort (port) {
    const value = Number(port)
    if (!Number.isSafeInteger(value) || value <= 0) return false
    const added = !this.guardedPorts.has(value)
    this.guardedPorts.add(value)
    // The list/route path asks the host wiring for the CURRENT set; a port learned here (for
    // example from `req.socket.localPort`) must be visible to that answer too, or the list route
    // would keep serving a tab the access layer already refuses.
    try { this.onGuardPort?.(value) } catch { /* reporting is an enhancement */ }
    return added
  }

  /** The CURRENT protected-port set, however the owner of this instance keeps it. */
  ports () {
    if (typeof this.portSource === 'function') {
      try {
        const live = [...(this.portSource() ?? [])].map(Number).filter(port => Number.isSafeInteger(port) && port > 0)
        return new Set([...this.guardedPorts, ...live])
      } catch { /* fall through to the local set */ }
    }
    return this.guardedPorts
  }

  /**
   * The one URL question this host asks. Every caller goes through it, so the file-page rule and
   * the harness-surface guard can never drift apart between authorization, navigation and readback.
   */
  admit (value, { allowFile = false } = {}) {
    return admitUrl(value, {
      bridgePort: this.bridge?.port,
      // A local page needs BOTH the human's explicit enablement and this tab's own citation.
      allowFile: allowFile === true && this.allowFile === true,
      guardedPorts: this.ports(),
    })
  }

  /** The refusal for a page, using the SAME inputs `admit` was asked with. */
  refusal (value, { allowFile = false } = {}) {
    return urlRefusal(value, {
      bridgePort: this.bridge?.port,
      allowFile: allowFile === true && this.allowFile === true,
      guardedPorts: this.ports(),
    })
  }

  close () {
    try { this.bridge?.off?.('inventoryChanged', this.onInventory) } catch { /* stub bridge */ }
    for (const sessionId of [...this.sessions.keys()]) this.clear(sessionId)
    this.sessions.clear()
  }

  /** One session's live record; created lazily so a session that never asked costs nothing. */
  record (sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    let entry = this.sessions.get(sessionId)
    if (!entry) {
      entry = { sessionId, refs: new Map(), enabled: false, profile: undefined, windowId: undefined,
        controller: new AbortController() }
      this.sessions.set(sessionId, entry)
      while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value)
    }
    return entry
  }

  /** A revoked session is erased, not merely disabled: the next call must re-ask for a citation. */
  clear (sessionId) {
    const entry = this.sessions.get(sessionId)
    if (!entry) return false
    this.sessions.delete(sessionId)
    const reason = new Error('Browser access for this conversation changed')
    reason.code = 'BROWSER_ACCESS_CHANGED'
    for (const grant of entry.refs.values()) {
      try { grant.controller.abort(reason) } catch { /* already aborted */ }
    }
    try { entry.controller.abort(reason) } catch { /* already aborted */ }
    return true
  }

  /**
   * Add the references a user cited. Called ONLY with text from a user-authored message.
   *
   * @returns {{granted: string[], refused: string[], reason?: string}}
   */
  cite ({ sessionId, agent = null, refs = [], text = '' } = {}) {
    if (readDelegation(agent?.session ?? agent)) {
      return { granted: [], refused: [...refs], reason: 'delegated session: browser grants are never inherited by a child agent' }
    }
    const entry = this.record(sessionId)
    if (!entry) return { granted: [], refused: [...refs], reason: 'no session' }
    const granted = []
    const refused = []
    for (const ref of refs) {
      let tab
      try { tab = this.tabOf(ref) } catch (error) {
        refused.push(ref)
        this.log?.info?.(`browser: citation ${ref} refused (${error.message})`)
        continue
      }
      if (!tab) { refused.push(ref); continue }
      const file = String(tab.url || '').startsWith('file:')
      if (!this.admit(tab.url, { allowFile: file })) {
        refused.push(ref)
        this.warn(`browser: ${ref} is not an admissible page (${this.refusal(tab.url, { allowFile: file })})`)
        continue
      }
      const signal = entry.controller.signal
      if (signal.aborted) break
      // Re-citing keeps the page identity the grant is pinned to up to date.
      const existing = entry.refs.get(ref)
      if (existing) {
        existing.origin = originOf(tab.url)
        existing.grantedUrl = tab.url
        existing.file = file
        continue
      }
      entry.refs.set(ref, {
        ref, tabId: tab.id, file, origin: originOf(tab.url), grantedUrl: tab.url,
        controller: new AbortController(), citedAt: Date.now(), via: 'citation',
      })
      granted.push(ref)
      while (entry.refs.size > REFS_PER_SESSION) entry.refs.delete(entry.refs.keys().next().value)
    }
    // A citation is the strongest possible statement by the human: it also re-arms a window
    // scope's abort controller, so a session that revoked and re-cited works again.
    if (entry.controller.signal.aborted && !entry.enabled) entry.controller = new AbortController()
    return { granted, refused, ...(granted.length ? {} : refused.length ? { reason: 'no cited tab could be resolved to an open page' } : {}) }
  }

  /** The refs this session may use, most recent last. */
  refs (sessionId) {
    const entry = this.sessions.get(sessionId)
    if (!entry) return EMPTY
    const live = new Set()
    for (const [ref, grant] of entry.refs) if (!grant.controller.signal.aborted) live.add(ref)
    return live
  }

  /** A tab record from the live inventory, or undefined when it is not there right now. */
  tabOf (ref) {
    const bridge = this.bridge
    if (!bridge) return undefined
    const { profile: id, tabId } = parseRef(ref)
    const profile = bridge.profiles?.get?.(id)
    if (!profile) return undefined
    return profile.tabs?.get?.(tabId)
  }

  windows () {
    try { return typeof this.bridge?.accessWindows === 'function' ? this.bridge.accessWindows() : [] } catch { return [] }
  }

  /** The sidebar's access state for one conversation; `enabled:false` is the default. */
  state (sessionId) {
    const windows = this.windows()
    const entry = this.sessions.get(sessionId)
    const scopeAlive = !!entry && this.windowAlive(entry, windows)
    return {
      enabled: scopeAlive ? entry.enabled : false,
      ...(scopeAlive && entry.profile !== undefined ? { profile: entry.profile, windowId: entry.windowId } : {}),
      windows,
      refs: [...this.refs(sessionId)].slice(0, 50),
    }
  }

  windowAlive (entry, windows = this.windows()) {
    if (entry.profile === undefined || entry.windowId === undefined) return false
    return windows.some(window => window.profile === entry.profile && window.windowId === entry.windowId)
  }

  /**
   * The human's sidebar switch. Refuses to enable a window that is not offered right now, so a
   * stale id from a previous browser lifetime cannot silently authorize today's window.
   *
   * Enabling/disableing a window NEVER drops the tabs the user cited with @: those grants came from
   * a different, stronger statement by the same human. Only changing which window is scoped revokes
   * the window-scope signal, because a different window means a different set of pages.
   */
  set ({ sessionId, enabled, profile, windowId } = {}) {
    if (!sessionId || typeof enabled !== 'boolean' || (profile === undefined) !== (windowId === undefined)) {
      throw new Error('Choose a browser window for the current conversation')
    }
    if ((profile !== undefined || enabled) && !this.windows().some(window => window.profile === profile && window.windowId === windowId)) {
      throw new Error('The selected browser window is unavailable. Connect or update the browser extension.')
    }
    const before = this.sessions.get(sessionId)
    const movedWindow = !!before && (before.profile !== profile || before.windowId !== windowId)
    if (movedWindow) {
      // A different window invalidates the scope signal, but the citation grants stay: they are
      // pinned to their own tabs and are re-checked against the inventory on every use.
      const reason = new Error('The authorized browser window changed')
      reason.code = 'BROWSER_ACCESS_CHANGED'
      try { before.controller.abort(reason) } catch { /* already aborted */ }
      before.controller = new AbortController()
    }
    const entry = this.record(sessionId)
    entry.enabled = enabled
    if (profile !== undefined) { entry.profile = profile; entry.windowId = windowId }
    else if (!enabled) { entry.profile = undefined; entry.windowId = undefined }
    return this.state(sessionId)
  }

  /** Does this tab sit in the window the human enabled, on an admissible page? */
  eligible (sessionId, tab) {
    const entry = this.sessions.get(sessionId)
    if (!entry?.enabled || tab?.windowId !== entry.windowId) return false
    const profile = this.bridge?.profiles?.get?.(entry.profile)
    if (!profile || !profile.tabs?.has?.(tab.id)) return false
    return !!this.admit(tab.url, { allowFile: false })
  }

  grant (sessionId, tab, via) {
    const entry = this.record(sessionId)
    if (!entry) throw new Error('no session')
    let grant = entry.refs.get(tab.ref)
    if (!grant) {
      grant = { ref: tab.ref, tabId: tab.id, file: false, origin: originOf(tab.url), grantedUrl: tab.url,
        controller: new AbortController(), citedAt: Date.now(), via }
      entry.refs.set(tab.ref, grant)
      while (entry.refs.size > REFS_PER_SESSION) entry.refs.delete(entry.refs.keys().next().value)
    }
    return grant
  }

  /**
   * Resolve the tab a call wants, or throw the sentence that tells the model what to do instead.
   *
   * @param {{sessionId: string, agent: object, tab?: string}} request
   */
  select ({ sessionId, agent = null, tab } = {}) {
    if (readDelegation(agent?.session ?? agent)) {
      const error = new Error('Browser access is unavailable in a delegated subagent session: cite the page in the conversation that owns it and let that conversation act.')
      error.code = 'BROWSER_DELEGATED'
      throw error
    }
    const allowed = this.refs(sessionId)
    if (!allowed.size) {
      const error = new Error('No browser tab is authorized in this conversation. Ask the user to select the page with @ before it can be read or driven, or open one with computer_browser_open after they enable a browser window.')
      error.code = 'BROWSER_NOT_AUTHORIZED'
      throw error
    }
    let ref = tab
    if (!ref) {
      if (allowed.size === 1) [ref] = allowed
      else {
        const live = [...allowed].filter(candidate => this.tabOf(candidate))
        if (live.length === 1) [ref] = live
      }
    }
    if (!ref) {
      const error = new Error(`Several browser tabs are authorized; pass the tab reference explicitly. Authorized: ${[...allowed].slice(0, 6).join(', ')}`)
      error.code = 'BROWSER_TAB_AMBIGUOUS'
      throw error
    }
    if (!allowed.has(ref)) {
      const error = new Error('That tab was not referenced by the user or authorized in this conversation.')
      error.code = 'BROWSER_NOT_AUTHORIZED'
      throw error
    }
    const tab2 = this.tabOf(ref)
    if (!tab2) {
      const error = new Error('Referenced browser tab is closed or unsupported. Select a tab with @ again.')
      error.code = 'BROWSER_TAB_GONE'
      throw error
    }
    return { ref, tab: tab2 }
  }

  /**
   * The per-call guard handed to the engine. It is checked BEFORE a read, BEFORE every dispatched
   * step, and AFTER navigation, so a page that leaves the authorized origin stops the batch at the
   * first step that would leave it — never halfway through an action that already landed.
   */
  pageAccess ({ sessionId, ref, signal }) {
    const entry = this.sessions.get(sessionId)
    const grant = entry?.refs.get(ref)
    if (!grant) throw new Error('Browser access for this tab was revoked in this conversation')
    // Captured locally: these methods must not depend on the `this` of whoever calls them.
    // `allowFile` ANDs this tab's own citation with the human's explicit enablement.
    const allowFile = grant.file === true && this.allowFile === true
    const admit = value => this.admit(value, { allowFile })
    const refusal = value => this.refusal(value, { allowFile })
    const scoped = AbortSignal.any
      ? AbortSignal.any([signal, grant.controller.signal, entry.controller.signal].filter(Boolean))
      : signal || grant.controller.signal
    return {
      signal: scoped,
      ref,
      file: grant.file === true,
      origin: grant.origin,
      allowFile,
      assertUrl (value) {
        scoped.throwIfAborted()
        // The tab's own page must still be an admissible page. Guarded ports are included here:
        // a tab that navigates ITSELF onto a DSH surface must stop the batch, not continue on it.
        if (!admit(value)) throw new Error(refusal(value))
        const origin = originOf(value)
        // Same origin is the page the human pointed at. `file:` pages have no origin to compare.
        if (grant.file !== true && grant.origin && origin && origin !== grant.origin) {
          const error = new Error(`That tab left the page the user authorized (${hostOf(grant.grantedUrl)} → ${hostOf(value)}). Read it again, and ask the user to cite the new page with @ if it moved on purpose.`)
          error.code = 'BROWSER_ORIGIN_CHANGED'
          throw error
        }
        return true
      },
      /**
       * A declared navigation is the ONE way a batch may change the page identity: the destination
       * is written in the call, checked against the URL policy, and the grant's origin moves only
       * after the navigation really happened. A navigation never targets a local file.
       *
       * An arrow on purpose: the check must use THIS partition's `admit()` (with the human's file
       * enablement and the guarded ports), never a `this` supplied by the caller.
       */
      declareNavigation: value => {
        if (!this.admit(value, { allowFile: false })) throw new Error(this.refusal(value))
        if (grant.file !== true && originOf(value) && grant.origin && originOf(value) !== grant.origin) {
          grant.pendingOrigin = originOf(value)
        }
        return true
      },
      commitNavigation (value) {
        if (grant.pendingOrigin && originOf(value) === grant.pendingOrigin) {
          grant.origin = grant.pendingOrigin
          grant.grantedUrl = value
        }
        delete grant.pendingOrigin
      },
    }
  }

  /**
   * Open a new tab in the window the human enabled, or find one they confirm.
   *
   * @param {'open'|'find'} kind
   * @param {string} value URL (open) or keywords (find)
   */
  async authorize (kind, value, { sessionId, agent = null, signal = null, ask = null } = {}) {
    if (readDelegation(agent?.session ?? agent)) {
      const error = new Error('Browser access is unavailable in a delegated subagent session.')
      error.code = 'BROWSER_DELEGATED'
      throw error
    }
    const entry = this.sessions.get(sessionId)
    if (!entry?.enabled || !this.windowAlive(entry)) {
      throw new Error('Ask the user to enable browser access in the Browser settings for this conversation and choose a connected browser window. They can also select an existing tab with @.')
    }
    const scopeSignal = entry.controller.signal
    const combined = signal && AbortSignal.any ? AbortSignal.any([signal, scopeSignal]) : (signal || scopeSignal)
    combined.throwIfAborted()
    const profile = this.bridge?.profiles?.get?.(entry.profile)
    if (!profile || !profile.windows?.has?.(entry.windowId)) {
      throw new Error('The selected browser window is no longer available')
    }
    let tab
    if (kind === 'open') {
      const url = this.admit(value, { allowFile: false })
      if (!url) throw new Error(`Opening a page requires a regular HTTP/HTTPS URL without credentials. ${this.refusal(value)}`)
      tab = await this.bridge.openTab(profile, entry.windowId, url.href)
    } else {
      const keywords = String(value).trim().normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean)
      const candidates = [...profile.tabs.values()].filter(candidate => this.eligible(sessionId, candidate) &&
        keywords.every(keyword => `${candidate.title || ''} ${candidate.url}`.normalize('NFKC').toLowerCase().includes(keyword)))
      if (!candidates.length) {
        throw new Error('No matching web page in the selected window. Try the page title or site name, or ask the user to select it with @.')
      }
      if (candidates.length > 6) throw new Error('Too many matching tabs. Use a more specific page title or site name.')
      if (typeof ask !== 'function') {
        throw new Error('Finding an open page needs a native confirmation, and this session cannot ask the human. Ask the user to select the page with @ instead.')
      }
      const id = `browser_find_${candidates[0].id}`
      const choices = candidates.map((candidate, index) => ({
        label: `${index + 1}. ${clip(candidate.title || hostOf(candidate.url), 120)}`,
        description: clip(candidate.url, 200),
      }))
      let answer
      try {
        answer = await ask({ agent, signal: combined, questions: [{ id, header: '选择网页', question: '允许本会话访问哪个标签页？', options: [...choices, { label: '不授权' }] }] })
      } catch (error) {
        combined.throwIfAborted()
        if (['NO_PROVIDER', 'DELEGATED_CALLER', 'CALLER_NOT_LIVE'].includes(error?.code)) {
          throw new Error('Native tab confirmation is unavailable in this session. Ask the user to select the tab with @.')
        }
        throw error
      }
      combined.throwIfAborted()
      const selected = answer?.answers?.find(item => item?.id === id)?.selected
      const index = Array.isArray(selected) && selected.length === 1
        ? choices.findIndex(choice => choice.label === selected[0]) : -1
      if (index < 0) return { status: 'denied', message: 'The user did not authorize a tab.' }
      const shown = candidates[index]
      const current = await this.bridge.request(profile, 'dsh.tabState', [shown.id])
      combined.throwIfAborted()
      tab = profile.tabs.get(shown.id)
      if ([current, tab].some(item => item?.url !== shown.url || item?.title !== shown.title ||
        item?.windowId !== entry.windowId || item?.revision !== shown.revision)) {
        throw new Error('The selected tab changed during confirmation. Ask for a fresh selection.')
      }
    }
    combined.throwIfAborted()
    if (this.bridge.profiles?.get?.(entry.profile) !== profile || !tab || tab.windowId !== entry.windowId) {
      throw new Error('The browser tab or selected window changed. Check the browser before retrying.')
    }
    if (!this.admit(tab.url, { allowFile: false })) {
      throw new Error(this.refusal(tab.url))
    }
    // A tab the human picked through the sidebar switch is still not a place a local file may be
    // driven from: `file:` needs the human's own @ citation of that exact page.
    this.grant(sessionId, tab, kind)
    return { status: 'authorized', tab: tab.ref, title: clip(tab.title || '', 128), url: clip(tab.url, 512) }
  }

  /** The tab left the window / closed / the extension reconnected: abort only what is affected. */
  revalidate (profileId) {
    // Called with a profile id (an inventory change for THAT browser) or with NOTHING (the whole
    // protected-port set changed and every session must be re-tested).
    const scoped = typeof profileId === 'string' && profileId !== ''
    for (const [sessionId, entry] of this.sessions) {
      if (scoped && entry.profile !== undefined && entry.profile !== profileId) continue
      const windows = this.windows()
      if (!scoped && entry.profile !== undefined && !this.windowAlive(entry, windows)) {
        this.clear(sessionId)
        continue
      }
      for (const [ref, grant] of entry.refs) {
        const tab = this.tabOf(ref)
        // A tab is kept ONLY while it still exists, is still in the scoped window (a cited tab is
        // exempt: it was authorized by its own citation), and is still an admitted page under the
        // CURRENT port set. A newly-guarded port therefore revokes the grant that pointed at it.
        if (tab && (entry.profile === undefined || tab.windowId === entry.windowId || grant.via === 'citation') &&
            this.admit(tab.url, { allowFile: grant.file === true })) continue
        const reason = new Error('The browser tab left the authorized window or web pages')
        reason.code = 'BROWSER_ACCESS_CHANGED'
        try { grant.controller.abort(reason) } catch { /* already aborted */ }
        entry.refs.delete(ref)
      }
    }
  }

  /**
   * Re-test a single tab by its CURRENT URL, for the hot path after a port is discovered.
   *
   * THE ANSWER IS ABOUT THE PAGE, NOT ABOUT THE GRANT (measured, 2026-11-28). The first version
   * only examined sessions that still HELD a grant, so a tab whose grant had already been revoked
   * fell through the loop and reported `true` — "still admissible" — even when the page had just
   * become the DSH control surface. A caller asking "is this still a legitimate target?" must get
   * an answer derived from the URL, so admission is tested FIRST, independently of any grant; only
   * then are the grants on it revoked.
   *
   * @returns {boolean} true only when the tab still exists and its page is still an admitted target
   */
  recheckTab (ref) {
    const tab = this.tabOf(ref)
    if (!tab) return false
    const offender = new Error('That tab became part of the DSH control surface and is no longer a browser target')
    offender.code = 'BROWSER_ACCESS_CHANGED'
    // Any grant on this ref, whichever session holds it, is the evidence needed to abort in-flight
    // work. Gather it first so an inadmissible page can still abort every holder.
    const holders = []
    for (const entry of this.sessions.values()) {
      const grant = entry.refs.get(ref)
      if (grant) holders.push({ entry, grant })
    }
    const admitted = this.admit(tab.url, { allowFile: holders.some(holder => holder.grant.file === true) })
    if (!admitted) {
      for (const { entry, grant } of holders) {
        try { grant.controller.abort(offender) } catch { /* already aborted */ }
        entry.refs.delete(ref)
      }
      return false
    }
    return true
  }
}
