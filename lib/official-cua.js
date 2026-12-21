// The DSH Windows provider remains the only producer of native CUA requests and
// operation events. A raw "cua" call also goes through the tool pipeline when
// nested in a PTC program. Never interpret, rewrite or re-execute program text.
import { createFormTool } from './enhanced-form.js'
import { createApprovedReadTool, READ_TOOL } from './approved-read.js'
import { createWindowControls } from './window-controls.js'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { policyDecision } from './policy.js'
import { isDrivingCall } from './skill-gate.js'
import { backgroundRestriction, createProgress, registerPlusTools } from './cua-plus.js'

const reads = new Set(['getCapabilities', 'listApps', 'findApps', 'listWindows', 'getState',
  'listActions', 'getActionSchema', 'screenshot'])
const controls = new Map(Object.entries({
  getApp: 'computer_launch', launchApp: 'computer_launch', activate: 'computer_focus', show: 'computer_window',
  mouseMove: 'computer_move', click: 'computer_click', drag: 'computer_drag', scroll: 'computer_scroll',
  typeText: 'computer_type', paste: 'computer_type', pressKey: 'computer_key', sendKeyEvent: 'computer_key',
  toggleMouse: 'computer_click', setValue: 'computer_uia_act', selectText: 'computer_uia_act',
  invoke: 'computer_uia_act', performAction: 'computer_uia_act',
}))
const globalReads = new Set(['getCapabilities', 'listApps', 'findApps', 'getActionSchema'])
const checkForeground = new Set(['click', 'invoke', 'setValue', 'performAction', 'pressKey', 'selectText'])
const backgroundGuide = 'Use mouseMove without system input for live pointing. Check computer_ctrl backend after background input. Focus samples can miss activation. If foreground, report, verify and stop background work. Never replay a write.'
const self = /(?:^|[\\/])deepseek\s*harness(?:\.exe)?$/i
const fail = (code, reason) => Object.assign(new Error(code + ': ' + reason), { code, outcome: 'not-dispatched' })
const deny = reason => ({ kind: 'deny', reason })
const hash = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex')
const heldId = (method, params) => JSON.stringify([method, params.appHandle, params.windowId ?? null,
  method === 'toggleMouse' ? params.mouseButton : String(params.key).toLowerCase()])

export function classifyCua (args) {
  const method = args?.method, p = args?.params
  if (!p || typeof p !== 'object' || Array.isArray(p) || (!reads.has(method) && !controls.has(method)))
    throw fail('CUA_UNKNOWN_OPERATION', 'Review this DSH operation before enabling it.')
  const release = (method === 'sendKeyEvent' || method === 'toggleMouse') && p.direction === 'up'
  const down = (method === 'sendKeyEvent' || method === 'toggleMouse') && p.direction === 'down'
  return { method, params: p, tool: controls.get(method), read: reads.has(method), release, down,
    global: globalReads.has(method), selection: method === 'getApp',
    held: release || down ? heldId(method, p) : null }
}

export function officialPolicy (op, config, env) {
  if (op.read || op.release) return { kind: 'allow' }
  const risk = config.strictBackground && backgroundRestriction(op)
  if (risk) return deny(risk)
  if (config.dryRun) return deny('Dry run: no official input or application launch is permitted.')
  const p = op.params
  // Keep credentials, text, selectors, screenshots and program source out of diagnostic records.
  if (op.selection && self.test(String(p.selector).trim())) return deny('Use the protected local host workflow for DSH itself.')
  let tool = op.tool, args = {}
  if (tool === 'computer_launch') args = { target: op.selection ? p.selector : 'application.exe' }
  if (tool === 'computer_key') {
    const mods = (p.modifiers ?? []).map(m => ({ control: 'ctrl', option: 'alt', command: 'win' }[m] || m))
    args = { combo: [...mods, p.key].join('+') }
    // Unknown platform key dialects must never reduce the approval requirement.
    if (op.down || /^(?:del|delete|backspace|return|enter|f4)$/i.test(p.key)) {
      tool = 'computer_window'; args = { op: 'close' }
    }
  }
  if (['setValue', 'typeText', 'paste'].includes(op.method)) {
    // The provider's opaque element IDs cannot prove that this is a public field.
    tool = 'computer_type'; args = { allowPassword: true }
  }
  if (op.method === 'performAction' && /close|quit|delete|remove|destroy/i.test(p.action)) {
    tool = 'computer_window'; args = { op: 'close' }
  }
  const decision = policyDecision(tool, args, config.automationMode, env)
  if (decision.kind === 'ask') return { kind: 'ask', reason: 'Windows CUA: confirm ' + op.method + ' in the selected application.' }
  return decision
}

