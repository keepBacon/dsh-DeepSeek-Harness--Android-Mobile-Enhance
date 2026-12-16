// DSH mobile MCP catalog. The MCP methods below only read built-in definitions
// and the redacted snapshots maintained by Android. No model-supplied command,
// URL, path, server argument, header or credential is accepted for probing.
import { open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const names = /^[A-Za-z0-9._-]{1,128}$/
const namespace = /^[A-Za-z0-9_-]{1,32}$/
const versions = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05']
const MAX_NAMES = 512, MAX_BYTES = 2 * 1024 * 1024
const fail = reason => { throw new Error(reason) }
const serverArg = {type:'string',pattern:namespace.source}
const limitArg = {type:'integer',minimum:1,maximum:100,default:40}
function tool(name,description,properties,required=[]) {
  return {name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}}
}
export const mcpLabTools = [
  tool('mcp_inventory','Browse built-in and saved Android MCP tool names, collisions and independent snapshot age. No connections or execution.',{server:serverArg,offset:{type:'integer',minimum:0},limit:limitArg}),
  tool('mcp_diagnose','Inspect budgets, last eight manual probes, failures and recovery hints. Does not open a live connection.',{server:serverArg},['server']),
  tool('mcp_refresh','Re-read a saved server catalog and compare with this session’s last refresh. For fresh network or stdio discovery use 检测目录 in Android MCP settings.',{server:serverArg},['server']),
  tool('mcp_resources','Browse saved resource and prompt labels for server; omit server to list or preview local DSH resources and templates. Never fetches peer contents.',{
    server:serverArg,kind:{type:'string',enum:['resources','prompts']},offset:{type:'integer',minimum:0},limit:limitArg,
    uri:{type:'string',maxLength:256},prompt:{type:'string',enum:['apk_review','performance_review','mcp_review']},
    project:{type:'string',maxLength:64}
  }),
]

async function snapshot(dir,file) {
  const handle = await open(join(dir,file),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const s=await handle.stat()
    if(!s.isFile()||s.size>192*1024) fail('invalid snapshot')
    const data=Buffer.alloc(s.size)
    let length=0
    while(length<data.length) {
      const {bytesRead}=await handle.read(data,length,data.length-length,null)
      if(!bytesRead) fail('short read')
      length+=bytesRead
    }
    return JSON.parse(data.toString())
  } finally {await handle.close()}
}
const reasons = ['timeout','response_limit','invalid_response','protocol','http','auth','rpc','cursor_loop','launch','disconnected','transport','preflight']
const stages = ['launch','initialize','initialized','tools/list','complete']
const validName = n => typeof n==='string' && names.test(n)
const ms = n => Number.isSafeInteger(n)&&n>=0?n:null
const kinds=['resources','prompts']
const budget=(n,max,fallback)=>Number.isInteger(n)&&n>=1000&&n<=max?n:fallback
const validLabel=n=>typeof n==='string'&&/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u.test(n)
const cleanReason=r=>reasons.includes(r)?r:'transport'

function optionalStatus(r){
  const sections={}
  for(const kind of kinds){
    const d=r.optional?.[kind]
    if(!d)continue
    sections[kind]=d.ok===true?{ok:true,count:ms(d.count),hidden:ms(d.hidden),truncated:d.truncated===true,pages:ms(d.pages)}:
      {ok:false,reason:cleanReason(d.reason)}
  }
  return sections
}
function savedDirectories(v,last){
  const out={}
  for(const kind of kinds){
    const d=v.directories?.[kind]
    if(!d||!ms(d.at)||!Array.isArray(d.names)||d.names.length>64||!d.names.every(validLabel))continue
    const stale=!last?.ok||!last.optional[kind]?.ok||last.at!==d.at
    out[kind]={at:d.at,stale,hidden:ms(d.hidden),truncated:d.truncated===true,names:d.names}
  }
  return out
}

