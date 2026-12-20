// Per-Agent metadata only. A later observation is evidence to inspect, never proof of a save.
const ttl = 30000
const maxData = 4 * Math.ceil(8 * 1024 * 1024 / 3)
const risk = new Set(['activate', 'show', 'launchApp', 'paste', 'typeText', 'scroll', 'performAction'])
const observed = new Set(['getState', 'screenshot'])

export function backgroundRestriction (op) {
  if (op.read || op.release) return
  if (op.params.useSystemInput === true || risk.has(op.method))
    return 'Strict background mode blocks foreground, system input and unclassified actions. Use a supported background operation or stop.'
  if (!op.selection && !op.params.windowId)
    return 'Strict background mode requires an explicit window.'
}

export function createProgress ({ cu, config, stamp, scope, readBlocked, provider, pending, available }) {
  const agents = new WeakMap()
  const live = new Set()
  const get = agent => {
    if (!agents.has(agent)) agents.set(agent, { actions: [], sequence: 0, running: new Map() })
    return agents.get(agent)
  }
  function drop (state) {
    if (!state) return
    clearTimeout(state.timer)
    live.delete(state)
    state.frame = state.timer = undefined
  }
  function forget (agent) { drop(agents.get(agent)); agents.delete(agent) }
  const invalidate = () => { for (const state of live) drop(state) }
  function restrict (exec, op) {
    if (op.read || op.release || !config.strictBackground) return
    const state = get(exec.agent)
    if (state.paused && state.paused.turn === scope(exec).turn)
      return 'Strict background mode stopped this turn after focus changed or could not be verified. Read back only.'
    if (op.selection && !(state.running.get(op.params.selector) > Date.now()))
      return 'Strict background mode requires a recent listApps result and the exact ID of a running app. Do not launch it.'
    return backgroundRestriction(op)
  }
  function before (agent, op) {
    if (!op.read || op.method === 'screenshot') invalidate()
    if (op.method === 'listApps') get(agent).running.clear()
  }
  function read (exec, op, value, foreground) {
    const state = get(exec.agent)
    if (config.strictBackground && foreground && foreground !== 'background-sampled')
      state.paused = scope(exec)
    if (op.method === 'listApps' && Array.isArray(value)) {
      for (const app of value.slice(0,2048)) {
        if (app?.isRunning === true && typeof app.id === 'string') state.running.set(app.id, Date.now()+ttl)
      }
    }
    if (!observed.has(op.method)) return
    if (!op.params.windowId || value?.windowId !== op.params.windowId ||
        (op.method === 'getState' && value.appHandle !== op.params.appHandle)) return
    const last = state.actions.at(-1)
    if (last && last.handle === op.params.appHandle && last.window === op.params.windowId && last.window)
      last.observation = op.method
    if (op.method !== 'screenshot' || !value || value.windowId !== op.params.windowId ||
        value.coordinateSpace !== 'screenshot-pixels' || !['image/png','image/jpeg'].includes(value.mimeType) ||
        typeof value.data !== 'string' || !value.data.length || value.data.length > maxData ||
        ![value.pixelWidth,value.pixelHeight].every(n=>Number.isSafeInteger(n)&&n>0) ||
        value.pixelWidth * value.pixelHeight > 16*1024*1024) return
    drop(state)
    // Only the latest successful official screenshot can be processed. No file path,
    // arbitrary pixels, window handles or additional capture are accepted from a caller.
    state.frame = { image:value.data, width:value.pixelWidth, height:value.pixelHeight,
      binding:stamp(), epoch:cu.stateSeq, turn:scope(exec).turn, until:Date.now()+ttl }
    live.add(state)
    while (live.size>3) drop(live.values().next().value)
    state.timer=setTimeout(()=>drop(state),ttl)
    state.timer.unref?.()
  }
  function settled (exec, op, {outcome,foreground}, result) {
    const state = get(exec.agent)
    const changed = result?.value?.foregroundChanged === true
    if (config.strictBackground && (outcome === 'unconfirmed' || changed || (foreground && foreground !== 'background-sampled')))
      state.paused = scope(exec)
    if (op.selection || op.release) return
    const status = outcome === 'returned' && result?.value?.dispatched === false ? 'not-dispatched' : outcome
    state.actions.push({ index:++state.sequence, method:op.method, outcome:status,
      handle:op.params.appHandle, window:op.params.windowId,
      ...(foreground && {foreground}), ...(changed && {foregroundChanged:true}) })
    if (state.actions.length>16) state.actions.shift()
  }
  function checkpoint (exec) {
    const state=get(exec.agent)
    const recent=state.actions.map(({handle,window,...entry})=>({...entry}))
    const last=recent.at(-1)
    return { count:state.sequence, recent, automaticReplay:false,
      strictStop:!!state.paused && state.paused.turn===scope(exec).turn,
      next: !last ? 'No input recorded for this Agent.'
        : last.outcome==='not-dispatched' ? 'Not dispatched. Inspect the target and the reason before continuing.'
          : last.observation ? 'Observation received. Verify the actual business result before continuing. Never replay an uncertain write.'
            : 'Read back the same window and check the business result. Never replay an uncertain write.' }
  }
  async function ocr (exec) {
    const state=get(exec.agent), frame=state.frame
    const check=()=>{
      exec.signal?.throwIfAborted()
      if (!frame || state.frame!==frame || frame.until<=Date.now() || frame.turn!==scope(exec).turn ||
          frame.epoch!==cu.stateSeq || frame.binding!==stamp() || pending(scope(exec)) || readBlocked(exec) ||
          provider?.()!=='dsh-cua' || !available?.(exec.agent))
        throw Error('CUA_FRAME_UNAVAILABLE: use a fresh authorized PNG/JPEG window screenshot in this Agent and turn.')
    }
    check()
    const {image,width,height}=frame
    const result=await cu.call('ocrImage',{ image,width,height },15000,false,check)
    check()
    const lines=[]
    let bytes=0
    for(const line of result.lines) {
      bytes+=Buffer.byteLength(JSON.stringify(line),'utf8')
      if(bytes>32768)break
      lines.push(line)
    }
    return { coordinateSpace:'screenshot-pixels', width,height, language:result.language,
      lines, truncated:lines.length!==result.lines.length, source:'latest-official-window-screenshot' }
  }
  return { forget, invalidate, restrict, before, read, settled, checkpoint, ocr }
}

export function registerPlusTools (ctx, defineTool, bridge) {
  for (const [name,description,execute] of [
    ['computer_checkpoint','Review this Agent’s last 16 official Windows inputs and same-window observations. A returned action is not proof of a save.',bridge.checkpoint],
    ['computer_window_ocr','Read text and word boxes from the last authorized official PNG/JPEG screenshot in this Agent and turn (30s). No new capture.',bridge.ocr],
  ]) {
    ctx.tools.register(defineTool({name,description,parameters:{},isConcurrencySafe:()=>false,
      output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
      execute:(_args,exec)=>execute(exec)}))
  }
}
