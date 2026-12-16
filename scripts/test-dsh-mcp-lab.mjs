import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { mcpLabCall, mcpLabRequest, mcpLabTools } from './dsh-mcp-lab.mjs'

const entry=fileURLToPath(new URL('./dsh-mcp-lab.mjs',import.meta.url))
const privateValue='not_in_diagnostics'
const ctx={tools:mcpLabTools,basicTools:[{name:'basic_sample',inputSchema:{type:'object'}}]}
const probe=async spec=>{
  const child=spawn(process.execPath,[entry,'--dsh-mcp-probe'],{timeout:12500})
  let result='',err=''
  child.stdout.on('data',b=>result+=b)
  child.stderr.on('data',b=>err+=b)
  child.stdin.end(JSON.stringify(spec))
  const [code]=await once(child,'close')
  assert.equal(err,'')
  assert.equal(code,0)
  assert(!result.includes(privateValue))
  return JSON.parse(result)
}

test('tool routes are read only and prompt previews never expose arbitrary resources',async()=>{
  assert.equal(new Set(mcpLabTools.map(t=>t.name)).size,mcpLabTools.length)
  for(const t of mcpLabTools) for(const key of ['env','command','url','args','headers','path']) assert(!(key in t.inputSchema.properties))
  const entries=await mcpLabCall('mcp_resources',{},ctx)
  assert.equal(entries.prompts.length,3)
  assert.equal(entries.resourceTemplates.length,1)
  for(const entry of entries.resources) {
    const r=await mcpLabRequest('resources/read',{uri:entry.uri},ctx)
    assert(JSON.parse(r.contents[0].text))
  }
  const read=await mcpLabCall('mcp_resources',{uri:'dsh://mcp/tools/basic_tools/basic_sample'},ctx)
  assert.deepEqual(JSON.parse(read.contents[0].text).inputSchema,{type:'object'})
  const preview=await mcpLabCall('mcp_resources',{prompt:'apk_review',project:'安卓 1.0'},ctx)
  assert.match(preview.messages[0].content.text,/安卓 1.0/)
  await assert.rejects(mcpLabCall('mcp_resources',{uri:'file:///tmp/x'},ctx),/Unknown/)
  await assert.rejects(mcpLabCall('mcp_resources',{prompt:'mcp_review',project:'a\ninvalid'},ctx),/Invalid/)
  await assert.rejects(mcpLabRequest('prompts/get',{name:'__proto__'},ctx),/Unknown/)
})

test('Android catalog merges only safe fields and keeps stale results on failure',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dsh-mcp-lab-'))
  const oldEnv=process.env.DSH_MCP_LAB
  process.env.DSH_MCP_LAB=dir
  t.after(async()=>{
    if(oldEnv===undefined) delete process.env.DSH_MCP_LAB
    else process.env.DSH_MCP_LAB=oldEnv
    await rm(dir,{recursive:true,force:true})
  })
  const server={name:'test_server',transport:'stdio',enabled:true,id:'e'.repeat(32),revision:'c'.repeat(64),command:privateValue}
  const roster=join(dir,'servers.json'),snapshot=join(dir,server.id+'.json')
  const args={server:server.name}
  const writeRoster=()=>writeFile(roster,JSON.stringify({schema:1,servers:[server]}))
  const inventory=()=>mcpLabCall('mcp_inventory',args,ctx)
  const diagnose=()=>mcpLabCall('mcp_diagnose',args,ctx)
  const refresh=()=>mcpLabCall('mcp_refresh',args,ctx)
  const writeReport=(names,ok=true)=>writeFile(snapshot,JSON.stringify({
    revision:server.revision,success:{at:1,names},
    latest:{at:2,ok,stage:ok?'complete':'tools/list',reason:ok?null:'timeout',error:privateValue,features:['tools',privateValue]}
  }))
  await writeRoster()
  assert.equal((await diagnose()).state,'not_probed')
  await writeReport(['mcp_inventory','ok'])
  const all=await inventory()
  assert.equal(all.total,2)
  assert(!JSON.stringify(all).includes(privateValue))
  assert(all.tools[0].collision)
  assert.equal((await mcpLabCall('mcp_inventory',{...args,limit:1},ctx)).nextOffset,1)
  assert.equal((await refresh()).compared,false)
  await writeReport(['ok'],false)
  assert.equal((await diagnose()).state,'stale')
  assert.equal((await refresh()).refreshed,false)
  await writeReport(['ok','new_tool'])
  const delta=await refresh()
  assert.deepEqual(delta.added,['new_tool'])
  assert.deepEqual(delta.removed,['mcp_inventory'])
  server.revision='b'.repeat(64)
  await writeRoster()
  assert.equal((await diagnose()).state,'configuration_changed')
  await rm(snapshot)
  await symlink(roster,snapshot)
  assert.equal((await diagnose()).state,'snapshot_error')
  server.enabled=false
  await writeRoster()
  assert.equal((await diagnose()).state,'disabled')
  await writeFile(roster,'bad json')
  assert.equal((await mcpLabCall('mcp_inventory',{},ctx)).externalStatus,'unavailable')
})

