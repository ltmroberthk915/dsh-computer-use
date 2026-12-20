import assert from 'node:assert/strict'
import { registerTools } from '../lib/tools.js'
function make(options={}) {
 const defs=new Map(),calls=[],agent={},exec={agent,signal:new AbortController().signal}
 const state={window:{hwnd:32,pid:44,active:false,minimized:false,rect:{x:20,y:10,width:100,height:80},title:'Test',class:'test'},ownedPopups:[],
   hitSamples:Array.from({length:9},(_,i)=>({target:true,receiver:32,x:45+25*Math.floor(i/3),y:30+20*(i%3)}))}
 const chromium=options.covered||options.chromium
 if(chromium)state.window.class='Chrome_WidgetWin_1'
 if(options.covered)Object.assign(state.hitSamples[4],{target:false,receiver:90})
 for(const i of options.blocked??[])Object.assign(state.hitSamples[i],{target:false,receiver:90})
 const text={role:'Text',pid:44,isPassword:false,isOffscreen:false,rectValid:true,intersectsVirtualScreen:true,
    rect:{x:30,y:20,width:80,height:16},name:'Item',value:'private',target:'no-input'}
 const cu={async call(op,a,timeout,kill,beforeDispatch){
   if(options.cold && !calls.length){
     beforeDispatch?.()
     cu.workerGeneration='ready'
     cu.cooperation={inputEpoch:7,revision:1,active:false}
     beforeDispatch?.()
     if(options.cold==='input')cu.cooperation.inputEpoch++
     if(options.cold==='handoff')cu.cooperation.revision++
   }
   calls.push(op)
   if(op==='windows'){
     assert.deepEqual(a,{inspectHwnd:32})
     const result=structuredClone(state)
     if(calls.length===1)options.first?.(result)
     else options.after?.(result)
     return result
   }
   assert.equal(op,'uia')
   if(chromium)assert.deepEqual(a,{hwnd:32,expectPid:44,coveredDocument:true})
   else assert.deepEqual(a,{hwnd:32,expectPid:44,query:true,targets:false,actions:false,anchor:'70,50',depth:20,maxNodes:500,limit:80,budgetMs:3500})
   if(options.nativeFailure)throw options.nativeFailure
   const doc={hwnd:32,pid:44,truncated:false,flat:[text,...[
     {pid:45},{role:'Edit'},{isPassword:null},{isPassword:true},{isOffscreen:true},{isOffscreen:undefined},
     {intersectsVirtualScreen:false},{rectValid:false},{rect:{...text.rect,x:200}},
     {pid:undefined},{pid:'44'},{isPassword:undefined},{isPassword:0},{role:'Document'},
     {role:'Button'},{name:' '},{rect:{...text.rect,width:0}},{rect:{...text.rect,y:NaN}}
   ].map(delta=>({...text,name:'filtered',...delta}))]}
   if(chromium)Object.assign(doc,{documentOnly:true,hasUnreadableElements:false})
   options.doc?.(doc)
   if(options.stop)cu.stopped=true
   return doc
 }}
 registerTools({ctx:{},cu,config:{strictBackground:options.strict!==false,desktopMode:'standalone'},defineTool:d=>d,
   hooks:{releaseCycle:async()=>{calls.push('release');return {released:true}}},register:d=>defs.set(d.name,d)})
 const tool=defs.get('computer_uia')
 assert.equal(!!tool.parameters.visibleText,options.strict!==false)
 return {read:(extra={})=>tool.execute({hwnd:32,visibleText:true,finish:true,...extra},exec),
   act:args=>defs.get('computer_uia_act').execute(args,exec),calls}
}
const ok=make()
const answer=await ok.read()
assert.deepEqual(ok.calls,['windows','uia','windows','release'])
assert.deepEqual(answer.visibleText,[{x:70,y:28,text:'Item'}])
assert.equal(answer.finishStatus,'released')
assert.equal(JSON.stringify(answer).includes('private'),false)
// Reject a state change during the first inspection, before querying even
// the authorized document. A normal cold start still performs one UIA read.
for(const chromium of [false,true])for(const cold of ['ok','input','handoff']){
 const f=make({cold,chromium})
 if(cold==='ok'){
   assert.deepEqual((await f.read()).visibleText,answer.visibleText)
   assert.deepEqual(f.calls,['windows','uia','windows','release'])
 }else{
   await assert.rejects(f.read(),/STALE_SNAPSHOT/)
   await assert.rejects(f.act({hwnd:32,id:'Save',action:'invoke'}),/TARGET_NOT_OBSERVED/)
   assert.deepEqual(f.calls,['windows'])
 }
}
for(const bad of [{hwnd:-1},{hwnd:null},{hwnd:undefined},{at:'23,40'},{depth:4},{focused:true},{snapshot:'s'},{targets:true},{anchor:'123,31'}]){
 const f=make()
 await assert.rejects(f.read(bad))
 assert.deepEqual(f.calls,[])
}
await assert.rejects(make({strict:false}).read())
for(const first of [s=>s.window.active=true,s=>s.window.minimized=true,s=>s.window.pid=0,s=>s.ownedPopups.push({}),s=>s.hitSamples[4].receiver=90,s=>s.hitSamples.length=0]){
 const f=make({first})
 await assert.rejects(f.read(),/BACKGROUND_UNAVAILABLE/)
 assert.deepEqual(f.calls,['windows'])
}
for(const opts of [{stop:true},{after:s=>s.window.title='replaced'},{after:s=>s.window.active=true},{after:s=>s.window.pid=55},{doc:d=>d.pid=55},{doc:d=>d.hwnd=29}]){
 const f=make(opts)
 await assert.rejects(f.read())
 assert.equal(f.calls.includes('release'),false)
 assert.equal(f.calls.filter(s=>s==='uia').length,1)
}
// A covered centre with an identified receiver is not a point query. The
// mock checks that the native request contains no arbitrary UIA selectors.
const covered=make({covered:true})
const coveredAnswer=await covered.read()
assert.deepEqual(covered.calls,['windows','uia','windows','release'])
assert.deepEqual(coveredAnswer.visibleText,[{x:70,y:28,text:'Item'}])
assert.equal(coveredAnswer.finishStatus,'released')
assert.match(coveredAnswer.scope,/Chromium document/)
assert.doesNotMatch(JSON.stringify(coveredAnswer),/private|filtered|no-input|receiver|"cover"|target|automationId/)

