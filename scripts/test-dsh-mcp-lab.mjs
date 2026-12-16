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