function readReport(r) {
  if(!r || !stages.includes(r.stage) || !ms(r.at)) return null
  const ready = r.stage==='complete' && r.ok===true
  return {at:r.at,stage:r.stage,ok:ready,reason:ready?null:cleanReason(r.reason),
    startupTimeoutMs:ms(r.startupTimeoutMs),toolCount:ms(r.toolCount),optional:optionalStatus(r),
    launchMs:ms(r.launchMs),handshakeMs:ms(r.handshakeMs),discoveryMs:ms(r.discoveryMs),elapsedMs:ms(r.elapsedMs),pages:ms(r.pages),
    protocolVersion:versions.includes(r.protocolVersion)?r.protocolVersion:null,
    features:['tools','prompts','resources'].filter(k=>Array.isArray(r.features)&&r.features.includes(k))}
}
async function external(dir,s) {
  const record = {server:s.name,transport:s.transport,enabled:s.enabled===true,source:'android',names:[],lastProbe:null,catalogAt:null,
    startupTimeoutMs:budget(s.startupTimeoutMs,12000,12000),toolCallTimeoutMs:budget(s.toolCallTimeoutMs,300000,60000),
    history:[],directories:{}}
  if(!record.enabled) return {...record,state:'disabled'}
  const blocked=s.blocked===true
  let v
  try {v=await snapshot(dir,s.id+'.json')}
  catch(e) {return {...record,state:blocked?'preflight_failed':e.code==='ENOENT'?'not_probed':'snapshot_error'}}
  if(!v||typeof v!=='object')return {...record,state:'snapshot_error'}
  if(v.revision!==s.revision) return {...record,state:'configuration_changed'}
  record.lastProbe=readReport(v.latest)
  if(!record.lastProbe) return {...record,state:'snapshot_error'}
  record.history=(Array.isArray(v.history)?v.history.slice(-8):[]).map(readReport).filter(Boolean)
  if(record.history.at(-1)?.at!==record.lastProbe.at)record.history.push(record.lastProbe)
  record.history=record.history.slice(-8)
  if(blocked)return {...record,state:'preflight_failed'}
  record.directories=savedDirectories(v,record.lastProbe)
  if(v.success!=null) {
    if(!ms(v.success.at)||!Array.isArray(v.success.names)||v.success.names.length>MAX_NAMES||!v.success.names.every(validName)) {
      return {...record,state:'snapshot_error'}
    }
    record.names=[...new Set(v.success.names)].sort()
    record.catalogAt=v.success.at
  }
  record.state=record.lastProbe.ok?(record.catalogAt?'snapshot':'snapshot_error'):(record.catalogAt?'stale':'probe_failed')
  return record
}
function builtins(ctx) {
  return [['mobile_tools',ctx.tools],['basic_tools',ctx.basicTools]].map(([server,definitions])=>{
    const entries=Array.isArray(definitions)?definitions:[]
    const list=entries.map(v=>typeof v==='string'?v:v?.name).filter(validName)
    return {server,transport:'stdio',source:'builtin',state:Array.isArray(definitions)?'declared':'unavailable',names:[...new Set(list)].sort()}
  })
}
async function catalog(ctx) {
  const rows=builtins(ctx), dir=process.env.DSH_MCP_LAB
  if(!dir) return {rows,externalStatus:'not_attached'}
  try {
    const roster=await snapshot(dir,'servers.json')
    if(roster.schema!==1||!Array.isArray(roster.servers)||roster.servers.length>32) fail('invalid roster')
    const seen=new Set(rows.map(r=>r.server))
    for(const s of roster.servers) {
      if(typeof s?.name!=='string'||!namespace.test(s.name)||seen.has(s.name)||typeof s.id!=='string'||
         !/^[a-f0-9]{32}$/.test(s.id)||!/^[a-f0-9]{64}$/.test(s.revision)||
         !['stdio','streamable-http'].includes(s.transport)) fail('invalid roster')
      seen.add(s.name)
    }
    // Read each separately to keep peak memory low when all 32 servers are enabled.
    for(const s of roster.servers) rows.push(await external(dir,s))
    return {rows,externalStatus:'android_snapshot'}
  } catch {return {rows:builtins(ctx),externalStatus:'unavailable'}}
}
const summary = ({names,history,directories,...row})=>({...row,toolCount:names.length})
function diagnosis(row){
  const history=row.history||[]
  let consecutiveFailures=0
  for(let i=history.length-1;i>=0&&!history[i].ok;i--)consecutiveFailures++
  const failedKinds=kinds.filter(k=>row.lastProbe?.optional[k]?.ok===false)
  const suggestions={
    disabled:'请在 MCP 管理中启用此服务。',
    preflight_failed:'请检查启动路径、工作目录或授权配置后再检测。',
    snapshot_error:'本地记录不可用，请在 MCP 管理中重新检测目录。',
    configuration_changed:'配置已变更，请重新检测目录。',
    declared:'这是内置工具的本地声明。实际连接状态请查看 Host 诊断。',
    unavailable:'请检查内置运行时完整性。',
    snapshot:failedKinds.length?'工具目录已保存。部分可选目录无法读取，请查看各目录的状态。':'上次独立探测成功。需要实时结果时请重新检测目录。',
  }
  const recovery={
    auth:'请在服务设置核对授权信息后再检测。',
    timeout:'请核对服务是否就绪及启动等待上限，单次独立检测最多等待 9 秒。',
    cursor_loop:'服务重复返回相同游标，请检查分页实现。',
    response_limit:'服务目录或响应过大，请先缩小目录。',
    protocol:'请核对服务支持的 MCP 协议版本和能力。',
    launch:'请检查运行时与启动配置。',
  }
  const directories=Object.fromEntries(Object.entries(row.directories||{}).map(([kind,{names,...entry}])=>
    [kind,{...entry,count:names.length}]))
  return {...summary(row),history,consecutiveFailures,successCount:history.filter(r=>r.ok).length,failedKinds,
    directories,liveHostVerified:false,autoRetry:false,
    nextStep:suggestions[row.state]||recovery[row.lastProbe?.reason]||'在应用设置的 MCP 管理中选择「检测目录」。单独探测不会重启 Host。'}
}
function savedResources(row,a){
  if(row.source!=='android') fail('Omit server to inspect local resources')
  if(a.kind!=null&&!kinds.includes(a.kind))fail('Invalid directory kind')
  const offset=Number.isSafeInteger(a.offset)&&a.offset>=0?a.offset:0
  const limit=Number.isInteger(a.limit)?Math.min(100,Math.max(1,a.limit)):40
  const sections=(a.kind?[a.kind]:kinds).map(kind=>{
    const entry=row.directories[kind],latest=row.lastProbe?.optional[kind]
    const state=entry?(entry.stale?'stale':entry.truncated?'truncated':'snapshot'):
      latest&&!latest.ok?'failed':row.lastProbe?.ok&&!row.lastProbe.features.includes(kind)?'unsupported':'unavailable'
    return {kind,state,reason:latest?.reason??null,at:entry?.at??null,truncated:entry?.truncated??false,
      hidden:entry?.hidden??null,savedCount:entry?.names.length??0}
  })
  const labels=sections.flatMap(({kind})=>(row.directories[kind]?.names??[]).map(name=>({kind,name})))
  return {server:row.server,state:row.state,metadataOnly:true,sections,total:labels.length,
    labels:labels.slice(offset,offset+limit),nextOffset:offset+limit<labels.length?offset+limit:null}
}
function select(rows,server) {
  return rows.find(v=>v.server===server)||fail('Unknown MCP server. Check mcp_inventory and Android settings.')
}
function inventory({rows,externalStatus},a) {
  const chosen=a.server==null?rows:[select(rows,a.server)]
  const all=new Map()
  for(const r of rows) for(const name of r.names) all.set(name,(all.get(name)||0)+1)
  const tools=chosen.flatMap(({server,names})=>names.map(name=>({server,name,collision:all.get(name)>1})))
  const offset=Number.isSafeInteger(a.offset)&&a.offset>=0?a.offset:0
  const limit=Number.isInteger(a.limit)?Math.min(100,Math.max(1,a.limit)):40
  return {externalStatus,servers:chosen.map(summary),total:tools.length,tools:tools.slice(offset,offset+limit),
    nextOffset:offset+limit<tools.length?offset+limit:null}
}
const previous=new Map()
export async function mcpLabCall(name,a={},ctx={}) {
  if(name==='mcp_resources') {
    if(a.server!=null){
      if(a.uri!=null||a.prompt!=null||a.project!=null)fail('External directories list metadata only')
      return savedResources(select((await catalog(ctx)).rows,a.server),a)
    }
    if(a.kind!=null||a.offset!=null||a.limit!=null)fail('Choose a server to page a saved directory')
    if(a.uri!=null&&a.prompt!=null) fail('Choose one resource or prompt')
    if(a.uri!=null) return mcpLabRequest('resources/read',a,ctx)
    if(a.prompt!=null) return mcpLabRequest('prompts/get',{name:a.prompt,arguments:{project:a.project}},ctx)
    return {...await mcpLabRequest('resources/list',{},ctx),...await mcpLabRequest('resources/templates/list',{},ctx),...await mcpLabRequest('prompts/list',{},ctx)}
  }
  const view=await catalog(ctx)
  if(name==='mcp_inventory') return inventory(view,a)
  const row=select(view.rows,a.server)
  if(name==='mcp_diagnose') return diagnosis(row)
  if(name!=='mcp_refresh') fail('Unknown catalog tool')
  if(!['declared','snapshot'].includes(row.state)) return {...summary(row),refreshed:false}
  const before=previous.get(row.server),after=new Set(row.names)
  if(!before && previous.size>=34) previous.delete(previous.keys().next().value)
  previous.set(row.server,after)
  const added=before?row.names.filter(k=>!before.has(k)):[], removed=before?[...before].filter(k=>!after.has(k)):[]
  return {...summary(row),refreshed:true,compared:!!before,addedCount:added.length,removedCount:removed.length,
    added:added.slice(0,40),removed:removed.slice(0,40),digest:createHash('sha256').update(JSON.stringify(row.names)).digest('hex')}
}