// The middle label contains the exact centre. A point traversal here would
// silently lose both neighbouring rows. All layouts get one document query.
for(const blocked of [[],[0],[4],[0,1,2,3,4,5,6,7,8]]){
 const f=make({chromium:true,blocked,doc:d=>{
   const row=d.flat[0]
   d.flat=['Last','Centre','First'].map((name,i)=>({...row,name,rect:{...row.rect,y:62-i*20}}))
 }})
 const result=await f.read()
 assert.deepEqual(result.visibleText.map(r=>r.text),['First','Centre','Last'])
 assert.equal(result.finishStatus,'released')
 assert.deepEqual(f.calls,['windows','uia','windows','release'])
}

// Code can expose all lines as one label. Retain the line boundaries and
// both edge rows. A matching key in a different process is outside scope.
for(const newline of ['\n','\r\n']){
 const lines=['Order      Receipt','','QK-7201    10000001','QK-7202    10000002','QK-7203    10000003']
 const f=make({chromium:true,doc:d=>{
   const row=d.flat[0]
   d.flat=[{...row,name:lines.join(newline)},{...row,pid:77,name:'QK-7201    99999999'}]
 }})
 const result=await f.read({finish:false})
 assert.deepEqual(result.visibleText.map(p=>p.text),[lines.join(newline)])
 assert.equal(result.truncated,false)
 assert.doesNotMatch(JSON.stringify(result),/99999999|no-input|private/)
 await assert.rejects(f.act({action:'invoke',target:'no-input'}),/TARGET_NOT_OBSERVED/)
 assert.deepEqual(f.calls,['windows','uia','windows'])
}

// Chrome may expose each cell separately. Keep duplicate keys observable
// in visual order so the caller can detect ambiguity without picking a row.
const duplicate=make({chromium:true,blocked:[0,4],doc:d=>{
 const row=d.flat[0]
 const cell=(x,y,name)=>({...row,name,rect:{x,y,width:30,height:12}})
 d.flat=[cell(75,60,'20000002'),cell(25,20,'QK-8123'),cell(25,60,'QK-8123'),cell(75,20,'20000001'),
   {...cell(75,20,'99999999'),isPassword:true},{...cell(25,60,'outside'),isOffscreen:true}]
}})
assert.deepEqual((await duplicate.read()).visibleText,[
 {x:40,y:26,text:'QK-8123'},{x:90,y:26,text:'20000001'},
 {x:40,y:66,text:'QK-8123'},{x:90,y:66,text:'20000002'}
])
assert.deepEqual(duplicate.calls,['windows','uia','windows','release'])

