// lib/browser/engine.js — DOM snapshot, paged reads and the bounded action batch.
//
// Adapted from DoYourWeb 0.2.6 (MIT) src/engine.js — the snapshot/act/extract/capture core — with
// the WebMCP, network-capture, annotation and upload-tool surfaces removed (they are explicitly out
// of scope for this partition) and the page-access guard made mandatory on every path.
//
// WHY A SNAPSHOT ID IS THE UNIT OF INSIGHT. A page's DOM moves under you: a click opens a dialog, a
// form submits, an SPA re-renders. Every readmints a random snapshot id, and every action call must
// present the CURRENT one for that tab. Acting on a stale id is refused before anything is
// dispatched — it is the difference between "the element I measured" and "whatever is at that
// position now". A cursor continues the SAME snapshot's text (so a long page can be read in pieces
// without minting a new id or invalidating the one being paged).
//
// WHY THE BATCH IS BOUNDED AT 12. One call is one model round trip, so batching is the main cost
// lever; but an unbounded list turns a single approval into an arbitrary program. Twelve is the
// number the skill and the tool description both state, and it is enforced here rather than
// trusted from the caller.
//
// WHY EVERY STEP RE-CHECKS THE PAGE. Navigation, a redirect or a page that moves ITSELF onto a
// DSH surface must stop the batch at the first step after the change. Before each step the engine
// calls `pageAccess.assertUrl(page.url())`; after a step it compares the document identity
// (url + performance.timeOrigin) and, when it changed, stops and reports `navigated: true` so the
// model reads the new page instead of replaying a step that may already have landed.
//
// WHY THE HOST'S CONTROL SURFACE IS REFUSED. `assertUrl` also refuses loopback pages on a port the
// HOST owns (the DSH web UI, this plugin's settings route, the bridge's pairing page). A browser tab
// that could read those would be a way around the desktop host guard — the model could approve its
// own approval cards through the browser instead of clicking them. That is one rule in one place
// (lib/browser/host-protocol.js `admitUrl`), and both the read and act paths ask it.

import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { mkdir, stat, access, realpath, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { clip, serialize } from './host-protocol.js'

export const MAX_STEPS = 12
export const MAX_STEP_FILES = 20

/** One page's text, sliced at a line boundary so a cursor never splits a line in half. */
export function pageChunk (snapshot, offset = 0, limit = 2400) {
  if (!Number.isInteger(offset) || offset < 0 || offset > snapshot.text.length) throw new Error('Invalid snapshot cursor')
  const end = Math.min(snapshot.text.length, offset + limit)
  const newline = snapshot.text.lastIndexOf('\n', end - 1)
  const boundary = end < snapshot.text.length && newline > offset ? newline + 1 : end
  return {
    snapshot: snapshot.id, url: snapshot.url, title: snapshot.title,
    content: snapshot.text.slice(offset, boundary),
    ...(boundary < snapshot.text.length ? { cursor: `${snapshot.id}:${boundary}`, omittedChars: snapshot.text.length - boundary } : {}),
  }
}

/**
 * Fit a read into a byte budget.
 *
 * A limit that cannot even hold the metadata is an ERROR rather than a silent truncation: a caller
 * that asked for 400 characters and got a title with no content has not been given a read.
 */
function boundedChunk (state, offset, limit, extra) {
  const metadata = { ...state, title: clip(state.title, Math.min(128, Math.floor(limit / 10))),
    url: clip(state.url, Math.min(512, Math.floor(limit / 5))) }
  let truncated = metadata.title !== state.title || metadata.url !== state.url
  const result = length => ({ ...extra, ...pageChunk(metadata, offset, length),
    ...(truncated ? { metadataTruncated: true } : {}) })
  const minimum = offset < state.text.length ? 1 : 0
  for (const field of ['title', 'url']) {
    if (serialize(result(minimum)).length <= limit) break
    metadata[field] = undefined
    truncated = true
  }
  if (serialize(result(minimum)).length > limit) throw new Error('Output budget is too small for the action receipt; increase limit')
  let low = minimum
  let high = Math.min(state.text.length - offset, limit)
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (serialize(result(middle)).length <= limit) low = middle
    else high = middle - 1
  }
  return result(low)
}

function checkpoint (signal) { signal?.throwIfAborted() }