const fixture=`
  const send=value=>console.log(JSON.stringify(value))
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params}=JSON.parse(line)
    if(method==='notifications/initialized') return
    let result
    if(method==='initialize') {
      result={protocolVersion:'2025-06-18',capabilities:{tools:{},resources:{},prompts:{}}}
    } else if (method==='tools/list') {
      const mode=process.env.MODE
      if(mode==='timeout') return
      if(mode==='oversize') return console.log('x'.repeat(2097153))
      if(mode==='error') return send({jsonrpc:'2.0',id,error:{code:-32603,message:process.env.PRIVATE}})
      if(mode==='empty') result={tools:[]}
      else if(mode==='leak') result={tools:[{name:process.env.PRIVATE}]}
      else if(mode==='loop'||!params.cursor) result={tools:[{name:'tool'+id,description:process.env.PRIVATE}],nextCursor:'second'}
      else if(params.cursor==='second') result={tools:[{name:'final'}]}
    }
    send({jsonrpc:'2.0',id,result})
  })
`
const stdio=mode=>probe({transport:'stdio',command:process.execPath,args:['-e',fixture],env:{PRIVATE:privateValue,MODE:mode},sensitive:[privateValue]})

test('one-shot stdio negotiation, paging, redaction, cursor and capacity limits',async()=>{
  const r=await stdio('normal')
  assert.deepEqual(r.names,['final','tool2'])
  assert.equal(r.pages,2)
  assert.deepEqual(r.features,['tools','prompts','resources'])
  assert.equal(r.protocolVersion,'2025-06-18')
  assert.equal(r.ok,true)
  assert.deepEqual((await stdio('empty')).names,[])
  for(const [mode,reason] of [['loop','cursor_loop'],['oversize','response_limit'],['leak','invalid_response'],['error','rpc']]) {
    const failure=await stdio(mode)
    assert.equal(failure.stage,'tools/list')
    assert.equal(failure.reason,reason)
    assert(!failure.ok)
    assert(!('names' in failure))
  }
  assert.equal((await probe({transport:'stdio',command:'/missing-probe-fixture',args:[],env:{}})).stage,'launch')
})