const promptText=new Map([
  ['apk_review','对比同一项目的两个 APK 构建。列出文件、清单、DEX 与资源变化，标记无法验证的部分。'],
  ['performance_review','按设备、版本和场景比较已导入的启动、帧耗时和崩溃记录。注明样本数量、测量单位及原始证据。'],
  ['mcp_review','检查 MCP 本地目录、同名工具、上次探测时间与失败阶段。区分配置、历史结果和实际连接。']
])
const jsonMime='application/json'
export async function mcpLabRequest(method,params={},ctx={}) {
  if(method==='prompts/list') return {prompts:[...promptText].map(([name,description])=>({name,description,arguments:[{name:'project',description:'项目代号',required:false}]}))}
  if(method==='prompts/get') {
    const description=promptText.get(params.name)||fail('Unknown prompt')
    const project=params.arguments?.project??''
    if(typeof project!=='string'||!/^[-\p{L}\p{N}_. ]{0,64}$/u.test(project)) fail('Invalid project label')
    return {description,messages:[{role:'user',content:{type:'text',text:(project?'项目「'+project+'」\n':'')+description+'仅作只读分析，不上传原始文件。'}}]}
  }
  if(method==='resources/templates/list') return {resourceTemplates:[{uriTemplate:'dsh://mcp/tools/{server}/{name}',name:'内置工具参数',mimeType:jsonMime}]}
  if(method==='resources/list') {
    const view=await catalog(ctx)
    return {resources:[{uri:'dsh://mcp/summary',name:'MCP 目录概况',mimeType:jsonMime},
      ...view.rows.map(r=>({uri:'dsh://mcp/servers/'+r.server,name:r.server,mimeType:jsonMime}))]}
  }
  if(method!=='resources/read') fail('Unsupported MCP request')
  const uri=params.uri
  let value
  if(uri==='dsh://mcp/summary') {
    const {rows,externalStatus}=await catalog(ctx)
    value={servers:rows.map(summary),externalStatus,liveHostVerified:false}
  } else if(typeof uri==='string'&&/^dsh:\/\/mcp\/servers\/[A-Za-z0-9_-]{1,32}$/.test(uri)) {
    value=select((await catalog(ctx)).rows,uri.split('/').at(-1))
  } else if(typeof uri==='string'&&/^dsh:\/\/mcp\/tools\/(mobile_tools|basic_tools)\/[A-Za-z0-9._-]{1,128}$/.test(uri)) {
    const [, , , ,server,name]=uri.split('/')
    const tools=server==='mobile_tools'?ctx.tools:ctx.basicTools
    const t=tools?.find(t=>t?.name===name)||fail('Unknown built-in tool')
    value={server,name,description:t.description,inputSchema:t.inputSchema}
  } else fail('Unknown DSH resource')
  return {contents:[{uri,mimeType:jsonMime,text:JSON.stringify(value)}]}
}

