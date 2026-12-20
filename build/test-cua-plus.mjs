// No desktop access. Exercise the new readbacks through the actual tool coordinator.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createCuaCoordinator, classifyCua, officialPolicy } from '../lib/official-cua.js'
const agent={}, other={}, signal=new AbortController().signal
const config={automationMode:'autonomous',strictBackground:true}
let n=0, turn=1, background=44, after=44, available=true, focus=0
const worker=Object.assign(new EventEmitter(),{
  ready:true,workerGeneration:'generation',cooperation:{active:false,inputEpoch:0},
  async withInputContext(c,fn){return fn()}, async waitInputReady(){},
  async actuate(op){assert.equal(op,'cuaPrepare');return {ready:true,desktopOwned:true}},
  async call(op,params,ms,kill,check){
    check()
    if(op==='focus'){focus++;return {hwnd:focus===1?background:after}}
    assert.equal(op,'ocrImage');assert.deepEqual(params,{image:'YWJj',width:140,height:80})
    return {language:'en',lines:[{text:'ticket',words:[]}]}
  },
})
const c=createCuaCoordinator({cu:worker,config,provider:()=> 'dsh-cua', available:()=>available?'cua':null,
  hooks:{onStart(){},onEnd(){},assertOwnership(){},contextOf:()=>({}),askBlocked:()=>null},claimOf:()=>({turn,sessionKey:'lab'}),
  approval:()=>({}),ensureCycle:async()=>({}),checkSkill:()=>null})
const req=(method,params)=>({agent,signal,arguments:{method,params}})
async function run(method,params,value){
  const e=req(method,params)
  assert.notEqual(c.preflight(e).kind,'deny',method)
  return c.dispatch(e,async()=>{n++;return {value}})
}
const t={appHandle:'opaque-app',windowId:'123'},sel={selector:'running.exe'}
const screenshot={windowId:t.windowId,data:'YWJj',pixelWidth:140,pixelHeight:80,mimeType:'image/png',coordinateSpace:'screenshot-pixels'}
const exec={agent,signal}
const denied=(m,p)=>assert.equal(c.preflight(req(m,p)).kind,'deny',m)
for(const method of ['typeText','paste','scroll','activate','launchApp','show','performAction'])
 assert.equal(officialPolicy(classifyCua({method,params:t}),config,{}).kind,'deny')
denied('getApp',sel)
await run('listApps',{},[{id:'not-running',isRunning:false},{id:sel.selector,isRunning:true}])
denied('getApp',{selector:'not-running'})
await run('getApp',sel,{appHandle:t.appHandle,name:'Fixture'})
denied('click',{...t,useSystemInput:true})
denied('pressKey',{appHandle:t.appHandle,key:'A'})
assert.equal(c.checkpoint(exec).count,0)
await run('screenshot',t,screenshot)
assert.equal((await c.ocr(exec)).lines[0].text,'ticket')
await assert.rejects(c.ocr({agent:other,signal}),/FRAME_UNAVAILABLE/)
available=false
await assert.rejects(c.ocr(exec),/FRAME_UNAVAILABLE/)
available=true
worker.cooperation.inputEpoch++
await assert.rejects(c.ocr(exec),/FRAME_UNAVAILABLE/)
await run('screenshot',t,screenshot)
turn++
await assert.rejects(c.ocr(exec),/FRAME_UNAVAILABLE/)
const late=req('screenshot',t)
assert.equal(c.preflight(late).kind,'allow')
await assert.rejects(c.dispatch(late,async()=>{turn++;return {value:screenshot}}),/CUA_INTERRUPTED/)
await assert.rejects(c.ocr(exec),/FRAME_UNAVAILABLE/)
await run('screenshot',t,screenshot)
background=0;focus=0
const before=n
await assert.rejects(run('click',t,{}),/BACKGROUND_REQUIRED/)
assert.equal(n,before)
assert.equal(c.checkpoint(exec).recent.at(-1).outcome,'not-dispatched')
background=44;after=123;focus=0
await run('invoke',t,{dispatched:true})
assert(c.checkpoint(exec).strictStop)
await assert.rejects(c.ocr(exec),/FRAME_UNAVAILABLE/)
denied('click',t)
after=44
await run('getState',{...t,windowId:'456'}, {})
assert.equal(c.checkpoint(exec).recent.at(-1).observation,undefined)
await run('getState',t,{...t,windowId:'999'})
assert.equal(c.checkpoint(exec).recent.at(-1).observation,undefined)
await run('getState',t,t)
assert.equal(c.checkpoint(exec).recent.at(-1).observation,'getState')
turn++
const failed=req('invoke',t)
assert.equal(c.preflight(failed).kind,'allow')
await assert.rejects(c.dispatch(failed,async()=>{throw Error('late failure')}),/late failure/)
assert(c.checkpoint(exec).strictStop)
await run('getState',t,{})
denied('invoke',t)
turn++
background=0;focus=0
await assert.rejects(run('getState',t,{}),/BACKGROUND_REQUIRED/)
config.strictBackground=false
for(let i=0;i<18;i++)await run('typeText',{...t,text:'do not log this'},{dispatched:i<17})
const cp=c.checkpoint(exec)
assert.equal(cp.count,21);assert.equal(cp.recent.length,16)
assert.equal(cp.recent.at(-1).outcome,'not-dispatched')
assert.doesNotMatch(JSON.stringify(cp),/opaque-app|do not log this|YWJj|123/)
assert.equal(c.checkpoint({agent:other}).count,0)
c.forget(agent);assert.equal(c.checkpoint(exec).count,0)
c.dispose()
console.log('PASS strict background, stale screenshot, scoped OCR, recent receipts and no automatic replay')
