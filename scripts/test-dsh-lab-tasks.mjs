#!/usr/bin/env node
import assert from 'node:assert/strict'
import { setImmediate as pause } from 'node:timers/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, rm,writeFile } from 'node:fs/promises'
import { trackedAnalyses } from './dsh-lab-core.mjs'
import { browserCall } from './dsh-lab-browser.mjs'
import { mobileToolCall as call,mobileDispatchToolCall as dispatch } from './dsh-mobile-toolbox-mcp.mjs'

const tracker=trackedAnalyses(2000)
const hold=Promise.withResolvers()
const first=tracker.run('trace_case',()=>hold.promise)
let entered=false
const pending=tracker.run('apk_case',()=>{entered=true})
await pause()
const [active,waiting]=tracker.view().active
assert.equal(active.state,'running')
assert.equal(waiting.state,'queued')
assert.equal(tracker.view({id:waiting.id,cancel:true}).state,'stopping')
await assert.rejects(pending,/cancelled/)
assert.equal(entered,false)
assert.equal(tracker.view({id:waiting.id}).state,'cancelled')
assert.equal(tracker.view({id:active.id,cancel:true}).state,'stopping')
hold.resolve({ignored:'private result'})
await assert.rejects(first,/cancelled/)
assert.equal(tracker.view().active.length,0)
assert.ok(!JSON.stringify(tracker.view()).includes('private result'))
assert.throws(()=>tracker.view({cancel:true}),/required/)
assert.throws(()=>tracker.view({id:'00'.repeat(10)}),/unknown/)
const outer=new AbortController()
const current=tracker.run('app_profile',local=>new Promise((resolve,reject)=>{
 local.addEventListener('abort',()=>reject(Error('private path')))
}),outer.signal)
await pause()
outer.abort()
await assert.rejects(current,/cancelled/)
assert.ok(!JSON.stringify(tracker.view()).includes('private path'))
for(let i=0;i<40;i++)await tracker.run('metrics_table',async()=>({value:i}))
assert.equal(tracker.view({limit:32}).recent.length,32)
assert.ok(tracker.view().recent[0].bytes>0)
assert.equal(tracker.view().recent[0].state,'completed')
const budget=await call('mcp_schema_budget')
assert.equal(budget.full.count-budget.compact.count,20)
assert.ok(budget.bytesSaved>0&&budget.basicCatalogPresent)
assert.ok((await call('catalog_search',{query:'任务状态'})).results.some(r=>r.name==='mcp_task_view'))
const root=await mkdtemp(join(tmpdir(),'dsh-lab-sessions-'))
const previous=process.env.HOME
try{
 process.env.HOME=root
 const file=join(root,'private-build.csv')
 await writeFile(file,'memoryMiB,threads\n23,1\n25,2\n')
 const result=await dispatch({name:'tool_route',arguments:{name:'app_profile',arguments:{path:file}}})
 assert.ok(!result.isError)
 const history=await call('mcp_task_view')
 assert.equal(history.recent[0].name,'app_profile')
 assert.ok(!JSON.stringify(history).includes(file))
 const dir=join(root,'.dsh-android-lab')
 await mkdir(dir,{recursive:true})
 await writeFile(join(dir,'browser.json'),JSON.stringify({mode:'local',origin:'https://example.org'}))
 const launch=Promise.withResolvers(),render=Promise.withResolvers()
 let closed=0
 const fake={chromium:{launch:async()=>{
  launch.resolve()
  return {newContext:async()=>({route:async()=>{},newPage:async()=>({
    setDefaultTimeout(){},setContent:()=>render.promise,title:async()=>'DSH'
  }),close:async()=>{closed++}}),version:()=>'mock',close:async()=>{closed++}}
 }}}
 const stop=new AbortController()
 const run=browserCall('browser_preflight',{launch:true},fake,stop.signal)
 // The lock must already be held, before the async settings read.
 await assert.rejects(browserCall('browser_preflight',{launch:true},fake),/busy/)
 await launch.promise
 await pause()
 stop.abort()
 await assert.rejects(run,/cancelled/)
 assert.equal(closed,2)
 render.resolve()
 assert.ok((await browserCall('browser_preflight',{launch:true},fake)).rendered)
 assert.equal(closed,4)
 const startPending=Promise.withResolvers(),pendingBrowser=Promise.withResolvers()
 const late={chromium:{launch(){startPending.resolve();return pendingBrowser.promise}}}
 const midLaunch=new AbortController()
 const aborted=browserCall('browser_preflight',{launch:true},late,midLaunch.signal)
 await startPending.promise
 midLaunch.abort()
 await assert.rejects(aborted,/cancelled/)
 await assert.rejects(browserCall('browser_preflight',{launch:true},fake),/busy/)
 const closing=Promise.withResolvers()
 pendingBrowser.resolve({close(){closed++;return closing.promise}})
 await pause()
 assert.equal(closed,5)
 await assert.rejects(browserCall('browser_preflight',{launch:true},fake),/busy/)
 closing.resolve()
 await pause()
 assert.equal((await browserCall('browser_preflight',{},fake)).mode,'local')
 const premature=new AbortController()
 premature.abort()
 await assert.rejects(browserCall('browser_preflight',{launch:true},fake,premature.signal),/cancelled/)
 const page={setDefaultTimeout(){},setViewportSize:async()=>{},goto:async()=>({status:()=>200}),
   url:()=> 'https://other.example.org/secret',title:async()=>{throw Error('should not extract a cross-origin title')}}
 const redirect={chromium:{launch:async()=>({newContext:async()=>({route:async()=>{},newPage:async()=>page,close:async()=>{}}),close:async()=>{}})}}
 await assert.rejects(browserCall('browser_read',{path:'/one'},redirect),/failed in local mode during navigation/)
 console.log('Lab task lifecycle and manual browser mode tests passed',budget.full,budget.compact)
} finally {
 if(previous===undefined)delete process.env.HOME
 else process.env.HOME=previous
 await rm(root,{recursive:true,force:true})
}
