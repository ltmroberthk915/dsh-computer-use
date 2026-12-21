// No UI, SDK, worker process or model. Exercise the registered coordinator
// and use a synthetic native response only at the ComputerUse boundary.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { installCuaCoordinator } from '../lib/official-cua.js'
import { READ_TOOL } from '../lib/approved-read.js'
import { appContextText, createAppInventory } from '../lib/references-apps.js'
import { ComputerUse } from '../lib/core/index.js'

const id = {hwnd:71,pid:812}
const binding = '1'.repeat(32)
const previewId = 'a'.repeat(32)
function machine (mode = 'background-sampled') {
  const agent = {id:'s',session:{id:'s'}}, definitions = new Map([['cua',{name:'cua'}]])
  const listeners = new Map(), guards = []
  const session = {sessionKey:'s',turn:1}
  const cu = Object.assign(new EventEmitter(), {
    ready:true,strictCycle:true,strictWindowControls:true,workerGeneration:'w',stateSeq:0,
    runtime:{verified:true,workerGeneration:'w',strictCycle:true,strictWindowControls:true},
    cooperation:{active:false,workerGeneration:'w',inputEpoch:0,revision:0},
    withInputContext:async (context,fn)=>{ context.assertOwnership(); return fn() },
    prewarmWorker ({signal,current}) {
      const slot = s.standby = {signal,current}
      s.calls.push('reserve')
      return () => { if (s.standby === slot) { s.calls.push('discard'); s.standby = null } }
    },
    async promoteWorker ({assertOwnership}) {
      assertOwnership()
      if (s.standby) { assert(s.standby.started); s.standby = null; s.calls.push('warm') }
      else s.calls.push('promote')
      cu.ready = true
      cu.workerGeneration = 'w'
    },
    async call (op,args,_timeout,kill,verify) {
      assert.equal(kill,true)
      verify()
      s.calls.push(args.preview ? 'preview' : op)
      if (op === 'windowBinding') {
        const identity = {...id,previewId,foreground:mode,imagePath:'C:\\apps\\ledger.exe',processStartTicks:'1234',
          desktop:cu.isolatedNonInput?.desktop || 'Default',title:'Private ledger',...s.identity}
        if (args.preview) {
          assert.deepEqual(args,{hwnd:id.hwnd,documentText:true,preview:true})
          return identity
        }
        assert(s.approved)
        assert.deepEqual(args,{hwnd:id.hwnd,documentText:true,previewId})
        return {...identity,binding,...s.bound}
      }
      assert.equal(op,'uia')
      assert.deepEqual(args,{hwnd:id.hwnd,expectPid:id.pid,binding,query:true,targets:false,
        documentText:true,depth:36,maxNodes:1200,limit:300,budgetMs:5000})
      assert.equal(s.approved,true)
      s.duringRead?.()
      return {...id,binding,foreground:s.bound?.foreground ?? mode,documentOnly:true,count:1,scanned:31,truncated:false,
        hasUnreadableElements:false,flat:[{pid:id.pid,role:'Text',name:'Cost',value:'007',
          isOffscreen:false,isPassword:false,actions:['invoke'],target:'hidden',...s.row}],...s.data}
    }
  })
  if (mode === 'isolated-noninput') {
    cu.isolatedNonInput = {readOnly:true,desktop:'DshIsolatedTest-11111111-1111-4111-8111-111111111111',
      targets:[{hwnd:String(id.hwnd),pid:id.pid}]}
    Object.assign(cu.runtime,{isolatedReadOnly:true,isolatedNonInput:true,isolatedHwnd:id.hwnd,isolatedPid:id.pid})
  }
  const s = {agent,cu,session,calls:[],audit:[],blocked:[],response:'allowed-once',env:{promptsAvailable:true},
    config:{desktopMode:'enhanced',automationMode:'standard'},provider:{providerName:'dsh-cua'}}
  const services = {
    computerUse:s.provider,
    cuaAccess:{async applications () { return {blockedApps:s.blocked} }},
    approval:{async request (q) {
      s.calls.push('approval')
      assert.equal(q.toolName,READ_TOOL)
      assert.equal(q.agent,agent)
      assert.equal(q.signal.aborted,false)
      assert.match(q.reason,/\(HWND 71, PID 812\)/)
      assert.doesNotMatch(q.reason,/Private ledger|ledger\.exe|C:\\apps/)
      assert.match(q.displayReason.zh,/可见控件的名称.*完整值.*视口外.*遗漏.*每次读取都要单独批准/)
      assert.match(q.displayReason.en,/names and full values.*visible document controls.*outside the viewport.*omit parts.*Each read needs approval/)
      for (const text of [q.displayReason.zh,q.displayReason.en]) {
        assert.match(text,/Private ledger/)
        assert(text.includes(s.identity?.imagePath ?? 'C:\\apps\\ledger.exe'))
        assert.match(text,/@/)
      }
      await s.onApproval?.(q)
      s.approved = s.response === 'allowed-once'
      return s.response
    }}
  }
  const ctx = {get:n=>services[n],effect:()=>{},on(name,fn,opts) {
    const list = listeners.get(name) || []
    opts?.prepend ? list.unshift(fn) : list.push(fn)
    listeners.set(name,list)
  },tools:{
    registered:name=>definitions.get(name),register:def=>definitions.set(def.name,def),guard:fn=>guards.push(fn)
  }}
  s.services = services
  s.listeners = listeners
  s.bridge = installCuaCoordinator(ctx,{
    cu,config:s.config,claimOf:()=>session,approval:()=>s.env,checkSkill:()=>s.skill,defineTool:def=>def,
    pickedWindow:(...args)=>s.inventory?.pickedWindow(...args),
    audit:event=>s.audit.push(event),
    hooks:{onStart:()=>s.calls.push('start'),onEnd:()=>s.calls.push('end'),askBlocked:()=>s.brake,
      assertOwnership:()=>assert(!s.lost),contextOf:()=>({cycleId:9})},
    ensureCycle:async ()=>{ s.calls.push('cycle'); return {} }
  })
  s.tool = definitions.get(READ_TOOL)
  let serial = 0
  s.exec = (args={...id}) => {
    const controller = new AbortController()
    return {agent,name:READ_TOOL,arguments:args,callId:String(++serial),token:{},signal:controller.signal,controller}
  }
  s.prepare = async exec => {
    const list = listeners.get('tools/pre-execute')
    const next = async i => i < list.length ? list[i](exec,()=>next(i+1)) : {kind:'allow'}
    const decision = await next(0)
    assert.equal(decision.kind,'allow')
    for (const guard of guards) assert.equal(guard(exec),undefined)
    return exec
  }
  s.run = async (exec=s.exec()) => {
    await s.prepare(exec)
    return s.tool.execute(exec.arguments,exec)
  }
  return s
}
async function cited ({session='s',windowClass='Chrome_WidgetWin_1',refTarget=id} = {}) {
  const s = machine()
  s.cu.ready = false
  s.cu.workerGeneration = null
  let reads = 0
  const inventory = s.inventory = createAppInventory({
    windows:async()=>{ reads++; return [{...refTarget,process:'chrome',title:'Ledger',class:windowClass}] },
    probe:{probe:async()=>new Map([[refTarget.pid,{started:'123456789',path:'C:\\apps\\chrome.exe'}]])},
    alive:()=>true,selfPid:1,selfExe:'D:\\host.exe'
  })
  const {apps:[app]} = await inventory.list()
  inventory.recordPick(session,app.ref)
  const text = appContextText(await inventory.resolve(app.ref))
  const before = reads
  s.message = {id:'m',role:'user',source:{kind:'user'},content:[{type:'text',text}]}
  s.turn = new AbortController()
  s.step = async (messages=[s.message],decision={kind:'enter',messages},turn=1) => {
    const hook = s.listeners.get('agent/pre-step')[0]
    const result = await hook({agent:s.agent,turn,step:1,signal:s.turn.signal,messages},async()=>decision)
    assert.equal(result,decision)
    assert.equal(reads,before,'scheduling must not poll the inventory')
    if (s.standby) s.standby.started = s.standby.current()
  }
  return s
}
{
  const s = await cited()
  await s.step()
  assert.deepEqual(s.calls,['reserve'])
  assert.equal(s.standby.started,true)
  await s.run()
  assert.deepEqual(s.calls,['reserve','start','cycle','warm','preview','approval','windowBinding','uia','end'])
  await s.run()
  assert.equal(s.calls.filter(x=>x==='approval').length,2)
  assert.equal(s.calls.filter(x=>x==='reserve').length,1)
}
{
  const s = await cited()
  s.skill = 'unread'
  await s.step()
  assert.deepEqual(s.calls,[])
  s.skill = null
  await s.step([])
  assert.equal(s.standby.started,true)
  await s.step([])
  assert.deepEqual(s.calls,['reserve'])
  s.listeners.get('agent/status')[0]({agent:s.agent,status:'idle'})
  assert.deepEqual(s.calls,['reserve','discard'])
}
for (const change of [
  s=>{s.message.source.kind='tool'}, s=>{s.message.role='assistant'},
  s=>{s.message.content[0].text=s.message.content[0].text.replace('"pid":812','"pid":813')},
  s=>{s.message.content[0].text=s.message.content[0].text.replace('"hwnd":71','"hwnd":72')},
  s=>{s.message.content[0].text=s.message.content[0].text.replace('strong','weak')},
  s=>{s.message.content[0].text='No window requested'},s=>{s.turn.abort()},
  s=>{s.env.promptsAvailable=false},s=>{s.env.delegated=true},s=>{s.env.approvalPolicy='never'},
  s=>{s.config.dryRun=true},s=>{s.agent.session.id='foreign'},s=>{s.brake='paused'},
  s=>{s.skill='unread'},s=>{s.inventory=null},s=>{s.provider.providerName='disabled'},
  s=>{s.cu.stopped=true},s=>{s.cu.secureDesktop=true},
  s=>{s.bridge.preflight({...s.exec(),name:'cua',arguments:{method:'getApp',params:{selector:'Ledger'}}})}
]) {
  const s = await cited()
  change(s)
  await s.step()
  assert.deepEqual(s.calls,[])
}
for (const config of [{session:'other'},{windowClass:'OtherClass'}]) {
  const s = await cited(config)
  await s.step()
  assert.deepEqual(s.calls,[])
}
{
  const s = await cited()
  await s.step([s.message],{kind:'reject'})
  await s.step([s.message],{kind:'enter',messages:[]})
  await s.step([{...s.message,content:[]}],{kind:'enter',messages:[s.message]})
  s.skill = 'unread'
  await s.step()
  s.skill = null
  await s.step([],undefined,2)
  assert.deepEqual(s.calls,[])
}
for (const change of [s=>s.turn.abort(),s=>{s.session.turn++},s=>{s.inventory=null}]) {
  const s = await cited()
  await s.step()
  change(s)
  assert(!s.standby.current())
  await s.run()
  assert(s.calls.includes('discard') && !s.calls.includes('warm') && s.calls.includes('approval'))
}
{
  const s = await cited({refTarget:{...id,hwnd:72}})
  await s.step()
  await s.run()
  assert(!s.calls.includes('warm') && s.calls.includes('discard') && s.calls.includes('approval'))
}
{
  const s = await cited()
  await s.step()
  await s.step([],undefined,2)
  assert.deepEqual(s.calls,['reserve','discard'])
}
{
  const s = await cited()
  await s.step()
  s.response = 'rejected'
  await assert.rejects(s.run(),/One-time approval/)
  assert(s.calls.includes('warm') && !s.calls.includes('windowBinding') && !s.calls.includes('uia'))
  assert.equal(s.bridge.preflight({...s.exec(),name:'cua',arguments:{method:'getApp',params:{selector:'Ledger'}}}).kind,'deny')
}
{
  const s = await cited()
  await s.step()
  s.bridge.preflight({...s.exec(),name:'cua',arguments:{method:'getApp',params:{selector:'Ledger'}}})
  await assert.rejects(s.run())
  assert.deepEqual(s.calls,['reserve','discard'])
}
{
  const s = await cited()
  await s.step()
  const now = Date.now
  try {
    Date.now = () => now() + 10001
    assert(!s.standby.current())
    await s.run()
    assert(s.calls.includes('discard') && !s.calls.includes('warm') && s.calls.includes('approval'))
  } finally { Date.now = now }
}
{
  const s = machine()
  const imagePath = 'D:\\Private tenant\\' + 'directory\\'.repeat(15) + '应用\\ledger.exe'
  s.identity = {imagePath,title:'Private ledger\n\u202e"Q1"'}
  assert.match(s.tool.description,/exact numeric HWND and PID.*user-selected @.*approval per read/)
  assert.match(s.tool.description,/full values.*visible controls.*outside the viewport.*omit parts/)
  s.onApproval = q => {
    assert.doesNotMatch(q.reason,/Private tenant|directory|应用|Q1/)
    for (const text of [q.displayReason.zh,q.displayReason.en]) {
      assert(text.includes('"' + imagePath + '"'))
      assert(text.endsWith('"Private ledger  \\"Q1\\""'))
      assert.doesNotMatch(text,/\u202e/)
    }
  }
  const result = await s.run()
  assert.deepEqual(s.audit,[{session:'s',method:READ_TOOL,operation:'read',stage:'returned'}])
  assert.doesNotMatch(JSON.stringify(result),/Private tenant|directory|ledger|Q1/)
}

