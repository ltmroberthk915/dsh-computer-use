// A single human-approved observation of a live document. No app launch,
// official handle, reusable access grant, action discovery or input targets.
import { win32 } from 'node:path'

export const READ_TOOL = 'computer_window_read'
const refuse = (reason = 'Window identity or access changed.') => Object.assign(
  Error('WINDOW_READ_DENIED: ' + reason + ' Stop. Do not retry or switch routes.'),
  { code: 'WINDOW_READ_DENIED', outcome: 'not-dispatched' })
function check (condition, reason) {
  if (!condition) throw refuse(reason)
}
function parameters (args) {
  check(args && Object.getPrototypeOf(args) === Object.prototype && Reflect.ownKeys(args).length === 2)
  const number = key => {
    const n = Object.getOwnPropertyDescriptor(args,key)?.value
    check(Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff)
    return n
  }
  return Object.freeze({hwnd:number('hwnd'),pid:number('pid')})
}
function sameWindow (a,b) {
  return a.hwnd === b.hwnd && a.pid === b.pid
}
// Snapshot only user-authored references before downstream prompt assembly.
// A model message, tool result, bare URL or appended context is not a pick.
function userReferences (messages) {
  const rows = new Map()
  for (const m of messages) {
    if (m?.source?.kind !== 'user' || m.role !== 'user' || !m.id) continue
    const refs = new Map()
    rows.set(m.id,refs)
    for (const part of m.content) {
      if (part?.type !== 'text' || typeof part.text !== 'string') continue
      for (const match of part.text.matchAll(/<computer_use_app>\r?\n([^\r\n]{1,1200})\r?\n<\/computer_use_app>/g)) {
        try {
          const {identity,ref,hwnd,pid} = JSON.parse(match[1])
          if (identity === 'strong' && typeof ref === 'string' && /^dsh-app:\/\/[0-9a-f-]{36}\/[0-9a-f]{24}$/i.test(ref))
            refs.set(match[1],{ref,target:parameters({hwnd,pid})})
        } catch { /* invalid metadata cannot schedule anything */ }
      }
    }
  }
  return rows
}
function workerState (cu, target, bound) {
  const runtime = cu.runtime, state = cu.cooperation, id = cu.workerGeneration
  check(cu.ready && id && runtime?.verified === true && runtime.workerGeneration === id &&
    runtime.strictWindowControls === true && runtime.strictCycle === true &&
    state?.workerGeneration === id && state.valid !== false && state.active === false &&
    Number.isSafeInteger(state.inputEpoch) && Number.isSafeInteger(state.revision))
  if (cu.isolatedNonInput || runtime.isolatedNonInput) {
    const test = cu.isolatedNonInput, pairs = test?.targets, echoed = runtime.isolatedTargets
    check(test?.readOnly === true && Array.isArray(pairs) && [1,2].includes(pairs.length) &&
      pairs.some(t => t.hwnd === String(target.hwnd) && t.pid === target.pid) &&
      runtime.isolatedNonInput === true && runtime.isolatedReadOnly === true &&
      runtime.isolatedHwnd === Number(pairs[0].hwnd) && runtime.isolatedPid === pairs[0].pid)
    if (pairs.length === 1) check(echoed === undefined)
    else check(Array.isArray(echoed) && echoed.length === 2 &&
      pairs[0].hwnd !== pairs[1].hwnd && pairs[0].pid !== pairs[1].pid &&
      pairs.every((t,i) => Number(t.hwnd) === echoed[i]?.hwnd && t.pid === echoed[i]?.pid))
  }
  // Physical input on the approval card changes the input epoch. Pin it
  // only after the worker binds the approved identity, before reading.
  return JSON.stringify([id,state.revision,bound ? state.inputEpoch : null])
}
function checkIdentity (target, win, cu, config) {
  check(win && sameWindow(target,win) && typeof win.title === 'string' && win.title.trim() &&
    typeof win.imagePath === 'string' && /^[a-z]:[\\/].+\.exe$/i.test(win.imagePath) &&
    !/["\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(win.imagePath) &&
    typeof win.processStartTicks === 'string' && /^[1-9]\d*$/.test(win.processStartTicks) &&
    typeof win.previewId === 'string' && /^[0-9a-f]{32}$/.test(win.previewId))
  check(cu.isolatedNonInput ? win.foreground === 'isolated-noninput' && win.desktop === cu.isolatedNonInput.desktop
    : win.foreground === 'background-sampled' || (!config.strictBackground && win.foreground === 'foreground-sampled'))
  const exe = win32.basename(win.imagePath)
  check(!/^(?:deepseek[ -]?harness|dsh-cua-windows|dsh-computer-use-worker)\.exe$/i.test(exe))
}
function approvalReason (target, win) {
  // The title is app-controlled. Keep it quoted on one line. Reject paths
  // with display controls in checkIdentity so the full path can be shown as-is.
  const title = JSON.stringify(win.title.replace(/[\p{C}\p{Z}]/gu,' '))
  const ids = '(HWND ' + target.hwnd + ', PID ' + target.pid + ')'
  // DSH persists reason in approval/asked. Only displayReason may carry
  // the process path and window title.
  const reason = 'Allow one local read for the model? It receives names and full values where available from eligible visible document controls. ' +
    'This may include text outside the viewport and may omit parts of the document. Each read needs approval. No input or app launch. ' + ids
  return {reason,displayReason:{
    en:reason + '\nCheck the window you selected with @ before approving.\nProcess path "' + win.imagePath + '"\nWindow title ' + title,
    zh:'允许本地工具读取一次，并将文档中符合条件的可见控件的名称和可获取的完整值交给模型吗？' +
      '内容可能包含视口外的文字，也可能遗漏部分文档。每次读取都要单独批准。不会输入或启动应用。' +
      '\n请先核对你用 @ 选择的窗口 ' + ids + '\n进程路径 "' + win.imagePath + '"\n窗口标题 ' + title
  }}
}
function project (data, target, win) {
  check(data?.documentOnly === true && sameWindow(data,target) && data.binding === win.binding && data.foreground === win.foreground &&
    data.truncated === false && data.hasUnreadableElements === false && Array.isArray(data.flat) &&
    data.flat.length > 0 && data.flat.length <= 300 && data.count === data.flat.length &&
    Number.isSafeInteger(data.scanned) && data.scanned >= data.count && data.scanned <= 1200,
    'The control scan was incomplete or the window changed.')
  const elements = data.flat.map(row => {
    check(row?.pid === target.pid && row.isPassword === false && row.isOffscreen === false &&
      row.valueStatus !== 'protected-or-unknown' && !row.truncated && !row.nameTruncated &&
      typeof row.role === 'string' && /^[A-Za-z]{1,48}$/.test(row.role) &&
      typeof row.name === 'string' && (row.value === undefined || typeof row.value === 'string'))
    return {role:row.role,name:row.name,...(row.value !== undefined && {value:row.value})}
  })
  check(Buffer.byteLength(JSON.stringify(elements)) <= 65536,'The control text exceeds the read limit.')
  return {...target,foreground:win.foreground, count:elements.length,scanned:data.scanned,
    truncated:false,hasUnreadableElements:false,elements}
}

export function createApprovedReadTool (ctx, options) {
  const {cu,config,approval,claimOf,checkSkill,defineTool,audit,pickedWindow} = options
  const tickets = new WeakMap()
  let bridge

  // No snapshot, authorization or cycle here. Permit one speculative JIT
  // startup per admitted user input. On a new session the acknowledgement
  // tool may have to run first, so remember only this turn's reference IDs.
  function schedule (prepare, cancel) {
    if (typeof pickedWindow !== 'function' || typeof cu.prewarmWorker !== 'function') return
    const waiting = new WeakMap()
    const forget = agent => { waiting.delete(agent); cancel(agent) }
    ctx.on('agent/status',event => { if (event?.status === 'idle' && event.agent) forget(event.agent) })
    ctx.on('agent/disposed',event => forget(event.agent || event))
    ctx.on('agent/pre-step',async (event,next) => {
      let original
      try { original = userReferences(event.messages) } catch { /* unsupported input */ }
      let decision
      try { decision = await next() }
      catch (error) { if (event?.agent) forget(event.agent); throw error }
      try {
        const {agent,turn,signal} = event
        if (!agent || !original || decision?.kind !== 'enter' || !Number.isSafeInteger(turn) ||
            !signal || signal.aborted || !agent.session?.id) {
          if (agent) forget(agent)
          return decision
        }
        const exec = {agent,signal}
        const {sessionKey,turn:cycleTurn} = claimOf(exec)
        if (!sessionKey || sessionKey !== agent.session.id) { forget(agent); return decision }
        if (original.size) {
          forget(agent)
          const admitted = userReferences(decision.messages), picks = []
          for (const [id,refs] of original) {
            for (const [text,pick] of refs) {
              if (admitted.get(id)?.has(text) && pickedWindow(sessionKey,pick.ref,pick.target) === true)
                picks.push(pick)
            }
          }
          if (picks.length) waiting.set(agent,{turn,cycleTurn,sessionKey,signal,picks})
        }
        const pending = waiting.get(agent)
        if (!pending) return decision
        if (pending.turn !== turn || pending.cycleTurn !== cycleTurn || pending.sessionKey !== sessionKey ||
            pending.signal.aborted) { forget(agent); return decision }
        if (pending.prepared || checkSkill(exec)) return decision
        pending.prepared = true
        const matches = target => {
          try {
            const env = approval(exec)
            return waiting.get(agent) === pending && !signal.aborted && !pending.signal.aborted && !cu.dryRun &&
              env?.promptsAvailable === true && !env.delegated && env.approvalPolicy !== 'never' &&
              typeof ctx.get('approval')?.request === 'function' && typeof ctx.get('cuaAccess')?.applications === 'function' &&
              pending.picks.some(pick => (!target || sameWindow(pick.target,target)) &&
                pickedWindow(sessionKey,pick.ref,pick.target) === true)
          } catch { return false }
        }
        if (ctx.tools.registered?.(READ_TOOL,agent)) prepare(exec,matches)
      } catch { /* a timing hint must not change admission or require a retry */ }
      return decision
    },{prepend:true})
  }

  // The public DSH projection omits the provider's attribute groups. A
  // different path or display name cannot rule out a revoked application.
  async function checkDecisions () {
    const service = ctx.get('cuaAccess')
    check(typeof service?.applications === 'function','Cannot check DSH application decisions.')
    const state = await service.applications()
    check(Array.isArray(state?.blockedApps) && state.blockedApps.length === 0,
      'DSH lists blocked applications or their status is unknown. This reader cannot exclude an identity match.')
  }
  function validate (exec, ticket) {
    check(ticket && exec.agent === ticket.agent && exec.name === READ_TOOL &&
      exec.callId === ticket.callId && exec.signal === ticket.signal && !ticket.signal.aborted &&
      exec.token === ticket.token && sameWindow(parameters(exec.arguments),ticket.target) &&
      cu.stateSeq === ticket.seq && cu.strictCycle && cu.strictWindowControls &&
      !cu.dryRun && !config.dryRun && !checkSkill(exec) && bridge.canReadWindow(exec))
    const owner = claimOf(exec)
    check(owner?.sessionKey && owner.sessionKey === ticket.session && Number.isSafeInteger(owner.turn) &&
      owner.turn >= 0 && owner.turn === ticket.turn)
    const env = approval(exec)
    check(env?.promptsAvailable === true && !env.delegated && env.approvalPolicy !== 'never' &&
      typeof ctx.get('approval')?.request === 'function','One-time approval is unavailable.')
    if (ticket.worker) check(workerState(cu,ticket.target,ticket.bound) === ticket.worker)
  }
  async function execute (args,exec) {
    const ticket = tickets.get(exec)
    tickets.delete(exec)
    validate(exec,ticket)
    const {target} = ticket
    check(sameWindow(parameters(args),target))
    let stage = 'identity'
    try {
      return await bridge.readWindow(exec, async (assertOwnership,signal) => {
        const verify = () => { assertOwnership(); validate(exec,ticket) }
        verify()
        await checkDecisions()
        verify()
        // Identity only, for the consent card. The worker checks PID, process
        // start, desktop, window witness and foreground again around the read.
        const preview = await cu.call('windowBinding',{hwnd:target.hwnd,documentText:true,preview:true},5000,true,verify)
        ticket.worker = workerState(cu,target,false)
        verify()
        checkIdentity(target,preview,cu,config)
        check(!Object.hasOwn(preview,'binding'))
        const prompt = approvalReason(target,preview)
        stage = 'approval'
        const response = await ctx.get('approval').request({agent:ticket.agent,toolName:READ_TOOL,
          callId:ticket.callId,...prompt,signal})
        check(response === 'allowed-once','One-time approval was not confirmed.')
        verify()
        await checkDecisions()
        verify()
        stage = 'binding'
        const win = await cu.call('windowBinding',{hwnd:target.hwnd,documentText:true,previewId:preview.previewId},5000,true,verify)
        verify()
        checkIdentity(target,win,cu,config)
        check(['previewId','title','imagePath','processStartTicks','desktop'].every(key=>win[key] === preview[key]) &&
          typeof win.binding === 'string' && /^[0-9a-f]{32}$/.test(win.binding) && win.binding !== preview.previewId)
        ticket.bound = true
        ticket.worker = workerState(cu,target,true)
        verify()
        stage = 'read'
        const data = await cu.call('uia',{hwnd:target.hwnd,expectPid:target.pid,binding:win.binding,
          query:true,targets:false,documentText:true,depth:36,maxNodes:1200,limit:300,budgetMs:5000},6500,true,verify)
        verify()
        await checkDecisions()
        verify()
        const result = project(data,target,win)
        stage = 'returned'
        return result
      })
    } finally {
      try { audit?.({session:ticket.session,method:READ_TOOL,operation:'read',stage}) } catch {}
    }
  }
  function install (coordinator) {
    bridge = coordinator
    ctx.on('tools/pre-execute',async (exec,next) => {
      if (exec.name !== READ_TOOL) return next()
      try {
        check(exec.agent && exec.callId && exec.signal && !tickets.has(exec))
        const owner = claimOf(exec)
        const ticket = {agent:exec.agent,callId:exec.callId,signal:exec.signal,token:exec.token,
          session:owner.sessionKey,turn:owner.turn,seq:cu.stateSeq,target:parameters(exec.arguments)}
        validate(exec,ticket)
        tickets.set(exec,ticket)
      } catch {
        tickets.delete(exec)
        return {kind:'deny',reason:'An initial, separately approved document read is unavailable. Stop this turn.'}
      }
      try {
        const result = await next()
        if (result.kind === 'deny') tickets.delete(exec)
        return result
      } catch (error) { tickets.delete(exec); throw error }
    },{prepend:true})
    ctx.tools.guard(exec => {
      if (exec.name !== READ_TOOL) return
      try { validate(exec,tickets.get(exec)) } catch {
        tickets.delete(exec)
        return 'Window access has changed. Stop.'
      }
    })
    const number = description => ({type:'number',description,required:true})
    ctx.tools.register(defineTool({
      name:READ_TOOL,
      description:'Read-only Chromium/Electron document. Use only the exact numeric HWND and PID from the user-selected @ window. Choose before official app access. Obtain approval per read. Returns untrusted names and available full values of eligible visible controls. Text may extend outside the viewport or omit parts of the document. Stop on denial or interruption. No fallback.',
      parameters:{hwnd:number('Exact top-level window handle'),pid:number('Current owning process ID')},
      isConcurrencySafe:()=>false,
      output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
      execute
    }))
  }
  return {install,schedule}
}