export function createCuaCoordinator ({ cu, config, hooks, ensureCycle, checkSkill, approval, audit, provider, available, claimOf, authorizeWindow, formTool, readTool,
  endedInTurn = () => cu.exited, diagnosticOwner = () => false }) {
  const permits = new WeakMap()
  const sessions = new WeakMap()
  // A host cancellation at the consent card has no execute callback.
  // Reserve here, and clear only after a confirmed app or a new turn.
  const selections = new Map()
  // Independently approved reads can only be chosen as the initial path.
  // A denied, pending or even successful official selection is never a
  // reason to cross over to a local desktop reader in the same turn.
  const officialTurns = new Map()
  const retiredReaders = new WeakSet()
  let directRead
  const scope = exec => {
    const claim = claimOf?.(exec)
    return { key: claim?.sessionKey ?? exec?.agent, turn: claim?.turn ?? 0 }
  }
  const pending = ({ key, turn }) => {
    const ticket = selections.get(key)
    if (ticket && ticket.turn < turn) selections.delete(key)
    return selections.get(key)
  }
  const stopSelection = 'Official app access was not confirmed. Stop this turn. Do not retry or use another route. Ask the user to continue in a new turn.'
  const noSelection = 'CUA_SELECTION_INCOMPLETE: ' + stopSelection
  const safeControl = (name, args) => name === 'computer_ask' || (name === 'computer_ctrl' &&
    ['release', 'stop', 'exit', 'acknowledge', 'backend', 'clear_cache', 'recover'].includes(args?.action))
  const localBlocked = (name, args, exec) => !safeControl(name, args) && pending(scope(exec)) ? noSelection : undefined
  let official = null, locals = 0, closed = false, heldOwner = null, localRevision = 0
  const stamp = () => JSON.stringify([localRevision, cu.workerGeneration, cu.cooperation?.inputEpoch])
  const state = agent => {
    if (!sessions.has(agent)) sessions.set(agent, { apps: new Map(), selected: new Map(), held: new Set(), last: null, count: 0 })
    return sessions.get(agent)
  }
  const report = (event, exec) => {
    try {
      const session = claimOf?.(exec)?.sessionKey
      audit?.(session ? { ...event, session } : event)
    } catch {}
  }
  // A terminal exit is scoped to the owning turn. A previous turn's exit may
  // still be latched until the next drive. Discovery never reopens a cycle.
  const readBlocked = exec => {
    if (closed || cu.disposed || cu.secureDesktop || endedInTurn(exec))
      return 'Desktop control is unavailable or this turn has ended. Stop now.'
    if (cu.stopped && !diagnosticOwner(exec)) return 'Desktop control is stopped. No further observations are allowed.'
    return hooks.askBlocked?.('computer_state')
  }
  const interrupted = () => Object.assign(new Error('CUA_INTERRUPTED: Control changed before the provider completed. Stop now. The effect is unconfirmed. Do not replay the operation.'),
    { code: 'CUA_INTERRUPTED', outcome: 'unconfirmed' })
  // The standby has no desktop lease or hooks. An approved getApp must
  // acquire both through the ordinary ownership and input readiness checks.
  let standby
  const inventories = new WeakMap()
  function cancelInventory (agent) {
    if (!standby || (agent && standby.agent !== agent)) return
    const current = standby
    standby = undefined
    current.cancel()
  }
  function cancelReadStandby (agent) {
    if (standby?.readMatch) cancelInventory(agent)
  }
  function prepareInventory (exec, readMatch) {
    if (!formTool || typeof cu.prewarmWorker !== 'function' || closed || config.dryRun || (!readMatch && config.automationMode === 'read-only') ||
        cu.ready || cu.proc || cu.stopped || cu.exited || cu.secureDesktop || cu.disposed || cu.retirement ||
        cu.workerStateInvalid || cu.workerGeneration || cu.cooperation?.active || locals || heldOwner || official ||
        !exec.agent || checkSkill(exec) || readBlocked(exec) || pending(scope(exec))) return
    const { key, turn } = scope(exec)
    const at = Date.now()
    if (readMatch && (!canReadWindow(exec) || !readMatch())) return
    if (standby && standby.readMatch === readMatch && standby.agent === exec.agent && standby.key === key && standby.turn === turn &&
        !standby.signal.aborted && at >= standby.at && at - standby.at < 10000) return
    cancelInventory()
    try {
      const {agent, signal} = exec
      const current = () => {
        const owner = scope(exec)
        const age = Date.now() - at
        return standby?.signal === signal && exec.agent === agent && !signal.aborted &&
          age >= 0 && age < 10000 && owner.key === key && owner.turn === turn &&
          !locals && !heldOwner && !official && !pending(owner) && !checkSkill(exec) && !readBlocked(exec) &&
          (!readMatch || (canReadWindow(exec) && readMatch()))
      }
      const cancel = cu.prewarmWorker({signal, current})
      if (typeof cancel === 'function') standby = {agent, key, turn, at, signal, cancel, readMatch}
    } catch { /* normal cold start is still available */ }
  }
  function recentRunning (exec, op) {
    if (!formTool || !op.selection || op.method !== 'getApp' || config.desktopMode === 'standalone') return false
    const entry = inventories.get(exec.agent)
    if (!entry || !committed.has(entry) || entry.seq !== cu.stateSeq) return false
    const owner = scope(exec), age = Date.now() - entry.at
    return owner.key === entry.key && owner.turn === entry.turn && age >= 0 && age < 10000 &&
      entry.running.get(op.params.selector) === true
  }
  const progress = createProgress({ cu, config, stamp, scope, readBlocked, provider, pending, available })
  // Additional local window operations are available only to a host which can
  // independently authorize this exact native target. The public cua bridge
  // cannot mint the grant, submit JS or start another worker.
  const windows = new WeakMap()
  // Only the final tool result can validate a provider receipt. A late
  // cancellation, transformed result or denied postcondition invalidates it.
  const receipts = new WeakMap(), committed = new WeakSet()
  function settleFormAccess (exec,result) {
    const item = receipts.get(exec)
    receipts.delete(exec)
    if (!item || item.token !== exec.token || item.agent !== exec.agent ||
        exec.signal.aborted || result?.isError || !result?.value) return
    if (item.hash === hash(result.value)) committed.add(item.ref)
  }
  function track (exec,value,ref) {
    receipts.set(exec,{token:exec.token,agent:exec.agent,ref,hash:hash(value)})
  }
  // Keep only the latest complete official state per Agent. Low-entropy
  // numeric labels are keyed in memory and never exported to the worker.
  const cellKey = formTool && randomBytes(32)
  const cellDigest = digits => createHmac('sha256',cellKey).update(digits).digest('hex')
  function rememberCells (exec,s,params,value,ticket,observed,seq) {
    const {appHandle,windowId} = params
    const selected = s.selected.get(appHandle)
    const record = windows.get(exec.agent)?.get(appHandle)
    const win = record?.ids.get(windowId)
    if (!win || !selected || !committed.has(selected) || !committed.has(record) ||
        selected.owner.key !== ticket.key || selected.owner.turn !== ticket.turn ||
        record.ticket.key !== ticket.key || record.ticket.turn !== ticket.turn ||
        record.seq !== seq || seq !== cu.stateSeq || record.observed !== observed || stamp() !== observed ||
        params.showDiff || !value || value.appHandle !== appHandle || value.windowId !== windowId ||
        typeof value.snapshotId !== 'string' || !value.snapshotId || value.truncated !== false ||
        (value.hasUnreadableElements !== undefined && value.hasUnreadableElements !== false) ||
        typeof value.tree !== 'string' || !Array.isArray(value.windows)) return
    const matches = value.windows.filter(w => w?.windowId === windowId)
    if (matches.length !== 1 || matches[0].title !== win.title || matches[0].appName !== win.appName) return
    const cells = new Map()
    for (const match of value.tree.matchAll(/^[ \t]*(?:-[ \t]+)?\[[^\]\r\n]{1,128}\] Other "([0-9]{1,4096})"(?=[ \t\r\n]|$)/gm)) {
      const digest = cellDigest(match[1])
      cells.set(digest,!cells.has(digest))
      if (cells.size > 256) return
    }
    if (!cells.size) return
    const ref = Object.freeze({})
    s.source = {appHandle, windowId, selected, title:win.title, appName:win.appName,
      key:ticket.key, turn:ticket.turn, seq, observed, at:Date.now(), cells, ref}
    track(exec,value,ref)
  }
  function sourceReceipt (exec,s,session,p) {
    const source = s.source
    if (!source || source.windowId !== p.sourceWindowId || source.key !== session.key ||
        source.turn !== session.turn || !committed.has(source.ref) || source.seq !== cu.stateSeq ||
        source.observed !== stamp() || s.apps.get(source.appHandle) !== source.observed ||
        s.selected.get(source.appHandle) !== source.selected) return
    const record = windows.get(exec.agent)?.get(source.appHandle)
    const win = record?.ids.get(source.windowId)
    const age = Date.now() - source.at
    if (!win || !committed.has(record) || win.title !== source.title || win.appName !== source.appName ||
        record.ticket.key !== session.key || record.ticket.turn !== session.turn ||
        record.seq !== source.seq || record.observed !== source.observed || age < 0 || age >= 60000 ||
        source.cells.get(cellDigest(p.value)) !== true) return
    return source.ref
  }
  function rememberWindows (agent, handle, value, ticket, observed, seq, exec) {
    if (seq !== cu.stateSeq || observed !== stamp()) return
    if (!authorizeWindow || !Array.isArray(value)) return
    const map = windows.get(agent) || new Map()
    const ids = new Map()
    for (const item of value) {
      if (typeof item?.windowId !== 'string' || !/^[1-9]\d*$/.test(item.windowId)) continue
      ids.set(item.windowId, ids.has(item.windowId) ? null : Object.freeze({
        windowId: item.windowId, appName: item.appName, title: item.title }))
    }
    map.set(handle, { ids, ticket, observed, seq, time: Date.now() })
    windows.set(agent, map)
    if (formTool) track(exec,value,map.get(handle))
  }
  // Only a window from this Agent's actual getApp and listWindows receipts
  // can participate in the separate Windows form permission flow.
  function formWindow (exec, p) {
    if (!formTool || !exec.agent || closed || official || heldOwner || (locals && localOwner !== exec) ||
        !cu.ready || cu.stopped || cu.exited || cu.disposed || cu.retirement || cu.cooperation?.active ||
        provider() !== 'dsh-cua' || !available?.(exec.agent) || readBlocked(exec)) return
    const session = scope(exec), s = sessions.get(exec.agent)
    const record = windows.get(exec.agent)?.get(p.appHandle)
    const win = record?.ids.get(p.windowId), key = s?.selected.get(p.appHandle)
    const age = Date.now() - record?.time
    if (!key || !win || !committed.has(key) || !committed.has(record) || !(age >= 0 && age < 60000) || pending(session) ||
        s.last?.outcome === 'unconfirmed' || record.seq !== cu.stateSeq || record.observed !== stamp() ||
        s.apps.get(p.appHandle) !== stamp() || key.owner.key !== session.key ||
        record.ticket.key !== session.key || record.ticket.turn !== session.turn ||
        (p.action && progress.restrict(exec,{method:'performAction',params:p}))) return
    const source = p.sourceWindowId === undefined ? undefined : sourceReceipt(exec,s,session,p)
    if (p.sourceWindowId !== undefined && !source) return
    return {key, selector:key.selector, title:win.title, stamp:record.observed, record, source}
  }
  let localOwner
  function noteOfficial (exec) {
    if (!readTool || !exec.agent || retiredReaders.has(exec.agent)) return
    cancelReadStandby(exec.agent)
    const {key,turn} = scope(exec)
    if (!Number.isSafeInteger(turn)) return
    officialTurns.set(key, Math.max(turn,officialTurns.get(key) ?? -1))
    state(exec.agent).officialKey = key
  }
  function canReadWindow (exec) {
    if (!readTool || !exec.agent || retiredReaders.has(exec.agent) || closed || official || heldOwner ||
        (locals && (locals !== 1 || directRead?.exec !== exec)) ||
        config.dryRun || cu.stopped || cu.disposed || cu.retirement || cu.workerStateInvalid || cu.cooperation?.active ||
        provider() !== 'dsh-cua' || !available?.(exec.agent) || readBlocked(exec)) return false
    const owner = scope(exec)
    return !pending(owner) && (officialTurns.get(owner.key) ?? -1) < owner.turn &&
      sessions.get(exec.agent)?.last?.outcome !== 'unconfirmed'
  }
  function stopRead (owner) {
    const prior = selections.get(owner.key)
    if (!prior || prior.turn <= owner.turn) selections.set(owner.key, {key:owner.key, turn:owner.turn})
  }
  async function readWindow (exec, run) {
    if (!canReadWindow(exec) || directRead || locals || localOwner) throw interrupted()
    const owner = scope(exec), agent = exec.agent, cancel = new AbortController()
    const signal = AbortSignal.any([exec.signal, cancel.signal])
    directRead = { exec, agent, cancel }
    locals++
    let started = false
    const check = () => {
      signal.throwIfAborted()
      const current = scope(exec)
      if (exec.agent !== agent || owner.key !== current.key || owner.turn !== current.turn ||
          !canReadWindow(exec) || cu.exited) throw interrupted()
      hooks.assertOwnership(exec)
    }
    const interrupt = () => cancel.abort()
    const handoff = () => { if (cu.cooperation?.active) interrupt() }
    const events = ['panic','exit','dead','secure','input-cancel']
    try {
      for (const event of events) cu.on(event,interrupt)
      cu.on('handoff',handoff)
      hooks.onStart(exec); started = true
      if ((await ensureCycle(exec))?.voided) throw interrupted()
      check()
      return await cu.withInputContext({ ...hooks.contextOf(exec), signal, assertOwnership:check }, async () => {
        if (standby && (standby.agent !== agent || standby.key !== owner.key || standby.turn !== owner.turn ||
            standby.signal.aborted || Date.now() < standby.at || Date.now() - standby.at >= 10000 ||
            (standby.readMatch && !standby.readMatch(exec.arguments)))) cancelInventory()
        try { await cu.promoteWorker?.({signal,assertOwnership:check}) }
        finally { cancelInventory() }
        check()
        const result = await run(check,signal)
        check()
        return result
      })
    } catch (error) {
      stopRead(owner)
      throw error
    } finally {
      for (const event of events) cu.off(event,interrupt)
      cu.off('handoff',handoff)
      directRead = undefined
      locals--
      if (started) hooks.onEnd(exec)
    }
  }
  function authorizeBound (exec, request) {
    const agent = exec.agent, session = scope(exec), s = sessions.get(agent)
    const record = windows.get(agent)?.get(request.appHandle)
    const win = record?.ids.get(String(request.windowId))
    const age = Date.now() - record?.time
    if (!win || localOwner !== exec || pending(session) || official || heldOwner || locals !== 1 ||
        closed || config.dryRun || !agent || exec.signal?.aborted || checkSkill(exec) ||
        readBlocked(exec) || provider() !== 'dsh-cua' || record.seq !== cu.stateSeq || record.observed !== stamp() || !available?.(agent) ||
        record.ticket.key !== session.key || record.ticket.turn !== session.turn || !(age >= 0 && age < 60000) ||
        s?.apps.get(request.appHandle) !== stamp()) return
    const authorized = authorizeWindow(exec, request, win)
    if (authorized?.session !== session.key || authorized?.turn !== session.turn) return
    return authorized
  }
  const controls = typeof authorizeWindow === 'function' && createWindowControls({cu, authorize: authorizeBound})
  async function windowControls (exec, params) {
    if (!controls || !exec.agent || !exec.signal || localOwner || official || heldOwner || locals || closed ||
        !cu.ready || cu.disposed || cu.retirement || cu.stopped || cu.exited || cu.secureDesktop || cu.cooperation?.active)
      throw fail('CUA_WINDOW_UNAVAILABLE','A live, authorized window and an idle desktop are required.')
    exec.signal.throwIfAborted()
    const write = Object.hasOwn(params, 'action')
    const agent = exec.agent
    locals++; localOwner = exec
    let started = false
    try {
      if (write || formTool) {
        hooks.onStart(exec); started = true
        if (formTool && (await ensureCycle(exec))?.voided) throw interrupted()
        if (write && hooks.askBlocked?.('computer_uia_act')) throw fail('CUA_BLOCKED','Local input unavailable.')
      }
      const assertOwnership = () => {
        exec.signal.throwIfAborted()
        if (closed || localOwner !== exec || exec.agent !== agent || readBlocked(exec) || cu.cooperation?.active)
          throw interrupted()
        hooks.assertOwnership(exec)
      }
      assertOwnership()
      return await cu.withInputContext({ ...hooks.contextOf(exec), signal:exec.signal, assertOwnership },
        async () => {
          if (formTool) await formTool.bindWindow(exec,assertOwnership)
          return write ? controls.act(exec,params) : controls.read(exec,params)
        })
    } finally {
      if (write) {
        progress.invalidate()
        cu.officialRevision = (cu.officialRevision || 0) + 1
        cu.lastMarks = []; cu.lastMarkFrame = null
      }
      locals--; localOwner = null
      if (started) hooks.onEnd(exec)
    }
  }
  const backend = (exec, { withManual = false } = {}) => {
    const entry = available?.(exec?.agent) ?? null
    const record = exec?.agent && sessions.get(exec.agent)
    const registered = provider?.() === 'dsh-cua'
    const ready = registered && !!entry
    return {
      primary: ready ? 'dsh-cua' : 'unavailable', entry: ready ? entry : null,
      providerRegistered: registered, specialist: ['computer_checkpoint','computer_window_ocr',...(formTool ? ['computer_window_controls'] : []),...(readTool ? [READ_TOOL] : [])], automaticReplay: false,
      desktopMode: 'enhanced', strictBackground: !!config.strictBackground,
      input: heldOwner ? 'official-held' : official ? 'official' : locals ? 'community' : 'idle',
      completed: record?.count ?? 0, last: record?.last ?? null,
      // Only suppress redundant instructions alongside the full manual.
      // Keep all warnings, previous action details and permission stops.
      guide: pending(scope(exec)) ? noSelection
        : withManual && ready && !config.strictBackground && !record?.last ? undefined
        : ready ? 'Read the official computer-use skill and start with ' + entry + ' as follows. ' +
          (entry === 'cua_run_code'
            ? 'Use the supplied cua object inside cua_run_code. Group needed independent reads in one program. Await each in order, verify access and window identity, and stop on the first error or ambiguity. Keep writes separate.'
            : 'Initialize the cua bridge as described by this host.') +
          (readTool ? ' For a read-only document with exact HWND and PID from a verified window reference, you may start with computer_window_read instead. It requires separate one-use approval. ' : '') +
          ' For official operations discover first. Request getApp once per app if needed. Without confirmed access stop this turn. Check the window, observe, act once and read back. ' +
          (formTool ? 'For background WinForms list the selected app windows, then use computer_window_controls with appHandle and windowId. ' : '') +
          backgroundGuide + ' Never switch on denial, interruption or uncertain delivery.' +
          (config.strictBackground ? ' Strict background requires a running app from listApps and an explicit background window. No typeText, paste or scroll.' : '')
        : registered ? 'Official tools are unavailable to this Agent. Check the preset. No local fallback.'
          : 'Official Computer Use provider is unavailable. Check the built-in Computer Use setting. No local fallback.',
    }
  }
  // Acquired before any asynchronous wait. Legacy batches retain one reservation
  // for their entire execution. Manual stop, exit and cleanup always stay reachable.
  function enterLocal (name, args, exec) {
    if (safeControl(name, args)) return
    if (localBlocked(name, args, exec)) throw fail('CUA_SELECTION_INCOMPLETE', stopSelection)
    if (closed || official || heldOwner || directRead) throw fail('CUA_BUSY', 'The desktop still has an operation or held input. Wait for completion and re-observe.')
    if (isDrivingCall(name, args)) localRevision++
    locals++
    let live = true
    return () => { if (live) { locals--; live = false } }
  }
  function preflight (exec) {
    try {
      permits.delete(exec)
      if (!globalReads.has(exec.arguments?.method)) noteOfficial(exec)
      if (closed || !exec.agent || !exec.signal || provider?.() !== 'dsh-cua')
        return deny('CUA requires a live Agent and the registered DSH provider.')
      const op = classifyCua(exec.arguments)
      if (directRead && !op.global && !op.release)
        return deny('An independently approved document read is in progress. Stop before selecting another route.')
      const s = state(exec.agent)
      if (formTool && (op.method === 'getState' || !op.read)) s.source = undefined
      const owner = scope(exec)
      const refusal = progress.restrict(exec, op)
      if (refusal) return deny(refusal)
      if (!op.global && !op.release && pending(owner)) {
        report({ method: op.method, stage: 'selection', decision: 'deny' }, exec)
        return deny(noSelection)
      }
      if (op.release) {
        if (heldOwner !== exec.agent || !s.held.has(op.held)) return deny('CUA release does not match an input held by this Agent.')
      } else {
        if (!op.global && !op.selection && !s.apps.has(op.params.appHandle))
          return deny('Select the application in this Agent using cua.getApp before using its handle.')
        const blocked = op.read ? readBlocked(exec) : checkSkill(exec) || hooks.askBlocked?.(op.tool)
        if (blocked) return deny(blocked)
      }
      const env = op.read || op.release ? undefined : approval(exec)
      const decision = officialPolicy(op, config, env)
      if (!op.read) report({ method: op.method, stage: 'policy', decision: decision.kind }, exec)
      if (op.selection && decision.kind !== 'deny') selections.set(owner.key, owner)
      if (decision.kind !== 'deny') permits.set(exec, { agent: exec.agent, fingerprint: hash(exec.arguments),
        stateSeq: cu.stateSeq, read: op.read, release: op.release, owner, selection: op.selection, global: op.global })
      return decision
    } catch { return deny('CUA policy validation failed. No operation was dispatched.') }
  }
  function check (exec) {
    const item = permits.get(exec)
    if (closed || !item || item.agent !== exec.agent || item.fingerprint !== hash(exec.arguments) || provider?.() !== 'dsh-cua')
      return 'Official CUA request was not checked or changed after approval. Prepare a new call.'
    if (!item.release && item.stateSeq !== cu.stateSeq)
      return 'Desktop control changed while the request was waiting. Discard this call.'
    if (!item.release && !item.global) {
      const owner = scope(exec)
      if (owner.key !== item.owner.key || owner.turn !== item.owner.turn ||
          pending(owner) !== (item.selection ? item.owner : undefined)) return noSelection
    }
    if (item.read) return readBlocked(exec) || undefined
  }
  function forget (agent) {
    if (directRead?.agent === agent) directRead.cancel.abort()
    if (readTool && agent && typeof agent === 'object') {
      retiredReaders.add(agent)
      officialTurns.delete(sessions.get(agent)?.officialKey)
    }
    cancelInventory(agent)
    inventories.delete(agent)
    windows.delete(agent)
    progress.forget(agent)
    sessions.delete(agent)
    selections.delete(agent)
    if (agent && heldOwner === agent) heldOwner = null
    if (agent && official?.agent === agent) official.cancel.abort()
  }
  async function dispatch (exec, next) {
    const invalid = check(exec)
    if (invalid) throw fail('CUA_NOT_CHECKED', invalid)
    const ticket = permits.get(exec).owner
    permits.delete(exec)
    const op = classifyCua(exec.arguments), agent = exec.agent, s = state(agent)
    const fingerprint = hash(exec.arguments)
    exec.signal.throwIfAborted()
    // Concurrent discovery is allowed, but its result is subject to the same
    // stop / exit fence as window-specific queries.
    if (!op.global && (official || locals || (heldOwner && heldOwner !== agent)))
      throw fail('CUA_BUSY', 'Another desktop operation is still active. Do not retry an uncertain input.')
    const cancel = new AbortController()
    const original = exec.signal
    const slot = { cancel, agent }
    if (!op.global) official = slot
    let started = false, sent = false, confirmed = false, result, foreground
    const handle = op.params.appHandle
    const hwnd = Number(op.params.windowId)
    const sample = async generation => {
      if (!generation || cu.workerGeneration !== generation || !cu.ready || cu.retirement || cu.stopped ||
          cu.secureDesktop || cu.exited || closed || exec.signal.aborted || !Number.isSafeInteger(hwnd) ||
          hwnd <= 0 || hwnd > 0x7fffffff || typeof cu.call !== 'function') return null
      try {
        const valid = () => {
          if (cu.workerGeneration !== generation || cu.retirement || !cu.ready || cu.stopped || cu.exited ||
              cu.secureDesktop || closed || exec.signal.aborted) throw interrupted()
          if (op.read) {
            if (readBlocked(exec)) throw interrupted()
          } else hooks.assertOwnership(exec)
        }
        valid()
        // Read only the foreground HWND for comparison. Never retain titles or request refocus.
        const f = await cu.call('focus', { expectHwnd: hwnd, refocus: false, strictHwnd: true }, 400, false, valid)
        valid()
        return f?.hwnd > 0 ? Number(f.hwnd) === hwnd : null
      } catch { return null }
    }
    let sampleGeneration, before
    const checkBinding = () => {
      if (op.selection || op.global) return
      if (!s.apps.has(handle)) throw fail('CUA_APP_STALE', 'Select the target application again.')
      if (op.release && (!s.held.has(op.held) || heldOwner !== agent))
        throw fail('CUA_RELEASE_STALE', 'The held input has already been released.')
      if (!op.read && !op.release && s.apps.get(handle) !== stamp())
        throw fail('CUA_REOBSERVE', 'Control changed. Read the application windows or current UI again before acting.')
    }
    const stop = () => cancel.abort()
    const secure = () => { if (cu.secureDesktop) stop() }
    const human = () => { if (cu.cooperation?.active && !op.selection) stop() }
    const watch = [['panic', stop], ['exit', stop], ['dead', stop], ['input-cancel', stop], ['secure', secure], ['handoff', human]]
    try {
      checkBinding()
      if (!op.release) {
        exec.signal = AbortSignal.any([original, cancel.signal])
        for (const [event, listener] of watch) cu.on(event, listener)
      }
      if (!op.read && !op.release) {
        hooks.onStart(exec); started = true
        const opened = await ensureCycle(exec)
        if (opened?.voided) throw fail('CUA_CYCLE_ENDED', 'Control ended while the operation was opening.')
        const assertOwnership = () => hooks.assertOwnership(exec)
        const ready = () => {
          exec.signal.throwIfAborted()
          assertOwnership()
          if (closed || cu.disposed || cu.stopped || cu.exited || cu.secureDesktop || hooks.askBlocked?.(op.tool))
            throw fail('CUA_BLOCKED', 'Desktop control is paused or no longer available.')
        }
        ready()
        const ctx = { ...hooks.contextOf(exec), assertOwnership, signal: exec.signal }
        // A fresh read can occur between a clean retirement and the first native
        // input of the next turn. Only accept this specific zero-input startup.
        const cleanStart = cu.workerGeneration === null && cu.workerStateInvalid === false &&
          !cu.proc && !cu.retirement && !cu.cooperation?.active && !cu.cooperation?.inputEpoch
        const prior = stamp()
        const priorLocal = localRevision
        let epoch
        await cu.withInputContext(ctx, async () => {
          if (standby) {
            const owner = scope(exec)
            if (!standby.readMatch && op.method === 'getApp' && op.selection && standby.agent === exec.agent &&
                standby.key === owner.key && standby.turn === owner.turn && typeof cu.promoteWorker === 'function') {
              const current = standby
              standby = undefined
              try { await cu.promoteWorker({signal:exec.signal,assertOwnership}) }
              finally { current.cancel() }
              ready()
            } else cancelInventory()
          }
          await cu.waitInputReady()
          ready()
          // getApp may launch an application after consent. Only the notice
          // cadence differs. Preserve the activation guard and desktop lease.
          const guard = await cu.actuate('cuaPrepare', {
            activation: op.selection || ['activate', 'launchApp', 'show'].includes(op.method),
            selection: op.selection,
            selectionNotice: config.desktopMode !== 'standalone' && op.method === 'getApp',
            ...(recentRunning(exec,op) && {selectionRunning:true,selectionMethod:'getApp'}),
          })
          if (guard?.ready !== true || !guard.desktopOwned || cu.cooperation?.active)
            throw fail('CUA_NOT_READY', 'The local safety worker did not confirm the desktop lease.')
          epoch = guard.inputEpoch
        })
        ready()
        if (cleanStart && !op.selection && s.apps.get(handle) === prior && priorLocal === localRevision &&
            cu.ready && cu.workerGeneration && cu.runtime?.verified === true && !cu.workerStateInvalid &&
            cu.cooperation?.workerGeneration === cu.workerGeneration && cu.cooperation.inputEpoch === 0 && epoch === 0)
          s.apps.set(handle, stamp())
        checkBinding()
        if ((checkForeground.has(op.method) || (config.strictBackground && !op.selection)) && op.params.useSystemInput !== true) {
          sampleGeneration = cu.workerGeneration
          before = await sample(sampleGeneration)
          ready()
          checkBinding()
          if (config.strictBackground && before !== false)
            throw fail('CUA_BACKGROUND_REQUIRED', 'Expected a verified background window. No input was dispatched.')
        }
      }
      // Some Windows UIA providers can focus an edit control even during a read.
      // A screenshot remains available for readback if foreground is unknown.
      if (config.strictBackground && op.method === 'getState') {
        sampleGeneration = cu.workerGeneration
        before = await sample(sampleGeneration)
        if (before !== false)
          throw fail('CUA_BACKGROUND_REQUIRED', 'Cannot confirm this window is in the background. Use the authorized window screenshot instead of UI Automation.')
      }
      if (exec.agent !== agent || hash(exec.arguments) !== fingerprint || provider?.() !== 'dsh-cua')
        throw fail('CUA_CHANGED', 'The binding or request changed while waiting for control.')
      exec.signal.throwIfAborted()
      const restriction = progress.restrict(exec, op)
      if (restriction) throw fail('CUA_BACKGROUND_REQUIRED', restriction)
      if (controls && !op.read) { controls.invalidate(); windows.delete(agent) }
      if (controls && op.method === 'listWindows') windows.get(agent)?.delete(handle)
      progress.before(agent, op)
      if (!op.read) {
        cu.officialRevision = (cu.officialRevision || 0) + 1
        cu.lastMarks = []; cu.lastMarkFrame = null
      }
      const observed = stamp(), observedSeq = cu.stateSeq
      sent = true
      if (op.method === 'listApps') inventories.delete(agent)
      if (op.method === 'getCapabilities' || op.method === 'listApps') prepareInventory(exec)
      result = await next()
      if (!result?.isError && result) {
        if (sampleGeneration && !original.aborted && !cancel.signal.aborted && !closed) {
          // A posted click can settle just before the app processes the message.
          const immediate = await sample(sampleGeneration)
          if (immediate !== true && before === false) await new Promise(resolve => setTimeout(resolve, 140))
          const after = immediate === true || before === true ? immediate : await sample(sampleGeneration)
          foreground = before === true ? 'already-foreground'
            : after === true ? (before === false ? 'became-foreground' : 'foreground-observed')
              : before === false && immediate === false && after === false ? 'background-sampled' : 'unknown'
        }
        // An input provider may complete even after cancellation. Record any
        // paired input still needing release, but never publish a late success,
        // a new handle or a screenshot from the interrupted operation.
        if (op.down && sessions.get(agent) === s) { s.held.add(op.held); heldOwner = agent }
        if (op.release) { s.held.delete(op.held); if (!s.held.size) heldOwner = null }
        if (original.aborted || cancel.signal.aborted || closed || sessions.get(agent) !== s ||
            (op.read && readBlocked(exec))) throw interrupted()
        if (op.selection) {
          const now = scope(exec)
          if (now.key !== ticket.key || now.turn !== ticket.turn || pending(now) !== ticket) throw interrupted()
          const app = result.value
          if (!app?.appHandle || !app?.name || self.test(String(app.name).trim())) {
            if (app?.appHandle) s.apps.delete(app.appHandle)
            throw Object.assign(new Error('CUA_APP_UNAVAILABLE: Application identity is unavailable or protected. Do not reuse this handle.'), { outcome: 'unconfirmed' })
          }
          s.apps.set(app.appHandle, observed)
          if (formTool) {
            const entry = Object.freeze({selector:op.params.selector, owner:ticket})
            s.selected.set(app.appHandle,entry)
            track(exec,app,entry)
          }
          selections.delete(ticket.key)
          if (s.apps.size > 256) {
            const oldest = s.apps.keys().next().value
            s.apps.delete(oldest); s.selected.delete(oldest); windows.get(agent)?.delete(oldest)
          }
        }
        if (op.read) {
          const current = scope(exec)
          if (current.key !== ticket.key || current.turn !== ticket.turn) throw interrupted()
        }
        if (['listWindows', 'getState', 'screenshot'].includes(op.method)) s.apps.set(handle, observed)
        if (op.method === 'listWindows') rememberWindows(agent, handle, result.value, ticket, observed, observedSeq, exec)
        if (formTool && op.method === 'getState') rememberCells(exec,s,op.params,result.value,ticket,observed,observedSeq)
        if (formTool && op.method === 'listApps' && Array.isArray(result.value)) {
          const running = new Map()
          for (const app of result.value) {
            if (typeof app?.id === 'string' && app.id)
              running.set(app.id, !running.has(app.id) && app.isRunning === true)
          }
          const entry = {key:ticket.key, turn:ticket.turn, at:Date.now(), seq:observedSeq, running}
          inventories.set(agent,entry)
          track(exec,result.value,entry)
        }
        if (op.read) progress.read(exec, op, result.value, foreground)
        confirmed = true
      }
      return result
    } finally {
      if (!confirmed) cancelInventory(agent)
      for (const [event, listener] of watch) cu.off(event, listener)
      exec.signal = original
      if (!op.read) {
        const outcome = !sent ? 'not-dispatched' : confirmed ? 'returned' : 'unconfirmed'
        if (sent && !confirmed && s.apps.has(handle)) s.apps.set(handle, null)
        if (sent) cu.officialRevision++
        s.last = { method: op.method, outcome, ...(foreground ? { foreground } : {}) }
        if (confirmed && result?.value?.dispatched === false) s.last.outcome = 'not-dispatched'
        progress.settled(exec, op, s.last, result)
        if (s.last.outcome === 'returned') s.count++
        report({ ...s.last, stage: 'settled' }, exec)
        if (confirmed && ['already-foreground', 'became-foreground', 'foreground-observed'].includes(foreground)) {
          try { hooks.focusNotice?.(exec, foreground) } catch {}
        }
      }
      if (official === slot) official = null
      if (started) hooks.onEnd(exec)
    }
  }
  function dispose () {
    closed = true
    cancelInventory()
    progress.invalidate()
    selections.clear()
    officialTurns.clear()
    directRead?.cancel.abort()
    official?.cancel.abort()
    heldOwner = null
  }
  readTool?.schedule?.(prepareInventory,cancelReadStandby)
  return { preflight, check, dispatch, backend, ...(controls ? {windowControls} : {}), ...(formTool ? {formWindow,settleFormAccess} : {}), ...(readTool ? {canReadWindow,readWindow,noteOfficial} : {}), checkpoint: progress.checkpoint, ocr: progress.ocr, enterLocal, localBlocked, forget, dispose, revoke: exec => { cancelInventory(exec.agent); permits.delete(exec) } }
}

