import assert from 'node:assert/strict'
import { registerTools } from '../lib/tools.js'
import { policyDecision } from '../lib/policy.js'
import { columnSpec, describeLabels, renderLabels } from '../lib/visible-table.js'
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
   const cap=options.expectedMaxNodes
   if(chromium)assert.deepEqual(a,{hwnd:32,expectPid:44,coveredDocument:true,...(cap!==undefined&&{maxNodes:cap})})
   else assert.deepEqual(a,{hwnd:32,expectPid:44,query:true,targets:false,actions:false,anchor:'70,50',depth:20,maxNodes:cap??500,limit:80,budgetMs:3500})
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
 const entries=[]
 registerTools({ctx:{},cu,config:{strictBackground:options.strict!==false,desktopMode:'standalone'},defineTool:d=>d,
   hooks:{enterLocal:(name,args)=>{entries.push([name,policyDecision(name,args,'read-only').kind])},
     releaseCycle:async()=>{calls.push('release');return {released:true}}},register:d=>defs.set(d.name,d)})
 const tool=defs.get('computer_uia')
 assert.equal(!!tool.parameters.visibleText,options.strict!==false)
 return {description:tool.description,entries,parameters:tool.parameters,query:args=>tool.execute(args,exec),
   render:(args,result)=>JSON.parse(tool.output.render(args,result)[0].text),
   read:(extra={})=>tool.execute({hwnd:32,visibleText:true,finish:true,...extra},exec),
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

// Exercise the public tool and renderer using synthetic window evidence.
// No arithmetic request or arbitrary selector may escape into the worker.
const menu=[
 ['Price','Kind','Town'],
 ['40','A','Z'],
 ['999','B','Z'],
 ['83','A','Z'],
 ['1234','A','Y']
]
const priceFilter=['Price','Kind','A','Town','Z']
const menuResult={column:'Price',matchedRows:[1,3],sum:'123',minRows:[1],maxRows:[3]}
const summarizeArgs=(summarize=priceFilter)=>({hwnd:32,visibleText:true,finish:true,summarize})
const finalCalls=['windows','uia','windows','release']
const xOf=i=>26+i*10, yOf=i=>25+i*10
function tableFixture(rows,options={}) {
 const {caption=[],editDoc,...rest}=options
 const fixture=make({chromium:true,...rest,doc:d=>{
   const label=(x,y,name)=>({...d.flat[0],name,rect:{x:x-4,y:y-3,width:8,height:6}})
   d.flat=[...caption.map(([x,y,name])=>label(x,y,name)),
     ...rows.flatMap((row,r)=>row.map((name,c)=>label(xOf(c),yOf(r),name)))]
   editDoc?.(d)
 }})
 return fixture
}
const labelsOf=(rows,caption=[])=>[
 ...caption.map(([x,y,text])=>({x,y,text})),
 ...rows.flatMap((row,i)=>row.map((text,j)=>({x:xOf(j),y:yOf(i),text})))
]
function checkRendered(f,args,value) {
 const body=f.render(args,value)
 for(const key of ['hwnd','pid','scope','truncated','hasUnreadableElements','finishStatus','summary','summaryUnavailable'])
   assert.deepEqual(body[key],value[key],key)
 if(body.rows){
   assert.equal(body.y.length,body.rows.length)
   assert.equal(body.x.length,body.rows.length)
   const all=(body.caption??[]).map(([x,y,text])=>({x,y,text}))
   for(const [i,row] of body.rows.entries()){
     assert.equal(body.x[i].length,row.length)
     for(const [j,text] of row.entries())all.push({x:body.x[i][j],y:body.y[i],text})
   }
   assert.deepEqual(all,value.visibleText)
 }else{
   assert.deepEqual(body.visibleText,value.visibleText)
 }
 assert.doesNotMatch(JSON.stringify([body,value]),/private|no-input|SECRET-HIDDEN|automationId|receiver/)
 return body
}
async function summarized(rows,args,expected,options={}) {
 const f=tableFixture(rows,options)
 const response=await f.query(args)
 assert.deepEqual(response.visibleText,labelsOf(rows,options.caption))
 assert.deepEqual(response.summary,expected)
 assert(!Object.hasOwn(response,'summaryUnavailable'))
 assert.equal(response.finishStatus,args.finish?'released':undefined)
 assert.deepEqual(f.calls,args.finish?finalCalls:finalCalls.slice(0,3))
 const rendered=checkRendered(f,args,response)
 assert.deepEqual(rendered.rows,rows)
 assert.deepEqual(rendered.caption??[],options.caption??[])
 await assert.rejects(f.act({hwnd:32,id:'Price',action:'setValue',value:'0'}),/TARGET_NOT_OBSERVED/)
 assert.deepEqual(f.calls,args.finish?finalCalls:finalCalls.slice(0,3))
}
assert.equal(ok.parameters.summarize?.type,'array')
assert.equal(make({strict:false}).parameters.summarize,undefined)
// Replay the two real document calls verbatim. Never infer finish from
// maxNodes or convert a document read into an observation for input.
for(const args of [{hwnd:32,visibleText:true,maxNodes:300},{hwnd:32,visibleText:true,maxNodes:300,finish:true}]){
 for(const layout of [{chromium:true},{covered:true},{chromium:false}]){
   const f=make({...layout,expectedMaxNodes:300})
   const result=await f.query(Object.freeze(args))
   assert.deepEqual(result.visibleText,answer.visibleText)
   assert.equal(result.finishStatus,args.finish?'released':undefined)
   assert.deepEqual(f.entries,[['computer_uia','allow']])
   assert.doesNotMatch(JSON.stringify(result),/private|filtered|no-input|receiver|target|automationId/)
   await assert.rejects(f.act({hwnd:32,target:'no-input',action:'invoke'}),/TARGET_NOT_OBSERVED/)
   assert.deepEqual(f.calls,args.finish?finalCalls:finalCalls.slice(0,3))
 }
}
// Both document routes honor the exact cap. A narrower point traversal
// still cannot prove that the entire table was read.
for(const maxNodes of [10,137,300]){
 const rows=menu.slice(0,2)
 const args={hwnd:32,summarize:priceFilter,maxNodes,finish:true}
 const expected={column:'Price',matchedRows:[1],sum:'40',minRows:[1],maxRows:[1]}
 await summarized(rows,args,expected,{covered:true,expectedMaxNodes:maxNodes})
 await summarized(rows,{...args,visibleText:true,finish:false},expected,{expectedMaxNodes:maxNodes})
 const f=tableFixture(rows,{chromium:false,expectedMaxNodes:maxNodes})
 const result=await f.query(args)
 assert.equal(result.summary,undefined)
 assert.ok(result.summaryUnavailable)
 assert.deepEqual(result.visibleText,labelsOf(rows))
 assert.equal(result.finishStatus,'released')
 assert.deepEqual(f.calls,finalCalls)
}
// Invalid budgets must fail before inspection, with no clamping, coercion,
// release, or fallback to selectors or the broad controls query.
for(const form of [{visibleText:true},{summarize:priceFilter},{visibleText:true,summarize:priceFilter}]){
 for(const maxNodes of [null,false,true,'10','300',[],[10],{},-1,0,9,10.5,299.99,301,500,NaN,Infinity,-Infinity,Number.MAX_SAFE_INTEGER+1]){
   const f=make({covered:true})
   await assert.rejects(f.query({hwnd:32,...form,maxNodes,finish:true}),/BACKGROUND_SCOPE|INVALID_ARGUMENT/)
   assert.deepEqual(f.calls,[])
 }
 for(const extra of [{hwnd:0},{targets:true},{role:'Edit'},{actions:true},{at:'26,25'},{anchor:'26,25'},
   {snapshot:'old'},{budgetMs:400},{depth:6},{limit:12},{coveredDocument:true},{expectPid:44}]){
   const f=make()
   await assert.rejects(f.query({hwnd:32,...form,maxNodes:300,finish:true,...extra}))
   assert.deepEqual(f.calls,[])
 }
 const disabled=make({strict:false})
 await assert.rejects(disabled.query({hwnd:32,...form,maxNodes:300,finish:true}))
 assert.deepEqual(disabled.calls,[])
}
{
 const f=make({covered:true,expectedMaxNodes:10,nativeFailure})
 await assert.rejects(f.query({hwnd:32,visibleText:true,maxNodes:10,finish:true}),error=>error===nativeFailure)
 assert.deepEqual(f.calls,['windows','uia'])
}
// Execute the exact JSON shown to the model. No helper defaults may supply
// a missing visibleText flag, summary parameter or final release request.
{
 const f=tableFixture(menu)
 const examples=f.description.match(/\{[^{}]*"summarize"[^{}]*\}/g)??[]
 assert.deepEqual(examples,[JSON.stringify({hwnd:32,summarize:priceFilter,finish:true})])
 assert.doesNotMatch(make({strict:false}).description,/"summarize"/)
 const args=JSON.parse(examples[0])
 const result=await f.query(args)
 assert.deepEqual(result.summary,menuResult)
 assert.deepEqual(result.visibleText,labelsOf(menu))
 assert.equal(result.finishStatus,'released')
 const rendered=checkRendered(f,args,result)
 assert.deepEqual(rendered.rows,menu)
 assert.deepEqual(rendered.summary,menuResult)
 assert.equal(rendered.finishStatus,'released')
 assert.deepEqual(f.entries,[['computer_uia','allow']])
 assert.deepEqual(f.calls,finalCalls)
}
await summarized(menu,Object.freeze(summarizeArgs(Object.freeze([...priceFilter]))),menuResult)
await summarized(menu,{hwnd:32,summarize:[...priceFilter]},menuResult)
await summarized(menu,{hwnd:32,summarize:[...priceFilter],finish:true},menuResult,
 {caption:[[56,15,'Catalogue']]})
await summarized(menu,summarizeArgs(['Price','Town','Z','Kind','A']),menuResult,
 {caption:[[36,15,'Catalogue'],[86,15,'Catalogue']]})
// No filtering criteria, negative values, ties, and exact decimal sums beyond Number precision.
await summarized([['Group','Mass'],['V','-4'],['W','7'],['X','7'],['Y','-4'],['Z','0']],
  summarizeArgs(['Mass']),{column:'Mass',matchedRows:[1,2,3,4,5],sum:'6',minRows:[1,4],maxRows:[2,3]})
await summarized([['Group','Mass'],['V','-9007199254740993'],['W','-9007199254740992']],
  summarizeArgs(['Mass']),{column:'Mass',matchedRows:[1,2],sum:'-18014398509481985',minRows:[1],maxRows:[2]})
await summarized([['类别','金额'],['北','0'],['南','-2'],['北','0']],
  summarizeArgs(['金额','类别','北']),{column:'金额',matchedRows:[1,3],sum:'0',minRows:[1,3],maxRows:[1,3]})
await summarized(menu,summarizeArgs(['Price','Kind','a']),
  {column:'Price',matchedRows:[],sum:'0',minRows:[],maxRows:[]})
await summarized(menu,summarizeArgs(['Price','Kind','B','Town','Z']),
  {column:'Price',matchedRows:[2],sum:'999',minRows:[2],maxRows:[2]})
await summarized([['Price','Kind'],['9','a.b'],['2','aXb']],summarizeArgs(['Price','Kind','a.b']),
  {column:'Price',matchedRows:[1],sum:'9',minRows:[1],maxRows:[1]})
const headings=['A','B','C','D','E','F','G','H']
await summarized([['Amount',...headings],['42',...headings],['99',...headings.slice(0,7),'Q']],
  summarizeArgs(['Amount',...headings.flatMap(name=>[name,name])]),
  {column:'Amount',matchedRows:[1],sum:'42',minRows:[1],maxRows:[1]})
// Ordinary reads keep their full structured evidence and do not compute a summary.
{
 const f=tableFixture(menu)
 const args={hwnd:32,visibleText:true,finish:true}
 const original=await f.query(args)
 assert.deepEqual(original.visibleText,labelsOf(menu))
 assert(!Object.hasOwn(original,'summary')&&!Object.hasOwn(original,'summaryUnavailable'))
 assert.deepEqual(checkRendered(f,args,original).rows,menu)
 assert.deepEqual(f.calls,finalCalls)
}

async function unavailable(rows,options={},spec=priceFilter) {
 const f=tableFixture(rows,options)
 const args=summarizeArgs(spec)
 const result=await f.query(args)
 assert(!Object.hasOwn(result,'summary'))
 assert.equal(typeof result.summaryUnavailable,'string')
 assert.ok(result.summaryUnavailable.trim().length)
 assert.equal(result.finishStatus,'released')
 assert.deepEqual(f.calls,finalCalls)
 assert.ok(Array.isArray(result.visibleText))
 if(!options.editDoc)assert.deepEqual(result.visibleText,labelsOf(rows,options.caption))
 const body=checkRendered(f,args,result)
 assert(!Object.hasOwn(body,'summary'))
 if(!result.tableLayout)assert.deepEqual(body.visibleText,result.visibleText)
 return result
}
// Malformed numbers invalidate the whole aggregate, even if a filter would
// exclude that row. Never silently omit invalid, clipped or concealed data.
for(const malformed of ['00','01','-01','-0','+2','1,000','9.0','3e2','0x10','２','NaN','12n',' 1','9\n','2\u200b0']){
 const bad=structuredClone(menu)
 bad[2][0]=malformed
 await unavailable(bad)
}
for(const spec of [['price'],['Unknown'],['Price','Elsewhere','A']])await unavailable(menu,{},spec)
await unavailable(menu,{chromium:false})
const long=structuredClone(menu)
long[2][1]='x'.repeat(160)
assert.equal((await unavailable(long)).truncated,true)
for(const bad of [{pid:88},{isPassword:true},{isPassword:null},{isOffscreen:true},{role:'Edit'},
 {rectValid:false},{intersectsVirtualScreen:false},{rect:{x:190,y:23,width:8,height:6}}]){
 const filtered=await unavailable(menu,{editDoc:d=>d.flat.push({...d.flat[0],name:'SECRET-HIDDEN',...bad})})
 assert.deepEqual(filtered.visibleText,labelsOf(menu))
}
// Same visual widths alone do not prove column alignment or header identity.
for(const invalid of [
 [['Price','Kind','Kind'],...menu.slice(1)],
 [['Price','Kind','ＫＩＮＤ'],...menu.slice(1)],
 [['Price','Kind','345'],...menu.slice(1)],
 [menu[0],menu[1],menu[0],...menu.slice(2)],
 [menu[0],menu[1].slice(0,2),...menu.slice(2)],
 [menu[0],menu[1],[...menu[2],'extra'],...menu.slice(3)],
 [menu[0]]
])await unavailable(invalid,{},['Price'])
for(const editDoc of [
 d=>{d.flat[5].rect.y+=3},
 d=>{d.flat[4].rect.x=d.flat[3].rect.x},
 d=>{d.flat[4].rect.x+=7},
 d=>{d.flat.splice(4,0,{...d.flat[4]})}
])await unavailable(menu,{editDoc})
await unavailable(menu,{caption:[[36,15,'First'],[86,15,'Second']]})
// One third of the header spacing is the maximum unambiguous offset.
// Reversing the provider order must not change the visual order or indices.
const shiftColumn=drift=>d=>{
 for(const [i,cell] of d.flat.entries())cell.rect.x+=(i%3)*2
 d.flat[4].rect.x+=drift
 d.flat.reverse()
}
{
 const f=tableFixture(menu,{editDoc:shiftColumn(4)})
 const args=summarizeArgs()
 const result=await f.query(args)
 assert.deepEqual(result.summary,menuResult)
 assert.deepEqual(checkRendered(f,args,result).x[1],[26,42,50])
 assert.deepEqual(f.calls,finalCalls)
}
for(const editDoc of [
 shiftColumn(5),
 d=>{for(const cell of d.flat.slice(6))cell.rect.y+=8},
 d=>{for(const cell of d.flat.slice(0,3))cell.rect.y+=9},
 d=>{for(const [i,cell] of d.flat.entries())cell.rect.x=22+2*(i%3)}
]){
 const value=await unavailable(menu,{editDoc})
 assert.equal(value.tableLayout,undefined)
}

// Invalid instructions must stop before inspection. They cannot become a
// normal broad UIA query, a second lookup or an unconstrained document read.
for(const invalid of [null,false,1,'Price',{},[],[''],[' '],[2],['Price','Kind'],['Price','Kind',null],
 ['Price','Kind',2],['Price','Kind',{}],['Price','Kind',['A']],['Price','Price','40'],
 ['Price','ＰＲＩＣＥ','40'],['Price','Kind','A','kind','B'],Array(1),['Price',,'A'],
 ['Price','Kind',' '],['Price','Kind','A\u0000'],['Price\u202e'],['x'.repeat(160)],
 ['Price','Kind','A','Kind','B'],['Price',...[...headings,'I'].flatMap(k=>[k,'v'])]]){
 const f=tableFixture(menu)
 await assert.rejects(f.query(summarizeArgs(invalid)))
 assert.deepEqual(f.calls,[])
}
for(const extra of [{hwnd:undefined},{hwnd:0},{finish:'true'},{visibleText:false},{role:'Edit'},{targets:true},
 {anchor:'26,25'},{at:'26,25'},{limit:12},{depth:6},{snapshot:'old'},{since:'old'},{budgetMs:400}]){
 const f=tableFixture(menu)
 await assert.rejects(f.query({...summarizeArgs(),...extra}))
 assert.deepEqual(f.calls,[])
}
for(const explicit of [true,false]){
 const f=tableFixture(menu,{strict:false})
 await assert.rejects(f.query({hwnd:32,summarize:['Price'],...(explicit&&{visibleText:true})}))
 assert.deepEqual(f.calls,[])
}
// Identity and native coverage failures still throw, regardless of whether
// the table could otherwise be summarized. No release on an interrupted read.
for(const options of [
 {after:s=>s.window.pid++},{after:s=>s.window.title='Changed'},
 {after:s=>s.window.active=true},{after:s=>s.hitSamples[0].x++},
 {editDoc:d=>d.truncated=true},{editDoc:d=>d.hasUnreadableElements=true},
 {editDoc:d=>d.documentOnly=false},{editDoc:d=>d.pid++},{stop:true},{nativeFailure}
]){
 const f=tableFixture(menu,options)
 await assert.rejects(f.query(summarizeArgs()),/STALE_SNAPSHOT|BACKGROUND_UNAVAILABLE|UIA_READ_STOPPED/)
 assert.equal(f.calls.filter(op=>op==='uia').length,1)
 assert(!f.calls.includes('release'))
}
console.log('ok strict one-read table summaries, exact integers, alignment, rendering and refusal boundaries')

// Field names are labels on already-authorized data. Check both the API and
// what the model sees, including all coordinates and non-table status text.
async function documentFields(rows,records,options={}) {
 const {finish=true,summary,summarize,caption=[],...rest}=options
 const args=Object.freeze({hwnd:32,visibleText:true,maxNodes:300,...(summarize&&{summarize}),...(finish&&{finish})})
 const f=tableFixture(rows,{caption,expectedMaxNodes:300,...rest})
 const value=await f.query(args)
 assert.deepEqual(f.entries,[['computer_uia','allow']])
 assert.deepEqual(value.visibleText,labelsOf(rows,caption))
 assert.equal(value.finishStatus,finish?'released':undefined)
 const body=checkRendered(f,args,value)
 for(const side of [value,body]){
   assert.equal(Object.hasOwn(side,'records'),records!==undefined,JSON.stringify(rows))
   if(records){
     assert(Array.isArray(side.records))
     assert.deepEqual(side.records.map(row=>Object.fromEntries(Object.entries(row))),records)
   }
   assert.deepEqual(side.summary,summary)
   assert.equal(Object.hasOwn(side,'summaryUnavailable'),!!summarize&&!summary)
 }
 if(body.rows){
   assert(value.tableLayout)
   assert.deepEqual(body.rows,rows)
   assert.deepEqual(body.caption??[],caption)
 }else{
   assert.equal(value.tableLayout,undefined)
   assert.deepEqual(body.visibleText,value.visibleText)
   for(const field of ['caption','rows','x','y'])assert(!Object.hasOwn(body,field))
 }
 if(records){
   assert.equal(value.truncated,false)
   assert.equal(value.hasUnreadableElements,false)
   assert.equal(!!body.rows,rows[0].length>1)
   await assert.rejects(f.act({hwnd:32,id:'Rack',action:'setValue',value:'7'}),/TARGET_NOT_OBSERVED/)
 }
 assert.deepEqual(f.calls,finish?finalCalls:finalCalls.slice(0,3))
 return value
}

// Grid order follows the screen even when the provider traverses backwards.
// Repeated values in a single column must not collapse distinct rows.
const bins=[['Rack','Zone','Units'],['S8','N','5'],['B2','W','-1'],['S8','E','3']]
const binFields=[{Rack:'S8',Zone:'N',Units:'5'},{Rack:'B2',Zone:'W',Units:'-1'},{Rack:'S8',Zone:'E',Units:'3'}]
await documentFields(bins,binFields,{caption:[[41,15,'Inventory']],covered:true,finish:false,
 editDoc:d=>d.flat.reverse()})
await documentFields(bins,binFields,{summarize:['Units','Rack','S8'],
 summary:{column:'Units',matchedRows:[1,3],sum:'8',minRows:[3],maxRows:[1]}})

// A text editor may supply a single multiline label plus unrelated status
// labels. Keep identifiers, leading zeros, large numbers and newlines intact.
const ledger=['Sensor Ticks','D9 002','K7 9007199254740993','M6 41','P8 16']
const ledgerFields=[{Sensor:'D9',Ticks:'002'},{Sensor:'K7',Ticks:'9007199254740993'},
 {Sensor:'M6',Ticks:'41'},{Sensor:'P8',Ticks:'16'}]
const editorRows=text=>[['Snapshot'],[text],['Ln 3, Col 5'],['UTF-8']]
for(const newline of ['\n','\r\n'])for(const end of ['',newline]){
 const rows=editorRows(ledger.join(newline)+end)
 await documentFields(rows,ledgerFields,{covered:true,finish:!!end,editDoc:d=>d.flat.reverse()})
}
await documentFields(editorRows(ledger.join('\n')),ledgerFields,{summarize:['Ticks']})
await documentFields([['City Level\nLima 18\nKyoto 32']],[{City:'Lima',Level:'18'},{City:'Kyoto',Level:'32'}])

await documentFields([['班次 站点\nA3 东港\nB7 西桥']],[{'班次':'A3','站点':'东港'},{'班次':'B7','站点':'西桥'}])
for(const rows of [
 [['Tax','ＴＡＸ'],['D4','7'],['D9','8']],
 [['Bay','Trips'],['A1','7'],['a1','7']],
 [['Tag','Band'],['A1','High'],['West','B2']],
 [['Bay','Trips'],['A1','7'],['A1','7']]
]){
 await documentFields(rows)
 await documentFields([[rows.map(r=>r.join(' ')).join('\n')]])
}

// Equal-width identifiers can use identical padding on every row.
for (const gap of ['   ', '     ', '       ']) {
  const block = ['Zone' + gap + 'Seats', 'AB12' + gap + '08', 'CD34' + gap + '13'].join('\n')
  await documentFields(editorRows(block), [{Zone:'AB12',Seats:'08'},{Zone:'CD34',Seats:'13'}])
  await documentFields(editorRows(block.replace('AB12', 'AB123')))
}
// Fixed-width editors may pad short values with spaces. Every column
// start must line up, including the headers and both numeric columns.
const padded=['Port     Days    Rate','U2       3       004','Harbor   14      701','Bay      7       512']
const portFields=[{Port:'U2',Days:'3',Rate:'004'},{Port:'Harbor',Days:'14',Rate:'701'},{Port:'Bay',Days:'7',Rate:'512'}]
for(const newline of ['\n','\r\n']){
 const block=padded.join(newline)+newline
 await documentFields(editorRows(block),portFields)
 await documentFields(editorRows(block.replace('14      701','14     701')))
 await documentFields(editorRows(block.replace('Bay      7','Bay     7')))
}
for(const block of ['Code  Rate\nAA12  2\nBB13  3','Box   Day Rate\nA     1   6\nXY    2   7',
 'Box   Days\nA     2\nB     3 ',' Box   Days\n A     2\n B     3'])
 await documentFields([[block]])

// Human-readable text can stay available when it is not safe to infer a
// unique schema. No partially inferred rows and no field names from a caption.
for(const block of [
 'Station Count\nX3 5', 'Station Count\nX3 5\nX3 5',
 'Station Count\nX3 5\nY4', 'Station Count\nX3 5\nY4 6 pending',
 'Station Count\n\nX3 5\nY4 6', 'Station Count\nX3 5\nY4 6\n\n',
 'Station Count\r\nX3 5\nY4 6', 'Station Count\rX3 5\rY4 6',
 'Station Count\nX3\t5\nY4 6', 'Station Count\nX3 5\nY4  6',
 'Station Count\nX3 5\nStation Count\nY4 6',
 'Station Station\nX3 5\nY4 6', 'Station ＳＴＡＴＩＯＮ\nX3 5\nY4 6',
 'plain text\nnot a\ntable here', 'Station Count\nX3 5\nY4 6\u202e',
 'Station Count\nX3 5\nY4 6\u200b',
 'Station Count\n'+'A'.repeat(33)+' 5\nY4 6'
])await documentFields(editorRows(block))
const simpleBlock='Dock Load\nNorth 9\nSouth 6'
await documentFields([[simpleBlock],['Port Days\nA 7\nB 8']])
await documentFields([[simpleBlock],['One line\nand another']])
for(const key of ['__proto__','prototype','constructor','toString','hasOwnProperty','toJSON','then','ＣＯＮＳＴＲＵＣＴＯＲ']){
 const unsafe=[[key,'Value'],['A','1'],['B','2']]
 await documentFields(unsafe)
 await documentFields([[unsafe.map(r=>r.join(' ')).join('\n')]])
}

// The derived view is bounded even for a short label whose long column
// names would be repeated many times. Original evidence remains available.
const blockOf=rows=>[[rows.map(r=>r.join(' ')).join('\n')]]
const shortGrid=(columns,count)=>[headings.slice(0,columns),
 ...Array.from({length:count},(_,i)=>Array.from({length:columns},(_,j)=>String((i+j)%10)))]
for(const grid of [shortGrid(6,4),shortGrid(3,8)]){
 const records=grid.slice(1).map(row=>Object.fromEntries(grid[0].map((h,i)=>[h,row[i]])))
 await documentFields(blockOf(grid),records)
}
for(const grid of [shortGrid(7,2),shortGrid(3,9),shortGrid(5,5),
 [['A'.repeat(30),'B'.repeat(30)],...shortGrid(2,8).slice(1)]])await documentFields(blockOf(grid))

for(const rows of [bins,editorRows(simpleBlock)]){
 await documentFields(rows,undefined,{chromium:false})
 for(const bad of [{pid:85},{isPassword:true},{isOffscreen:true},{role:'Edit'}])
   await documentFields(rows,undefined,{editDoc:d=>d.flat.push({...d.flat[0],name:'SECRET-HIDDEN',...bad})})
 for(const editDoc of [d=>d.truncated=true,d=>d.hasUnreadableElements=true]){
   const f=tableFixture(rows,{covered:true,editDoc})
   await assert.rejects(f.read(),/STALE_SNAPSHOT/)
   assert.deepEqual(f.calls,['windows','uia'])
 }
}
const clippedBlock=await documentFields([[simpleBlock],['z'.repeat(160)]])
assert.equal(clippedBlock.truncated,true)
console.log('ok short document records, original evidence, strict scope and ambiguity checks')

// A projection is local to one completed document. Validate the pure data
// path independently of tool dispatch and the provider.
{
 const getter=Object.defineProperty([],0,{get(){throw Error('unexpected getter')}})
 for(const bad of [undefined,null,'Field',{},[],Array(1),getter,['a',, 'b'],[1],[false],[null],[{}],
   [new String('Field')],[''],[' Leading'],['Trailing '],['H\nI'],['X\u200bY'],['a'.repeat(160)],
   ['A','A'],['A','a'],['A','Ａ'],['A','B','C','D','E','F','G']])
   assert.throws(()=>columnSpec(bad),/^Error: INVALID_ARGUMENT/)
 const max=Object.freeze(['F','E','D','C','B','A'])
 assert.deepEqual(columnSpec(max),max)
 assert.notEqual(columnSpec(max),max)
 const source=[['Port','Gauge','Band'],['P8','002','Lo'],['P5','9007199254740993','Hi'],['P1','003','Lo']]
 const grid=labelsOf(source)
 const block=[{x:12,y:12,text:'Inspector'},{x:21,y:30,text:source.map(r=>r.join(' ')).join('\r\n')+'\r\n'}]
 for(const labels of [grid,block]){
   const columns=['Band','Gauge']
   const expected={columns:[...columns],rows:[['Lo','002'],['Hi','9007199254740993'],['Lo','003']]}
   const original=describeLabels(labels,undefined,true)
   assert(!Object.hasOwn(original,'projection')&&!Object.hasOwn(original,'projectionUnavailable'))
   const result=describeLabels(labels,undefined,true,columns)
   columns.reverse()
   assert.deepEqual(result,{...original,projection:expected})
   const rendered=JSON.parse(renderLabels({...result,visibleText:labels,truncated:false,hasUnreadableElements:false,
     finishStatus:'released'})[0].text)
   assert.deepEqual(rendered.projection,expected)
   assert.deepEqual(rendered.records,original.records)
   assert.equal(rendered.finishStatus,'released')
   if(labels===grid){
     assert.deepEqual(rendered.rows,source)
     assert.deepEqual(rendered.rows.flatMap((r,i)=>r.map((text,j)=>({text,x:rendered.x[i][j],y:rendered.y[i]}))),labels)
   }else assert.deepEqual(rendered.visibleText,labels)
   assert.deepEqual(describeLabels(labels,undefined,true,['Band']).projection.rows,[['Lo'],['Hi'],['Lo']])
   assert.throws(()=>describeLabels(labels,['Gauge'],true,['Port']),/INVALID_ARGUMENT/)
   assert.throws(()=>describeLabels(labels,undefined,false,[]),/INVALID_ARGUMENT/)
   for(const [complete,names] of [[false,['Port']],[true,['Band','Missing']],[true,['band']],[true,['Ｂand']],
     [true,['constructor']],[true,['__proto__']],[true,['toString']]]){
     const failed=describeLabels(labels,undefined,complete,names)
     assert(!Object.hasOwn(failed,'projection'))
     assert.match(failed.projectionUnavailable,/\S/)
     assert.deepEqual(failed.records,complete?original.records:undefined)
   }
 }
 for(const labels of [grid.slice(1),[...block,block[1]],labelsOf([source[0],source[1],source[1]]),
   labelsOf([['Port','ＰＯＲＴ'],['X','3'],['Y','4']]),labelsOf([source[0],...Array.from({length:9},(_,i)=>['Q',String(i),'Lo'])])]){
   const failed=describeLabels(labels,undefined,true,['Port'])
   assert(!failed.records&&!failed.projection)
   assert.match(failed.projectionUnavailable,/\S/)
 }
}
console.log('ok exact document column projection, retained evidence and closed failure paths')

// Exercise the public definition, native request boundary, and rendered answer.
assert.equal(ok.parameters.returnColumns?.type,'array')
assert.equal(make({strict:false}).parameters.returnColumns,undefined)
{
 const rows=[['Key','Region','Units'],['T3','East','23'],['T9','West','17']]
 for(const finish of [true,false]){
   const f=tableFixture(rows,{expectedMaxNodes:120})
   const args=Object.freeze({hwnd:32,maxNodes:120,returnColumns:Object.freeze(['Units','Region']),finish})
   const value=await f.query(args)
   assert.deepEqual(value.projection,{columns:['Units','Region'],rows:[['23','East'],['17','West']]})
   assert.deepEqual(value.records[1],{Key:'T9',Region:'West',Units:'17'})
   const rendered=checkRendered(f,args,value)
   assert.deepEqual(rendered.projection,value.projection)
   assert.deepEqual(rendered.records,value.records)
   assert.deepEqual(f.entries,[['computer_uia','allow']])
   assert.equal(value.finishStatus,finish?'released':undefined)
   await assert.rejects(f.act({hwnd:32,id:'Units',action:'setValue',value:'2'}),/TARGET_NOT_OBSERVED/)
   assert.deepEqual(f.calls,finish?finalCalls:finalCalls.slice(0,3))
 }
 for(const extra of [{returnColumns:[]},{returnColumns:['Units','UNITS']},{returnColumns:['Key',null]},
    {summarize:['Units']},{visibleText:false},{at:'40,30'},{snapshot:'x'},{hwnd:undefined},{finish:'true'}]){
   const f=tableFixture(rows)
   await assert.rejects(f.query({hwnd:32,returnColumns:['Units'],...extra}),/INVALID_ARGUMENT|BACKGROUND_SCOPE/)
   assert.deepEqual(f.calls,[])
 }
 const denied=make({strict:false})
 await assert.rejects(denied.query({hwnd:32,returnColumns:['Units']}),/BACKGROUND_SCOPE/)
 assert.deepEqual(denied.calls,[])
 for(const editDoc of [d=>{d.truncated=true},d=>{d.hasUnreadableElements=true}]){
   const f=tableFixture(rows,{editDoc})
   await assert.rejects(f.query({hwnd:32,returnColumns:['Units']}),/STALE_SNAPSHOT/)
   assert.deepEqual(f.calls,['windows','uia'])
 }
 {
   const editDoc=d=>{d.flat[1].isPassword=true}
   const f=tableFixture(rows,{editDoc})
   const v=await f.query({hwnd:32,returnColumns:['Units']})
   assert(!v.projection && !v.records && v.projectionUnavailable)
 }
}
console.log('ok read-only field selection through public tool, rendering and release')
