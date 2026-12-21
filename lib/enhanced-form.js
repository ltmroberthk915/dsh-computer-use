// A separate Windows form tool. A provider handle by itself never grants
// local desktop access. Every operation needs independent, one-use consent.
import { randomUUID, createHash } from 'node:crypto'
import { win32 } from 'node:path'
import { policyDecision } from './policy.js'

export const WINDOW_TOOL = 'computer_window_controls'
const signature = o => createHash('sha256').update(JSON.stringify(o)).digest('hex')
const pathKey = value => typeof value === 'string' && /^[A-Za-z]:[\\/]/.test(value) &&
  !/[\x00-\x1f:*?"<>|]/.test(value.slice(2)) && /\.exe$/i.test(value) &&
  !/^(?:deepseek[ -]?harness|dsh-cua-windows|dsh-computer-use-worker)\.exe$/i.test(win32.basename(value))
  ? win32.normalize(value).toLowerCase() : null
function check (ok) {
  if (!ok) throw Object.assign(Error('WINDOW_ACCESS_REQUIRED: stop. A current app selection, unchanged background window and independent approval are required.'),
    { code: 'WINDOW_ACCESS_REQUIRED', outcome: 'not-dispatched' })
}
function parameters (raw) {
  check(raw && Object.getPrototypeOf(raw) === Object.prototype)
  const { appHandle, windowId, target, action = 'read', value } = raw
  check(typeof appHandle === 'string' && !!appHandle && typeof windowId === 'string' &&
    /^[1-9]\d{0,9}$/.test(windowId) && Number(windowId) <= 2147483647)
  check(['read', 'setValue', 'select', 'invoke'].includes(action))
  const allowed = ['appHandle','windowId','action']
  if (Object.hasOwn(raw,'confirmation')) {
    check(typeof raw.confirmation === 'string' && /^[0-9a-f-]{36}$/.test(raw.confirmation))
    allowed.push('confirmation')
  }
  if (action !== 'read') {
    check(typeof target === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(target))
    allowed.push('target')
  }
  if (action === 'setValue') {
    check(typeof value === 'string' && value.length <= 4096 && !value.includes('\0'))
    allowed.push('value')
    if (Object.hasOwn(raw,'sourceWindowId')) {
      check(typeof raw.sourceWindowId === 'string' && /^[1-9]\d{0,9}$/.test(raw.sourceWindowId) &&
        Number(raw.sourceWindowId) <= 2147483647 && /^[0-9]+$/.test(value))
      allowed.push('sourceWindowId')
    }
  }
  check(Reflect.ownKeys(raw).every(k => allowed.includes(k) && Object.hasOwn(Object.getOwnPropertyDescriptor(raw,k),'value')))
  return Object.freeze({ appHandle, windowId, ...(action !== 'read' && {action,target}),
    ...(action === 'setValue' && {value}),
    ...(Object.hasOwn(raw,'sourceWindowId') && {sourceWindowId:raw.sourceWindowId}) })
}

export function createFormTool (ctx, options) {
  const {cu, hooks, config, checkSkill, approval, claimOf, defineTool, audit} = options
  const permits = new WeakMap(), denied = new WeakMap(), active = new WeakMap()
  const pending = new WeakMap()
  let bridge, busy = false
  const route = exec => {
    const owner = claimOf(exec)
    check(owner?.sessionKey && Number.isSafeInteger(owner.turn) && owner.turn >= 0)
    return owner
  }
  function requirePolicy (exec, params) {
    const owner = route(exec)
    const stop = denied.get(exec.agent)
    check(exec.agent && exec.name === WINDOW_TOOL && exec.callId && exec.signal?.aborted === false &&
      !(stop && stop.sessionKey === owner.sessionKey && stop.turn === owner.turn) &&
      !config.dryRun && !checkSkill(exec) && !hooks.askBlocked?.(params.action ? 'computer_uia_act' : 'computer_state'))
    const env = approval(exec)
    check(!env?.delegated && env?.promptsAvailable !== false && env?.approvalPolicy !== 'never' &&
      (!params.action || policyDecision('computer_uia_act',params,config.automationMode,env).kind !== 'deny'))
    return owner
  }
  function preflight (exec) {
    try {
      const params = parameters(exec.arguments)
      const owner = requirePolicy(exec,params)
      const record = bridge.formWindow(exec, params)
      const path = pathKey(record?.selector)
      check(path && record.title && !busy && !permits.has(exec) && (!params.sourceWindowId || record.source))
      permits.set(exec, {agent:exec.agent, owner, params, path, title:record.title, seq:cu.stateSeq,
        stamp:record.stamp, reference:record.key, source:record.source, sig:signature(exec.arguments), id:exec.callId})
    } catch { return 'No approved Windows form route for this selection. Stop this operation.' }
  }
  function validate (exec, permit) {
    check(permit && !permit.originalSignal?.aborted && exec.agent === permit.agent && exec.callId === permit.id &&
      permit.seq === cu.stateSeq && signature(exec.arguments) === permit.sig)
    if (permit.program) {
      const program = permit.program
      check(!ctx.tools.get('cua',exec.agent) &&
        program === ctx.tools.get('cua_run_code',exec.agent) &&
        program === ctx.tools.registered('cua_run_code',exec.agent) &&
        (!exec.toolStep || exec.toolStep.declares(program)))
    }
    const owner = requirePolicy(exec,permit.params)
    const win = bridge.formWindow(exec, permit.params)
    check(owner.sessionKey === permit.owner.sessionKey && owner.turn === permit.owner.turn &&
      win?.key === permit.reference && pathKey(win?.selector) === permit.path &&
      win?.title === permit.title && win?.stamp === permit.stamp && win?.source === permit.source)
    return owner
  }
  // Use the same registered official tool, guards, policy and original Agent.
  // Only a fresh read is performed. Retired handles cannot be reopened here.
  async function refresh (exec, p) {
    const Pipeline = options.ToolExecutionPipeline ?? (await import('@deepseek-ai/dsh-tools/pipeline')).ToolExecutionPipeline
    const prior = bridge.formWindow(exec,p.params)?.record
    check(prior)
    const official = ctx.tools.get('cua',exec.agent)
    check(official && official === ctx.tools.registered('cua',exec.agent) && (!exec.toolStep || exec.toolStep.declares(official)))
    const pipeline = new Pipeline(ctx,{get: (name, agent) =>
      name === 'cua' && agent === exec.agent && ctx.tools.get(name,agent) === official && ctx.tools.registered(name,agent) === official ? official : undefined})
    const request = {method:'listWindows',params:{appHandle:p.params.appHandle}}
    const prepared = await pipeline.prepare({name:'cua', callId:randomUUID(), rootCallId:exec.rootCallId || exec.callId,
      agent:exec.agent, arguments:request, signal:exec.signal, ...(exec.toolStep && {toolStep:exec.toolStep})})
    if (prepared.kind !== 'dispatch') {
      if (prepared.exec) await pipeline.complete(prepared.exec,prepared)
      check(false)
    }
    check(prepared.exec.agent === exec.agent &&
      prepared.exec.arguments?.method === 'listWindows' && prepared.exec.arguments.params?.appHandle === p.params.appHandle)
    const dispatched = await pipeline.dispatch(prepared.exec)
    const raw = dispatched.result
    const result = await pipeline.complete(prepared.exec,dispatched)
    check(raw && !raw.isError && Array.isArray(raw.value) && !result?.isError &&
      Array.isArray(result?.value) && signature(raw.value) === signature(result.value))
    check(!result?.isError && Array.isArray(result?.value))
    const matches = result.value.filter(x => x.windowId === p.params.windowId)
    check(matches.length === 1 && matches[0].title === p.title &&
      bridge.formWindow(exec,p.params)?.record !== prior)
  }
  async function execute (args,exec) {
    const p = permits.get(exec)
    permits.delete(exec)
    check(!busy && p && signature(parameters(args)) === signature(p.params))
    validate(exec,p)
    busy = true
    const op = p.params.action || 'read'
    let stage = 'approval'
    try {
      const waiting = pending.get(p.agent)
      pending.delete(p.agent)
      if (args.confirmation !== undefined) {
        // Only the originating Agent and unchanged operation can consume this
        // once, after an explicit getWindows() in the approved program surface.
        const win = bridge.formWindow(exec,p.params)
        check(waiting && !waiting.signal.aborted && waiting.id === args.confirmation && waiting.ref === p.reference &&
          win.record !== waiting.record && waiting.seq === p.seq && waiting.path === p.path &&
          waiting.owner.sessionKey === p.owner.sessionKey && waiting.owner.turn === p.owner.turn &&
          waiting.title === p.title && waiting.sig === signature(p.params) && waiting.source === p.source &&
          waiting.stamp === p.stamp && Date.now() >= waiting.at && Date.now()-waiting.at < 30000)
        p.originalSignal = waiting.signal
        p.program = waiting.program
        check(p.program)
      } else {
        const why = 'Windows controls: ' + op + ' in ' + win32.basename(p.path) + ' (window ' + p.params.windowId +
          '). Only this operation and verification of that window. No system keyboard or mouse input.'
        const response = await ctx.get('approval')?.request({agent:exec.agent, toolName:WINDOW_TOOL,
          callId:exec.callId, reason:why, signal:exec.signal})
        check(response === 'allowed-once')
        validate(exec,p)
        stage = 'revalidate'
        const root = ctx.tools.get('cua',p.agent)
        if (root && (!exec.toolStep || exec.toolStep.declares(root))) {
          await refresh(exec,p)
        } else {
          // Program-only hosts do not expose raw cua in their selected root.
          // Never synthesize program text or address a hidden provider entry.
          const program = ctx.tools.get('cua_run_code',p.agent)
          check(!root && program && program === ctx.tools.registered('cua_run_code',p.agent) &&
            (!exec.toolStep || exec.toolStep.declares(program)))
          const win = bridge.formWindow(exec,p.params)
          const id = randomUUID()
          pending.set(p.agent,{id,program,signal:exec.signal,record:win.record,ref:p.reference,seq:p.seq,owner:p.owner,stamp:p.stamp,source:p.source,
            title:p.title,path:p.path,sig:signature(p.params),at:Date.now()})
          return {outcome:'not-dispatched',confirmation:id,
            next:'Call getWindows() on the same official app. Then send the identical operation with this confirmation within 30 seconds. Never repeat after an uncertain outcome.'}
        }
      }
      validate(exec,p)
      active.set(exec,p)
      stage = 'control'
      const destination = {...p.params}
      delete destination.sourceWindowId
      const out = await bridge.windowControls(exec,Object.freeze(destination))
      stage = 'returned'
      return out
    } catch (err) {
      denied.set(p.agent,p.owner)
      throw err
    } finally {
      busy = false
      active.delete(exec)
      try { audit?.({session:p.owner.sessionKey, method:WINDOW_TOOL, operation:op, stage}) } catch {}
    }
  }
  async function bindWindow (exec, assertOwnership) {
    const p = active.get(exec)
    const verify = () => { assertOwnership(); validate(exec,p) }
    verify()
    const hwnd = Number(p.params.windowId)
    const target = await cu.call('windowBinding',{hwnd},undefined,true,verify)
    verify()
    check(cu.strictWindowControls === true && cu.runtime?.strictWindowControls === true &&
      target?.hwnd === hwnd && Number.isSafeInteger(target.pid) && target.pid > 0 &&
      pathKey(target.imagePath) === p.path && target.title === p.title && /^[0-9]+$/.test(target.processStartTicks) &&
      typeof target.binding === 'string' && /^[0-9a-f]{32}$/.test(target.binding) &&
      target.foreground === (cu.isolatedNonInput ? 'isolated-noninput' : 'background-sampled'))
    p.bound = Object.freeze({authorized:true, provider:'dsh-cua', session:p.owner.sessionKey, turn:p.owner.turn,
      cycleId:hooks.contextOf(exec).cycleId, hwnd, pid:target.pid, binding:target.binding, appHandle:p.params.appHandle})
  }
  function authorizeWindow (exec, request, win) {
    const p = active.get(exec)
    if (!p?.bound) return
    validate(exec,p)
    if (win.title !== p.title || request.appHandle !== p.params.appHandle || request.windowId !== p.params.windowId) return
    if (request.action !== 'read' && (request.action !== p.params.action || request.target !== p.params.target ||
        request.value !== p.params.value)) return
    return p.bound
  }
  function install (coordinator) {
    bridge = coordinator
    ctx.on('tools/pre-execute',async (exec,next) => {
      if (exec.name !== WINDOW_TOOL) return next()
      const reason = preflight(exec)
      if (reason) return {kind:'deny',reason}
      return next()
    },{prepend:true})
    ctx.tools.guard(exec => {
      if (exec.name !== WINDOW_TOOL) return
      try { validate(exec,permits.get(exec)) } catch { return 'Form or permission changed. Stop.' }
    })
    const s = (description,extra={}) => ({type:'string',description,...extra})
    ctx.tools.register(defineTool({
      name:WINDOW_TOOL, description:'Background WinForms. Use official getApp with the running app’s full path, then list windows. One approval per call. Never replay input.',
      parameters:{appHandle:s('Official selected application handle',{required:true}),
        windowId:s('Exact string ID from official listWindows',{required:true}),
        sourceWindowId:s('Optional for setValue only. Require a unique numeric cell exactly matching value in the latest confirmed official state of this source window. Grants no access.'),
        action:s('Default read. Select only a required radio shown unselected in the latest state.',{enum:['read','setValue','select','invoke']}),
        confirmation:s('One-use confirmation only when explicitly requested after a fresh official getWindows().'),
        target:s('Single-use target from latest form read or readback'),value:s('Text for setValue only')},
      isConcurrencySafe:()=>false,
      output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
      execute
    }))
  }
  return {install,bindWindow,authorizeWindow}
}
