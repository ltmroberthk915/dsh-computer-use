// tools.js — defineTool registrations for dsh-computer-use.
//
// 20 TOOLS. The previous 28 were merged, not deleted; every capability still exists and the
// behavioural detail lives in the skill (loaded only for computer-use work, while these
// definitions are paid for on EVERY request).
//
// Cost model (measured, 2026-09-13): the model payload is ~14.3k chars for the old surface, and
// the JSON-Schema scaffolding — one {type, description} object per parameter — dominated the
// prose. Nine parameters cost more than a 400-character description. Ranking of the levers:
//   1. fewer parameters  2. shorter parameter names  3. shorter descriptions  4. fewer tools
// Hence: whole tools fold into one action/flag parameter (clip read|write, wait idle|stable|
// change, window activate|minimize|…|move, ctrl stop|exit|selftest|calibrate|indicator), and
// multi-number arguments collapse into ONE "M3" | "x,y" | "x,y,w,h" string. Result ~7.1k chars.
//
// The DSL requires every `type: 'object'` node to declare additionalProperties outright
// (true/false, no default) or defineTool throws at load time.

import { describeLabels, renderLabels, summarySpec, columnSpec } from './visible-table.js'
import { runBatch, actionRefusal } from './batch.js'
import { prepareBatchReceipt } from './batch-receipt.js'
import { saveOwnedShot } from './artifacts.js'
import { attachScreenshot, renderScreenshot, selectBatchScreenshot, screenshotMetadata, screenshotPathOnly } from './image-output.js'
import { ObservationStore } from './observations.js'
import { feedbackPolicy, feedbackActions, feedbackVerification, selectFeedbackDetail } from './feedback.js'
import { collectCompactState, limitCompactFeedback, feedbackViewport } from './compact-feedback.js'
import { handoffResult } from './continuation.js'
import { validateLaunchArgs, validateLaunchTarget } from './launch.js'
import { join } from 'node:path'

const P = (type, description, extra = {}) => ({ type, description, ...extra })
const screenshotIdParam = P('string', 'from computer_shot {hwnd}; points are pixels of that returned image')
const windowParam = P('number', 'expected window handle')
const coordinatePair = (text, x, y) => {
  if (x === undefined && y === undefined) return text
  if (text !== undefined || !Number.isSafeInteger(x) || !Number.isSafeInteger(y))
    throw new Error('Supply either a point string or both integer coordinates')
  return x + ',' + y
}
const checkedWindow = hwnd => {
  if (hwnd !== undefined && (!Number.isSafeInteger(hwnd) || hwnd <= 0 || hwnd > 0x7fffffff))
    throw new Error('hwnd must be a positive Windows window handle')
  return hwnd
}
// Match the native unanchored limits. Only an explicitly scoped strict read
// may be narrowed. Never manufacture an anchor or retry a rejected traversal.
function strictReadRange (args) {
  if (!checkedWindow(args.hwnd)) return
  if (args.anchor !== undefined) {
    if (typeof args.anchor !== 'string' || !args.anchor.trim()) throw Error('UIA_ANCHOR_INVALID: expected an observed point.')
    return
  }
  const { depth = 6, maxNodes = 120 } = args
  if (!Number.isSafeInteger(depth) || depth < 1 || !Number.isSafeInteger(maxNodes) || maxNodes < 10)
    throw Error('BACKGROUND_SCOPE: use {hwnd} or integer depth >= 1 and maxNodes >= 10.')
  if (depth > 6 || maxNodes > 300)
    return { requested: { depth, maxNodes }, effective: { depth: Math.min(depth, 6), maxNodes: Math.min(maxNodes, 300) } }
}
const exactUiaKeys = new Set(['windowTitle', 'process', 'role', 'name', 'id', 'targets', 'actions', 'limit', 'depth', 'maxNodes', 'budgetMs'])
const processBase = name => typeof name === 'string' ? name.replace(/\.exe$/i, '').toLowerCase() : ''
function exactUiaSelector (args) {
  const { windowTitle, process } = args
  // WinDict uses a 512-character GetWindowText buffer. A full buffer can be a prefix.
  if (typeof windowTitle !== 'string' || !windowTitle.trim() || windowTitle.length >= 511 || windowTitle.includes('\0') ||
      !processBase(process).trim() || process !== process.trim() || process.length > 255 || /[\\/:*?"<>|\0]/.test(process) ||
      Object.keys(args).some(k => args[k] !== undefined && !exactUiaKeys.has(k))) {
    throw Error('UIA_EXACT_SCOPE: supply an exact windowTitle and process basename together, without another window, point or snapshot selector')
  }
  return listing => {
    const matches = listing?.windows?.filter(w => w?.title === windowTitle)
    if (!matches || listing.truncated || matches.length !== 1) throw Error('UIA_WINDOW_NOT_UNIQUE: require one visible window with the exact title')
    const w = matches[0]
    if (processBase(w.process) !== processBase(process) || w.minimized !== false || !checkedWindow(w.hwnd) ||
        !Number.isSafeInteger(w.pid) || w.pid <= 0 || w.pid > 0x7fffffff ||
        typeof w.class !== 'string' || !w.class || w.class.length >= 255) {
      throw Error('UIA_WINDOW_UNAVAILABLE: window identity was not confirmed or the window is minimized')
    }
    return { hwnd: w.hwnd, pid: w.pid, className: w.class, process: w.process }
  }
}
const cooperativeTools = new Set(['computer_click', 'computer_move', 'computer_drag', 'computer_scroll',
  'computer_select', 'computer_key', 'computer_type', 'computer_window', 'computer_uia_act', 'computer_batch', 'computer_clip',
  'computer_focus'])
const usesInput = (name, args = {}) => name === 'computer_clip' ? args.text !== undefined :
  name === 'computer_batch' ? (args.actions || []).some(step => usesInput(step.tool, step.args)) :
  cooperativeTools.has(name)

export const isCycleStateOnly = (name, args = {}) => name === 'computer_ctrl'
  ? ['hold', 'free', 'release', 'clear_cache', 'backend'].includes(args?.action)
  : name === 'computer_batch' && Array.isArray(args?.actions) && args.actions.length > 0 &&
    args.actions.every(step => isCycleStateOnly(step?.tool, step?.args))

/** "M3" | "x,y" | "x y" -> {mark:'M3'} | {x,y}. One parameter instead of four. */
const pt = (v) => {
  if (v === undefined || v === null) return null
  const s = String(v).trim()
  const m = /^M(\d+)$/i.exec(s)
  if (m) return { mark: 'M' + m[1] }
  const c = s.split(/[,\s]+/).map(Number)
  if (c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1])) return { x: c[0], y: c[1] }
  return null
}

/** "x,y,w,h" -> {x,y,width,height} */
const rect = (v) => {
  if (v === undefined || v === null) return null
  const c = String(v).split(/[,\s]+/).map(Number)
  if (c.length >= 4 && c.every(Number.isFinite)) return { x: c[0], y: c[1], width: c[2], height: c[3] }
  return null
}

// Keep the recognizer's own text within each fragment (including RTL and CJK).
// Render separately located fragments together when they share a visual baseline.
function renderOcr(value) {
  if (!value?.lines) return 'no text'
  const head = `ocr ${value.language}${value.hwnd ? ' hwnd=' + value.hwnd : ''} region=${value.region || ''}${value.requestedRegion ? ' clippedFrom=' + value.requestedRegion : ''} scale=${value.scale || 1} @center(x,y)`
  const parts = [], unplaced = []
  for (const line of value.lines) {
    const words = line.words || []
    if (!words.length) { unplaced.push(line.text); continue }
    let group = []
    function flush() {
      const left = Math.min(...group.map(w => w.x)), right = Math.max(...group.map(w => w.x + w.w))
      const top = Math.min(...group.map(w => w.y)), bottom = Math.max(...group.map(w => w.y + w.h))
      parts.push({ x: Math.floor((left+right)/2), y: Math.floor((top+bottom)/2), h: bottom-top,
        text: group.length === words.length ? line.text : group.map(w => w.text).join(' ') })
      group = []
    }
    for (const w of words) {
      const prev = group.at(-1)
      if (prev && Math.max(w.x-prev.x-prev.w, prev.x-w.x-w.w) > 2*Math.max(w.h,prev.h)) flush()
      group.push(w)
    }
    flush()
  }
  const rows = []
  for (const p of parts.sort((a,b) => a.y-b.y || a.x-b.x)) {
    let row = rows.at(-1)
    if (!row || p.y-row.y > Math.max(2, Math.min(row.h,p.h)*0.45)) {
      row = { y:p.y, h:p.h, parts:[] }
      rows.push(row)
    }
    row.parts.push(p)
  }
  const body = rows.map(row => row.parts.sort((a,b) => a.x-b.x).map(p => `@${p.x},${p.y} ${p.text}`).join('  |  '))
  return [head, ...body, ...unplaced].join('\n')
}

const enhancedActions = ['backend', 'acknowledge', 'release', 'stop', 'exit']
export function isSafetyRequest (name, args) {
  return name === 'computer_ask' || (name === 'computer_ctrl' && enhancedActions.includes(args?.action))
}