test('HTTP JSON + SSE handshake, authenticated page lookup, session close and no redirects',async t=>{
  const seen=[]
  const http=createServer(async(req,res)=>{
    const body=[]
    for await (const b of req) body.push(b)
    const m=req.method==='DELETE'?{method:'DELETE'}:JSON.parse(Buffer.concat(body))
    seen.push({path:req.url,method:m.method,version:req.headers['mcp-protocol-version'],session:req.headers['mcp-session-id']})
    if(req.url==='/redirect') return res.writeHead(307,{location:'/other'}).end()
    if(req.headers.authorization!=='Bearer '+privateValue) return res.writeHead(401).end(privateValue)
    if(m.method==='DELETE') return res.writeHead(204).end()
    if(m.method==='initialize') {
      res.writeHead(200,{'content-type':'application/json','mcp-session-id':'one-shot'})
      return res.end(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:'2025-03-26',capabilities:{tools:{}}}}))
    }
    if(m.method==='notifications/initialized') return res.writeHead(202).end()
    if(m.method==='tools/list') {
      res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8'})
      res.write(': keepalive\r\n\r\ndata: '+JSON.stringify({jsonrpc:'2.0',method:'notifications/tools/list_changed'})+'\n\n')
      res.write('data: '+JSON.stringify({jsonrpc:'2.0',id:m.id,result:{tools:[{name:'remote',description:privateValue}]}})+'\r\n\r\n')
      return
    }
    res.writeHead(400).end()
  })
  http.listen(0,'127.0.0.1')
  await once(http,'listening')
  t.after(()=>{http.closeAllConnections();http.close()})
  const url='http://127.0.0.1:'+http.address().port
  const spec={transport:'streamable-http',url,headers:{Authorization:'Bearer '+privateValue}}
  assert.deepEqual((await probe(spec)).names,['remote'])
  assert.deepEqual(seen.map(i=>i.method),['initialize','notifications/initialized','tools/list','DELETE'])
  assert(seen.slice(1).every(i=>i.version==='2025-03-26'&&i.session==='one-shot'))
  assert.equal((await probe({...spec,headers:{}})).reason,'auth')
  assert.equal((await probe({...spec,url:url+'/redirect'})).ok,false)
  assert(!seen.some(i=>i.path==='/other'))
})