/** Bound one batch receipt to its budget without ever dropping the evidence that it dispatched. */
function boundAction (result, cap = 1400) {
  const budget = Math.max(400, Math.min(8000, cap))
  for (const [object, key] of [[result.failure, 'error'], [result.expectation, 'error'], [result, 'readError'], [result, 'url']]) {
    while (serialize(result).length > budget && object?.[key]?.length > 16) {
      object[key] = clip(object[key], Math.floor(object[key].length / 2))
      if (key === 'url') result.metadataTruncated = true
    }
  }
  while (serialize(result).length > budget) {
    const entry = result.results?.filter(item => item.rows?.length)
      .sort((a, b) => serialize(b).length - serialize(a).length)[0]
    if (!entry) {
      const upload = result.results?.find(item => item.files?.length)
      if (!upload) break
      upload.files.pop()
      upload.omittedFiles = (upload.omittedFiles || 0) + 1
      continue
    }
    entry.rows.pop()
    entry.omittedRows++
    entry.truncated = true
  }
  // `completed` has no per-item cost to trade away: twelve steps is ~370 characters, which alone
  // can exceed a small budget. Collapse it to a count rather than return an over-budget receipt.
  if (Array.isArray(result.completed) && result.completed.length) {
    while (serialize(result).length > budget && result.completed.length > 1) {
      result.completed.pop()
      result.completedTruncated = true
    }
    if (serialize(result).length > budget) {
      result.completedCount = result.completed.length
      result.completed = []
      result.completedTruncated = true
    }
  }
  return result
}

function boundedExtraction (index, data, limit) {
  const result = { index, rows: data.rows, omittedRows: data.totalRows - data.rows.length,
    ...(data.truncated ? { truncated: true } : {}) }
  if (serialize(result).length <= limit) return result
  result.truncated = true
  const dropRow = () => { result.rows.pop(); result.omittedRows++ }
  while (result.rows.length > 1 && serialize(result).length > limit) dropRow()
  if (result.rows.length) {
    for (let size = 100; serialize(result).length > limit && size >= 4; size = Math.floor(size / 2)) {
      for (const key of Object.keys(result.rows[0])) result.rows[0][key] = clip(result.rows[0][key], size)
    }
    if (serialize(result).length > limit) dropRow()
  }
  return result
}

export class BrowserEngine {
  /**
   * @param {object} bridge a BrowserBridge ({page, release, on, off, cdp})
   * @param {{snapshotChars?: number, artifactDir?: string}} options
   */
  constructor (bridge, { snapshotChars = 2400, artifactDir } = {}) {
    this.bridge = bridge
    this.snapshotChars = snapshotChars
    this.artifactDir = artifactDir
    this.states = new Map()
    this.queues = new Map()
    this.receipts = new Map()
    this.actions = new Map()
    // A released relay invalidates the snapshot, but an uncertain-effect receipt must survive it:
    // it is the only evidence that a dispatched action may still land, and dropping it would let
    // the next call replay the effect.
    this.onRelease = ref => {
      this.states.delete(ref)
      if (!this.receipts.get(ref)?.mayHaveLateEffects) this.receipts.delete(ref)
    }
    this.onActivityStop = (ref, reply) => {
      const controller = this.actions.get(ref)
      const stopped = !!controller && !controller.signal.aborted
      if (stopped) controller.abort(new Error('Stopped from the browser extension'))
      reply(stopped)
    }
    try { this.bridge?.on?.('release', this.onRelease) } catch { /* stub bridge */ }
    try { this.bridge?.on?.('activityStop', this.onActivityStop) } catch { /* stub bridge */ }
  }

  close () {
    try { this.bridge?.off?.('release', this.onRelease) } catch { /* stub bridge */ }
    try { this.bridge?.off?.('activityStop', this.onActivityStop) } catch { /* stub bridge */ }
    this.states.clear()
    this.receipts.clear()
    this.actions.clear()
  }