// The provider's maximum label length may be a clipped prefix. Do not
// mistake a normal release for confirmation that every label was complete.
const clipped=make({chromium:true,doc:d=>{
 d.flat=[{...d.flat[0],name:'QK-1000 10000001\n'.padEnd(160,'x')}]
}})
const boundary=await clipped.read()
assert.equal(boundary.truncated,true)
assert.equal(boundary.finishStatus,'released')
assert.deepEqual(clipped.calls,['windows','uia','windows','release'])
const partial=make({doc:d=>{d.truncated=true;d.hasUnreadableElements=true}})
const incomplete=await partial.read()
assert.equal(incomplete.truncated,true)
assert.equal(incomplete.hasUnreadableElements,true)
assert.deepEqual(partial.calls,['windows','uia','windows','release'])

// Older workers can refuse this operation or return an ordinary UIA shape.
// Neither permits a second UIA call, a point query or a fallback capture.
const nativeFailure=new Error('BACKGROUND_UNAVAILABLE: expected one complete document')
for(const covered of [true,false]){
 const refused=make({chromium:true,covered,nativeFailure})
 await assert.rejects(refused.read(),error=>error===nativeFailure)
 assert.deepEqual(refused.calls,['windows','uia'])
 const legacy=make({chromium:true,covered,doc:d=>{delete d.documentOnly}})
 await assert.rejects(legacy.read(),/STALE_SNAPSHOT/)
 assert.deepEqual(legacy.calls,['windows','uia'])
}
for(const doc of [
 d=>{delete d.documentOnly;delete d.hasUnreadableElements},
 d=>delete d.documentOnly,d=>d.documentOnly=false,d=>d.documentOnly=1,
 d=>d.truncated=true,d=>delete d.truncated,d=>d.hasUnreadableElements=true,d=>delete d.hasUnreadableElements,
 d=>delete d.pid,d=>d.pid='44',d=>d.pid=45,d=>d.hwnd=90,d=>d.flat=null,d=>d.flat=Array(81).fill(d.flat[0])
]){
 const f=make({covered:true,doc})
 await assert.rejects(f.read(),/STALE_SNAPSHOT/)
 assert.deepEqual(f.calls,['windows','uia'])
}

// Unknown, contradictory or incomplete hit evidence must stop before UIA.
for(const first of [
 s=>delete s.window.class,s=>s.window.class='Other',s=>s.window.class='chrome_widgetwin_1',
 s=>delete s.window.pid,s=>s.window.pid='44',s=>s.window.pid=0,s=>s.window.pid=-1,
 s=>s.hitSamples.pop(),s=>s.hitSamples[4]=null,s=>delete s.hitSamples[4].target,
 s=>s.hitSamples[4].target=true,s=>s.hitSamples[4].target=null,s=>s.hitSamples[4].receiver=32,
 s=>delete s.hitSamples[4].receiver,s=>s.hitSamples[4].receiver=0,s=>s.hitSamples[4].receiver=-1,
 s=>s.hitSamples[4].receiver='90',s=>delete s.hitSamples[4].x,s=>s.hitSamples[4].y=1.5,
 s=>s.hitSamples[0]=null,s=>delete s.hitSamples[3],s=>s.hitSamples[7].receiver=0,s=>s.hitSamples[2].target=false
]){
 const f=make({covered:true,first})
 await assert.rejects(f.read(),/BACKGROUND_UNAVAILABLE/)
 assert.deepEqual(f.calls,['windows'])
}

for(const after of [
 s=>s.window.pid=45,s=>s.window.class='Other',s=>s.window.rect.x++,s=>s.ownedPopups.push({}),
 s=>Object.assign(s.hitSamples[4],{target:true,receiver:32}),s=>s.hitSamples[4].receiver=0,
 s=>s.hitSamples[4].receiver=91,s=>s.hitSamples[4].x++
]){
 const f=make({covered:true,after})
 await assert.rejects(f.read(),/BACKGROUND_UNAVAILABLE|STALE_SNAPSHOT/,String(after))
 assert.deepEqual(f.calls,['windows','uia','windows'])
}
// A cover can appear at the centre or just an edge, or disappear between
// inspections. Do not expose text or call UIA again in any of those cases.
for(const [blocked,index] of [[[],4],[[],8],[[1],1],[[0,1,2,3,4,5,6,7,8],6]]){
 const f=make({chromium:true,blocked,after:s=>{
   const p=s.hitSamples[index]
   Object.assign(p,p.target?{target:false,receiver:90}:{target:true,receiver:32})
 }})
 await assert.rejects(f.read(),/STALE_SNAPSHOT/)
 assert.deepEqual(f.calls,['windows','uia','windows'])
}
console.log('ok background and Chromium document scope, native refusal, identity, filtering and hit consistency')