test('Android integration uses separate per-server transport and a private diagnostic-only snapshot',async()=>{
  const kt=await readFile(new URL('../app/src/main/java/com/dshmobile/shell/McpConfigManager.kt',import.meta.url),'utf8')
  assert.match(kt,/DSH_MCP_LAB/)
  const native=kt.slice(kt.indexOf('fun probeServer('),kt.indexOf('private fun newRoot('))
  assert.match(native,/server !in listServers\(\)/)
  assert.match(native,/ShellState.safeModeEnabled/)
  assert.match(native,/externalStdioLaunch\(server\)/)
  assert.match(native,/child\.outputStream\.use/)
  assert.match(native,/child\.waitFor\(12,/)
  assert(!native.includes('secretEnvironment('))
  assert(!native.includes('spec.toString()'))
})

test('bounded failed peer terminates without publishing partial discovery',async()=>{
  const report=await stdio('timeout')
  assert.equal(report.reason,'timeout')
  assert.equal(report.stage,'tools/list')
  assert(!('names' in report))
})

test('real mobile dispatch aggregates sibling schemas and rejects unknown resource paths',async()=>{
  const {mobileDispatchToolCall}=await import('./dsh-mobile-toolbox-mcp.mjs')
  const dispatch=(name,args)=>mobileDispatchToolCall({name,arguments:args})
  const inventory=(await dispatch('mcp_inventory',{limit:1})).structuredContent
  assert(inventory.servers.some(s=>s.server==='mobile_tools'&&s.toolCount>=100))
  assert(inventory.servers.some(s=>s.server==='basic_tools'&&s.toolCount>=50))
  const read=await dispatch('mcp_resources',{uri:'dsh://mcp/tools/basic_tools/sqlite_query'})
  assert.equal(JSON.parse(read.structuredContent.contents[0].text).name,'sqlite_query')
  assert.equal((await dispatch('mcp_resources',{uri:'file:///should-fail'})).isError,true)
  const preview=await dispatch('mcp_resources',{prompt:'performance_review',project:'DSH'})
  assert.match(preview.structuredContent.messages[0].content.text,/DSH/)
})

test('optional directories multiplex by request ID and disclose only labels',async()=>{
  const optional=fixture.replace("    send({jsonrpc:'2.0',id,result})",String.raw`
    if(method==='resources/list') {
      result=params.cursor==='second'?{resources:[{name:'手册',uri:'file:///sensitive'}]}:{
        resources:[{name:'quick start',description:process.env.PRIVATE,uri:'secret:'+process.env.PRIVATE},
          {name:process.env.PRIVATE,uri:'a:b'},{name:'private/path',uri:'test:local'}],
        nextCursor:'second'}
      return setTimeout(()=>send({jsonrpc:'2.0',id,result}),50)
    }
    if(method==='prompts/list')result={prompts:[{name:'test_prompt',arguments:[{name:process.env.PRIVATE}]}]}
    send({jsonrpc:'2.0',id,result})
  `)
  const spec={transport:'stdio',command:process.execPath,args:['-e',optional],env:{PRIVATE:privateValue},sensitive:[privateValue]}
  const out=await probe(spec)
  assert.deepEqual(out.names,['final','tool2'])
  assert.deepEqual(out.optional.resources.names,['quick start','手册'])
  assert.deepEqual(out.optional.prompts.names,['test_prompt'])
  assert.equal(out.optional.resources.hidden,2)
  assert.equal(out.optional.resources.pages,2)
  assert(!JSON.stringify(out).includes('file:///'))
  const budget=await probe({...spec,startupTimeoutMs:1000,args:['-e',optional.replace("if(method==='resources/list') {","if(method==='resources/list') { return;")]})
  assert.equal(budget.ok,true)
  assert.equal(budget.stage,'complete')
  assert.deepEqual(budget.names,out.names)
  assert.equal(budget.optional.resources.reason,'timeout')
  assert.equal(budget.optional.prompts.ok,true)
  assert.ok(budget.elapsedMs>=800&&budget.elapsedMs<4000)
  const partial=await probe({...spec,args:['-e',optional.replace("if(method==='resources/list') {","if(method==='resources/list') { return send({jsonrpc:'2.0',id,error:{code:-32601,message:process.env.PRIVATE}});")]})
  assert.equal(partial.optional.resources.reason,'rpc')
  assert.equal(partial.optional.prompts.ok,true)
  assert.equal(partial.ok,true)
  const loop=await probe({...spec,args:['-e',optional.replace("params.cursor==='second'?{resources","false?{resources")]})
  assert.equal(loop.optional.resources.reason,'cursor_loop')
  assert.equal(loop.ok,true)
  const many=await probe({...spec,args:['-e',optional.replace("prompts:[{name:'test_prompt',arguments:[{name:process.env.PRIVATE}]}]","prompts:Array.from({length:65},(_,i)=>({name:'a'+i}))")]})
  assert.equal(many.optional.prompts.names.length,64)
  assert.equal(many.optional.prompts.truncated,true)
  assert.equal(many.ok,true)
})

test('optional HTTP metadata without tools is isolated by capability, with no read or get actions',async t=>{
  const methods=[]
  const server=createServer(async(req,res)=>{
    const chunks=[]
    for await(const b of req)chunks.push(b)
    const {id,method}=JSON.parse(Buffer.concat(chunks))
    methods.push(method)
    if(method==='notifications/initialized')return res.writeHead(202).end()
    if(method==='prompts/list')return res.writeHead(503).end(privateValue)
    if(method==='initialize'||method==='resources/list'){
      const result=method==='initialize'
        ?{protocolVersion:'2025-06-18',capabilities:{prompts:{},resources:{}}}
        :{resources:[{name:'release_notes',uri:'file://'+privateValue},{name:privateValue,uri:'test:secret'}]}
      return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({id,jsonrpc:'2.0',result}))
    }
    res.writeHead(400).end()
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const url='http://127.0.0.1:'+server.address().port+'/?sample='+privateValue
  const report=await probe({transport:'streamable-http',url,headers:{}})
  assert.equal(report.ok,true)
  assert.deepEqual(report.names,[])
  assert.equal(report.optional.prompts.reason,'http')
  assert.deepEqual(report.optional.resources.names,['release_notes'])
  assert.equal(report.optional.resources.hidden,1)
  assert.deepEqual(methods.sort(),['initialize','notifications/initialized','prompts/list','resources/list'])
})

test('diagnosis trims history and marks optional caches stale with no peer traffic',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dsh-mcp-metadata-'))
  const env=process.env.DSH_MCP_LAB
  process.env.DSH_MCP_LAB=dir
  t.after(async()=>{
    if(env===undefined)delete process.env.DSH_MCP_LAB
    else process.env.DSH_MCP_LAB=env
    await rm(dir,{recursive:true,force:true})
  })
  const server={name:'metadata',transport:'stdio',id:'a'.repeat(32),revision:'e'.repeat(64),enabled:true,
    startupTimeoutMs:4000,toolCallTimeoutMs:85000}
  const args={server:server.name}
  const success={at:200,stage:'complete',ok:true,names:['safe'],features:['resources','prompts','tools'],
    optional:{resources:{ok:true,count:2},prompts:{ok:false,reason:'timeout',error:privateValue}}}
  const record={revision:server.revision,success:{at:200,names:['one']},latest:success,history:Array.from({length:12},(_,i)=>({...success,at:i+1})),
    directories:{resources:{at:200,names:['alpha','beta'],hidden:1,uris:[privateValue]},prompts:{at:100,names:['prior'],example:privateValue}}}
  const save=()=>writeFile(join(dir,server.id+'.json'),JSON.stringify(record))
  await writeFile(join(dir,'servers.json'),JSON.stringify({schema:1,servers:[server]}))
  await save()
  const diag=await mcpLabCall('mcp_diagnose',args,ctx)
  assert.equal(diag.startupTimeoutMs,4000)
  assert.equal(diag.toolCallTimeoutMs,85000)
  assert.equal(diag.history.length,8)
  assert.equal(diag.consecutiveFailures,0)
  assert.deepEqual(diag.failedKinds,['prompts'])
  assert.equal(diag.directories.prompts.stale,true)
  assert(!JSON.stringify(diag).includes(privateValue))
  const first=await mcpLabCall('mcp_resources',{...args,limit:2},ctx)
  assert.equal(first.nextOffset,2)
  assert.equal(first.sections[0].state,'snapshot')
  assert.equal(first.sections[1].state,'stale')
  assert.equal(first.labels[0].name,'alpha')
  assert(!JSON.stringify(first).includes(privateValue))
  const second=await mcpLabCall('mcp_resources',{...args,offset:2},ctx)
  assert.deepEqual(second.labels,[{kind:'prompts',name:'prior'}])
  await assert.rejects(mcpLabCall('mcp_resources',{...args,uri:'file:///example'},ctx),/metadata only/)
  await assert.rejects(mcpLabCall('mcp_resources',{...args,kind:'bad'},ctx),/Invalid directory/)
  record.latest={at:202,stage:'initialize',ok:false,reason:'timeout',message:privateValue}
  record.history=[success,{...record.latest,at:201},record.latest]
  await save()
  const failed=await mcpLabCall('mcp_diagnose',args,ctx)
  assert.equal(failed.state,'stale')
  assert.equal(failed.consecutiveFailures,2)
  assert.equal(failed.successCount,1)
  assert.equal(failed.autoRetry,false)
  assert.match(failed.nextStep,/上限/)
  assert(!JSON.stringify(failed).includes(privateValue))
  const catalog=await mcpLabCall('mcp_resources',{...args,kind:'resources'},ctx)
  assert.equal(catalog.sections[0].state,'stale')
  assert.deepEqual(catalog.labels.map(x=>x.name),['alpha','beta'])
})

test('saved timeout settings configure the Host, retaining default deadlines for legacy data',async()=>{
  const kt=await readFile(new URL('../app/src/main/java/com/dshmobile/shell/McpConfigManager.kt',import.meta.url),'utf8')
  const row=kt.slice(kt.indexOf('private fun serverRow('))
  for(const key of ['startupTimeoutMs','toolCallTimeoutMs']){
    assert.equal(kt.split('timeout(obj, "'+key+'",').length-1,2)
    assert.ok(kt.includes('.put("'+key+'", server.'+key+')'))
    assert.ok(row.includes('.append(server.'+key+')'))
  }
  assert.match(kt,/startupTimeoutMs in 1000\.\.12000/)
  assert.match(kt,/toolCallTimeoutMs in 1000\.\.300000/)
  assert.match(kt,/fun setServerTimeouts\(/)
  assert.match(kt,/previous.length\(\) - 7/)
  assert.match(kt,/\.put\("history", history\.put\(report\)\)/)
  assert.match(kt,/section\?\.remove\("names"\)/)
  assert.match(kt,/\.put\("directories", directories\)/)
})

async function projectFixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'dsh-mcp-project-'))
  const old={HOME:process.env.HOME,DSH_MCP_LAB:process.env.DSH_MCP_LAB}
  process.env.HOME=dir
  process.env.DSH_MCP_LAB=dir
  t.after(async()=>{
    for(const [name,value] of Object.entries(old)){
      if(value==null)delete process.env[name]
      else process.env[name]=value
    }
    await rm(dir,{recursive:true,force:true})
  })
  const a={name:'alpha',transport:'stdio',id:'a'.repeat(32),revision:'b'.repeat(64),enabled:true,url:privateValue}
  const b={name:'beta',transport:'streamable-http',id:'b'.repeat(32),revision:'a'.repeat(64),enabled:true,startupTimeoutMs:2000}
  const disabled={...a,name:'off',enabled:false,id:'c'.repeat(32)}
  const roster=async(extra=[])=>writeFile(join(dir,'servers.json'),JSON.stringify({schema:1,servers:[a,b,disabled,...extra]}))
  async function report(s,names,failures=0){
    const first={stage:'complete',ok:true,at:10,features:['prompts','tools'],optional:{prompts:{ok:true}}}
    const history=[first,...Array.from({length:failures},(_,i)=>({stage:'initialize',at:11+i,ok:false,reason:'timeout',message:privateValue}))]
    const doc={revision:s.revision,history,success:{at:10,names},latest:history.at(-1),directories:{prompts:{names:['android'],at:10}}}
    await writeFile(join(dir,s.id+'.json'),JSON.stringify(doc))
  }
  await roster()
  await report(a,['small','large','edit','mcp_inventory'])
  await report(b,['small'])
  const call=(tool,args)=>mcpLabCall('mcp_'+tool,args,ctx)
  return {a,b,roster,report,call,dir}
}