  /**
   * Attach to one tab, run `operation(page, signal)`, always release the debugger attachment.
   *
   * `pageAccess` is REQUIRED for every read and act: this is the point where the conversation's
   * grant is turned into an enforced invariant instead of a caller's remembered promise.
   */
  async withPage (ref, operation, signal, active = false, pageAccess) {
    checkpoint(signal)
    const controller = active && this.bridge.cdp ? new AbortController() : undefined
    const actionSignal = controller
      ? (signal && AbortSignal.any ? AbortSignal.any([signal, controller.signal]) : controller.signal)
      : signal
    if (controller) this.actions.set(ref, controller)
    try {
      const page = await this.bridge.page(ref)
      checkpoint(actionSignal)
      pageAccess?.assertUrl(page.url())
      const result = await operation(page, actionSignal)
      if (!active) pageAccess?.assertUrl(page.url())
      return result
    } finally {
      if (controller) this.actions.delete(ref)
      this.bridge.release?.(ref)
    }
  }

  /** One operation at a time per tab; a second call waits rather than interleaving with the first. */
  async serial (ref, operation) {
    const previous = this.queues.get(ref) || Promise.resolve()
    const current = previous.catch(() => {}).then(operation)
    this.queues.set(ref, current)
    try { return await current } finally { if (this.queues.get(ref) === current) this.queues.delete(ref) }
  }

  async document (page) {
    return page.evaluate(() => ({ url: location.href, epoch: performance.timeOrigin }))
  }

  /** The accessibility/AI snapshot of one read root, with the staleness checks a snapshot needs. */
  async snapshot (ref, page, options = {}, signal) {
    checkpoint(signal)
    const before = await this.document(page)
    options.pageAccess?.assertUrl(before.url)
    let root = page.locator('xpath=/html/body')
    if (options.scope === 'main') {
      const main = page.locator("main, [role='main']")
      if (await main.count() === 1 && await main.isVisible()) root = main
    }
    if (options.selector) root = page.locator(options.selector)
    if (options.query) root = root.getByText(options.query, { exact: false })
    let text
    try {
      // `ariaSnapshot` keeps role/name/level in the text, which is what element refs are made of.
      text = await root.ariaSnapshot({ mode: 'ai', depth: options.depth || 8, timeout: 8000, signal })
    } catch (error) {
      if (!String(error?.message || '').includes('strict mode violation')) throw error
      throw new Error('Read scope matches multiple elements. Choose one unique root (for example their common parent), or read each scope separately.', { cause: error })
    }
    const after = await this.document(page)
    checkpoint(signal)
    options.pageAccess?.assertUrl(after.url)
    if (before.epoch !== after.epoch || before.url !== after.url) throw new Error('Page navigated while reading; read it again')
    const state = { id: randomUUID().slice(0, 8), text, ...after, title: await page.title(), ref }
    this.states.set(ref, state)
    return state
  }

  async read (ref, options = {}, signal) {
    return this.serial(ref, () => this.withPage(ref, async page => {
      checkpoint(signal)
      const limit = Math.max(400, Math.min(8000, options.limit || this.snapshotChars))
      if (options.cursor) {
        const [id, offset] = String(options.cursor).split(':')
        const state = this.states.get(ref)
        const document = await this.document(page)
        options.pageAccess?.assertUrl(document.url)
        if (!state || state.id !== id || document.epoch !== state.epoch || document.url !== state.url) {
          throw new Error('Snapshot cursor is stale; read the page again without cursor')
        }
        checkpoint(signal)
        const chunk = boundedChunk(state, Number(offset), limit, { tab: ref,
          ...(this.receipts.has(ref) ? { lastAction: this.receipts.get(ref) } : {}) })
        state.refsAvailable = true
        return chunk
      }
      const state = await this.snapshot(ref, page, options, signal)
      checkpoint(signal)
      return boundedChunk(state, 0, limit, { tab: ref,
        ...(this.receipts.has(ref) ? { lastAction: this.receipts.get(ref) } : {}) })
    }, signal, false, options.pageAccess))
  }

  locator (page, step) {
    if (step.ref) {
      if (!/^(?:f\d+)?e\d+$/.test(step.ref)) throw new Error('Use an element ref from the latest browser read snapshot')
      return page.locator(`aria-ref=${step.ref}`)
    }
    if (step.selector) return step.frame ? page.frameLocator(step.frame).locator(step.selector) : page.locator(step.selector)
    throw new Error('Action requires ref or selector')
  }