// Private one-shot native probe. The Android settings button sends one selected
// server over stdin. This code is deliberately outside the MCP tool dispatcher.
// Only list metadata. Never call tools, load prompt content or read resource bodies.
function stdioChannel(spec,signal) {
  const detached=process.platform!=='win32'
  const child=spawn(spec.command,spec.args,{cwd:spec.cwd,env:spec.env,stdio:['pipe','pipe','ignore'],detached,shell:false})
  let bytes=0,pending='',reason='',closed=false
  const requests=new Map()
  child.stdout.setEncoding('utf8')
  function broken(code){
    reason ||= code
    for(const request of requests.values())request.reject(Error(reason))
    requests.clear()
  }
  child.on('error',()=>broken('launch'))
  child.stdin.on('error',()=>broken('disconnected'))
  function close() {
    if(closed)return
    closed=true
    broken('disconnected')
    child.stdin.destroy()
    child.stdout.destroy()
    if(!child.pid) return
    try {
      if(detached) process.kill(-child.pid,'SIGKILL')
      else child.kill('SIGKILL')
    } catch {try {child.kill('SIGKILL')}catch{}}
  }
  signal.addEventListener('abort',close,{once:true})
  function send(message) {
    if(reason||child.stdin.destroyed) fail(reason||'disconnected')
    child.stdin.write(JSON.stringify(message)+'\n')
  }
  // Match concurrent resource and prompt replies by request ID, even when one
  // capability replies out of order or returns its own JSON-RPC error.
  async function pump(){
    try{
      for await(const value of child.stdout){
        bytes+=Buffer.byteLength(value)
        if(bytes>MAX_BYTES)fail('response_limit')
        pending+=value
        let eol
        while((eol=pending.indexOf('\n'))>=0){
          const line=pending.slice(0,eol)
          pending=pending.slice(eol+1)
          if(!line.trim())continue
          let obj
          try{obj=JSON.parse(line)}catch{fail('invalid_response')}
          if(typeof obj?.method==='string'){
            parseObject(obj,undefined,send)
            continue
          }
          const request=requests.get(obj?.id)
          if(!request)fail('invalid_response')
          requests.delete(obj.id)
          try{request.resolve(parseObject(obj,obj.id,send))}catch(e){request.reject(e)}
        }
      }
      broken('disconnected')
    }catch(e){
      broken(cleanReason(e?.message))
      close()
    }
  }
  return {
    async ready() {
      try {await once(child,'spawn')} catch {fail('launch')}
      void pump()
    },
    async post(message) {
      if(message.id==null)return send(message)
      return new Promise((resolve,reject)=>{
        requests.set(message.id,{resolve,reject})
        try{send(message)}catch(e){requests.delete(message.id);reject(e)}
      })
    },
    async close() {signal.removeEventListener('abort',close);close()}
  }
}