// Direct callers of this internal builder exercise the standalone tool library.
// The DSH entry point always passes its normalized desktopMode explicitly.
export function registerTools ({ ctx, cu, config, dataDir, log, snapshotPath, defineTool, hooks, ensureCycle, register,
  desktopMode = config?.desktopMode ?? 'standalone' }) {
  const enhanced = desktopMode !== 'standalone'
  const quiet = !enhanced && config.strictBackground === true
  const quietSurface = new Set(['computer_ask', 'computer_ctrl', 'computer_shot', 'computer_ocr',
    'computer_uia', 'computer_uia_act', 'computer_state'])
  // Leave room for finishStatus. Never cut through a receipt or its warning.
  const strictReceiptLimit = 30_000
  const oversizedReceipt = {
    outcome: 'unconfirmed', incomplete: true,
    note: 'Readback exceeds display limit. Stop input. Check the effect read-only. Do not replay.'
  }
  const uncertain = new WeakMap()
  const uncertainTurns = new WeakSet()
  const finalInvocations = new WeakMap()
  // Keep observation references only. Cross-window edits use a one-step
  // history of at most two explicit windows, never a cache of field values.
  const strictView = new WeakMap()
  const strictReads = new WeakMap()
  const observations = new ObservationStore({ archiveDir: typeof dataDir?.root === 'string' ? join(dataDir.root, 'observation-cache') : undefined })
  let observationEpoch
  const syncObservationEpoch = () => {
    const epoch = JSON.stringify([cu.workerGeneration ?? null, cu.cooperation?.revision ?? null, cu.cooperation?.inputEpoch ?? null, cu.stateSeq ?? 0, cu.officialRevision ?? 0])
    if (observationEpoch !== undefined && observationEpoch !== epoch) observations.invalidate('worker-or-human-state-changed')
    observationEpoch = epoch
  }
  const archiveFeedback = (exec, raw) => {
    syncObservationEpoch()
    const saved = observations.publish(exec, 'state', ['post-action', raw.point?.x, raw.point?.y], raw, undefined, { archive: true })
    return { snapshot: saved.observation, archive: saved.archive }
  }
  const saveShot = (buf, ext = 'jpg') => {
    const p = snapshotPath(dataDir).replace(/\.jpg$/, `.${ext}`)
    return saveOwnedShot(dataDir, p, buf)
  }

  // Per-call image delivery. `auto` is the existing behaviour and stays the default; `path`
  // withholds the image block without withholding the file. An unknown value refuses here
  // rather than silently behaving like auto — a typo must not quietly reintroduce the cost the
  // caller asked to avoid.
  const deliveryMode = (value) => {
    if (value === undefined || value === 'auto') return 'auto'
    if (value === 'path') return 'path'
    throw Object.assign(new Error('delivery must be "auto" or "path"'), { code: 'BAD_DELIVERY', outcome: 'not-dispatched' })
  }

  // Shared by direct calls, explicit batch steps, and the batch checkpoint.
  const captureFile = async (args, exec) => {
    const hwnd = checkedWindow(args.hwnd)
    if (hwnd && (args.region !== undefined || args.preset !== undefined)) throw new Error('Choose hwnd or region/preset for this capture')
    const r = rect(args.region)
    const shot = await cu.screenshot({
      hwnd, clickWitness: !!hwnd,
      x: r && r.x, y: r && r.y, width: r && r.width, height: r && r.height,
      preset: args.preset, format: args.png ? 'png' : 'jpeg', cursor: true, wait: args.wait,
      maxWidth: r && r.width <= 900 ? r.width : 1280,
    })
    syncObservationEpoch()
    const path = saveShot(shot.image, shot.mime === 'image/png' ? 'png' : 'jpg')
    return { value: { path, mime: shot.mime, region: shot.region, ...screenshotMetadata(shot) },
      bytes: shot.image, geometry: shot.shotGeometry, witness: shot.shotWitness, hwnd: shot.hwnd, epoch: observationEpoch,
      cycle: hooks?.contextOf?.(exec)?.cycleId ?? null, inputEpoch: cu.cooperation?.inputEpoch ?? null }
  }
  // Host attachments may be resized. Bind the delivered dimensions after routing.
  const bindShot = (frame, exec) => {
    const { value, geometry, hwnd } = frame
    syncObservationEpoch()
    if (geometry && hwnd && value.settled !== false && frame.epoch === observationEpoch &&
        frame.inputEpoch === (cu.cooperation?.inputEpoch ?? null)) {
      const stored = observations.publish(exec, 'screenshot', [], {
        geometry, witness: frame.witness, hwnd, region: value.region, imageSize: value.imageSize, cycle: frame.cycle, inputEpoch: frame.inputEpoch,
      })
      if (stored.observation) {
        value.screenshotId = stored.observation
        value.hwnd = hwnd
        value.pointUnits = 'With screenshotId, use pixels of imageSize. Request delivery:path for the saved file dimensions.'
      } else delete value.screenshotId
    } else delete value.screenshotId
    return value
  }
  const takeScreenshot = async (args, exec) => {
    const delivery = deliveryMode(args.delivery)
    const frame = await captureFile(args, exec)
    await attachScreenshot(ctx, exec, frame.value, frame.bytes, { rules: config.feedbackRules, delivery })
    return bindShot(frame, exec)
  }

  const screenshotTarget = (args, exec) => {
    syncObservationEpoch()
    let frame
    try { frame = observations.get(exec, args.screenshotId, 'screenshot') } catch {}
    if (!frame?.targetsValid || frame.cycle !== (hooks?.contextOf?.(exec)?.cycleId ?? null) ||
        frame.inputEpoch !== (cu.cooperation?.inputEpoch ?? null) || (args.hwnd !== undefined && args.hwnd !== frame.hwnd))
      throw Object.assign(new Error('STALE_SCREENSHOT: capture the target window again in this Agent'), { code: 'STALE_SCREENSHOT', outcome: 'not-dispatched' })
    const point = value => {
      if (typeof value !== 'string' || !/^\s*\d+\s*,\s*\d+\s*$/.test(value)) throw Error('screenshotId requires an image point "x,y"')
      const [x, y] = value.split(',').map(Number)
      const [width, height] = frame.imageSize
      const region = frame.region
      if (x >= width || y >= height) throw Error('point outside screenshot imageSize')
      return { x: region.x + Math.floor((x + 0.5) * region.width / width),
        y: region.y + Math.floor((y + 0.5) * region.height / height) }
    }
    return { point, options: { expectHwnd: frame.hwnd, shotGeometry: frame.geometry, ...(frame.witness ? { shotWitness: frame.witness } : {}) } }
  }
  const clickTarget = async (args, exec) => {
    const at = coordinatePair(args.at, args.x, args.y)
    if (args.mark !== undefined && args.x !== undefined) throw Error('Choose a mark or a coordinate pair')
    if (args.screenshotId !== undefined) {
      if (args.mark !== undefined || args.dx !== undefined || args.dy !== undefined) throw Error('Use an exact image point with screenshotId')
      const frame = screenshotTarget(args, exec)
      return cu.click(frame.point(at), { ...args, ...frame.options })
    }
    const target = args.mark ? { mark: args.mark } : pt(at)
    if (args.hwnd !== undefined || args.shift || args.dx !== undefined || args.dy !== undefined) {
      const p = await cu.resolveTarget(target)
      if (p.expectHwnd && args.hwnd !== undefined && p.expectHwnd !== args.hwnd)
        throw Error('Mark belongs to another window')
      const x = p.x + (args.dx || 0), y = p.y + (args.dy || 0)
      const options = { ...args, ...receiver(args), ...(p.expectHwnd ? { expectHwnd: p.expectHwnd } : {}) }
      if (args.shift && args.hwnd === undefined && !args.ctrl && args.durationMs === undefined) return cu.shiftClick(x, y, options)
      return cu.click({ x, y }, options)
    }
    return cu.click(target, args)
  }
  const dragTarget = async (args, exec) => {
    if (args.screenshotId !== undefined) {
      const frame = screenshotTarget(args, exec)
      return cu.drag(frame.point(args.from), frame.point(args.to), { ...frame.options, expectCursor: args.expectCursor })
    }
    return cu.drag(await cu.resolveTarget(pt(args.from)), await cu.resolveTarget(pt(args.to)), { expectCursor: args.expectCursor, expectHwnd: args.hwnd })
  }
  const scrollTarget = (args, exec) => {
    const point = coordinatePair(args.at, args.x, args.y)
    if (args.screenshotId !== undefined) {
      const frame = screenshotTarget(args, exec)
      return cu.scroll(args.dir, args.lines || 3, { ...frame.options, at: frame.point(point) })
    }
    const at = pt(point)
    if (args.hwnd !== undefined && !at) throw Error('Specify a point or mark with an explicit scroll window')
    return cu.scroll(args.dir, args.lines || 3, { ...(at ? { at } : {}), ...receiver(args) })
  }

  const queryUia = async (args, exec, pinnedPid) => {
    const owner = exec?.agent ?? exec
    // A second, read-only document has no controls. Suspend the last control
    // observation during inspection. A failed read, release, changed cycle or
    // intervening control query must never bring an earlier target back.
    const prior = quiet && args.visibleText === true && !args.snapshot && (args.finish === undefined || args.finish === false)
      ? strictView.get(owner) : null
    if (quiet && !args.snapshot) strictView.delete(owner)
    if (Object.hasOwn(args, 'finish')) {
      args = { ...args }
      delete args.finish
    }
    const exact = args.windowTitle !== undefined || args.process !== undefined ? exactUiaSelector(args) : null
    let first, epoch
    const checkRead = () => {
      hooks?.assertOwnership?.(exec)
      const reason = hooks?.askBlocked?.('computer_uia')
      if (reason || exec?.signal?.aborted || cu.stopped || cu.exited || cu.cooperation?.active || cu.workerStateInvalid)
        throw Error(reason || 'UIA_READ_STOPPED: cancelled or interrupted')
      syncObservationEpoch()
      if (epoch !== undefined && observationEpoch !== epoch) throw Error('STALE_SNAPSHOT: desktop state changed during read')
    }
    // A cold worker has no generation when the tool is entered. Lock the
    // first usable epoch after startup and before IPC, never on a later reply.
    const pinRead = () => {
      checkRead()
      if (epoch === undefined && cu.workerGeneration) epoch = observationEpoch
    }
    const readWorker = (op, request) => (quiet || exact || pinnedPid)
      ? cu.call(op, request, undefined, true, pinRead)
      : cu.call(op, request)
    if (args.visibleText !== undefined && args.visibleText !== false) {
      if (!quiet || args.visibleText !== true || !checkedWindow(args.hwnd) ||
          Object.keys(args).some(k => args[k] !== undefined && !['hwnd', 'visibleText', 'summarize', 'returnColumns', 'maxNodes'].includes(k)))
        throw Error('BACKGROUND_SCOPE: visibleText requires a single hwnd and accepts only summarize or returnColumns, and optional maxNodes in strict standalone mode')
      // A document request may tighten the scan budget, never increase it.
      // Leave absent caps absent so the worker keeps its document defaults.
      const cap = args.maxNodes
      if (cap !== undefined && (!Number.isSafeInteger(cap) || cap < 10 || cap > 300))
        throw Error('BACKGROUND_SCOPE: optional visibleText maxNodes must be an integer from 10 to 300.')
      const hwnd = args.hwnd
      const suspended = prior?.observation && prior.canResolveId && prior.hwnd !== hwnd &&
        prior.cycle === (hooks?.contextOf?.(exec)?.cycleId ?? null) ? {} : null
      if (suspended) strictView.set(owner, suspended)
      // Inspect only this window. Keep sampled receivers internal so a change
      // in coverage invalidates the result without exposing another window.
      const inspect = async () => {
        pinRead()
        const state = await readWorker('windows', { inspectHwnd: hwnd })
        checkRead()
        const win = state?.window, points = state?.hitSamples
        const point = Array.isArray(points) && points.length === 9 && points[4]
        const chromium = win?.class === 'Chrome_WidgetWin_1'
        const validSample = p => Number.isSafeInteger(p?.receiver) && p.receiver > 0 &&
          p.target === (p.receiver === hwnd) && Number.isSafeInteger(p.x) && Number.isSafeInteger(p.y)
        if (!win?.rect || ![win.rect.x, win.rect.y, win.rect.width, win.rect.height].every(Number.isFinite) ||
            win.rect.width <= 0 || win.rect.height <= 0 || win.hwnd !== hwnd || !Number.isSafeInteger(win.pid) || win.pid <= 0 ||
            win.active !== false || win.minimized !== false || state.ownedPopups?.length !== 0 ||
            !point || (chromium ? !Array.from(points).every(validSample) : !validSample(point) || !point.target))
          throw Error('BACKGROUND_UNAVAILABLE: cannot verify this background surface. No fallback.')
        return { pid: win.pid, title: win.title, cls: win.class, rect: win.rect,
          cover: chromium ? points.map(p => [p.receiver, p.x, p.y]) : null,
          anchor: chromium ? null : point.x + ',' + point.y }
      }
      const first = await inspect()
      epoch = observationEpoch
      // A Chromium centre hit can be a single table cell. Always ask for the
      // bounded document in this HWND/PID, even when that cell is unobscured.
      // Never retry a refused or unsupported document read through FromPoint.
      const doc = first.anchor === null
        ? await readWorker('uia', { hwnd, expectPid: first.pid, coveredDocument: true,
          ...(cap === undefined ? {} : { maxNodes: cap }) })
        : await readWorker('uia', { hwnd, expectPid: first.pid, anchor: first.anchor,
        query: true, targets: false, actions: false, depth: 20, maxNodes: cap ?? 500, limit: 80, budgetMs: 3500 })
      checkRead()
      if (!doc || doc.hwnd !== hwnd || doc.pid !== first.pid || !Array.isArray(doc.flat) ||
          (first.anchor === null && (doc.documentOnly !== true || doc.truncated !== false || doc.hasUnreadableElements !== false)) ||
          doc.flat.length > Math.min(80, cap ?? 80) || JSON.stringify(first) !== JSON.stringify(await inspect()))
        throw Error('STALE_SNAPSHOT: window or document changed. Stop without replay.')
      const visibleText = []
      for (const row of doc.flat) {
        // Public static labels only. Exclude values, editable fields, targets
        // and providers which cannot confirm password / visibility status.
        const box = row?.rect
        if (row?.role !== 'Text' || row.pid !== first.pid || row.isPassword !== false ||
            row.isOffscreen !== false || row.rectValid !== true || row.intersectsVirtualScreen !== true ||
            typeof row.name !== 'string' || !row.name.trim() || !box ||
            ![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) continue
        const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2)
        const area = first.rect
        if (x < area.x || y < area.y || x >= area.x + area.width || y >= area.y + area.height) continue
        visibleText.push({ x, y, text: row.name })
      }
      visibleText.sort((a, b) => a.y - b.y || a.x - b.x)
      const truncated = !!doc.truncated || visibleText.some(r => r.text.length >= 160)
      if (suspended && strictView.get(owner) === suspended && prior.cycle === (hooks?.contextOf?.(exec)?.cycleId ?? null) &&
          !truncated && doc.truncated === false && !doc.hasUnreadableElements && visibleText.length) {
        checkRead()
        // resolveStrictControl still checks the observation epoch, exact
        // identity and scope. No re-query, rebind or replay of the input.
        strictView.set(owner, prior)
      }
      return { hwnd, pid: first.pid, scope: first.anchor === null ? 'on-screen static labels in one Chromium document' : 'visible static labels near the observed window center',
        visibleText, truncated,
        ...describeLabels(visibleText, args.summarize, first.anchor === null && !truncated &&
          doc.hasUnreadableElements === false && doc.flat.length === visibleText.length, args.returnColumns),
        hasUnreadableElements: !!doc.hasUnreadableElements }
    }
    if (exact) {
      pinRead()
      const listing = await readWorker('windows', {})
      checkRead()
      first = exact(listing)
      epoch = observationEpoch
      args = { ...args, hwnd: first.hwnd }
    }
    if (args.focused) {
      if (!checkedWindow(args.hwnd) || Object.keys(args).some(k => args[k] != null && !['focused', 'hwnd'].includes(k)))
        throw Error('focused requires hwnd and reads only the current field')
      return cu.call('uia', { hwnd: args.hwnd, focused: true })
    }
    if (args.snapshot) return observations.get(exec, args.snapshot, 'uia', { offset: args.offset, limit: args.limit })
    const p = pt(args.at)
    if (p && p.x !== undefined) return cu.call('uiaFromPoint', { x: p.x, y: p.y })
    const range = quiet && !exact && !pinnedPid && strictReadRange(args)
    if (range) args = { ...args, ...range.effective }
    // Identity witnesses help an intended action, but are expensive for a broad inventory.
    const targets = !!args.hwnd && (args.targets ?? !!(quiet || exact || args.id || args.name))
    if (quiet) pinRead()
    const res = await readWorker('uia', { hwnd: args.hwnd, ...(pinnedPid && { expectPid: pinnedPid }), ...(exact && { expectPid: first.pid }), depth: args.depth ?? 6, maxNodes: args.maxNodes ?? 120,
      budgetMs: args.budgetMs ?? 1200, anchor: args.anchor,
      query: true, targets, actions: args.actions === true, role: args.role, nameContains: args.name, automationId: args.id, limit: args.limit ?? 80 })
    if (quiet || pinnedPid) {
      checkRead()
      if (res?.hwnd !== args.hwnd || (pinnedPid && res.pid !== pinnedPid))
        throw Error('STALE_SNAPSHOT: readback window changed')
    }
    if (exact) {
      checkRead()
      if (res?.hwnd !== first.hwnd || res.pid !== first.pid) throw Error('STALE_SNAPSHOT: UIA identity mismatch')
      const listing = await readWorker('windows', {})
      checkRead()
      const last = exact(listing)
      if (last.hwnd !== first.hwnd || last.pid !== first.pid || last.className !== first.className || last.process !== first.process)
        throw Error('STALE_SNAPSHOT: window changed during read')
    }
    syncObservationEpoch()
    if (range) {
      // Retain the worker's normal window witness when requested. Discard
      // every input token before exposing this limited, uncached view. Even
      // a complete scan at the smaller limits cannot certify the larger one.
      if (!Number.isSafeInteger(res.pid) || res.pid <= 0 || !Array.isArray(res.flat) ||
          typeof res.truncated !== 'boolean' || (res.budget &&
            (res.budget.depth !== range.effective.depth || res.budget.maxNodes !== range.effective.maxNodes)))
        throw Error('STALE_SNAPSHOT: bounded observation could not be confirmed')
      return { hwnd: res.hwnd, pid: res.pid, readOnly: true, targetsValid: false, scopeLimited: range,
        note: 'Read only. Range reduced. Cannot establish absence or ID uniqueness. For controls read computer_uia {hwnd} before input.',
        ...(args.since && { resetReason: 'scope-narrowed' }),
        truncated: res.truncated, hasUnreadableElements: res.hasUnreadableElements,
        budget: res.budget, count: res.count, scanned: res.scanned,
        elements: res.flat.map(({ target, ...element }) => element) }
    }
    const view = observations.publish(exec, 'uia', [args.hwnd ?? null, args.depth ?? 6, args.maxNodes ?? 120, args.budgetMs ?? 1200, args.anchor ?? null, args.role ?? null, args.name ?? null, args.id ?? null, args.limit ?? 80, targets, args.actions === true],
      { count: res.count, elements: res.flat || [], scanned: res.scanned, truncated: res.truncated, budget: res.budget,
        ...(res.hasUnreadableElements ? { hasUnreadableElements: true } : {}), hwnd: res.hwnd ?? args.hwnd, pid: res.pid }, args.since)
    if (quiet && targets && view.observation && owner && typeof owner === 'object') {
      strictView.set(owner, { observation: view.observation, hwnd: view.hwnd, cycle: hooks?.contextOf?.(exec)?.cycleId ?? null,
        // An anchor, role or name filter may hide another control with the same id.
        canResolveId: !args.anchor && !args.role && !args.name && res.truncated === false && !res.hasUnreadableElements })
    }
    return view
  }
  const receiver = args => args.hwnd === undefined ? {} : { expectHwnd: checkedWindow(args.hwnd), strictHwnd: true }
  const keyTarget = args => cu.key(args.combo, { durationMs: args.durationMs, ...receiver(args) })
  const typeField = (args, exec) => {
    if (args.expectTarget !== undefined) syncObservationEpoch()
    if (args.expectTarget !== undefined && !observations.ownsTarget(exec, args.expectTarget)) {
      throw Object.assign(new Error('TARGET_NOT_OBSERVED: query the expected field in this Agent before typing'), { code: 'TARGET_NOT_OBSERVED', outcome: 'not-dispatched' })
    }
    return cu.type(args.text, { mode: args.mode, allowPassword: args.allowPassword, expectTarget: args.expectTarget, ...receiver(args) })
  }
  // Each strict call consumes the preceding step before any await. A failed
  // or overlapping call, release, snapshot, input or control operation breaks
  // the chain. Only a completed direct UIA read may populate the new step.
  const startStrictStep = exec => {
    const owner = exec?.agent
    if (!quiet || !owner || typeof owner !== 'object' || !hooks?.inputTurn) return
    const before = strictReads.get(owner), now = {}
    strictReads.set(owner, now)
    return { owner, before: before?.current?.view === strictView.get(owner) ? before : undefined, now }
  }
  const rememberStrictRead = (step, args, exec, result) => {
    const { owner, before, now } = step
    if (!result || args.snapshot || (args.finish !== undefined && args.finish !== false) ||
        !args.hwnd || strictReads.get(owner) !== now) return result
    const current = strictView.get(owner)
    const earlier = before?.current
    const previousForm = earlier?.form && earlier.view.hwnd !== args.hwnd
    const cycle = hooks.contextOf?.(exec)?.cycleId
    const turn = hooks.inputTurn(exec)
    const same = previousForm && turn && cycle != null && earlier.turn === turn &&
      earlier.view.cycle === cycle && earlier.epoch === observationEpoch && cu.workerGeneration &&
      !feedbackBlocked(exec) && !cu.workerStateInvalid
    if (args.visibleText === true) {
      // A successful text-only read preserves the existing control view.
      // Bind the intervening document's identity if it is inspected again.
      if (same && !before.document && current === earlier.view && result.hwnd === args.hwnd &&
          result.truncated === false && !result.hasUnreadableElements && result.visibleText?.length) {
        now.current = earlier
        now.document = { hwnd: result.hwnd, pid: result.pid }
        return result
      }
    } else if (turn && cycle != null && cu.workerGeneration && current?.cycle === cycle &&
        (args.targets === undefined || args.targets === true) && !result.budget?.truncatedReasons?.length &&
        !result.budget?.unreadableNodes && !result.budget?.incompleteChildLists &&
        current.canResolveId && current.observation === result.observation && current.hwnd === args.hwnd &&
        result.hwnd === args.hwnd && Number.isSafeInteger(result.pid) && result.pid > 0 &&
        result.truncated === false && !result.hasUnreadableElements && result.mode === 'full' &&
        Array.isArray(result.elements) && result.elements.length > 0 && result.count === result.elements.length &&
        Object.keys(args).every(k => args[k] === undefined || ['hwnd','finish','targets'].includes(k))) {
      const form = result.elements.some(e => e?.pid === result.pid && e.role === 'Edit' && e.isPassword === false &&
        e.target && e.runtimeId && e.automationId)
      now.current = { view: current, pid: result.pid, turn, epoch: observationEpoch, form }
      if (same && earlier.pid !== result.pid && (!before.document ||
          (before.document.hwnd === result.hwnd && before.document.pid === result.pid))) {
        now.previous = earlier
        return result
      }
    }
    return previousForm ? { previousWindowNote: 'Read the form again with computer_uia {hwnd} before input. The earlier binding was not retained.', ...result } : result
  }
  const resolveStrictControl = (args, exec, owner, cycle, inputTurn, step) => {
    const refuse = () => {
      throw Object.assign(Error('TARGET_NOT_OBSERVED: require a fresh, matching control in this Agent and control cycle. No input sent.'),
        { code: 'TARGET_NOT_OBSERVED', outcome: 'not-dispatched' })
    }
    let current = strictView.get(owner)
    const previous = step?.before?.previous
    let other
    if (previous && args.hwnd === previous.view.hwnd) {
      const latest = step.before.current
      if (step.owner !== owner || strictReads.get(owner) !== step.now || current !== latest.view || current.cycle !== cycle ||
          !inputTurn || previous.turn !== inputTurn || latest.turn !== inputTurn ||
          previous.epoch !== observationEpoch || latest.epoch !== observationEpoch ||
          feedbackBlocked(exec) || cu.workerStateInvalid || args.action !== 'setValue' ||
          typeof args.value !== 'string' || typeof args.id !== 'string' || !args.id.trim() ||
          Object.keys(args).some(k => args[k] !== undefined && !['hwnd','id','action','value','finish'].includes(k))) refuse()
      try { other = observations.get(exec, current.observation, 'uia') } catch { refuse() }
      if (!other.targetsValid || other.hwnd !== current.hwnd || other.pid !== latest.pid ||
          other.truncated !== false || other.hasUnreadableElements || !Array.isArray(other.elements)) refuse()
      current = previous.view
    }
    if (!current || current.cycle !== cycle || (!args.target && !current.canResolveId)) refuse()
    let view
    try { view = observations.get(exec, current.observation, 'uia') } catch { refuse() }
    if (!view.targetsValid || !checkedWindow(view.hwnd) || (args.hwnd !== undefined && args.hwnd !== view.hwnd) ||
        !Number.isSafeInteger(view.pid) || view.pid <= 0 || !Array.isArray(view.elements)) refuse()
    const hits = view.elements.filter(e => args.target ? e?.target === args.target : e?.automationId === args.id)
    const element = hits[0]
    if (hits.length !== 1 || typeof element?.target !== 'string' || !element.target || element.pid !== view.pid ||
        typeof element.runtimeId !== 'string' || !element.runtimeId) refuse()
    if (other && (view.pid !== previous.pid || view.truncated !== false || view.hasUnreadableElements ||
        other.elements.some(e => e?.target === element.target) ||
        view.elements.some(e => e !== element && (e?.target === element.target ||
          (e?.pid === view.pid && e.runtimeId === element.runtimeId))))) refuse()
    if (args.action === 'select') {
      if (element.role !== 'RadioButton' || typeof element.isSelected !== 'boolean' ||
          view.elements.some(e => e !== element && (e?.target === element.target ||
            (e?.pid === view.pid && e.runtimeId === element.runtimeId)))) refuse()
    } else if (args.action === 'setValue' ? element.role !== 'Edit' || element.isPassword !== false : element.role !== 'Button') refuse()
    const duplicateId = element.automationId &&
      view.elements.some(e => e !== element && e?.automationId === element.automationId)
    return { hwnd: view.hwnd, pid: view.pid, element, duplicateId }
  }
  const actUia = async (args, exec, step) => {
    const backgroundOnly = quiet || args.backgroundOnly === true
    const owner = exec?.agent ?? exec
    const cycle = backgroundOnly ? hooks?.contextOf?.(exec)?.cycleId ?? null : null
    const inputTurn = quiet && hooks?.inputTurn ? hooks.inputTurn(exec) : null
    if (backgroundOnly) {
      if (quiet && hooks?.inputTurn && !inputTurn)
        throw Object.assign(Error('COMPUTER_OWNER_CHANGED: missing current turn. No input sent.'),
          { code: 'COMPUTER_OWNER_CHANGED', outcome: 'not-dispatched' })
      if ((owner && uncertain.get(owner) === cycle) || (inputTurn && uncertainTurns.has(inputTurn)))
        throw Error('BACKGROUND_UNCONFIRMED: previous input is uncertain. Only read back or release.')
      if (quiet && args.action === 'select' && (args.finish === true ||
          (args.id !== undefined && args.target !== undefined) ||
          (args.id !== undefined && typeof args.id !== 'string') ||
          (args.target !== undefined && typeof args.target !== 'string') ||
          Object.keys(args).some(k => args[k] !== undefined && !['hwnd', 'target', 'id', 'action', 'finish'].includes(k))))
        throw Error('BACKGROUND_SCOPE: select only accepts a fresh RadioButton target or hwnd and exact id. Release separately.')
      if (!(args.action === 'setValue' || args.action === 'invoke' || (quiet && args.action === 'select')) || args.rebind || args.name ||
        !(args.target || (checkedWindow(args.hwnd) && args.id)) || (args.target && args.id))
        throw Error('BACKGROUND_SCOPE: use a supported action with a fresh target or hwnd and exact id. Do not rebind.')
    }
    if (quiet || args.target) syncObservationEpoch()
    const bound = quiet ? resolveStrictControl(args, exec, owner, cycle, inputTurn, step) : null
    // An acknowledged final action survives a release, a worker restart and
    // token rotation within this model turn. A display label is not identity.
    let keys, submitted
    if (bound && inputTurn && args.action === 'invoke') {
      const { hwnd, pid, element, duplicateId } = bound
      const runtime = JSON.stringify([pid, hwnd, 'runtime', element.runtimeId])
      const id = element.automationId && JSON.stringify([pid, hwnd, 'id', element.automationId])
      // Don't claim a shared automation ID. A filtered read is still subject
      // to reservations from a previous complete observation.
      keys = id && !duplicateId ? [runtime, id] : [runtime]
      submitted = finalInvocations.get(inputTurn)
      if (submitted?.has(runtime) || (id && submitted?.has(id)))
        throw Object.assign(Error('BACKGROUND_ALREADY_SUBMITTED: final button already invoked this turn. Read back or release. No input sent.'),
          { code: 'BACKGROUND_ALREADY_SUBMITTED', outcome: 'not-dispatched' })
    }
    if (bound) {
      // Native target validation checks the original process birth time, window
      // witness, runtime identity and semantics. Never fall back to a raw id.
      args = { ...args, hwnd: bound.hwnd, target: bound.element.target, id: undefined }
      strictView.delete(owner)
    } else if (args.target && !observations.ownsTarget(exec, args.target)) {
      throw Object.assign(new Error('TARGET_NOT_OBSERVED: obtain a fresh computer_uia target in this Agent before acting'), { code: 'TARGET_NOT_OBSERVED', outcome: 'not-dispatched' })
    }
    const input = quiet && args.action === 'select'
      ? { hwnd: args.hwnd, target: args.target, action: 'select', requireUnique: true }
      : { hwnd: args.hwnd, nameContains: args.name, automationId: args.id, target: args.target, allowRebind: args.rebind === true,
        role: args.role, action: args.action, value: args.value, prefix: args.prefix, suffix: args.suffix,
        selectionType: args.selectionType,
        horizontalPercent: args.horizontalPercent, verticalPercent: args.verticalPercent,
        requireUnique: true, depth: args.depth ?? 6, maxNodes: 300, anchor: args.anchor, budgetMs: args.budgetMs ?? 1200 }
    if (!backgroundOnly) return cu.uiaAct(input)
    const pause = () => {
      if (owner && typeof owner === 'object') uncertain.set(owner, cycle)
      // Releasing a background cycle must never turn an unresolved write
      // into permission to submit it again in the same model turn.
      if (inputTurn) uncertainTurns.add(inputTurn)
    }
    const finalize = result => {
      // A release acknowledgement is separate from the business effect.
      // Bound both the structured return and the complete displayed message.
      const preview = JSON.stringify({ ...result, finishStatus: 'not released' })
      if (preview.length + 'Desktop release: not released'.length <= strictReceiptLimit) return result
      pause()
      return { ...oversizedReceipt }
    }
    const reserve = keys && args.finish === true
    if (reserve) {
      if (!submitted) finalInvocations.set(inputTurn, submitted = new Set())
      for (const key of keys) submitted.add(key)
    }
    let receipt
    try { receipt = await cu.uiaAct({ ...input, backgroundOnly: true }) }
    catch (e) {
      if (reserve && e.outcome === 'not-dispatched') for (const key of keys) submitted.delete(key)
      if (e.outcome !== 'not-dispatched' || e.code === 'BACKGROUND_FOCUS') pause()
      throw e
    }
    if (reserve && receipt?.dryRun) for (const key of keys) submitted.delete(key)
    if (receipt?.dryRun || !quiet) return receipt
    // An observation failure after a write is not a reason to send that write again.
    try {
      const hwnd = checkedWindow(receipt?.actionHwnd), pid = receipt?.actionPid
      if (!hwnd || hwnd !== bound.hwnd || pid !== bound.pid || receipt.action !== args.action ||
        receipt.resolution?.target !== bound.element.target || receipt.resolution.rebound !== false ||
        receipt?.backgroundOnly !== true || receipt.foreground !== 'background-sampled' || feedbackBlocked(exec))
        throw Error('readback unavailable')
      hooks?.assertOwnership?.(exec)
      const readControls = () => queryUia({ hwnd, targets: true, limit: 30 }, exec, pid)
      let readback = await readControls()
      // Asynchronous UIA Invoke may return ahead of the application's UI
      // update. Wait only on a complete read of the exact unchanged button.
      const originalButton = view => {
        if (view.truncated !== false || view.hasUnreadableElements || !Array.isArray(view.elements)) return null
        const hits = view.elements.filter(e => e?.pid === pid && e.runtimeId === bound.element.runtimeId)
        const button = hits[0]
        return hits.length === 1 && button.role === 'Button' &&
          button.automationId === bound.element.automationId ? button : null
      }
      const unchangedButton = view => {
        const button = originalButton(view)
        return button !== null && button.name === bound.element.name
      }
      const asyncButton = args.action==='invoke' && receipt.via === 'UIA.NoAutoFocus.Invoke'
      if (asyncButton && unchangedButton(readback)) {
        await new Promise(resolve=>setTimeout(resolve, 480))
        hooks?.assertOwnership?.(exec)
        if (feedbackBlocked(exec) || (hooks?.contextOf?.(exec)?.cycleId ?? null)!==cycle) throw Error('readback interrupted')
        readback = await readControls()
        if (unchangedButton(readback)) {
          pause()
          return finalize({ ...receipt, readback, outcome: 'unconfirmed', note: 'Button still unchanged. Check the effect without replaying the input.' })
        }
      }
      const rows = readback.elements
      let confirmed = Array.isArray(rows) && rows.length > 0 && readback.truncated === false && !readback.hasUnreadableElements
      // A non-empty window may contain only unrelated controls after Invoke.
      // Keep the observation available, but block further input if the original
      // button was removed, replaced or ambiguous. A changed label is still
      // just an observation. The caller must check the business receipt.
      if (confirmed && asyncButton) confirmed = originalButton(readback) !== null
      if (confirmed && args.action === 'setValue') {
        const matches = rows.filter(e => e?.pid === pid && e.runtimeId === bound.element.runtimeId)
        const field = matches[0]
        confirmed = matches.length === 1 && field.role === 'Edit' && field.isPassword === false &&
          field.automationId === bound.element.automationId && typeof args.value === 'string' && field.value === args.value
      }
      if (confirmed && args.action === 'select') {
        const matches = rows.filter(e => e?.pid === pid && e.runtimeId === bound.element.runtimeId)
        const radio = matches[0]
        confirmed = receipt.isSelected === true && receipt.changed === !bound.element.isSelected &&
          matches.length === 1 && radio.role === 'RadioButton' && radio.isSelected === true &&
          radio.automationId === bound.element.automationId && typeof radio.target === 'string' && !!radio.target &&
          !rows.some(e => e !== radio && e?.target === radio.target) &&
          (hooks?.contextOf?.(exec)?.cycleId ?? null) === cycle && !feedbackBlocked(exec)
      }
      if (!confirmed) {
        pause()
        return finalize({ ...receipt, readback, outcome: 'unconfirmed', note: 'Incomplete or mismatched readback. Stop input. Do not replay.' })
      }
      // The native reminder is written before this wrapper reads the window.
      // Replace only that reminder and preserve any other warning verbatim.
      if (receipt.note === 'Submitted once. Verify the effect by reading the same window. Do not replay.')
        return finalize({ ...receipt, readback,
          note: 'Submitted once. Check the effect in the fresh same-window readback.elements below. Do not replay.' })
      return finalize({ ...receipt, readback })
    } catch {
      pause()
      return finalize({ ...receipt, outcome: 'unconfirmed', note: 'Read back only. Do not repeat the submitted action.' })
    }
  }
  const readMarks = async (args) => {
    const res = await cu.landmarks({ hwnd: args.hwnd, refresh: args.refresh, uiaOnly: args.uiaOnly })
    const res2 = {
      count: res.count, reused: !!res.reused, hwnd: res.hwnd,
      marks: res.marks.map(m => ({ id: m.id, role: m.role, name: m.name, center: [m.cx, m.cy] })),
    }
    if (args.shot) {
      const m = await cu.marks({ annotated: true, hwnd: args.hwnd, landmarkMap: res })
      if (m.annotated) res2.annotatedShot = saveShot(m.annotated)
    }
    return res2
  }
  const manageWindow = async (args, exec) => {
    const op = args.op || 'activate'
    if (args.workHwnd !== undefined) {
      if (op !== 'move' || args.rect !== undefined || args.observe) throw Error('workHwnd requires move without rect or observe')
      return cu.windowOp({ hwnd: checkedWindow(args.hwnd) }, 'move', { workHwnd: checkedWindow(args.workHwnd) })
    }
    if (op !== 'activate') {
      if (args.observe) throw Error('observe requires window activation')
      return cu.windowOp({ hwnd: args.hwnd }, op, rect(args.rect) || {})
    }
    const result = await cu.activateWindow({ hwnd: args.hwnd })
    if (!args.observe || !result.activated) return result
    try {
      hooks?.assertOwnership?.(exec)
      if (feedbackBlocked(exec)) return { ...result, observationSkipped: 'cancelled-or-paused' }
      const observation = await queryUia({ hwnd: result.hwnd, limit: 16, targets: true }, exec)
      return { ...result, observation }
    } catch (error) { return { ...result, observationError: String(error.message || error) } }
  }
  const readOcr = async args => {
    const hwnd = checkedWindow(args.hwnd)
    if (args.region !== undefined && String(args.region).trim().split(/[,\s]+/).length !== 4) throw Error('region must be "x,y,w,h"')
    const region = args.region === undefined ? undefined : rect(String(args.region).trim())
    if (args.region !== undefined && (!region || region.width <= 0 || region.height <= 0)) throw Error('region must be "x,y,w,h"')
    if (region && Object.values(region).some(n => !Number.isInteger(n) || n < -2147483648 || n > 2147483647)) throw Error('OCR region requires 32-bit integer screen coordinates and sizes')
    if (args.scale !== undefined && ![1, 2].includes(args.scale)) throw Error('OCR scale must be 1 or 2')
    return cu.ocr({ ...region, ...(hwnd ? { hwnd } : {}), ...(args.scale ? { scale: args.scale } : {}) })
  }
  const observeState = async (args, exec) => {
    if (args.appQuery !== undefined) {
      if (Object.keys(args).some(k => args[k] != null && k !== 'appQuery')) throw Error('Use appQuery by itself')
      return cu.call('windows', { appQuery: args.appQuery })
    }
    if (args.hwnd !== undefined) return cu.call('windows', { inspectHwnd: checkedWindow(args.hwnd) })
    if (args.snapshot) return observations.get(exec, args.snapshot, 'state', { offset: args.offset, limit: args.limit })
    const result = args.windows ? await cu.call('windows', {}) : await cu.screenState({ uiaDepth: args.depth })
    syncObservationEpoch()
    return observations.publish(exec, 'state', [!!args.windows, args.depth ?? 6], result, args.since)
  }

  // Lossless-JSON guard on EVERY tool result. 2026-09-12: a tool returned `settleNote: undefined`
  // and the harness rejected the whole result as "value is not lossless JSON" AFTER the work was
  // done — the screenshot existed but its path never reached the model. Normalise once, here.
  const lossless = (v) => {
    if (v === undefined) return undefined
    try {
      return JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'number' && !Number.isFinite(x) ? null : x)))
    } catch { return { error: 'tool result was not serialisable' } }
  }

  // one implementation for the tool AND for computer_batch (merge-design.md §5.4 item 23): a batch
  // step that asks a question must reach the SAME card and the SAME answer, and there must not be
  // two orchestrations to keep in step. The pause decision travels inside the answer record that
  // `hooks.askHuman` returns (it is the human's own choice on the card, D3), so nothing here derives
  // it from how the call ended.
  const askQuestion = (args, exec) => cu.ask({
    question: args && args.question,
    onAsk: (info) => hooks.askHuman(args && args.question, info, exec),
  })

  const feedbackBlocked = (exec) => {
    if (exec?.signal?.aborted || cu.stopped || cu.exited || cu.cooperation?.active) return true
    try { return !!hooks?.askBlocked?.('computer_shot') } catch { return true }
  }
  const captureFeedback = async (exec, policy, context = {}, delivery = 'auto') => {
    // Route resolution is async: the human can brake while it is pending.
    if (feedbackBlocked(exec)) return { observationSkipped: 'cancelled-or-paused' }
    const compact = policy.detail === 'compact'
    const checkAllowed = () => {
      if (feedbackBlocked(exec)) throw new Error('compact observation cancelled-or-paused')
      hooks?.assertOwnership?.(exec)
    }
    const args = context.args || {}, receipt = context.receipt || {}
    let owner = args.hwnd || receipt.actionHwnd
    if (!owner && args.screenshotId) owner = observations.get(exec, args.screenshotId, 'screenshot')?.hwnd
    owner ||= receipt.startHwnd || receipt.focus?.expected || receipt.hwnd
    // Explicit verification rectangles retain their desktop-coordinate contract.
    if (owner && !feedbackViewport(args, receipt).region) {
      checkAllowed()
      const view = await cu.call('windows', { feedbackHwnd: owner })
      const target = view.target
      if (!target?.hwnd) throw Error('Feedback window unavailable. Observe the intended window again.')
      const identity = { ownerHwnd: view.owner, ownerTitle: view.ownerTitle, hwnd: target.hwnd, title: target.title, windowClass: target.class, popup: view.popup }
      const controls = async () => {
        checkAllowed()
        const ui = await queryUia({ hwnd: target.hwnd, targets: true, limit: compact ? 12 : 48, budgetMs: compact ? 400 : 1000 }, exec)
        const result = { ...identity, snapshot: ui.observation, truncated: ui.truncated,
          controls: compact ? (ui.elements || []).map(({ name, role, automationId, target, enabled }) => ({ name, role, automationId, target, enabled })) : ui.elements }
        if (!view.popup && (context.tool === 'computer_type' || context.tool === 'computer_key') && target.active) {
          try { result.focused = await queryUia({ hwnd: target.hwnd, focused: true }, exec) }
          catch (error) { result.focusError = String(error.message).slice(0, 200) }
        }
        return result
      }
      if (policy.kind === 'state') {
        const envelope = { observation: await controls(), feedback: policy, verification: feedbackVerification }
        return compact ? limitCompactFeedback(envelope) : envelope
      }
      checkAllowed()
      let observation
      try { observation = await takeScreenshot({ hwnd: target.hwnd, delivery }, exec) }
      catch (error) {
        if (!view.popup || !/CAPTURE_UNAVAILABLE|SCREENSHOT_WINDOW_UNAVAILABLE/.test(error.message)) throw error
        return { observation: await controls(), feedback: { ...policy, kind: 'state', reason: 'popup capture unavailable' }, verification: feedbackVerification }
      }
      Object.assign(observation, identity)
      if (view.popup) {
        try { Object.assign(observation, await controls()) }
        catch (error) { observation.controlsError = String(error.message).slice(0, 200) }
      }
      return { observation, feedback: policy, verification: feedbackVerification }
    }
    const observation = policy.kind === 'state'
      ? compact ? await collectCompactState(cu, { ...context, checkAllowed,
        archive: raw => hooks?.archiveFeedback ? hooks.archiveFeedback(exec, raw) : archiveFeedback(exec, raw) }) : await observeState({}, exec)
      : await takeScreenshot(compact ? { region: feedbackViewport(context.args, context.receipt).region, delivery } : { delivery }, exec)
    const envelope = { observation, feedback: policy, verification: feedbackVerification }
    if (compact && policy.kind === 'state' && observation.inlineEvidence) {
      // Resource fallback deliberately favors recoverable evidence over the
      // compact byte cap. This is the already-read local result, never a retry.
      envelope.feedback = { ...policy, detail: 'full', reason: 'cache unavailable; complete local evidence returned inline' }
      return envelope
    }
    // Images retain their existing attachment/coordinate contract. The compact
    // text budget bounds the extra local UIA envelope, never the native receipt.
    return compact && policy.kind === 'state' ? limitCompactFeedback(envelope) : envelope
  }

  const renderFeedback = (original, args, value) => {
    if (!value?.feedback && !value?.observationError && !value?.observationSkipped) return original(args, value)
    const { observation, feedback, budget, ...receipt } = value
    return [
      ...original(args, receipt),
      ...(observation ? feedback?.kind === 'image' ? renderScreenshot(observation)
        : [{ type: 'text', text: JSON.stringify({ feedback, observation, ...(budget ? { budget } : {}) }) }] : []),
    ]
  }

  const backendStatus = exec => hooks?.backend?.(exec) ?? { desktopMode, primary: enhanced ? 'unavailable' : 'community', automaticReplay: false }
  const reg = (def) => {
    if (quiet && !quietSurface.has(def.name)) return
    if (quiet && def.name === 'computer_uia_act') {
      def.description = 'Strict background. Use the latest target or hwnd + exact id. Verify select (isSelected:true) and setValue in readback.elements. Use the updated targets. Omit finish on fields, including the last field before a button. A final invoke reads back then releases by default. Check the effect and finishStatus. Never replay.'
      def.output.render = (_args, value) => {
        // Preserve all fields on the ordinary path. Keep uncertainty visible
        // even if the provider supplied a very large partial observation.
        const { outcome, note, finishStatus, readback, ...body } = value ?? {}
        const text = JSON.stringify({ outcome, note, finishStatus, readback, ...body })
        return [{ type: 'text', text: text.length <= strictReceiptLimit ? text
          : JSON.stringify({ ...oversizedReceipt, finishStatus }) }]
      }
      const { hwnd, target, id } = def.parameters
      def.parameters = { hwnd, target, id, value: P('string', 'Exact text for setValue only'),
        action: P('string', 'Edit: setValue. RadioButton: select. Button: invoke.', { required: true, enum: ['setValue', 'select', 'invoke'] }) }
    }
    if (quiet && def.name === 'computer_uia') {
      def.description = 'Omit finish if input follows in ANY window. Read a form directly with {hwnd}, then its source with {hwnd,visibleText:true}. Read-only table total or extrema in one call, e.g. {"hwnd":32,"summarize":["Price","Kind","A","Town","Z"],"finish":true}. Use actual hwnd and fields. No preview. Compare independent read-only tables in ONE message: one {hwnd,returnColumns:[...]} per source. Match records by key, report only requested fields. Finish only the final read.'
      const params = def.parameters
      const original = def.output.render
      def.output.render = (args, value) => renderLabels(value) ?? original(args, value)
      params.summarize = P('array', 'Read table, sum the integer column and identify min/max rows. [column, filter column, value, ...] exact AND. Includes visibleText.',
        { items: { type: 'string' } })
      delete params.at
      params.returnColumns = P('array', 'Requested output fields from this window only. 1-6 exact column names, in order. Check projection.rows against records. Cannot combine with summarize.',
        { items: { type: 'string' } })
      params.visibleText = P('boolean', 'Document labels only. Implied by summarize or returnColumns. Short tables may include records.')
      params.targets = P('boolean', 'Control targets default on. Limited reads are read-only.')
      params.actions = P('boolean', 'Report provider patterns only. No added permission.')
      params.depth = P('number', 'Leave at 6. Increasing without an anchor returns a limited read-only view.')
      params.maxNodes = P('number', 'Controls default 120. Documents have a separate fixed budget. Omit this unless a smaller scan is required (integer 10 to 300).')
    }
    if (quiet && def.name === 'computer_state') {
      def.description = 'With a known hwnd go directly to computer_uia {hwnd}. Never enumerate windows or search apps for a known handle.'
      const { hwnd, windows, since, snapshot, offset, limit } = def.parameters
      def.parameters = { hwnd, windows: { ...windows, description: 'Only when discovery is authorized and hwnd unknown' },
        since, snapshot, offset, limit }
    }
    if (quiet && def.name === 'computer_shot') {
      def.description = 'Only for previously confirmed authorized capture surfaces. Never activate. Prefer computer_uia visibleText for a read-only document.'
      delete def.parameters.region
      delete def.parameters.preset
    }
    if (quiet && def.name === 'computer_ocr')
      def.description = 'Only for confirmed window surfaces. For read-only tables use computer_uia visibleText. Never activate.'
    const canFinish = quiet && ['computer_shot', 'computer_ocr', 'computer_uia', 'computer_uia_act'].includes(def.name)
    if (canFinish) {
      def.parameters.finish = P('boolean', def.name === 'computer_uia_act'
        ? 'Ends desktop access. Omit for select, setValue and final invoke. If a button is intermediate set false. Never use true before a planned submit.'
        : 'True releases ALL windows and targets. Omit if any input follows. Only for the final read of a read-only task. Verify finishStatus is released.')
      const render = def.output.render
      def.output.render = (args, value) => {
        const blocks = render(args, value)
        if (!value?.finishStatus) return blocks
        return [...blocks, { type: 'text', text: 'Desktop release: ' + value.finishStatus }]
      }
    }
    if (enhanced && def.name !== 'computer_ctrl' && def.name !== 'computer_ask') return
    if ((enhanced || quiet) && def.name === 'computer_ctrl') {
      def.description = 'Check the official desktop route, acknowledge windows-computer-use-plus, release control, stop until human Ctrl+Alt+R, or exit the current task.'
      if (quiet) def.description = 'Acknowledge the manual, check the background route, release, stop or exit.'
      def.parameters = {
        action: P('string', enhancedActions.join(' | '), { required: true, enum: [...enhancedActions] }),
        why: def.parameters.why,
        text: def.parameters.text,
      }
    }
    const inner = def.execute
    const hasFeedback = feedbackActions.has(def.name)
    if (hasFeedback || def.name === 'computer_batch') def.parameters.feedback = P('string', 'compact (default) | full | none', { enum: ['compact', 'full', 'none'] })
    if (hasFeedback) {
      def.description += ' Returns a route-specific checkpoint; input success does not verify the task effect.'
      const original = def.output.render
      def.output.render = (args, value) => renderFeedback(original, args, value)
      // Input plus the existing bounded screenshot/state call share one deadline.
      def.timeoutMs += 30_000
    }
    // Native calls retain their short failure deadlines. Only the local, event-driven
    // human wait may be long; the owning tool's cancellation still releases it immediately.
    if (cooperativeTools.has(def.name)) def.timeoutMs = Math.max(def.timeoutMs, 3_600_000)
    def.execute = async (args, exec) => {
      const step = startStrictStep(exec)
      if (def.name === 'computer_uia' && (args?.summarize !== undefined || args?.returnColumns !== undefined)) {
        if (args.summarize !== undefined && args.returnColumns !== undefined)
          throw Error('INVALID_ARGUMENT: choose either summarize or returnColumns.')
        if (!quiet || !checkedWindow(args.hwnd) ||
            (args.visibleText !== undefined && args.visibleText !== true) ||
            (args.finish !== undefined && typeof args.finish !== 'boolean') ||
            Object.keys(args).some(k => args[k] !== undefined && !['hwnd', 'finish', 'visibleText', 'summarize', 'returnColumns', 'maxNodes'].includes(k)))
          throw Error('BACKGROUND_SCOPE: summarize or returnColumns requires a strict, single-window visible text read.')
        args = args.summarize !== undefined
          ? { ...args, visibleText: true, summarize: summarySpec(args.summarize) }
          : { ...args, visibleText: true, returnColumns: columnSpec(args.returnColumns) }
      }
      if (quiet) {
        if (def.name === 'computer_uia_act' && args?.finish !== undefined && typeof args.finish !== 'boolean')
          throw Object.assign(Error('BACKGROUND_SCOPE: finish must be boolean. No input sent.'),
            { code: 'BACKGROUND_SCOPE', outcome: 'not-dispatched' })
        // Resolve the default before both the per-turn reservation and release.
        // Intermediate buttons must be explicit. Never mutate the host's input.
        if (def.name === 'computer_uia_act' && args?.action === 'invoke' && args.finish === undefined)
          args = { ...args, finish: true }
        if (def.name === 'computer_ctrl' && !isSafetyRequest(def.name, args))
          throw Error('BACKGROUND_SCOPE: this control action is disabled in strict background mode.')
        if (['computer_ocr', 'computer_shot'].includes(def.name) && !checkedWindow(args.hwnd))
          throw Error('BACKGROUND_SCOPE: capture requires an authorized hwnd.')
        if (def.name === 'computer_uia' && (args.at !== undefined || !(args.hwnd || args.snapshot || args.windowTitle)))
          throw Error('BACKGROUND_SCOPE: use an explicit window, not a screen point.')
        if (def.name === 'computer_state' && !(args.hwnd || args.windows || args.snapshot))
          throw Error('BACKGROUND_SCOPE: inspect an explicit window or request the window list.')
      }
      if (enhanced && !isSafetyRequest(def.name, args)) {
        throw new Error('LOCAL_DESKTOP_DISABLED: enhanced mode only accepts desktop input through DSH CUA.')
      }
      if (def.name === 'computer_ctrl' && args?.action === 'backend')
        return backendStatus(exec)
      // A receipt is validated by pre-execute. Reading the available route
      // must not start the worker or acquire a desktop lease.
      if (def.name === 'computer_ctrl' && args?.action === 'acknowledge')
        return { acknowledged: true, backend: backendStatus(exec) }
      if (def.name === 'computer_ctrl' && args?.action === 'clear_cache')
        return lossless({ ...observations.clear(exec), desktopInput: false })
      const releaseOnly = def.name === 'computer_ctrl' && args?.action === 'release'
      const stateOnly = isCycleStateOnly(def.name, args)
      // hooks drive the "the agent stopped driving" signal: the activity border is cut the
      // instant the last computer-use call of a turn finishes.
      const leave = hooks?.enterLocal?.(def.name, args, exec)
      if (hooks && hooks.onStart) { try { hooks.onStart(exec) } catch { /* never break a tool */ } }
      try {
        // ---- THE BRAKE IS A VERDICT: STOP, DO NOT TAKE ONE MORE STEP -------------------------------
        // The human's brake stops the MACHINE; before this check it did not stop the AGENT, because
        // observations stayed legal while paused and `agent.steer`'s "wrap up" notice only lands at a
        // step boundary. The agent therefore always had one more legal move and kept taking it — the
        // human's own report: "卡停就是让你停住, 关键是你没停啊? 你还在思考中啊". Refusing HERE, at the
        // one door every computer_* call goes through, makes the wrap-up directive the RESULT of the
        // call already being made, so there is no boundary to wait for and nothing to miss.
        // `hooks.askBlocked` returns null unless the cycle is actually paused, and null for the
        // safety-direction tools (`computer_ctrl`, `computer_ask` — see lib/index.js); `ended` remains
        // the cycle gate's verdict, not this one's.
        if (hooks && hooks.askBlocked) {
          let why = null
          try { why = hooks.askBlocked(def.name) } catch { why = null }   // never let the guard break a tool
          if (why) {
            const err = new Error(why)
            err.dshCycleRefusal = true
            throw err
          }
        }
        // ---- THE CYCLE IS OPENED HERE, AND `await` IS THE WHOLE POINT ---------------------------------
        // This wrapper is the ONE point every computer_* invocation passes through exactly once, and
        // it is the LAST point before the tool body (and therefore the worker op) runs: the await
        // below resolves — the worker having ANSWERED the `resume` op — before `inner()` is even
        // entered, let alone before any `cu.*` call writes to the worker's stdin. Ordering is
        // enforced by the same async chain, so there is nothing to race: no host event has to arrive
        // first, no session has to be recognised first. It is also why this is not in
        // tools/pre-execute: that hook is a host waterfall whose await semantics belong to the host,
        // while this one is a line of our own code, and it covers every dispatch path there is —
        // including computer_batch, whose steps go straight to the shared HANDLERS map (the cycle is
        // already open and the latch makes the second call a no-op).
        // `ensureCycle` itself is what decides whether an opener is needed at all, and it is the
        // component that refuses to touch a brake (see lib/index.js).
        // A call that is ALREADY cancelled never reaches the worker (the same check runs again after
        // the opener is awaited — the await is exactly where a human's Ctrl+Alt+Q can land).
        if (exec && exec.signal && exec.signal.aborted) {
          const err = new Error('not dispatched: this call was cancelled before dispatch')
          err.dshCycleRefusal = true
          throw err
        }
        if (ensureCycle && !stateOnly) {
          let opened = null
          try { opened = await ensureCycle(exec) } catch (e) {
            // An OWNERSHIP refusal is a VERDICT, not a hiccup: another session owns this machine
            // right now, so this call must fail loudly rather than drive anyway (lib/cycle.js tags
            // it; a failed *opener* keeps the old quiet path — the worker's own refusal follows).
            if (e && e.dshCycleRefusal) throw e
            if (log && typeof log.warn === 'function') log.warn(`cycle open failed: ${e.message}`)
          }
          // A VOIDED OPENING IS A REFUSAL, NOT A WARNING (integration gap, Codex review 2026-09-13).
          // Ignoring this return value let an op whose opening the exit had already cancelled go on
          // to be written to the worker — and the opener's `resume` may have cleared the record a
          // moment before the human ended the session again, so the worker had nothing left to refuse.
          // The same check runs on the cancellation signal, which can also fire while the opener is
          // awaited; both are checked at the point where the op would enter the worker, not earlier.
          if (opened && opened.voided) {
            const err = new Error(
              `not dispatched: ${opened.reason}. The computer-use cycle was ended while this call was ` +
              'opening it, so nothing was sent to the worker. Do not retry in this turn — a new cycle ' +
              'needs a new turn, and Ctrl+Alt+R is the human\'s.')
            err.dshCycleRefusal = true
            throw err
          }
          if (exec && exec.signal && exec.signal.aborted) {
            const err = new Error('not dispatched: this call was cancelled while the cycle was opening')
            err.dshCycleRefusal = true
            throw err
          }
        }
        // ---- THE ONLY HONEST PLACE TO SAY "THIS ACTUATION REACHED THE WORKER" (2026-09-16) ----------
        // Every refusal above this line THROWS (an ownership verdict, a voided opening, a cancellation),
        // and the brake/policy refusals live ABOVE the whole wrapper in `reg`. So this point — the last
        // statement before the tool body — is the one where "it will actually be dispatched" is true.
        // The turn-end card's recommendation is derived from exactly this (see the plugin's
        // `turnSituation`): a call that was denied, refused or cancelled must NOT claim the task was in
        // motion, and a call the human APPROVED high-risk must not be invisible either. An earlier version
        // marked it in `tools/pre-execute`, which runs BEFORE all of these, and produced both errors.
        // `hooks` IS OPTIONAL HERE, not just the member: `registerTools` may be called without one (a
        // registration-only probe does exactly that), and the earlier `hooks.onDispatch` form threw
        // `Cannot read properties of undefined` straight into the dispatch path.
        const invoke = async () => {
          syncObservationEpoch()
          if (usesInput(def.name, args) && cu.waitInputReady) await cu.waitInputReady()
          if (!releaseOnly && hooks?.assertOwnership) hooks.assertOwnership(exec)
          if (hooks && hooks.onDispatch) { try { hooks.onDispatch(exec) } catch { /* never break a dispatch for a log */ } }
          return def.name === 'computer_uia_act' ? inner(args, exec, step) : inner(args, exec)
        }
        const inputContext = { ...exec, ...hooks?.contextOf?.(exec), assertOwnership: () => hooks?.assertOwnership?.(exec) }
        const executeWithFeedback = async () => {
          const detail = hasFeedback ? selectFeedbackDetail(args?.feedback,
            config.actionFeedback === false ? 'none' : config.actionFeedbackDetail ?? 'compact') : null
          const out = await invoke()
          if (out === undefined || out === null) return out
          let observed = out
          if (hasFeedback && detail !== 'none' && !actionRefusal({ tool: def.name, args }, out) && !feedbackBlocked(exec)) {
            try {
              const policy = await feedbackPolicy(ctx, exec, true, { rules: config.feedbackRules, detail })
              if (policy.kind) {
                hooks?.assertOwnership?.(exec)
                const captured = await captureFeedback(exec, policy, { args, receipt: out, tool: def.name })
                observed = { ...out, ...captured, verification: out.verification ?? captured.verification }
              }
            } catch (error) {
              // Optional feedback cannot erase an input receipt or invite replay.
              observed = { ...out, observationError: String(error.message || error), verification: out.verification ?? feedbackVerification }
            }
          }
          const safe = lossless(observed)
          return safe === undefined ? null : safe
        }
        const result = cu.withInputContext ? await cu.withInputContext(inputContext, executeWithFeedback) : await executeWithFeedback()
        if (step && def.name === 'computer_uia' && !args.finish) return rememberStrictRead(step, args, exec, result)
        if (!canFinish || args.finish !== true || !result || typeof result !== 'object') return result
        // Release uses the existing owner and human pause checks. A release failure
        // must not mask a completed write or an observation the model still needs.
        let finishStatus = 'not released'
        if (!feedbackBlocked(exec)) {
          try {
            const release = await hooks.releaseCycle(exec, 'finished scoped background operation')
            if (release?.released || release?.alreadyReleased) finishStatus = 'released'
          } catch { finishStatus = 'unconfirmed' }
        }
        return { ...result, finishStatus }
      } catch (error) {
        // The native/local wait has already finished. Return an explicit continuation
        // checkpoint through normal tool output so the host does not end the task as an error.
        const continuation = handoffResult(error)
        if (!continuation || exec?.signal?.aborted || cu.stopped || cu.exited) throw error
        hooks?.assertOwnership?.(exec)
        return lossless(continuation)
      } finally {
        leave?.()
        if (hooks && hooks.onEnd) { try { hooks.onEnd(exec) } catch { /* never break a tool */ } }
      }
    }
    const definition = defineTool(def)
    if (register) register(definition)
    else ctx.tools.register(definition)
  }

  // Render helpers.
  //
  // BUG (2026-09-13, exposed by the very first call after deploying the rewrite): `out(json)`
  // handed the JSON helper straight to `render(a, v)`, so the ARGS OBJECT landed in `json`'s
  // second parameter — which is `cap` — and `String.slice(0, {})` coerces to `.slice(0, 0)`:
  // every tool using it returned an EMPTY string, silently. A render function takes (args, value)
  // and must ignore args; `outJSON()` is the only correct way to ask for the plain-JSON render.
  // build/test-renders.mjs now fails loudly if any registered tool renders empty.
  const TXT = (v, cap = 30_000) => [{ type: 'text', text: typeof v === 'string' ? v.slice(0, cap) : JSON.stringify(v ?? null, null, 1).slice(0, cap) }]
  const out = (render) => ({ schema: { type: 'object', additionalProperties: true }, render })
  const outJSON = () => out((a, v) => TXT(v))
  const outObservation = () => out((_a, value) => [{ type: 'text', text: JSON.stringify(value) }])

  // ---------------- observation ----------------
  reg({
    name: 'computer_shot',
    description: "Inspect the attached screenshot or follow view if path-only. KICKOFF: first computer_state {windows:true}. For foreground capture require computer_window activated:true. Stop if background capture requires activation. settled:false needs a fresh shot.",
    parameters: {
      hwnd: P('number', 'capture this visible window and return screenshotId for image-pixel actions'),
      region: P('string', 'crop "x,y,w,h" (default: whole screen)'),
      preset: P('string', 'taskbar'),
      png: P('boolean', 'PNG instead of JPEG'),
      wait: P('string', 'auto (default) | none'),
      delivery: P('string', 'auto (default) | path — path writes the file and returns its absolute path with no image block'),
    },
    output: out((a, v) => renderScreenshot(v)),
    isConcurrencySafe: () => false,
    timeoutMs: 30_000,
    execute: takeScreenshot,
  })

  reg({
    name: 'computer_ocr',
    description: "Read text as spatial rows with absolute screen centers. Start with hwnd alone; use a targeted crop only for ambiguous text. Partially overlapping window crops are clipped to its captured surface. No images.",
    parameters: {
      hwnd: windowParam,
      region: P('string', 'absolute x,y,w,h (default: target window or desktop)'),
      scale: P('number', 'optional OCR magnification: 1 or 2; default doubles small regions'),
    },
    output: out((_args, value) => [{ type: 'text', text: renderOcr(value) }]),
    isConcurrencySafe: () => false,
    timeoutMs: 30_000,
    execute: readOcr,
  })

  reg({
    name: 'computer_state',
    description: "Use windows:true for discovery. For known exact title and process, call computer_uia directly without activation. since returns fresh changes. Omit for full. snapshot retrieves a retained observation for this Agent.",
    parameters: {
      appQuery: P('string', 'search registered Start apps by name or AppID; includes matching visible windows'),
      hwnd: P('number', 'inspect one window, owned popups, work areas and sampled pixel receivers'),
      windows: P('boolean', 'windows only (no tree)'),
      depth: P('number', 'tree depth (default 6)'),
      since: P('string', 'base observation ID for changes; invalid base returns full'),
      snapshot: P('string', 'retrieve this full observation without capturing again'),
      offset: P('number', 'snapshot only: first row, zero-based'),
      limit: P('number', 'snapshot only: rows per array, 1–80'),
    },
    output: outObservation(),
    isConcurrencySafe: () => false,
    timeoutMs: 30_000,
    execute: observeState,
  })

  reg({
    name: 'computer_marks',
    description: "Cached UIA map with snapshot IDs. Reuse while unchanged; mark actions check window identity, geometry and sampled pixels. STALE_MARK requires refresh and reselecting the intended element. Refreshed IDs replace old IDs. uiaOnly pins identity by window+geometry when an animated neighbour keeps invalidating the pixel sample (the click-time occlusion check still applies).",
    parameters: {
      hwnd: P('number', 'window (default: active)'),
      shot: P('boolean', 'also return a marked-up screenshot path'),
      refresh: P('boolean', 'rebuild instead of reusing the cache'),
      uiaOnly: P('boolean', 'skip the sampled-pixel comparison; identity = window+geometry only'),
    },
    output: out((a, v) => {
      if (!v || !v.marks) return [{ type: 'text', text: 'no marks' }]
      const head = `marks ${v.count}${v.reused ? ' (cached)' : ''} hwnd=${v.hwnd}` + (v.annotatedShot ? `\nannotatedShot: ${v.annotatedShot}` : '')
      return [{ type: 'text', text: head + '\n' + v.marks.map(m => `${m.id} [${m.role}] (${m.center[0]},${m.center[1]}) ${m.name}`).join('\n') }]
    }),
    isConcurrencySafe: () => false,
    timeoutMs: 45_000,
    execute: readMarks,
  })

  reg({
    name: 'computer_uia',
    description: "Query hwnd plus role/name/exact id; returns controls and patterns. Scoped name/id queries also return target handles. since gives fresh changes; omit for full. snapshot retrieves a retained full result. at hit-tests. truncated:true is partial evidence. actions:true adds, per control, the actions that control actually supports plus a one-line argument summary and live capability values (scroll axes, view ids, value range).",
    parameters: {
      focused: P('boolean', 'with hwnd only: read the focused field and selection'),
      at: P('string', 'hit test at "x,y"'),
      hwnd: P('number', 'tree scope unless using windowTitle + process'),
      windowTitle: P('string', 'exact unique visible title, paired with process for a direct UIA read without activation or prior enumeration'),
      process: P('string', 'process basename with optional .exe, only with windowTitle'),
      role: P('string', 'Button | Edit | Hyperlink | TabItem | ...'),
      name: P('string', 'name substring'),
      id: P('string', 'exact AutomationId from UIA'),
      targets: P('boolean', 'target handles, default on for windowTitle or hwnd + name/id'),
      actions: P('boolean', 'per-control executable actions and their argument summary, derived from the patterns and states this control really reports (opt-in: costs several provider reads per element)'),
      limit: P('number', 'maximum matches, 1–80 (default 80)'),
      depth: P('number', 'tree depth, default 6; broader traversal needs anchor'),
      anchor: P('string', 'observed "x,y" inside hwnd; search only this element subtree'),
      maxNodes: P('number', 'scanned node cap, default 120; above 300 needs anchor'),
      budgetMs: P('number', 'soft traversal budget 100–5000 ms (default 1200); one provider call can exceed it'),
      since: P('string', 'base observation ID; repeat the same query'),
      snapshot: P('string', 'retrieve a retained full observation ID'),
      offset: P('number', 'snapshot only: first row, zero-based; limit bounds the page'),
    },
    output: outObservation(),
    isConcurrencySafe: () => false,
    timeoutMs: 45_000,
    execute: queryUia,
  })

  reg({
    name: 'computer_uia_act',
    description: "Act through UIA. Prefer an observed target handle; rebind:true permits unique identity/semantic recovery inside the same window. Or use hwnd + exact id. Ambiguous, changed or incomplete evidence refuses; verify readback. setScrollPercent takes horizontalPercent/verticalPercent (0-100, -1 keeps that axis); realize calls VirtualizedItemPattern and may invalidate the element; setCurrentView takes a viewId the control reports; selectText accepts selectionType select|cursor_before|cursor_after.",
    parameters: {
      hwnd: P('number', 'required window scope unless using an observed target'),
      backgroundOnly: P('boolean', 'setValue or invoke only. Require a verified background target. No fallback or focus restoration.'),
      name: P('string', 'element name substring'),
      id: P('string', 'exact AutomationId from UIA; scope with hwnd'),
      role: P('string', 'TabItem | Button | ListItem | ComboBox | Edit | MenuItem'),
      action: P('string', 'invoke | select | addToSelection | removeFromSelection | selectText | expand | collapse | toggle | setValue | focus | scrollIntoView | scroll (value: up/down/left/right) | setScrollPercent | realize | setCurrentView'),
      value: P('string', 'setValue: text or slider number; selectText: exact text to select; scroll: up/down/left/right; setCurrentView: viewId'),
      prefix: P('string', 'selectText: immediately preceding context for repeated text'),
      suffix: P('string', 'selectText: immediately following context for repeated text'),
      selectionType: P('string', 'selectText only: select (default) | cursor_before | cursor_after — collapses the SAME range to its start or end'),
      horizontalPercent: P('number', 'setScrollPercent: 0-100, or -1 to leave the horizontal axis unchanged'),
      verticalPercent: P('number', 'setScrollPercent: 0-100, or -1 to leave the vertical axis unchanged'),
      depth: P('number', 'tree depth, default 6; broader traversal needs anchor'),
      anchor: P('string', 'observed "x,y" inside hwnd; narrow selector search'),
      budgetMs: P('number', 'soft traversal budget 100–5000 ms (default 1200)'),
      target: P('string', 'opaque target from computer_uia; do not combine with selectors'),
      rebind: P('boolean', 'allow unique recovery if the observed native element was replaced'),
    },
    output: outJSON(),
    isConcurrencySafe: () => false,
    timeoutMs: 20_000,
    execute: actUia,
  })

  // ---------------- actuation ----------------
  reg({
    name: 'computer_click',
    description: "Click mark or screen coordinates; dx/dy offset either form. Mark IDs refer to an observed snapshot, not a moving target. STALE_MARK needs a fresh map and re-selection. Check returned focus and receiver.",
    parameters: {
      screenshotId: screenshotIdParam,
      hwnd: windowParam,
      x: P('number', 'coordinate pair, alternative to at'), y: P('number', 'coordinate pair'),
      mark: P('string', 'mark id, e.g. "M7" (preferred)'),
      at: P('string', '"x,y" instead of a mark'),
      dx: P('number', 'offset from the mark centre: +x px'),
      dy: P('number', 'offset from the mark centre: +y px'),
      button: P('string', 'left (default) | right | middle'),
      clicks: P('number', '1 | 2 (double) | 3 (triple)'),
      shift: P('boolean', 'hold SHIFT (range selection)'),
      ctrl: P('boolean', 'hold CTRL during the click (multi-select)'),
      durationMs: P('number', 'mouse button hold time in milliseconds, 20–2000'),
      verificationRegion: P('string', 'expected effect region "x,y,w,h" in screen pixels; may differ from click point; a change alone does not prove task success'),
      allowCovered: P('boolean', 'click a pixel owned by the target app\'s OWN embedded renderer (a descendant process of the target, e.g. a WeChat article panel); an unrelated window on top is still refused and the receipt says COVERED-UNRELATED'),
    },
    output: outJSON(),
    isConcurrencySafe: () => false,
    timeoutMs: 15_000,
    execute: clickTarget,
  })

  reg({
    name: 'computer_move',
    description: "Hover without clicking; returns Windows standard cursor evidence. Browser col-resize/row-resize or custom cursors may be unrecognized; unknown proves neither a handle hit nor a miss.",
    parameters: { at: P('string', '"x,y"', { required: true }) },
    output: outJSON(),
    isConcurrencySafe: () => false,
    timeoutMs: 15_000,
    async execute (args) {
      const p = pt(args.at)
      if (!p || p.x === undefined) throw new Error('at must be "x,y"')
      return cu.move(p.x, p.y)
    },
  })

  reg({
    name: 'computer_drag',
    description: "Drag measured screen points. Optional expectCursor checks a recognized Windows standard shape before button-down; browser/custom cursors may be unverifiable. Ground those handles independently. cursorCheck says matched or not-requested; ok is delivery, not layout success. Verify application geometry. Prefer computer_select for text.",
    parameters: {
      screenshotId: screenshotIdParam,
      from: P('string', '"M3" or "x,y"', { required: true }),
      to: P('string', '"M7" or "x,y"', { required: true }),
      expectCursor: P('string', 'Optional standard shape: resize | resize-ew | resize-ns | resize-nesw | resize-nwse | move | hand. Unknown refuses this check; omit only with independently verified target geometry/hit-test.'),
      hwnd: P('number', 'expected window at the drag start'),
    },
    output: outJSON(),
    isConcurrencySafe: () => false,
    timeoutMs: 15_000,
    execute: dragTarget,
  })

  reg({
    name: 'computer_scroll',
    description: "Wheel at a mark/point, or at the current pointer when at is omitted. Refresh marks after scrolling.",
    parameters: {
      screenshotId: screenshotIdParam,
      hwnd: windowParam,
      x: P('number', 'coordinate pair, alternative to at'), y: P('number', 'coordinate pair'),
      dir: P('string', 'up | down | left | right', { required: true }),
      at: P('string', 'scroll at "M3" or "x,y"'),
      lines: P('number', 'notches (default 3)'),
    },
    output: outJSON(),
    isConcurrencySafe: () => false,
    timeoutMs: 15_000,
    execute: scrollTarget,
  })

  reg({
    name: 'computer_select',
    description: "Click anchor, optionally scroll, then shift-click the end. Use measured points valid for each step.",
    parameters: {
      from: P('string', 'anchor "M3" or "x,y"', { required: true }),
      to: P('string', 'end "M7" or "x,y"', { required: true }),
      clicks: P('number', 'clicks on each end: 2 word | 3 block (default 1 caret)'),
      scroll: P('number', 'wheel notches between the ends (negative = up)'),
    },
    output: outJSON(),
    isConcurrencySafe: () => false,
    timeoutMs: 30_000,
    async execute (args) {
      const a = await cu.resolveTarget(pt(args.from))
      const b = await cu.resolveTarget(pt(args.to))
      return cu.selectRange({
        fromX: a.x, fromY: a.y, toX: b.x, toY: b.y,
        fromClicks: args.clicks, toClicks: args.clicks, scrollClicks: args.scroll,
      })
    },
  })

  reg({
    name: 'computer_key',
    description: "Press a key combo, e.g. ctrl+shift+t. Activate the target first; missing target or failed refocus refuses input.",
    parameters: { combo: P('string', 'e.g. "Control_L+a" or "KP_0"', { required: true }),
      hwnd: windowParam,
      durationMs: P('number', 'key hold time in milliseconds, 20–2000') },
    output: outJSON(),
    isConcurrencySafe: () => false,
    timeoutMs: 15_000,
    execute: keyTarget,
  })

  reg({
    name: 'computer_type',
    description: "Type into the focused field; target it first. CJK/long text uses paste. Check receiver/readback. Passwords require existing explicit consent and allowPassword.",
    parameters: {
      hwnd: windowParam,
      text: P('string', 'text to type', { required: true }),
      mode: P('string', 'unicode | paste (default: auto)'),
      expectTarget: P('string', 'observed UIA field that must still have keyboard focus'),
      allowPassword: P('boolean', 'human consented to typing a password'),
    },
    output: outJSON(),
    isConcurrencySafe: () => false,
    timeoutMs: 30_000,
    execute: typeField,
  })

  reg({
    name: 'computer_window',
    description: "For foreground capture or input, activate a known hwnd and require activated:true. Never activate for background work. Also supports minimize, maximize, restore, close, move. Failed activation stops a batch.",
    parameters: {
      hwnd: P('number', 'window handle', { required: true }),
      observe: P('boolean', 'after activation, return controls of the confirmed receiver'),
      op: P('string', 'activate (default) | minimize | maximize | restore | close | move'),
      rect: P('string', 'for move: "x,y,w,h"'),
      workHwnd: P('number', 'move target inside the work area of this observed window'),
    },
    output: outJSON(),
    isConcurrencySafe: () => false,
    timeoutMs: 15_000,
    execute: manageWindow,
  })

  reg({
    name: 'computer_clip',
    description: "Read the clipboard, or write text. Use only content needed for the task.",
    parameters: { text: P('string', 'text to put on the clipboard; omit to read') },
    output: out((a, v) => [{ type: 'text', text: JSON.stringify(v).slice(0, 10_000) }]),
    isConcurrencySafe: () => false,
    timeoutMs: 10_000,
    async execute (args) { return args.text === undefined ? cu.clipRead() : cu.clipWrite(args.text) },
  })

  // ---------------- launch ----------------
  // ONE call replaces the Win+R route (activate, combo, type, enter, verify): the worker resolves
  // the target with ShellExecute, so App Paths aliases (calc), shell: folders, URLs, folders and
  // document associations all work. The launch is a real actuation — brake checks, the status
  // halo (with a short self-expiring tail, because a launch returns in milliseconds) and the
  // audit trail all come from the worker op, not from this file.
  reg({
    name: 'computer_launch',
    description: 'Open an app/URL/folder/document in one call — replaces the Win+R route (activate, combo, type, enter). Aliases (calc), shell: folders, http/https URLs, absolute paths. Pass `args` to start an executable with arguments (a dedicated browser profile: target "…\\msedge.exe", args ["--user-data-dir=…", "--new-window", "<url>"]); each entry is one argument value, quoted once in the worker. Launched means the target reached the launcher, not that the app is ready; verify with computer_state.',
    parameters: {
      target: P('string', 'app alias (calc) | shell: folder | http/https URL | absolute path', { required: true }),
      args: P('array', 'optional argument values for an executable target, one array entry per argument (e.g. ["--user-data-dir=D:\\\\profiles\\\\job", "--new-window", "https://…"]); no shell quoting — spaces and backslashes are ordinary'),
      tailMs: P('number', 'how long to keep the status halo lit after the launch, 0–10000 ms (default 2500)'),
    },
    output: outJSON(),
    isConcurrencySafe: () => false,
    timeoutMs: 15_000,
    async execute (args) { return cu.launch(validateLaunchTarget(args.target), { args: validateLaunchArgs(args.args) }) },
  })

  // ---------------- focus before typing ----------------
  reg({
    name: 'computer_focus',
    description: 'Put keyboard focus on a FIELD and PROVE it before typing: clicks x,y, then reports the focused UIA control and whether a caret is provable there (OS caret, else a two-frame blink check). Typing follows the focused control, not the window — activating a dialog can leave focus in the document, where text is silently swallowed. Type only when verified:true.',
    parameters: {
      x: P('number', 'field centre x in screen pixels', { required: true }),
      y: P('number', 'field centre y in screen pixels', { required: true }),
      hwnd: P('number', 'target window; a modal dialog of the same app is accepted'),
      verifyCaret: P('boolean', 'when the OS reports no caret, fall back to a two-frame blink check (default true)'),
    },
    output: outJSON(),
    isConcurrencySafe: () => false,
    timeoutMs: 15_000,
    async execute (args) {
      return cu.focusField({
        x: args.x,
        y: args.y,
        ...(args.hwnd !== undefined ? { hwnd: args.hwnd } : {}),
        ...(args.verifyCaret !== undefined ? { verifyCaret: args.verifyCaret } : {}),
      })
    },
  })

  // ---------------- the agent asks ----------------
  reg({
    name: 'computer_ask',
    description: "Pause and ask one necessary question on the DSH chat card; no countdown. The human selects then confirms. ② 放你走 (recommended), a custom answer, dismissal or cancellation releases the ask brake; ① 让你停 keeps it until Ctrl+Alt+R. Inspect keepPause. Existing authorization needs no repeat question.",
    parameters: {
      question: P('string', 'the one short question to put in front of the human', { required: true }),
    },
    output: outJSON(),
    isConcurrencySafe: () => false,
    // THE TOOL'S DEADLINE IS A WEDGE DETECTOR, NOT A GUILLOTINE (merge-design.md §3, D2) — AND IT IS
    // ALSO THE CARD'S REAPER. Both halves matter, and the second one is measured
    // (merge-abort-evidence.md, V1 caveat):
    //
    //   * The host's timeout policy is COOPERATIVE: `deadline(exec.signal, timeoutMs, TOOL_TIMEOUT)`
    //     (dsh-tool-call-timeout-policy/lib/index.js:125, dsh-timeout/lib/index.js:63-72,
    //     `AbortSignal.any([upstream, timer.signal])`) aborts a signal, it does not cancel the body —
    //     the wrapper `await next()`s and substitutes a TOOL_TIMEOUT result only AFTER our promise
    //     settles (:129-131). So the `finally` in `core.ask()` always gets to release the brake.
    //   * But the signal it aborts is THE SAME ONE we hand to `ask({signal})`. So at T+1 h the human's
    //     CARD IS TORN DOWN, `ask` settles `ASK_ABORTED`, the brake is released, and only then does
    //     the policy replace the result with TOOL_TIMEOUT. That is correct behaviour, and it is why
    //     this number must stay far above any human answer time.
    //
    // THE HUMAN ASKED FOR "WAIT FOR THE ANSWER FOR EVER, NO TIMEOUT". This one line is where that
    // instruction is implemented as a one-hour compromise: a truly unbounded wait is permitted (omit
    // `timeoutMs` and the policy returns early at :124), but then a bug — an answerer that never
    // settles — hangs a turn with no ceiling and no `TOOL_TIMEOUT` breadcrumb. One hour is long
    // enough that no human answer is ever cut off at the card, and short enough that a genuine wedge
    // is diagnosable. It must stay ABOVE the core's own 15 s ask deadline, which is a literal and is
    // never derived from this one (G3). The old 75_000 was 60 s of worker-side countdown plus slack,
    // and its whole reason for existing is gone.
    timeoutMs: 3_600_000,
    async execute (args, exec) { return askQuestion(args, exec) },
  })

  // ---------------- flow ----------------
  reg({
    name: 'computer_wait',
    description: "Wait for idle, stable pixels or a pixel change. For pixel modes, pass an observed hwnd to exclude unrelated desktop animation. A change or timeout does not establish task success/failure; inspect before replaying a write.",
    parameters: {
      mode: P('string', 'idle (default) | stable | change'),
      timeoutMs: P('number', 'hard cap (default 5000/8000/6000 by mode)'),
      hwnd: P('number', 'observed window for stable/change; omit for the whole virtual desktop'),
    },
    output: outJSON(),
    isConcurrencySafe: () => false,
    timeoutMs: 35_000,
    async execute (args) {
      if (args.mode === 'stable') return cu.waitStable({ timeoutMs: args.timeoutMs, hwnd: args.hwnd })
      if (args.mode === 'change') return cu.waitChange({ timeoutMs: args.timeoutMs, hwnd: args.hwnd })
      return cu.waitForIdle({ timeoutMs: args.timeoutMs })
    },
  })

  reg({
    name: 'computer_batch',
    description: "Run actions serially to a checkpoint; failure or cancellation stops later steps. Reuse readback; auto adds one needed image or route-specific UIA state. Action ok does not verify the business result.",
    parameters: {
      actions: P('array', '[{tool:"computer_click", args:{mark:"M3"}}, ...]', { required: true }),
      shot: P('string', 'auto (default) | always | never; no automatic image after failure, cancel or pause'),
      delivery: P('string', 'auto (default) | path — the checkpoint keeps its absolute path but attaches no image'),
      receipt: P('string', 'full (default) | summary with indexed results via computer_state {snapshot,offset,limit}', { enum: ['full', 'summary'] }),
    },
    output: out((a, v) => {
      const { observation, actions, ...receipt } = v
      if (!receipt.actionsSnapshot && actions) receipt.actions = actions
      return [
        { type: 'text', text: JSON.stringify(receipt) },
        ...(observation ? v.feedback?.kind === 'state'
          ? [{ type: 'text', text: JSON.stringify({ observation }) }]
          : renderScreenshot(observation) : []),
      ]
    }),
    isConcurrencySafe: () => false,
    timeoutMs: 120_000,
    async execute (args, exec) {
      // Validate before any step runs: a bad delivery value must not be discovered only at the
      // checkpoint, after the actions have already been dispatched.
      const delivery = deliveryMode(args.delivery)
      if (args.receipt !== undefined && !['full', 'summary'].includes(args.receipt)) {
        throw new Error('receipt must be full or summary')
      }
      let automatic, feedback, lastContext = {}
      const detail = selectFeedbackDetail(args.feedback,
        config.actionFeedback === false ? 'none' : config.actionFeedbackDetail ?? 'compact')
      // Keep only the latest eligible frame's bytes until we know whether a checkpoint
      // supersedes it. All completed explicit captures have their own local file.
      let pendingFrame
      const captureStep = async input => {
        const stepDelivery = deliveryMode(input.delivery)
        const frame = await captureFile(input, exec)
        const pathOnly = delivery === 'path' || stepDelivery === 'path'
        pendingFrame = pathOnly ? undefined : frame
        screenshotPathOnly(frame.value, pathOnly ? 'delivery-path' : 'earlier-batch-image')
        return bindShot(frame, exec)
      }
      // Batch still observes once at its final checkpoint. Capture the actual
      // result coordinates without re-resolving potentially stale mark ids.
      const feedbackHandlers = Object.fromEntries(Object.entries({ ...HANDLERS, computer_shot: captureStep }).map(([name, handler]) => [name,
        async (input, context) => {
          const receipt = await handler(input, context)
          lastContext = { args: input, receipt, tool: name }
          return receipt
        }]))
      const result = await runBatch({ steps: args.actions, handlers: feedbackHandlers, signal: exec && exec.signal,
        stopped: () => cu.stopped || cu.exited, shot: args.shot, exec,
        assertOwnership: () => hooks?.assertOwnership?.(exec),
        screenshot: async () => {
          const policy = args.shot === 'always' ? { kind: 'image', detail: 'full', reason: 'explicit batch screenshot' }
            : await feedbackPolicy(ctx, exec, config.actionFeedback !== false || args.feedback !== undefined, { rules: config.feedbackRules, detail })
          if (feedbackBlocked(exec)) { feedback = { observationSkipped: 'cancelled-or-paused' }; return null }
          if (!policy.kind) { feedback = { feedback: policy, observationSkipped: policy.reason || 'disabled' }; return null }
          hooks?.assertOwnership?.(exec)
          if (policy.kind === 'state') { feedback = await captureFeedback(exec, policy, lastContext, delivery); return null }
          const captured = await captureFeedback(exec, policy, lastContext, delivery)
          const { observation, ...details } = captured
          if (details.feedback?.kind === 'state') { feedback = captured; return null }
          automatic = observation
          feedback = details
          if (!automatic) return null
          return automatic.path
        } })
      const checkpoint = feedback?.observation ?? automatic
      if (!checkpoint && pendingFrame) {
        await attachScreenshot(ctx, exec, pendingFrame.value, pendingFrame.bytes, {
          rules: config.feedbackRules, blocked: () => feedbackBlocked(exec),
        })
        bindShot(pendingFrame, exec)
      }
      const batch = { ...selectBatchScreenshot(result, checkpoint, feedback?.feedback?.kind), ...feedback }
      return prepareBatchReceipt(batch, args, actions => exec?.agent &&
        observations.publish(exec, 'state', ['batch-actions'], { actions }).observation)
    },
  })

  // ---------------- meta ----------------
  reg({
    name: 'computer_ctrl',
    description: 'hold requests stable page/pointer state between actions (breathing blue); free allows human use while observing (cyan). Neither blocks human takeover. After final verification, release ends desktop control while the conversation continues; leaving the desktop for another tool can also trigger an automatic lease expiry after the configured grace, so re-observe after it. stop raises a manual brake, released by human Ctrl+Alt+R; recover checks a temporary diagnostic pause; exit aborts. selftest/calibrate diagnose input; indicator controls the border; acknowledge accepts the skill receipt.',
    parameters: {
      action: P('string', 'backend | hold | free | release | clear_cache | selftest | calibrate | stop | exit | indicator | acknowledge | recover', { required: true }),
      why: P('string', 'reason recorded with a stop'),
      temporary: P('boolean', 'stop: explicitly agent-owned diagnostic pause, eligible for checked recovery; ordinary waits use computer_wait'),
      pauseId: P('string', 'recover: credential returned by an explicit temporary stop'),
      on: P('boolean', 'indicator: true = light, false = clear'),
      text: P('string', 'acknowledge: quote the exact phrase from windows-computer-use-plus before desktop control'),
    },
    output: out((a, v) => TXT(v.mode
      ? { mode: v.mode, inputPass: v.inputPass, maxErrorPx: v.maxErrorPx, visualAnchor: v.visualAnchor }
      : v)),
    isConcurrencySafe: () => false,
    timeoutMs: 30_000,
    async execute (args, exec) {
      switch (args.action) {
        case 'backend': return backendStatus(exec)
        case 'clear_cache': return { ...observations.clear(exec), desktopInput: false }
        case 'hold': return cu.indicator({ hold: true })
        case 'free': return cu.indicator({ hold: false })
        case 'release': return hooks.releaseCycle(exec, args.why)
        case 'stop': return !enhanced && args.temporary ? hooks.temporaryStop(exec, args.why) : cu.panic(args.why)
        case 'recover': return hooks.recover(exec, args.pauseId)
        // THE READ-RECEIPT (2026-09-13, human's rule: "未先读 skill 时拒绝驱动类 op"). The plugin's
        // tools/pre-execute gate refuses every DRIVING call until the session has produced the exact
        // phrase that exists only inside the computer-use skill; this action is how it is produced.
        // The gate validated `args.text` before this handler ran, so there is nothing to check here.
        case 'acknowledge': return { acknowledged: true, backend: backendStatus(exec) }
        // "exit" was advertised in the description above but NEVER WIRED here: the call fell
        // through to `default: selftest`, so computer_ctrl{action:"exit"} returned an input-path
        // health report instead of ending the session. The batch handler below always had it.
        case 'exit': return cu.exit(args.why)
        case 'calibrate': return cu.calibrate({})
        case 'indicator': return cu.indicator({ on: args.on !== false })
        // The `resume` ACTION IS GONE (2026-09-13). It used to call the core's cycle opener, which
        // un-latches Ctrl+Alt+Q — so a TOOL CALL could re-open a cycle the human had ended. A new
        // cycle is opened by the PLUGIN, never by an op the model can name: `ensureCycle` does it,
        // once per turn, on the first computer_* call that actually reaches the worker (and never
        // while a brake is up), while a pause is released only by the human's Ctrl+Alt+R.
        // Refusing LOUDLY matters: falling through to `default: selftest` would hand a stale
        // caller a health report it could read as a successful re-arm.
        case 'resume': throw new Error(
          'action "resume" no longer exists: no tool call may open or re-open a computer-use ' +
          'cycle. After Ctrl+Alt+Q the PLUGIN opens a new cycle on the first computer_* call of a ' +
          'later turn — you do not have to ask for it, and you cannot force it; a pause is released ' +
          'only by the human pressing Ctrl+Alt+R.')
        default: return cu.selfTest()
      }
    },
  })

  // Shared handlers so computer_batch can re-run any of the above.
  const HANDLERS = {
    computer_click: clickTarget,
    computer_move: (a) => { const p = pt(a.at); return cu.move(p.x, p.y) },
    computer_drag: dragTarget,
    computer_scroll: scrollTarget,
    computer_select: async (a) => {
      const f = await cu.resolveTarget(pt(a.from)); const t = await cu.resolveTarget(pt(a.to))
      return cu.selectRange({ fromX: f.x, fromY: f.y, toX: t.x, toY: t.y, fromClicks: a.clicks, toClicks: a.clicks, scrollClicks: a.scroll })
    },
    computer_key: keyTarget,
    computer_type: typeField,
    computer_window: manageWindow,
    computer_clip: (a) => (a.text === undefined ? cu.clipRead() : cu.clipWrite(a.text)),
    computer_launch: (a) => cu.launch(validateLaunchTarget(a.target), { args: validateLaunchArgs(a.args) }),
  computer_focus: (a) => cu.focusField({ x: a.x, y: a.y, ...(a.hwnd !== undefined ? { hwnd: a.hwnd } : {}), ...(a.verifyCaret !== undefined ? { verifyCaret: a.verifyCaret } : {}) }),
    computer_uia_act: actUia,
    computer_ask: (a, exec) => askQuestion(a, exec),
    computer_wait: (a) => a.mode === 'stable' ? cu.waitStable({ timeoutMs: a.timeoutMs, hwnd: a.hwnd })
      : a.mode === 'change' ? cu.waitChange({ timeoutMs: a.timeoutMs, hwnd: a.hwnd }) : cu.waitForIdle({ timeoutMs: a.timeoutMs }),
    // The observation tools and the meta tool were missing from this map, so a batch could not
    // take a screenshot: "unknown tool computer_shot" (reported 2026-09-12). The map must cover
    // the WHOLE surface — a caller should never have to know which subset happens to be wired.
    computer_ocr: readOcr,
    computer_state: observeState,
    computer_marks: readMarks,
    computer_uia: queryUia,
    computer_ctrl: (a, exec) => {
      switch (a.action) {
        case 'backend': return backendStatus(exec)
        case 'clear_cache': return { ...observations.clear(exec), desktopInput: false }
        case 'hold': return cu.indicator({ hold: true })
        case 'free': return cu.indicator({ hold: false })
        case 'release': return hooks.releaseCycle(exec, a.why)
        case 'stop': return a.temporary ? hooks.temporaryStop(exec, a.why) : cu.panic(a.why)
        case 'recover': return hooks.recover(exec, a.pauseId)
        case 'acknowledge': return { acknowledged: true, backend: backendStatus(exec) }
        case 'exit': return cu.exit(a.why)
        case 'calibrate': return cu.calibrate({})
        case 'indicator': return cu.indicator({ on: a.on !== false })
        // Same refusal as the tool path above: `resume` is not an action any more, and it must not
        // be reachable through computer_batch either.
        case 'resume': throw new Error(
          'action "resume" no longer exists: no tool call may open or re-open a computer-use ' +
          'cycle (the PLUGIN opens one on the first computer_* call of a later turn, and only the ' +
          'human\'s Ctrl+Alt+R releases a pause).')
        default: return cu.selfTest()
      }
    },
  }
}