  /**
   * Validate every upload/drop path BEFORE the first step is dispatched.
   *
   * A batch that refuses at step 7 because file 3 does not exist has already performed six actions.
   * Uploads are also the one step that DISCLOSES a local file to a website, so the caller's
   * authorization for each exact path is checked by the tool layer (host.js) before this runs; here
   * only the filesystem reality is established.
   */
  async prepareUploads (steps) {
    const uploads = new Map()
    for (const [index, step] of steps.entries()) {
      if (step.op !== 'upload' && !(step.op === 'drop' && step.files)) continue
      if (!Array.isArray(step.files) || !step.files.length || step.files.length > MAX_STEP_FILES) {
        throw new Error(`Upload requires 1-${MAX_STEP_FILES} explicitly authorized absolute file paths`)
      }
      const files = []
      for (const file of step.files) {
        if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Upload paths must be absolute local files')
        const resolved = await realpath(file)
        if (!(await stat(resolved)).isFile()) throw new Error('Upload requires a regular file, not a directory')
        await access(resolved, constants.R_OK)
        files.push(resolved)
      }
      uploads.set(index, files)
    }
    return uploads
  }

  async act (ref, options, signal) {
    return this.serial(ref, () => this.withPage(ref, async (page, actionSignal) => {
      signal = actionSignal
      checkpoint(signal)
      const state = this.states.get(ref)
      const actionId = randomUUID().slice(0, 8)
      const steps = Array.isArray(options.steps) ? options.steps : []
      if (!steps.length || steps.length > MAX_STEPS) throw new Error(`An action batch needs 1-${MAX_STEPS} steps`)
      const pageAccess = options.pageAccess
      let uploads
      // THE DOCUMENT IDENTITY LIVES OUTSIDE THE PREFLIGHT try BLOCK ON PURPOSE (measured crash,
      // 2026-11-28): it used to be declared with `let` INSIDE that block, so the step loop below
      // read the enclosing scope's `document` — Node's global, which is undefined — and every batch
      // died with `document is not defined` AFTER its first step had already been dispatched. The
      // browser showed the fill, the receipt said `failure {index:0, dispatch:"sent"}`, and step 2
      // never ran. A thrown ReferenceError there also skipped the honest failure record, which is
      // exactly the "effect landed but the report denies it" shape that invites a duplicate replay.
      // One buffer, assigned in preflight and updated when a soft (query/hash) navigation is seen.
      let doc = await this.document(page)
      try {
        if (!state || options.snapshot !== state.id) {
          throw new Error('Snapshot is stale. Use the latest read snapshot for this tab. Call the read tool before acting; no actions were performed.')
        }
        if (state.refsAvailable === false && steps.some(step => step.ref || step.toRef)) {
          throw new Error('That receipt withheld element refs. Read its cursor before using refs, or continue with selectors; old refs must not be reused.')
        }
        pageAccess?.assertUrl(doc.url)
        if (doc.epoch !== state.epoch || doc.url !== state.url) {
          throw new Error('Snapshot is stale. Use the latest read snapshot for this tab. No actions were performed.')
        }
        for (const step of steps) {
          if (step.op === 'navigate') {
            if (!step.value?.trim()) throw new Error('navigate requires a URL in step.value, for example {"op":"navigate","value":"https://example.com"}. No actions were performed.')
            pageAccess?.declareNavigation(step.value)
          }
        }
        uploads = await this.prepareUploads(steps)
      } catch (error) {
        // A rejected retry must never destroy the evidence of a batch that may have dispatched
        // something. Only a preflight failure that dispatched nothing may replace a `dispatch:none`
        // receipt; otherwise the model would be told "nothing happened" and replay a landed action.
        const existing = this.receipts.get(ref)
        const dispatched = !!existing && (existing.mayHaveLateEffects === true || existing.cancelled === true ||
          (Array.isArray(existing.completed) && existing.completed.length > 0) ||
          (existing.failure !== undefined && existing.failure.dispatch !== 'none'))
        if (!dispatched) this.receipts.set(ref, { actionId, snapshot: options.snapshot, completed: [], dispatch: 'none', rejected: true })
        throw error
      }
      const completed = []
      const results = []
      const extractCount = steps.filter(step => step.op === 'extract').length
      const extractLimit = Math.max(64, Math.floor(600 / Math.max(1, extractCount)))
      let failure
      let navigated = false
      let cancelled = false
      let uncertainStep
      // Invalidate BEFORE dispatch: a cancellation must not leave an old snapshot reusable.
      this.states.delete(ref)
      this.receipts.delete(ref)
      for (let index = 0; index < steps.length; index++) {
        const step = steps[index]
        let invoked = false
        let sent = false
        let phase
        const invoke = operation => { invoked = true; return operation() }
        const commandSent = (tab, command) => {
          if (invoked && tab === ref && /^(?:Input\.(?:dispatchMouseEvent|dispatchKeyEvent|insertText|dispatchTouchEvent|dispatchDragEvent)|DOM\.setFileInputFiles|Page\.(?:navigate|navigateToHistoryEntry))$/.test(command)) sent = true
        }
        this.bridge.on?.('commandSent', commandSent)
        try {
          checkpoint(signal)
          pageAccess?.assertUrl(page.url())
          if (step.op === 'navigate') {
            await invoke(() => page.goto(step.value, { waitUntil: 'domcontentloaded', signal }))
          } else if (step.op === 'back') await invoke(() => page.goBack({ waitUntil: 'domcontentloaded', signal }))
          else if (step.op === 'forward') await invoke(() => page.goForward({ waitUntil: 'domcontentloaded', signal }))
          else if (step.op === 'scroll') {
            await invoke(() => page.mouse.wheel(0, step.amount || 600))
          } else {
            const target = this.locator(page, step)
            if (step.op === 'click') await invoke(() => target.click({ signal }))
            else if (step.op === 'drag') {
              const destination = this.locator(page, { ref: step.toRef, selector: step.toSelector, frame: step.frame })
              await invoke(() => target.dragTo(destination, { timeout: 8000, signal }))
            } else if (step.op === 'drop') {
              await invoke(() => target.drop({
                ...(uploads.has(index) ? { files: uploads.get(index) } : {}),
                ...(step.data ? { data: step.data } : {}),
              }, { timeout: 8000, signal }))
              if (uploads.has(index)) results.push({ index, files: uploads.get(index).map(file => clip(path.basename(file), 40)) })
            } else if (step.op === 'upload') {
              const files = uploads.get(index)
              const input = await target.evaluate(element => element.localName === 'input' && element.type === 'file', undefined, { timeout: 8000, signal })
              phase = input ? 'selecting_files' : 'opening_chooser'
              if (input) await invoke(() => target.setInputFiles(files, { timeout: 8000, signal }))
              else {
                // Cancel the chooser waiter when its triggering click fails as well.
                const chooserController = new AbortController()
                const chooserSignal = signal && AbortSignal.any ? AbortSignal.any([signal, chooserController.signal]) : chooserController.signal
                const pending = page.waitForEvent('filechooser', { timeout: 8000, signal: chooserSignal })
                pending.catch(() => {})
                try {
                  await invoke(() => target.click({ timeout: 8000, signal }))
                  phase = 'button_clicked'
                  const chooser = await pending
                  phase = 'chooser_received'
                  checkpoint(signal)
                  await chooser.setFiles(files, { timeout: 8000, signal })
                } finally { chooserController.abort() }
              }
              phase = 'files_selected'
              results.push({ index, files: files.map(file => clip(path.basename(file), 40)) })
            } else if (step.op === 'fill') await invoke(() => target.fill(step.value, { signal }))
            else if (step.op === 'press') await invoke(() => target.press(step.value, { signal }))
            else if (step.op === 'select') await invoke(() => target.selectOption(step.value, { signal }))
            else if (step.op === 'check') await invoke(() => target.setChecked(step.checked ?? true, { signal }))
            else if (step.op === 'hover') await invoke(() => target.hover({ signal }))
            else if (step.op === 'wait') await target.waitFor({ state: step.state || 'visible', timeout: step.timeout || 8000, signal })
            else if (step.op === 'extract') {
              const fields = step.fields || ['text']
              if (!fields.length || fields.some(field => !['text', 'value', 'href'].includes(field))) {
                throw new Error('Extract fields must be text, value or href')
              }
              const data = await target.evaluateAll((nodes, options) => {
                let truncated = false
                const rows = nodes.slice(0, options.maxRows).map(node => {
                  const row = {}
                  for (const field of options.fields) {
                    const value = field === 'text' ? (node.innerText ?? node.textContent ?? '').replace(/\s+/g, ' ').trim()
                      : field === 'href' ? (node.href ?? '')
                        : node.type === 'password' ? '' : (node.value ?? '')
                    const text = String(value)
                    if (text.length > 200) truncated = true
                    row[field] = text.slice(0, 200)
                  }
                  return row
                })
                return { rows, totalRows: nodes.length, truncated }
              }, { fields, maxRows: Math.max(1, Math.min(20, step.maxRows || 10)) })
              results.push(boundedExtraction(index, data, extractLimit))
            } else throw new Error(`Unknown action: ${step.op}`)
          }
          completed.push({ index, op: step.op })
          checkpoint(signal)
          const after = await this.document(page)
          pageAccess?.assertUrl(after.url)
          pageAccess?.commitNavigation?.(after.url)
          if (after.epoch !== doc.epoch || after.url !== doc.url) {
            const previous = new URL(doc.url)
            const current = new URL(after.url)
            const soft = after.epoch === doc.epoch && current.origin === previous.origin && current.pathname === previous.pathname
            // A query/hash update does not prove DOM refs are still valid. Only selector-based or
            // target-free observations may follow; a selector alone cannot prove a changed form safe.
            if (soft && steps.slice(index + 1).every(next => !next.ref && ['wait', 'extract', 'scroll', 'navigate', 'back', 'forward'].includes(next.op))) {
              doc = after
            } else { navigated = true; break }
          }
        } catch (error) {
          cancelled = signal?.aborted === true
          if (invoked && completed.at(-1)?.index !== index) uncertainStep = index
          failure = { index, op: step.op, error: clip(error.message || error, 200),
            dispatch: sent ? 'sent' : invoked ? 'unknown' : 'none', ...(phase ? { phase } : {}) }
          break
        } finally { this.bridge.off?.('commandSent', commandSent) }
      }
      const budget = Math.max(400, Math.min(8000, this.snapshotChars))
      const result = boundAction({ tab: ref, actionId, fromSnapshot: state.id, completed,
        remaining: steps.length - completed.length,
        ...(results.length ? { results } : {}),
        ...(failure ? { failure, retry: 'Read current state first. Do not replay completed or uncertain actions.' } : {}),
        ...(navigated ? { navigated: true, stopped: 'Navigation occurred; read the new page before remaining actions.' } : {}),
        ...(cancelled ? { cancelled: true } : {}),
        ...(uncertainStep !== undefined ? { uncertainStep, mayHaveLateEffects: true } : {}) }, budget)
      const receipt = { actionId, snapshot: state.id, completed: completed.map(step => step.index),
        ...(failure ? { failure: { index: failure.index, dispatch: failure.dispatch, ...(failure.phase ? { phase: failure.phase } : {}) } } : {}),
        ...(cancelled ? { cancelled: true } : {}),
        ...(navigated ? { navigated: true } : {}),
        ...(uncertainStep !== undefined ? { uncertainStep, mayHaveLateEffects: true } : {}) }
      this.receipts.set(ref, receipt)
      if (cancelled) return result
      // The optional expectation is a SEPARATE observation, never a claim that the actions worked:
      // it reports `matched`/`unmet` on its own and leaves the executed-steps evidence untouched.
      if (options.expect && !failure && completed.length === steps.length) {
        const expected = options.expect
        const wait = { timeout: expected.timeout || 8000, signal }
        try {
          checkpoint(signal)
          pageAccess?.assertUrl(page.url())
          if (expected.kind === 'url') await page.waitForURL(url => url.href === expected.value, { ...wait, waitUntil: 'commit' })
          else {
            const target = this.locator(page, expected)
            if (expected.kind === 'visible') await target.waitFor({ state: 'visible', ...wait })
            else await target.waitForFunction((element, spec) => spec.kind === 'text'
              ? (element.innerText ?? element.textContent ?? '').includes(spec.value)
              : element.type !== 'password' && element.value === spec.value,
            { kind: expected.kind, value: expected.value }, wait)
          }
          checkpoint(signal)
          pageAccess?.assertUrl(page.url())
          pageAccess?.commitNavigation?.(page.url())
          result.expectation = { kind: expected.kind, status: 'matched' }
        } catch (error) {
          result.expectation = { kind: expected.kind,
            status: signal?.aborted ? 'cancelled' : error.name === 'TimeoutError' ? 'unmet' : 'error',
            error: clip(error.message || error, 200) }
          if (signal?.aborted) { result.cancelled = true; receipt.cancelled = true }
        }
        receipt.expectation = { kind: result.expectation.kind, status: result.expectation.status }
      }
      if (result.cancelled) return boundAction(result, budget)
      if (options.observe === 'summary') return boundAction(result, budget)
      try {
        pageAccess?.assertUrl(page.url())
        const next = await this.snapshot(ref, page, options.observation || {}, signal)
        pageAccess?.assertUrl(next.url)
        if (options.observe === 'handle') {
          next.refsAvailable = false
          return boundAction({ ...result, snapshot: next.id, cursor: `${next.id}:0`,
            url: clip(next.url, 512), title: clip(next.title, 128), refs: 'read_required' }, budget)
        }
        return boundedChunk(next, 0, budget, result)
      } catch (error) {
        if (signal?.aborted) {
          this.states.delete(ref)
          receipt.cancelled = true
          return { ...result, cancelled: true }
        }
        receipt.readError = true
        return boundAction({ ...result, ...(pageAccess ? {} : { url: clip(page.url(), 256) }),
          readError: clip(error.message, 200) }, budget)
      }
    }, signal, true, options.pageAccess))
  }