function parseMessage(raw,id,reply) {
  let obj
  try {obj=JSON.parse(raw)} catch {fail('invalid_response')}
  return parseObject(obj,id,reply)
}
function parseObject(obj,id,reply){
  if(obj?.jsonrpc!=='2.0') fail('invalid_response')
  if(typeof obj.method==='string') {
    if(obj.id!=null) {
      if(!reply) fail('rpc')
      reply({jsonrpc:'2.0',id:obj.id,...(obj.method==='ping'?{result:{}}:{error:{code:-32601,message:'Unsupported method'}})})
    }
    return
  }
  if(obj.id!==id) fail('invalid_response')
  if(obj.error) fail('rpc')
  if(!obj.result||typeof obj.result!=='object'||Array.isArray(obj.result)) fail('invalid_response')
  return obj.result
}

function httpChannel(spec,signal) {
  const endpoint=new URL(spec.url)
  if(!['https:','http:'].includes(endpoint.protocol)||endpoint.username||endpoint.password) fail('transport')
  let bytes=0,session,version
  const headers=new Headers(spec.headers)
  for(const key of ['host','content-length','connection','transfer-encoding','mcp-session-id','mcp-protocol-version']) headers.delete(key)
  headers.set('accept','application/json, text/event-stream')
  headers.set('content-type','application/json')
  return {
    async post(message) {
      if(version) headers.set('mcp-protocol-version',version)
      if(session) headers.set('mcp-session-id',session)
      const response=await fetch(endpoint,{method:'POST',headers,body:JSON.stringify(message),redirect:'error',signal})
      if(!response.ok) {
        await response.body?.cancel()
        fail(response.status===401||response.status===403?'auth':'http')
      }
      if(message.id==null) {
        await response.body?.cancel()
        if(response.status!==202) fail('http')
        return
      }
      if(message.method==='initialize') {
        session=response.headers.get('mcp-session-id')
        if(session&&!/^[\x21-\x7e]{1,1024}$/.test(session)) fail('protocol')
      }
      const mime=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
      if(!response.body||!['text/event-stream','application/json'].includes(mime)) {
        await response.body?.cancel()
        fail('invalid_response')
      }
      const finish=x=>{
        if(message.method==='initialize') version=x.protocolVersion
        return x
      }
      const decoder=new TextDecoder()
      let buffer=''
      for await(const chunk of response.body) {
        bytes+=chunk.byteLength
        if(bytes>MAX_BYTES) fail('response_limit')
        buffer+=decoder.decode(chunk,{stream:true})
        if(mime!=='text/event-stream') continue
        for(;;) {
          const split=/\r?\n\r?\n/.exec(buffer)
          if(!split) break
          const lines=buffer.slice(0,split.index).split(/\r?\n/)
          buffer=buffer.slice(split.index+split[0].length)
          const data=lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n')
          if(!data) continue
          const result=parseMessage(data,message.id)
          if(result!==undefined) return finish(result)
        }
      }
      if(mime!=='application/json') fail('disconnected')
      return finish(parseMessage(buffer+decoder.decode(),message.id)||fail('invalid_response'))
    },
    async close() {
      if(session && !signal.aborted) {
        headers.set('mcp-session-id',session)
        if(versions.includes(version)) headers.set('mcp-protocol-version',version)
        try {
          const r=await fetch(endpoint,{method:'DELETE',headers,redirect:'error',signal:AbortSignal.timeout(500)})
          await r.body?.cancel()
        } catch {}
      }
    },
  }
}