// Listener and guard both use the exact ToolExecution minted by the host. A
// different plugin returning "allow" before our listener cannot skip the guard.
export function installCuaCoordinator (ctx, options) {
  const provider = () => ctx.get('computerUse')?.providerName
  const available = agent => {
    try {
      for (const name of ['cua_run_code', 'cua']) if (ctx.tools.registered?.(name, agent)) return name
    } catch {}
    return null
  }
  const formTool = options.cu.strictWindowControls && options.defineTool && options.config.desktopMode !== 'standalone'
    ? createFormTool(ctx,options) : null
  const readTool = formTool && (!options.cu.isolatedNonInput || options.cu.isolatedNonInput.readOnly === true)
    ? createApprovedReadTool(ctx,options) : null
  const bridge = createCuaCoordinator({ ...options, provider, available, formTool, readTool, authorizeWindow:formTool?.authorizeWindow })
  if (formTool) {
    ctx.on('tools/result',bridge.settleFormAccess)
    formTool.install(bridge)
  }
  if (readTool) {
    readTool.install(bridge)
    ctx.on('tools/result',(exec,result) => {
      if (exec.name === 'cua' && result?.isError) bridge.noteOfficial(exec)
    })
  }
  if (options.defineTool) registerPlusTools(ctx, options.defineTool, bridge)
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== 'cua') return next()
    const decision = bridge.preflight(exec)
    if (decision.kind === 'deny') { bridge.revoke(exec); return decision }
    let other
    try { other = await next() } catch (error) { bridge.revoke(exec); throw error }
    if (other.kind === 'deny') bridge.revoke(exec)
    return other.kind === 'allow' ? decision : other
  }, { prepend: true })
  ctx.tools.guard(exec => exec.name === 'cua' ? bridge.check(exec) : undefined)
  ctx.on('tools/execute', (exec, next) => exec.name === 'cua' ? bridge.dispatch(exec, next) : next(), { prepend: true })
  ctx.on('agent/disposed', event => bridge.forget(event.agent || event))
  // Keep DSH's own per-Agent bridge initialization and permission prompts intact.
  ctx.inject?.(['systemPrompt', 'computerUse'], scope => {
    if (scope.computerUse.providerName !== 'dsh-cua') return
    scope.systemPrompt.section({
      name: 'computer-use:windows-extensions',
      order: scope.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE') + 1,
      text: 'Windows Computer Use Plus 5.0. Read the official computer-use skill before any cua call. Read windows-computer-use-plus once via computer_use_activate or the skill and acknowledge before control. ' +
        (readTool ? 'For a read-only document with a verified @ window reference, you may start with computer_window_read using its exact hwnd and pid. Obtain one approval per read. Never guess IDs. Otherwise use the official entry. ' : 'Start at the reported official desktop entry. ') +
        'In cua_run_code group independent reads in one program. Await discovery, one getApp per app and each verified window read in order. Stop on any failure or ambiguity. Respect every approval. Stop the turn if access is unconfirmed. Read back results before continuing. Use computer_checkpoint for recent receipts and computer_window_ocr after an authorized window screenshot. Never switch providers or replay uncertain writes.' +
        (options.config.strictBackground ? ' Strict background is on. Select only running apps by exact listApps ID, target explicit background windows, avoid system input, activation, typeText, paste and scroll.' : ''),
      retirement: 'The Windows Computer Use extension instructions no longer apply.',
    })
  })
  ctx.effect(() => bridge.dispose)
  return bridge
}