  /** A one-step upload through the same batch machinery, so nothing gains a private path. */
  upload (ref, options, signal) {
    return this.act(ref, {
      snapshot: options.snapshot, observe: options.observe, observation: options.observation,
      expect: options.expect, pageAccess: options.pageAccess,
      steps: [{ op: 'upload', ref: options.ref, selector: options.selector, frame: options.frame, files: options.files }],
    }, signal)
  }

  /**
   * Full-page or viewport screenshot of the authorized tab, saved to a local PNG.
   *
   * WHY A FULL PAGE IS NOT `page.screenshot({fullPage:true})` HERE (measured 2026-11-28, branded
   * Chrome 158, 175% DPI, real relayed tab): Playwright derived 1789×8603 for a document whose native
   * capture is 1815×8603 — the right edge was cut by 26 CSS pixels, and both 6px magenta witness
   * strips in the synthetic page disappeared. Playwright builds the full-page box from ITS viewport
   * and scrollbar model; across this CDP relay that model lacks the real scrollbar width.
   *
   * So the geometry comes from the page itself, through the SAME debugger session the read/act engine
   * already drives on this tab (`bridge.resolve` → `bridge.request` → the extension's
   * `chrome.debugger`). Two FIXED commands, no session attach, no extra target, no DPR arithmetic:
   *
   *   Page.getLayoutMetrics   → cssContentSize, e.g. {x:0, y:0, width:1037, height:4916}
   *                             (matches innerWidth=1037 / scrollHeight=4916 on the real tab)
   *   Page.captureScreenshot  → clip exactly that CSS box at scale:1
   *                             (measured 1815×8603, identical to native capture)
   *
   * `clip` is in CSS pixels and the browser rasterizes at the real DPR itself, so the size is used
   * AS REPORTED; multiplying by 1.75 would clip almost twice the document.
   *
   * FALLBACK: unless BOTH commands answer with a usable size, the ordinary Playwright full-page
   * screenshot is used — still a FULL page, never a viewport crop. A mock bridge or a page that
   * cannot answer therefore behaves exactly as before.
   */
  async capture (ref, options = {}, signal) {
    return this.serial(ref, () => this.withPage(ref, async page => {
      checkpoint(signal)
      const directory = this.artifactDir || path.join(process.cwd(), 'browser-captures')
      await mkdir(directory, { recursive: true })
      const output = path.join(directory, `browser-capture-${randomUUID()}.png`)
      // The page may move while a screenshot is being taken; the URL is checked before AND after, so
      // a capture can never be handed back as evidence for a page the user never cited.
      options.pageAccess?.assertUrl(page.url())
      let image = null
      if (options.fullPage === true) image = await this.captureFullPage(ref, page, signal)
      if (!image) {
        image = await page.screenshot({ fullPage: options.fullPage === true,
          animations: 'disabled', signal })
      }
      // CANCELLATION AND URL ARE RE-VERIFIED BEFORE THE BYTES ARE KEPT: a capture cancelled while the
      // browser was rasterizing must not leave a file that looks like a completed one, and a page
      // that navigated mid-capture must not be saved under the cited URL's evidence.
      options.pageAccess?.assertUrl(page.url())
      checkpoint(signal)
      if (image) await writeFile(output, image)
      return { tab: ref, url: clip(page.url(), 512), path: output, mediaType: 'image/png' }
    }, signal, false, options.pageAccess))
  }