// Keep labels only. Never send upstream URI, arguments, descriptions, raw
// response text or cursor back to the Android service.
async function optionalDirectory(kind,request,privateName,signal) {
  const labels=[],seen=new Set()
  let pages=0,hidden=0,bytes=0,cursor
  const result=truncated=>({ok:true,pages,names:labels,count:labels.length,hidden,truncated})
  try{
    do{
      if(pages>=4)return result(true)
      pages++
      const data=await request(kind+'/list',cursor==null?{}:{cursor})
      const rows=data[kind]
      if(!Array.isArray(rows))fail('invalid_response')
      for(const item of rows){
        if(labels.length+hidden>=64)return result(true)
        const name=item?.name
        if(typeof name!=='string'||(kind==='resources'&&typeof item?.uri!=='string'))fail('invalid_response')
        if(!validLabel(name)||privateName(name)){hidden++;continue}
        bytes+=Buffer.byteLength(name)
        if(bytes>6144)return result(true)
        labels.push(name)
      }
      cursor=data.nextCursor
      if(cursor!==undefined){
        if(typeof cursor!=='string'||cursor.length>4096)fail('invalid_response')
        if(seen.has(cursor))fail('cursor_loop')
        seen.add(cursor)
      }
    }while(cursor!==undefined)
    return result(false)
  }catch(e){
    return {ok:false,reason:signal.aborted?'timeout':cleanReason(e?.message)}
  }
}