// No child processes. Exercise both sides of the fixed two-window test scope.
{
  const desktop = 'DshIsolatedTest-11111111-1111-4111-8111-111111111111'
  const keys = ['DSH_PRIVATE_TEST_ACTIVE','DSH_PRIVATE_TEST_DESKTOP','DSH_CU_ISOLATED_TEST_TARGET_2']
  const previous = keys.map(k => process.env[k])
  try {
    process.env.DSH_PRIVATE_TEST_ACTIVE = '1'
    process.env.DSH_PRIVATE_TEST_DESKTOP = desktop
    process.env.DSH_CU_ISOLATED_TEST_TARGET_2 = '1:1'
    const one = {hwnd:'12',pid:process.pid+1}, two = {hwnd:'15',pid:process.pid+2}
    const make = (targets,readOnly=true) => new ComputerUse({strictWindowControls:true,strictCycle:true,
      isolatedNonInput:{desktop,targets,...(readOnly && {readOnly:true})}})
    for (const invalid of [[],[one,one],[one,{...two,pid:one.pid}],[one,{...two,hwnd:one.hwnd}],
      [one,{...two,pid:process.pid}],[one,two,{hwnd:'16',pid:process.pid+3}]])
      assert.throws(()=>make(invalid),/Invalid private/)
    assert.throws(()=>make([one,two],false),/Invalid private/)
    assert.equal(make([one]).workerEnvironment({}).DSH_CU_ISOLATED_TEST_TARGET_2,undefined)
    const cu = make([one,two])
    cu.ensureWorker = async () => { throw Error('unexpected dispatch') }
    assert.equal(cu.workerEnvironment({}).DSH_CU_ISOLATED_TEST_TARGET_2,'15:'+two.pid)
    two.hwnd = '17'
    assert.equal(cu.isolatedNonInput.targets[1].hwnd,'15')
    assert(Object.isFrozen(cu.isolatedNonInput.targets[1]))
    await assert.rejects(cu.call('windowBinding',{hwnd:17,documentText:true,preview:true}),{code:'BACKGROUND_SCOPE'})
    await assert.rejects(cu.call('uia',{hwnd:15,expectPid:one.pid,binding,documentText:true,
      query:true,targets:false}),{code:'BACKGROUND_SCOPE'})
    await assert.rejects(cu.call('uiaAct',{hwnd:15,expectPid:two.pid,binding,target:'x',
      action:'select',backgroundOnly:true,requireUnique:true}),{code:'BACKGROUND_SCOPE'})
    assert(!cu.proc)
  } finally {
    keys.forEach((k,i)=>{ if (previous[i] === undefined) delete process.env[k]; else process.env[k] = previous[i] })
  }
}
for (const swapped of [false,true]) {
  const s = machine('isolated-noninput'), first = {hwnd:68,pid:914}
  s.cu.isolatedNonInput.targets.unshift({hwnd:String(first.hwnd),pid:first.pid})
  Object.assign(s.cu.runtime,{isolatedHwnd:first.hwnd,isolatedPid:first.pid,isolatedTargets:swapped?[id,first]:[first,id]})
  if (swapped) {
    await assert.rejects(s.run())
    assert(!s.calls.includes('approval'))
  } else assert.equal((await s.run()).pid,id.pid)
}
for (const mode of ['background-sampled','foreground-sampled','isolated-noninput']) {
  const s = machine(mode)
  assert(s.bridge.backend({agent:s.agent}).specialist.includes(READ_TOOL))
  assert.equal(s.tool.isConcurrencySafe(),false)
  assert.deepEqual(Object.keys(s.tool.parameters).sort(),['hwnd','pid'])
  const exec = s.exec()
  const result = await s.run(exec)
  assert.deepEqual(result,{...id,foreground:mode,count:1,scanned:31,truncated:false,
    hasUnreadableElements:false,elements:[{role:'Text',name:'Cost',value:'007'}]})
  assert.deepEqual(s.calls,['start','cycle','promote','preview','approval','windowBinding','uia','end'])
  await assert.rejects(s.tool.execute(exec.arguments,exec))
  await s.run()
  assert.equal(s.calls.filter(x=>x==='approval').length,2)
  assert.equal(s.cu.listenerCount('handoff'),0)
}
for (const args of [null,{hwnd:71},{...id,action:'read'},{...id,binding},{...id,pid:'812'},
  {...id,pid:0},{...id,hwnd:1.5},{...id,hwnd:2147483648},Object.create(id)]) {
  const s = machine()
  await assert.rejects(s.run(s.exec(args)))
  assert.deepEqual(s.calls,[])
}
for (const response of ['rejected','unavailable','cancelled','allow',null,undefined]) {
  const s = machine()
  s.response = response
  await assert.rejects(s.run(),/One-time approval/)
  s.response = 'allowed-once'
  await assert.rejects(s.run())
  assert.equal(s.calls.filter(x=>x==='approval').length,1)
  assert(!s.calls.includes('windowBinding') && !s.calls.includes('uia'))
  assert.equal(s.calls.at(-1),'end')
  assert.equal(s.bridge.preflight({...s.exec(),name:'cua',arguments:{method:'getApp',params:{selector:'Ledger'}}}).kind,'deny')
  s.session.turn++
  await s.run()
}
for (const change of [
  s=>{ s.env.delegated=true }, s=>{ s.env.approvalPolicy='never' }, s=>{ s.config.dryRun=true },
  s=>{ s.env.promptsAvailable=false }, s=>{ s.cu.stopped=true }, s=>{ s.skill='unread' },
  s=>{ s.provider.providerName='other' }, s=>{ s.blocked=[{id:'revoked'}] },
  s=>{ delete s.services.cuaAccess }, s=>{ s.identity={pid:1} }, s=>{ s.identity={binding:''} },
  s=>{ s.identity={imagePath:'C:\\tools\\DeepSeek Harness.exe'} },
  s=>{ s.identity={imagePath:'C:\\apps\\\u202Eledger.exe'} },
  s=>{ s.identity={imagePath:'C:\\apps\\led"ger.exe'} }
]) {
  const s = machine()
  change(s)
  await assert.rejects(s.run())
  assert(!s.calls.includes('approval') && !s.calls.includes('uia'))
}
for (const change of [
  s=>{ s.blocked=[{id:'revoked'}] },s=>{ s.cu.cooperation.revision++ },s=>{ s.cu.stateSeq++ },
  s=>{ s.cu.workerGeneration='new' },s=>{ s.cu.emit('panic') },s=>{ s.session.turn++ },
  s=>{ s.bridge.forget(s.agent) },s=>{ s.bridge.dispose() },s=>{ s.lost=true },s=>{ s.brake='paused' },
  (s,exec)=>{exec.controller.abort()},(s,exec)=>{exec.arguments.pid++},(s,exec)=>{exec.token={}}
]) {
  for (const point of ['onApproval','duringRead']) {
    const s = machine(), exec = s.exec()
    s[point] = ()=>change(s,exec)
    await assert.rejects(s.run(exec))
    assert.equal(s.calls.includes('uia'),point==='duringRead')
    assert.equal(s.calls.at(-1),'end')
  }
}
{
  const s = machine('foreground-sampled')
  s.onApproval = () => {
    s.cu.cooperation.inputEpoch += 2
    s.cu.emit('handoff',s.cu.cooperation)
    s.bound = { foreground:'background-sampled' }
  }
  assert.equal((await s.run()).foreground,'background-sampled')
  s.duringRead = () => {s.cu.cooperation.inputEpoch++}
  await assert.rejects(s.run(),/WINDOW_READ_DENIED/)
}
for (const bound of [{previewId:'b'.repeat(32)},{binding:previewId},{title:'New title'},{processStartTicks:'987'},
  {desktop:'Other'},{imagePath:'C:\\apps\\other.exe'},{pid:1},{hwnd:2}]) {
  const s = machine()
  s.bound = bound
  await assert.rejects(s.run(),/WINDOW_READ_DENIED/)
  assert(s.calls.includes('approval') && s.calls.includes('windowBinding') && !s.calls.includes('uia'))
}
for (const data of [{binding:'bad'},{pid:993},{foreground:'unknown'},{documentOnly:false},
  {truncated:true},{hasUnreadableElements:true},{scanned:0},{count:2}]) {
  const s = machine()
  s.data = data
  await assert.rejects(s.run(),/incomplete/)
}
for (const row of [{isPassword:true},{isPassword:undefined},{isOffscreen:true},{pid:1},
  {nameTruncated:true},{valueStatus:'protected-or-unknown'}]) {
  const s = machine()
  s.row = row
  await assert.rejects(s.run(),/WINDOW_READ_DENIED/)
}
{
  const s = machine('foreground-sampled')
  s.config.strictBackground = true
  await assert.rejects(s.run())
  assert(!s.calls.includes('approval'))
}
{
  const s = machine('isolated-noninput')
  s.cu.isolatedNonInput.targets[0].pid++
  await assert.rejects(s.run())
  assert(!s.calls.includes('approval'))
}
{
  const s = machine()
  const first = await s.prepare(s.exec())
  s.bridge.preflight({...s.exec(),name:'cua',arguments:{method:'getApp',params:{selector:'Ledger'}}})
  await assert.rejects(s.tool.execute(first.arguments,first))
  await assert.rejects(s.run())
  assert.deepEqual(s.calls,[])
}
{
  const s = machine(), pending = s.exec()
  s.onApproval = () => {
    const official = {...s.exec(),name:'cua',arguments:{method:'getState',params:{appHandle:'old'}}}
    assert.equal(s.bridge.preflight(official).kind,'deny')
  }
  await assert.rejects(s.run(pending))
  assert(!s.calls.includes('windowBinding') && !s.calls.includes('uia'))
}
console.log('ok test-approved-read — per-call consent, native identity, interruption, isolation and no input tokens')
