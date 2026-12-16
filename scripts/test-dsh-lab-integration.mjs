#!/usr/bin/env node
import assert from 'node:assert/strict'
import { mkdtemp,rm,writeFile,readFile,symlink,mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { mobileToolCall as call,mobileDispatchToolCall as dispatch,registerMobileHandlers } from './dsh-mobile-toolbox-mcp.mjs'
import { browserCall,browserTarget } from './dsh-lab-browser.mjs'
import { analysisQueue,boundedAnalysis,privateDir,nativeRequest,labHome } from './dsh-lab-core.mjs'
import { basicTools } from './dsh-basic-toolbox-mcp.mjs'

const old=process.env.HOME
const root=await mkdtemp(join(tmpdir(),'dsh-lab-all-'))
const testFile=async(name,data)=>{
 const path=join(root,name)
 await writeFile(path,typeof data==='string'?data:JSON.stringify(data))
 return path
}
try{
 process.env.HOME=join(root,'home')
 await mkdir(process.env.HOME)
 await privateDir()
 const {tools,total}=await call('tool_registry_list')
 assert.equal(total,new Set([...tools,...basicTools].map(t=>t.name)).size-basicTools.length)
 const required=`
  apk_case apk_delta apk_signing apk_resources dex_index apk_source_view
  apk_native_map apk_provenance trace_case app_launch_lab frame_lab crash_timeline
  app_profile trace_compare shizuku_status shizuku_session device_profile device_capture
  ui_snapshot ui_query ui_action ui_visual ui_scenario mcp_inventory
  mcp_diagnose mcp_refresh mcp_policy mcp_recovery mcp_resources mcp_task_view
  catalog_search tool_route artifact_page pack_manager tool_author code_review_map
  change_set build_triage regression_lab project_checkpoint startup_report runtime_doctor
  storage_guard extension_lab repair_plan image_text screen_compare video_evidence
  audio_notes metrics_table metrics_compare metrics_plot analysis_book remote_profile
  transfer_plan remote_build release_stage browser_preflight browser_read browser_flow
  browser_test memory_store memory_recall context_guard
 `.trim().split(/\s+/)
 const names=new Set(tools.map(t=>t.name))
 assert.equal(required.length,64)
 for(const name of required)assert.ok(names.has(name),'Missing planned entry '+name)
 assert.ok(total>=224)
 const catalog=(await call('catalog_search',{query:'崩溃'})).results
 assert.ok(catalog.some(t=>t.name==='crash_timeline'))
 assert.equal((await call('catalog_search',{query:'file_hash'})).results[0].provider,'basic_tools')
 assert.equal((await call('catalog_search',{query:'反编译'})).results[0].name,'apk_source_view')
 const handlers=new Map()
 const schemas=new Proxy({},{get:(obj,key)=>key})
 await registerMobileHandlers({setRequestHandler:(key,fn)=>handlers.set(key,fn)},schemas,true)
 const wire=async(method,params)=>handlers.get(method+'RequestSchema')({params})
 const list=await wire('ListTools')
 assert.equal(list.tools.length,total-20)
 assert.equal(list.tools.some(t=>t.name==='apk_case'),false)
 assert.equal((await wire('CallTool',{name:'apk_case'})).isError,true)
 assert.equal((await call('tool_route',{name:'apk_case'})).canRoute,true)
 await assert.rejects(call('tool_route',{name:'command_run',arguments:{}}),/original MCP/)
 assert.equal((await wire('ListResourceTemplates')).resourceTemplates.length,1)
 const res=await wire('ReadResource',{uri:'dsh://mcp/summary'})
 assert.equal(res.contents[0].mimeType,'application/json')
 const prompt=(await wire('ListPrompts')).prompts[0]
 assert.ok((await wire('GetPrompt',{name:prompt.name})).messages.length)
 const path=await testFile('dsh-self.csv','timestampMs,device,build,scenario,frameMs,refreshHz,memoryMiB\n0,a,a,test,18,60,24\n1,a,a,test,40,60,31\n')
 const routed=await wire('CallTool',{name:'tool_route',arguments:{name:'frame_lab',arguments:{path}}})
 assert.deepEqual(routed.structuredContent,await call('frame_lab',{path}))
 assert.ok(routed.structuredContent.groups.length)
 const batch=await Promise.all(['frame_lab','metrics_table','app_profile'].map(name=>call(name,{path})))
 assert.ok(batch.every(item=>item.groups.length))
 const queue=analysisQueue(50),controller=new AbortController()
 const order=[]
 let done
 const hold=queue(()=>new Promise(resolve=>{done=resolve}))
 const cancelled=queue(()=>order.push(0),controller.signal)
 const last=queue(()=>order.push(1))
 await assert.rejects(queue(()=>order.push(2)),/queue full/)
 controller.abort()
 await assert.rejects(cancelled,/cancelled/)
 done()
 await Promise.all([hold,last])
 assert.deepEqual(order,[1])
 const queueShort=analysisQueue(2)
 const delayed=queueShort(()=>new Promise(resolve=>setTimeout(resolve,20)))
 await assert.rejects(queueShort(()=>order.push(4)),/wait expired/)
 await delayed
 await assert.rejects(queueShort(()=>{throw Error('mock failure')}),/mock failure/)
 await queueShort(()=>order.push(3))
 assert.deepEqual(order,[1,3])
 const payload={text:'取回完整结果 🧩 '.repeat(9000)}
 const result=await boundedAnalysis(payload)
 assert.equal(result.paged,true)
 let raw='',chunk=result
 for(;;){
  raw+=chunk.content
  if(chunk.nextCursor===null)break
  chunk=await call('artifact_page',{id:result.id,cursor:chunk.nextCursor})
 }
 assert.deepEqual(JSON.parse(raw),payload)
 await call('artifact_page',{id:result.id,discard:true})
 await assert.rejects(call('artifact_page',{id:result.id}))
 await assert.rejects(call('artifact_page',{id:'../../etc/passwd'}))
 const note={project:'A',key:'case',text:'只登录到测试设备',source:'meeting',vector:[1,0],model:'test'}
 await call('memory_store',note)
 assert.equal((await call('memory_recall',{project:'A',query:'测试设'})).total,1)
 assert.equal((await call('memory_recall',{project:'A',query:'unused',model:'test',vector:[1,0]})).results[0].cosine,1)
 assert.equal((await call('memory_recall',{project:'B',query:'测试设'})).total,0)
 assert.equal((await call('memory_recall',{project:'A',model:'other',vector:[1,0]})).total,0)
 await assert.rejects(call('memory_store',{...note,vector:[0,0]}))
 await assert.rejects(call('memory_store',{...note,source:''}))
 assert.equal((await call('context_guard',{project:'A',keys:['case'],summary:'no'})).missing.length,1)
 assert.equal((await call('context_guard',{project:'A',keys:['case'],summary:note.text})).missing.length,0)
 await call('memory_store',{project:'A',key:'case',forget:true})
 assert.equal((await call('memory_recall',{project:'A'})).total,0)
 const log=await testFile('gradle.log',"> Task :app:compileDebugKotlin FAILED\ne: File.kt:1: invalid declaration\n")
 assert.equal((await call('build_triage',{path:log})).firstFailedTask,':app:compileDebugKotlin')
 const test=n=>({name:'T',status:n})
 const compare=await call('regression_lab',{path:await testFile('a',[test('pass')]),otherPath:await testFile('b',[test('fail'),test('pass')])})
 assert.equal(compare.results[0].state,'flaky')
 const hash=createHash('sha256').update(await readFile(path)).digest('hex')
 const artifact={sha256:hash,bytes:(await readFile(path)).length}
 const releases=await call('release_stage',{path,manifestPath:await testFile('manifest',{...artifact,version:'test'})})
 assert.ok(releases.match&&!releases.published)
 const inputs=['file','../hidden','id_rsa','.git/x','local.properties'].map(path=>({...artifact,path}))
 const plan=await call('transfer_plan',{path:await testFile('send',inputs),otherPath:await testFile('remote',[])})
 assert.deepEqual(plan.send,['file'])
 assert.equal(plan.sent,0)
 await testFile('engine-boot-stage.txt','stage=starting\nepochMs=782350\n')
 await testFile('engine.log','MCP timeout token=not-a-real-key\n')
 const status=await call('startup_report')
 assert.equal(status.recentSignals.mcpTimeouts,1)
 assert.equal(status.stage,'starting')
 assert.ok(!JSON.stringify(status).includes('not-a-real-key'))
 assert.equal((await call('shizuku_status')).available,false)
 await testFile('home/.dsh-android-lab/device.json',{sampledAtMs:0,shizuku:{online:true},device:{sdk:34}})
 assert.ok((await call('shizuku_status')).stale)
 assert.equal((await call('device_profile')).device.sdk,34)
 const probeSnapshot=async (offset=0,canProbe=true)=>{
  const now=Date.now()
  await testFile('home/.dsh-android-lab/device.json',{sampledAtMs:now,shizuku:{online:true,canProbe},
   sharedPressure:{sampledAtMs:now+offset,pressure:{cpuSome10:0,ioSome60:3.2,memAvailableKiB:4194304,extra:'omit',memorySome300:101,swapFreeKiB:-1}}})
 }
 await probeSnapshot()
 assert.deepEqual((await call('shizuku_status')).sharedPressure.values,{cpuSome10:0,ioSome60:3.2,memAvailableKiB:4194304})
 assert.ok(!(await call('device_profile')).sharedPressure)
 for(const args of [[-60001],[5000],[0,false]]){
  await probeSnapshot(...args)
  assert.ok(!(await call('shizuku_status')).sharedPressure)
 }
 const cfg={mode:'cloud',endpoint:'wss://example.org/pw',origin:'https://example.org'}
 assert.throws(()=>browserTarget(cfg,'//example.net'))
 assert.throws(()=>browserTarget({...cfg,endpoint:'ws://example.org'},'/test'))
 assert.throws(()=>browserTarget({...cfg,mode:'off'},'/test'))
 assert.equal(browserTarget(cfg,'/test').url,'https://example.org/test')
 assert.equal((await browserCall('browser_preflight',{},null)).installed,false)
 const modes=[]
 const fake={newContext:async()=>({route:async()=>{},newPage:async()=>({setDefaultTimeout(){},setContent:async()=>{},title:async()=>'DSH'}),close:async()=>{}}),version:()=>'mock',close:async()=>{modes.push('closed')}}
 const adapter={version:'fixture',chromium:{launch:async()=>{modes.push('local');return fake},connect:async(url)=>{assert.equal(url,cfg.endpoint);modes.push('cloud');return fake}}}
 const config=join(labHome(),'browser.json')
 for(const mode of ['local','cloud']){
  await writeFile(config,JSON.stringify({...cfg,mode}))
  assert.ok((await browserCall('browser_preflight',{launch:true},adapter)).rendered)
 }
 assert.deepEqual(modes,['local','closed','cloud','closed'])
 await assert.rejects(browserCall('browser_preflight',{launch:true},{chromium:{connect:async()=>{throw Error('sensitive')}}}),/Mode unchanged/)
 const outside=join(root,'outside')
 await symlink(path,outside)
 await assert.rejects(nativeRequest({name:'frame_lab',args:{path:outside}},{tools:[{name:'frame_lab',inputSchema:{properties:{path:{}}}}],routable:new Set(['frame_lab'])}),/outside current workspace/)
 assert.ok((await dispatch({name:'tool_route',arguments:{name:'fs_write',arguments:{}}})).isError)
 console.log('PASS: registry, compact dispatch, paging, project isolation, metrics, status and manual browser mode selection')
}finally{
 if(old===undefined)delete process.env.HOME
 else process.env.HOME=old
 await rm(root,{recursive:true,force:true})
}