async function probe(spec) {
  const start=performance.now(), elapsed=()=>Math.round(performance.now()-start)
  const report={ok:false,stage:'launch',pages:0}
  const controller=new AbortController()
  const timeout=setTimeout(()=>controller.abort(),Math.min(9000,budget(spec.startupTimeoutMs,12000,12000)))
  let channel
  try {
    if(!['stdio','streamable-http'].includes(spec.transport)) fail('transport')
    channel=(spec.transport==='stdio'?stdioChannel:httpChannel)(spec,controller.signal)
    await channel.ready?.()
    report.launchMs=elapsed()
    let id=0
    const request=(method,params)=>channel.post({jsonrpc:'2.0',id:++id,method,params})
    report.stage='initialize'
    const init=await request('initialize',{protocolVersion:versions[0],capabilities:{},clientInfo:{name:'dsh-mobile-catalog',version:'1.0.0'}})
    if(!versions.includes(init.protocolVersion)||!init.capabilities||typeof init.capabilities!=='object'||Array.isArray(init.capabilities)) fail('protocol')
    report.protocolVersion=init.protocolVersion
    report.features=['tools','prompts','resources'].filter(k=>init.capabilities[k]&&typeof init.capabilities[k]==='object')
    report.stage='initialized'
    await channel.post({jsonrpc:'2.0',method:'notifications/initialized'})
    report.handshakeMs=elapsed()-report.launchMs
    const catalog=new Set(),seen=new Set()
    const redact=Array.isArray(spec.sensitive)?spec.sensitive.filter(x=>typeof x==='string'&&x.length>0):[]
    if(spec.transport==='streamable-http') {
      for(const value of new URL(spec.url).searchParams.values()) if(value.length>=4) redact.push(value)
    }
    const privateName=name=>redact.some(value=>name===value||(value.length>=4&&name.includes(value)))
    if(report.features.includes('tools')) {
      report.stage='tools/list'
      let cursor
      do {
        if(++report.pages>16) fail('response_limit')
        const result=await request('tools/list',cursor===undefined?{}:{cursor})
        if(!Array.isArray(result.tools)||result.tools.length>MAX_NAMES) fail('invalid_response')
        for(const item of result.tools) {
          const name=item?.name
          if(!validName(name)||catalog.has(name)||privateName(name)) fail('invalid_response')
          if(catalog.size>=MAX_NAMES) fail('response_limit')
          catalog.add(name)
        }
        cursor=result.nextCursor
        if(cursor!==undefined) {
          if(typeof cursor!=='string'||cursor.length>4096) fail('invalid_response')
          if(seen.has(cursor)) fail('cursor_loop')
          seen.add(cursor)
        }
      } while(cursor!==undefined)
    }
    report.names=[...catalog].sort()
    report.stage='complete'
    report.ok=true
    const features=kinds.filter(k=>report.features.includes(k))
    if(features.length){
      const capabilities=await Promise.all(features.map(kind=>optionalDirectory(kind,request,privateName,controller.signal)))
      report.optional=Object.fromEntries(features.map((k,i)=>[k,capabilities[i]]))
    }
  } catch(e) {
    report.reason=controller.signal.aborted?'timeout':reasons.includes(e?.message)?e.message:'transport'
  } finally {
    report.elapsedMs=elapsed()
    if(report.handshakeMs!=null) report.discoveryMs=Math.max(0,report.elapsedMs-report.launchMs-report.handshakeMs)
    clearTimeout(timeout)
    await channel?.close()
    controller.abort()
  }
  return report
}
async function nativeMain() {
  let raw=''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    raw+=chunk
    if(raw.length>128*1024) fail('response_limit')
  }
  const report=await probe(JSON.parse(raw))
  process.stdout.write(JSON.stringify(report))
}
if(process.argv[2]==='--dsh-mcp-probe'&&resolve(process.argv[1])===fileURLToPath(import.meta.url))
  nativeMain().catch(()=>{process.exitCode=1})