test('project policy previews, persists, isolates projects and leaves Host settings untouched',async t=>{
  const {dir,call,a,report,roster}=await projectFixture(t)
  const names=result=>result.tools.map(item=>item.name)
  const original=await readFile(join(dir,'servers.json'),'utf8')
  const args={server:a.name,project:'安卓 甲'}
  const other={...args,project:'安卓 乙'}
  const proposal={...args,action:'preview',allow:['small','edit'],deny:['edit'],tool:'edit'}
  const preview=await call('policy',proposal)
  assert.equal(preview.visible,false)
  assert.equal(preview.toolReason,'explicit_deny')
  assert.deepEqual(preview.examples,['small'])
  assert.equal(preview.hostChanged,false)
  assert.equal((await call('inventory',args)).total,4)
  const save={...proposal,action:'save',ifRevision:preview.revision}
  const changed=await call('policy',save)
  assert.notEqual(preview.revision,changed.revision)
  assert.equal((await call('policy',{...args,tool:'large'})).toolReason,'outside_allow_list')
  assert.deepEqual(names(await call('inventory',args)),['small'])
  assert((await call('inventory',args)).tools[0].collision)
  assert.equal((await call('inventory',other)).total,4)
  assert.equal((await call('inventory',{server:a.name})).total,4)
  assert.equal((await call('refresh',args)).compared,false)
  assert.equal((await call('refresh',other)).compared,false)
  await report(a,['large','edit','mcp_inventory','extra'])
  const delta=await call('refresh',args)
  assert.deepEqual(delta.added,[])
  assert.deepEqual(delta.removed,['small'])
  assert.deepEqual((await call('refresh',other)).added,['extra'])
  await assert.rejects(call('policy',save),/revision/)
  const reloaded=await import('./dsh-mcp-lab.mjs?newSession')
  assert.equal((await reloaded.mcpLabCall('mcp_policy',args,ctx)).revision,changed.revision)
  const off=await call('policy',{...args,enabled:false,action:'save',ifRevision:changed.revision})
  assert.equal(off.reason,'project_disabled')
  assert.equal((await call('resources',args)).total,0)
  assert.equal((await call('resources',other)).total,1)
  assert.equal((await call('refresh',args)).refreshed,false)
  assert.equal((await call('recovery',args)).servers[0].action,'check_settings')
  assert.equal(await readFile(join(dir,'servers.json'),'utf8'),original)
  await call('policy',{...args,action:'reset',ifRevision:off.revision})
  assert.equal((await call('inventory',args)).total,4)
  const active=await call('policy',{...save,ifRevision:(await call('policy',args)).revision})
  a.revision='c'.repeat(64)
  await roster()
  await report(a,['small'])
  assert.equal((await call('policy',args)).reason,'server_changed')
  assert.equal((await call('inventory',args)).total,0)
  await assert.rejects(call('policy',{...args,action:'reset',ifRevision:active.revision}),/revision/)
  const disabled=await call('policy',{...args,server:'off',enabled:true,action:'preview'})
  assert.equal(disabled.reason,'server_disabled')
  assert.equal(disabled.visibleCount,0)
  a.name='replaced'
  await roster()
  assert.deepEqual((await call('policy',{project:args.project})).filters,[{server:args.server,present:false}])
  const missing=await call('policy',args)
  assert.equal(missing.state,'not_configured')
  await call('policy',{...args,action:'reset',ifRevision:missing.revision})
  assert.deepEqual((await call('policy',{project:args.project})).filters,[])
})

