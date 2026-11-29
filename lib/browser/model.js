/**
 * Copyright (c) Microsoft Corporation.
 * Licensed under the Apache License, Version 2.0.
 * See lib/browser/APACHE-2.0.txt.
 *
 * Adapted from Playwright's packages/playwright-core/src/tools/mcp/browserModel.ts
 * (via dsh-doyourweb 0.2.6 src/vendor/browser-model.js): types removed, errors
 * propagated, and browser-created tabs disabled — this host controls ONLY the tab
 * the user explicitly referenced, so `Target.createTarget` / `Target.closeTarget`
 * (and therefore `browser.newPage()`, `page.close()`, and popups the page opens)
 * are refused instead of silently reaching the user's browser.
 *
 * It is vendored rather than called because Playwright's own BrowserModel lives in
 * the Playwright MCP server, not in playwright-core, and it opens tabs itself.
 * What is needed here is the narrow adapter: Playwright speaks CDP over a
 * WebSocket; the bridge owns no debugger port, so each CDP command is forwarded
 * to the paired extension's `chrome.debugger` session for exactly one tab. This
 * class is that translation, including the synthetic `Target.attachedToTarget`
 * announcement Playwright requires before it creates a BrowserContext.
 */

/** One debugger session per tab, keyed by the browser's numeric tab id. */
export class BrowserModel {
  /** @param {(method: string, params: unknown) => Promise<unknown>} sendToExtension */
  constructor (sendToExtension) {
    this.sendToExtension = sendToExtension
    this.sessions = new Map()
    this.knownTabs = new Map()
    this.nextSessionId = 1
    this.autoAttach = false
    this.emit = () => {}
  }

  /** Attach the outbound CDP sink once the relay WebSocket is accepted. */
  connectOverCDP (emit) { this.emit = emit }

  /** Register the referenced tab so `Target.setAutoAttach` can attach it. */
  onTabCreated (tab) {
    this.knownTabs.set(tab.id, tab)
    if (this.autoAttach) return this.attachTab(tab.id)
  }

  onTabRemoved (tabId) {
    this.knownTabs.delete(tabId)
    this.detachTab(tabId)
  }

  /** Forward a debugger event to Playwright under the session it belongs to. */
  onDebuggerEvent (source, method, params) {
    const tab = this.sessions.get(source.tabId)
    if (!tab) return
    if (method === 'Target.attachedToTarget' && params?.sessionId) tab.children.add(params.sessionId)
    if (method === 'Target.detachedFromTarget' && params?.sessionId) tab.children.delete(params.sessionId)
    this.emit({ sessionId: source.sessionId || tab.sessionId, method, params })
  }

  onDebuggerDetach (source) { this.detachTab(source.tabId) }

  async enableAutoAttach () {
    this.autoAttach = true
    for (const tabId of this.knownTabs.keys()) await this.attachTab(tabId)
  }

  async attachTab (tabId) {
    if (this.sessions.has(tabId)) return this.sessions.get(tabId)
    await this.sendToExtension('chrome.debugger.attach', [{ tabId }, '1.3'])
    const { targetInfo } = await this.sendToExtension('chrome.debugger.sendCommand', [{ tabId }, 'Target.getTargetInfo'])
    const tab = { tabId, sessionId: `pw-tab-${this.nextSessionId++}`, targetInfo, children: new Set() }
    this.sessions.set(tabId, tab)
    // Playwright creates a BrowserContext per attached target, so this synthetic
    // announcement is what makes `browser.contexts()[0].pages()[0]` exist.
    this.emit({ method: 'Target.attachedToTarget', params: {
      sessionId: tab.sessionId, targetInfo: { ...targetInfo, attached: true }, waitingForDebugger: false,
    } })
    return tab
  }

  detachTab (tabId) {
    const tab = this.sessions.get(tabId)
    if (!tab) return
    this.sessions.delete(tabId)
    this.emit({ method: 'Target.detachedFromTarget', params: {
      sessionId: tab.sessionId, targetId: tab.targetInfo?.targetId,
    } })
  }

  /**
   * Answer one CDP command.
   *
   * Commands that describe the bridge itself are answered locally; everything else
   * is forwarded to the extension for the tab this session belongs to.
   */
  async command (method, params, sessionId) {
    if (method === 'Browser.getVersion') {
      return { protocolVersion: '1.3', product: 'Chrome/Extension-Bridge', userAgent: 'DSH/Browser-Bridge' }
    }
    if (method === 'Browser.setDownloadBehavior') return {}
    if (method === 'Target.setAutoAttach' && !sessionId) { await this.enableAutoAttach(); return {} }
    if (method === 'Target.createTarget' || method === 'Target.closeTarget') {
      throw new Error('Only the explicitly referenced existing tab can be controlled; open or close tabs in the browser')
    }
    const top = [...this.sessions.values()].find(tab => tab.sessionId === sessionId)
    if (method === 'Target.getTargetInfo' && top) return { targetInfo: top.targetInfo }
    const tab = top || [...this.sessions.values()].find(tab => tab.children.has(sessionId)) ||
      (!sessionId && this.sessions.values().next().value)
    if (!tab) throw new Error('Browser tab is detached; reference the tab again to reconnect')
    return this.sendToExtension('chrome.debugger.sendCommand', [
      { tabId: tab.tabId, ...(sessionId && !top ? { sessionId } : {}) }, method, params,
    ])
  }
}