  /**
   * The whole document through the tab's existing debugger session, or null when that is impossible.
   *
   * THE SCROLLBAR IS WHY `innerWidth` IS PART OF THE CLIP (measured in production, 2026-11-28). A
   * full-page capture makes Chrome TEMPORARILY HIDE the page scrollbar to rasterize the whole
   * document. Hiding it widens the layout by the scrollbar's 15 CSS pixels, but
   * `Page.getLayoutMetrics` is asked BEFORE that switch and reports the NARROW layout:
   *
   *     cssContentSize.width      1022
   *     cssLayoutViewport.width   1022
   *     cssVisualViewport.width   1022.28
   *     window.innerWidth         1037   ← includes the space the scrollbar occupies
   *
   * Clipping to 1022 therefore cut the right edge — the 26 device pixels / missing magenta strips.
   * The page's own `window.innerWidth` is the ONLY number that already accounts for the scrollbar, so
   * the clip width is `max(cssContentSize.width, innerWidth)`. Same for height, where `innerHeight` is
   * the floor for a short document.
   *
   * NO new CDP session, no hard-coded scrollbar width and no DPR arithmetic: when the page cannot
   * answer `innerWidth`, the metrics alone are used (the previous behaviour).
   *
   * The two method names are LITERALS in this file — never a tool argument — so this is not a
   * protocol escape hatch, and `bridge.resolve` is the authorization boundary that refuses a closed
   * tab, an unsupported URL or a protected host port before anything is sent.
   */
  async captureFullPage (ref, page, signal) {
    if (typeof this.bridge?.request !== 'function' || typeof this.bridge?.resolve !== 'function') return null
    let target
    try { target = this.bridge.resolve(ref) } catch { return null }
    checkpoint(signal)
    const send = (method, params) => this.bridge.request(target.profile,
      'chrome.debugger.sendCommand', [{ tabId: target.tabId }, method, params])
    // THE PAGE'S OWN VIEWPORT, read concurrently with the metrics: `innerWidth` includes the 15 CSS
    // pixels the hidden scrollbar occupies, which no layout metric reports. A failure here is not
    // fatal — the metrics alone still produce a usable clip.
    const innerViewport = Promise.resolve()
      .then(() => page?.evaluate?.(() => ({ width: window.innerWidth, height: window.innerHeight })))
      .catch(() => null)
    try {
      const [metrics, inner] = await Promise.all([send('Page.getLayoutMetrics', {}), innerViewport])
      checkpoint(signal)
      // CSS content size ONLY. `contentSize` is the pre-DPR box; a visual viewport would describe the
      // visible area, which is the wrong thing to clip a whole document to.
      const size = metrics?.cssContentSize ?? metrics?.contentSize
      const metricsWidth = Number(size?.width)
      const metricsHeight = Number(size?.height)
      if (!Number.isFinite(metricsWidth) || !Number.isFinite(metricsHeight) ||
          metricsWidth <= 0 || metricsHeight <= 0) return null
      const finite = value => {
        const number = Number(value)
        return Number.isFinite(number) && number > 0 ? number : 0
      }
      // The floor that fixes the right edge; `max` so a page with NO scrollbar (innerWidth == layout
      // width) is unaffected, and so a taller-than-viewport document keeps its content height.
      const width = Math.max(metricsWidth, finite(inner?.width))
      const height = Math.max(metricsHeight, finite(inner?.height))
      const shot = await send('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: true,
        // `ceil` is a rounding safety for a fractional CSS size, NOT a DPR conversion.
        clip: { x: 0, y: 0, width: Math.ceil(width), height: Math.ceil(height), scale: 1 },
      })
      checkpoint(signal)
      return typeof shot?.data === 'string' && shot.data ? Buffer.from(shot.data, 'base64') : null
    } catch (error) {
      if (signal?.aborted) throw error
      return null
    }
  }
}