test('recovery budgets are per server, scoped failure isolation resets after a successful probe',async t=>{
  const {call,a,b,report,roster}=await projectFixture(t)
  await roster([null,{...b,name:'mobile_tools',id:'d'.repeat(32)}])
  await report(a,['cached'],3)
  await report(b,['small'],2)
  const project='Example'
  const inventory=await call('inventory',{project})
  assert.equal(inventory.omitted,2)
  assert.equal(inventory.externalStatus,'partial')
  assert.equal(inventory.servers.find(x=>x.server==='alpha').filter.reason,'isolated')
  assert(!inventory.tools.some(t=>t.name==='cached'))
  assert((await call('inventory',{})).tools.some(t=>t.name==='cached'))
  assert.equal((await call('resources',{project,server:'alpha'})).total,0)
  const proposal=await call('recovery',{project,budgetMs:5000})
  assert.equal(proposal.autoRetry,false)
  assert.equal(proposal.hostChanged,false)
  assert.deepEqual(proposal.schedule,[{server:'beta',probeLimitMs:2000}])
  assert.equal(proposal.allocatedMs,2000)
  assert.equal(proposal.servers[0].action,'deferred')
  assert(proposal.servers[0].isolated)
  assert.equal(proposal.servers[0].consecutiveFailures,3)
  assert(!JSON.stringify(proposal).includes(privateValue))
  const all=await call('recovery',{project})
  assert.equal(all.allocatedMs,11000)
  await report(a,['back'])
  assert.equal((await call('inventory',{project,server:a.name})).tools[0].name,'back')
  assert.equal((await call('recovery',{project,server:a.name})).servers[0].action,'no_action')
  const args={project,server:'beta'}
  await call('policy',{...args,action:'save',isolateAfter:2,ifRevision:(await call('policy',args)).revision})
  assert.equal((await call('inventory',args)).total,0)
  assert.equal((await call('inventory',{...args,project:'Example 2'})).total,1)
  await assert.rejects(call('recovery',{project,budgetMs:500}),/Invalid/)
  await assert.rejects(call('recovery',{server:'mobile_tools'}),/configured Android/)
})

test('invalid rules and untrusted project storage never silently reveal an unfiltered catalog',async t=>{
  const {call,dir}=await projectFixture(t)
  const args={project:'A',server:'mobile_tools'}
  for(const input of [{allow:'x'},{allow:[{}]},{deny:['x/invalid']},{enabled:1},{isolateAfter:9},{project:' '},{project:'A\n'}]){
    await assert.rejects(call('policy',{...args,action:'preview',...input}),/Invalid/)
  }
  const current=await call('policy',args)
  const changed=await call('policy',{...args,action:'save',allow:[],ifRevision:current.revision})
  assert.equal(changed.visibleCount,0)
  assert.equal((await call('inventory',args)).total,0)
  const file=join(dir,'.dsh-android-lab','mcp-catalog-v1.sqlite')
  await rm(file)
  await symlink(join(dir,'servers.json'),file)
  await assert.rejects(call('inventory',args),/storage unavailable/)
  await assert.rejects(call('policy',{...args,action:'reset',ifRevision:changed.revision}),/storage unavailable/)
  assert((await call('inventory',{server:'mobile_tools'})).total>0)
})
