// Shared Android lab control plane. Never put raw payloads or command lines in status.
import { randomBytes } from 'node:crypto'
import { mkdir, lstat, readFile, open, realpath, readdir, unlink, writeFile } from 'node:fs/promises'
import { join, resolve, sep, dirname } from 'node:path'
import { homedir } from 'node:os'
import { constants } from 'node:fs'

// A three-agent batch can share a toolbox. Keep one large input in memory at
// a time, with two cancellable waiters. Never start work after its wait expires.
export function analysisQueue(waitMs=15000){
 const pending=[]
 let active=false
 function release(){
  active=false
  pending.shift()?.start()
 }
 return function enqueue(run,signal){
  return new Promise((resolveTask,reject)=>{
   if(signal?.aborted)return reject(Error('Analysis cancelled'))
   if(active&&pending.length>=2)return reject(Error('Analysis queue full. Retry after the current batch.'))
   let timer
   function detach(){
    clearTimeout(timer)
    signal?.removeEventListener('abort',abort)
   }
   function remove(reason){
    const i=pending.indexOf(entry)
    if(i<0)return
    pending.splice(i,1)
    detach()
    reject(Error(reason))
   }
   function abort(){remove('Queued analysis cancelled')}
   const entry={start(){
    detach()
    active=true
    Promise.resolve().then(()=>{
     if(signal?.aborted)throw Error('Analysis cancelled')
     return run()
    }).finally(release).then(resolveTask,reject)
   }}
   if(!active)return entry.start()
   pending.push(entry)
   timer=setTimeout(()=>remove('Analysis queue wait expired. Retry this task.'),waitMs)
   signal?.addEventListener('abort',abort,{once:true})
  })
 }
}

// The log is owned by this MCP process. Never record arguments, paths,
// contents or errors. Cancellation of synchronous work remains cooperative.
export function trackedAnalyses(waitMs=15000){
 const queue=analysisQueue(waitMs),active=new Map(),recent=[]
 function snapshot(item){
  const {id,name,state,createdAt,startedAt,endedAt,bytes}=item
  const now=endedAt??Date.now()
  return {id,name,state,createdAt,startedAt,endedAt,bytes,
    queuedMs:Math.max(0,(startedAt??now)-createdAt),elapsedMs:Math.max(0,now-createdAt)}
 }
 async function run(name,execute,outer){
  const id=randomBytes(10).toString('hex'),control=new AbortController()
  const item={id,name,state:'queued',createdAt:Date.now(),control}
  active.set(id,item)
  const abort=()=>{item.state='stopping';control.abort()}
  if(outer?.aborted)abort()
  else outer?.addEventListener('abort',abort,{once:true})
  try{
   const result=await queue(async()=>{
    item.startedAt=Date.now()
    item.state='running'
    return execute(control.signal)
   },control.signal)
   if(control.signal.aborted)throw Error('Analysis cancelled')
   item.bytes=Buffer.byteLength(JSON.stringify(result)??'')
   item.state='completed'
   return result
  }catch(e){
   item.state=control.signal.aborted?'cancelled':item.startedAt?'failed':'not_started'
   if(control.signal.aborted)throw Error('Analysis cancelled')
   throw e
  }finally{
   outer?.removeEventListener('abort',abort)
   item.endedAt=Date.now()
   active.delete(id)
   recent.unshift(snapshot(item))
   recent.length=Math.min(recent.length,32)
  }
 }
 function view({id,cancel=false,limit=10}={}){
  if(!Number.isInteger(limit)||limit<1||limit>32)throw Error('limit must be between 1 and 32')
  if(cancel!==false&&cancel!==true)throw Error('invalid cancellation flag')
  if(id!==undefined||cancel){
   if(typeof id!=='string'||!/^[a-f0-9]{20}$/.test(id))throw Error('analysis id required')
   const current=active.get(id)
   if(!current){
    const past=recent.find(t=>t.id===id)
    if(!past)throw Error('unknown analysis id for this service')
    return {...past,cancelRequested:false}
   }
   if(cancel){current.state='stopping';current.control.abort()}
   return {...snapshot(current),cancelRequested:current.control.signal.aborted}
  }
  return {scope:'APK and trace analysis on this mobile_tools process',active:[...active.values()].map(snapshot),recent:recent.slice(0,limit).map(item=>({...item}))}
 }
 return {view,run}
}
export const labHome=()=>join(homedir(),'.dsh-android-lab')
export async function privateDir(dir=labHome()) {
 if(![labHome(),join(labHome(),'pages')].includes(dir))throw Error('invalid private directory')
 if(dir!==labHome())await privateDir()
 await mkdir(dir,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e})
 if(!(await lstat(dir)).isDirectory())throw Error('invalid lab storage')
 return dir
}
export async function readStatus(file) {
 const dir=labHome()
 try{
  if(!(await lstat(dir)).isDirectory())throw Error('invalid status directory')
  const path=join(dir,file),s=await lstat(path)
  if(!s.isFile()||s.size>65536)throw Error('invalid status file')
  return JSON.parse(await readFile(path,'utf8'))
 }catch(e){if(e.code==='ENOENT')return null;throw e}
}
export function tool(name,description,properties={},required=[]){
 return {name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}}
}
const str={type:'string',minLength:1,maxLength:160}
export const coreTools=[
 tool('mcp_task_view','View current and recent APK and trace tasks in this MCP process. To request cancellation pass its id and cancel=true. Stopping is not a confirmed stop.',{id:{type:'string',pattern:'^[a-f0-9]{20}$'},cancel:{type:'boolean'},limit:{type:'integer',minimum:1,maximum:32}}),
 tool('mcp_schema_budget','Compare full and compact tool catalog sizes in JSON bytes, and identify the largest definitions. No inference or token estimate.'),
 tool('catalog_search','Find tools by Chinese intent, English name or description. Returns provider, availability and schema size.',{query:str,limit:{type:'integer',minimum:1,maximum:30},provider:{type:'string',enum:['mobile_tools','basic_tools']}},['query']),
 tool('tool_route','Get a schema or invoke a read-only APK or measurement tool by name. Other tools must use their own MCP entry.',{name:str,arguments:{type:'object'}},['name']),
 tool('artifact_page','Read a page of large analysis output by opaque ID, or discard it. Pages expire after one hour.',{id:str,cursor:{type:'integer',minimum:0},discard:{type:'boolean'}},['id']),
 tool('startup_report','Summarize the last Android engine checkpoint and sanitized recent startup event counts, without logging personal data.'),
 tool('shizuku_status','Last Android foreground Shizuku authorization snapshot and optional device pressure shared manually within 60 seconds. Check sampledAtMs and stale. No permission prompts.'),
 tool('device_profile','Last Android device and opt-in self-test accessibility state. Does not collect device identifiers.'),
]
const synonyms=[
 [/设备采样|压力|整机/,'device_capture shizuku_session'],[/自测|无障碍|控件/,'ui_ device_profile'],
 [/语音|录音|字幕/,'audio_notes'],[/重算|分析簿/,'analysis_book'],[/远程构建|云构建/,'remote_build remote_profile'],
 [/工具清单|组件包|组件管理/,'pack_manager tool_author'],[/存储|磁盘|空间/,'storage_guard'],[/修复|插件冲突/,'repair_plan extension_lab'],
 [/代码审查|源码关联/,'code_review_map'],[/多文件|变更集/,'change_set'],[/策略|恢复|隔离/,'mcp_policy mcp_recovery'],
 [/任务状态|排队|取消任务|任务进度/,'mcp_task_view'],[/目录大小|工具开销/,'mcp_schema_budget'],[/断点|续接|检查点/,'project_checkpoint context_guard'],
 [/安装包|反编译|逆向|签名|版本差异|资源/,'apk_ dex_index'],[/反编译|源码视图/,'apk_source_view'],[/签名/,'apk_signing'],
 [/崩溃|闪退|卡死|无响应/,'crash_timeline trace_case'],[/内存|线程|耗时/,'app_profile'],[/帧率|卡顿/,'frame_lab'],
 [/启动/,'startup_report app_launch_lab'],[/插件|工具|服务|连接/,'mcp_ plugin_'],[/无障碍|设备/,'device_profile'],
 [/浏览器|网页/,'browser_ read_page'],[/图片|文字识别/,'image_text'],[/构建|编译/,'build'],[/记忆|上下文/,'memory_store memory_recall context_guard'],
 [/远端|远程/,'remote_ transfer_plan'],[/日志|诊断/,'trace_case startup_report mcp_diagnose'],[/版本|对比/,'apk_delta trace_compare metrics_compare']
]
function search(a,ctx) {
 if(typeof a.query!=='string'||!a.query.trim()||a.query.length>160)throw Error('query required (1–160 characters)')
 const q=a.query.trim().toLowerCase()
 const terms=[...new Set([q,...q.split(/[\s,]+/),...synonyms.filter(([re])=>re.test(q)).flatMap(([,extra])=>extra.split(' '))].filter(Boolean))]
 const rows=[]
 for(const [provider,list] of [['mobile_tools',ctx.tools],['basic_tools',ctx.basicTools]]){
  if(a.provider&&a.provider!==provider)continue
  for(const {name,description,inputSchema} of list){
   const desc=description.toLowerCase()
   const score=terms.reduce((v,t)=>v+(name===t?(q===t?100:12):name.startsWith(t)?6:name.includes(t)?4:desc.includes(t)?1:0),0)
   if(score)rows.push({name,provider,description:description.slice(0,200),schemaBytes:Buffer.byteLength(JSON.stringify(inputSchema)),score,
    via:ctx.routable.has(name)&&ctx.compact?'tool_route':name})
  }
 }
 rows.sort((a,b)=>b.score-a.score||a.name.localeCompare(b.name))
 return {scope:'built-in definitions, not a live connection check',matches:rows.length,results:rows.slice(0,Number.isInteger(a.limit)?Math.max(1,Math.min(a.limit,30)):6)}
}
const PAGE=8192,TTL=3600000,MAX=8*1024*1024
const validId=/^[0-9a-f]{32}$/
const live=new Map()
async function sweep(dir) {
 for(const name of await readdir(dir)){
  if(!validId.test(name))continue
  const path=join(dir,name)
  try{if(Date.now()-(await lstat(path)).mtimeMs>TTL)await unlink(path)}catch{}
 }
 for(const [id,time] of live)if(Date.now()-time>TTL)live.delete(id)
}
async function page({id,cursor=0,discard=false}){
 if(typeof id!=='string'||!validId.test(id)||!live.has(id))throw Error('unknown or expired page ID for this server session')
 if(!Number.isSafeInteger(cursor)||cursor<0)throw Error('invalid cursor')
 const path=join(await privateDir(join(labHome(),'pages')),id)
 if(discard||Date.now()-live.get(id)>TTL){
  live.delete(id); await unlink(path).catch(()=>{})
  if(discard)return {discarded:true}
  throw Error('expired page')
 }
 const fh=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
 try{
  const {size}=await fh.stat()
  if(size>MAX||cursor>=size)throw Error('page out of range')
  const buf=Buffer.alloc(Math.min(size-cursor,PAGE+1))
  const {bytesRead}=await fh.read(buf,0,buf.length,cursor)
  if(bytesRead!==buf.length||(buf[0]&192)===128)throw Error('invalid UTF-8 cursor')
  let n=Math.min(PAGE,bytesRead)
  while(n>0&&n<bytesRead&&(buf[n]&192)===128)n--
  return {id,cursor,nextCursor:cursor+n<size?cursor+n:null,totalBytes:size,content:buf.toString('utf8',0,n)}
 }finally{await fh.close()}
}
export async function boundedAnalysis(result) {
 const data=JSON.stringify(result)
 if(!data||Buffer.byteLength(data)<=32768)return result
 if(Buffer.byteLength(data)>MAX)throw Error('analysis exceeds 8 MiB, narrow the query or reduce limit')
 const dir=await privateDir(join(labHome(),'pages'))
 await sweep(dir)
 if(live.size>=16){const oldest=live.keys().next().value;live.delete(oldest);await unlink(join(dir,oldest)).catch(()=>{})}
 const id=randomBytes(16).toString('hex')
 await writeFile(join(dir,id),data,{flag:'wx',mode:0o600})
 live.set(id,Date.now())
 return {paged:true,readWith:'artifact_page',...await page({id})}
}
async function startup() {
 const base=dirname(homedir())
 let stage=null,epochMs=null
 try{
  const path=join(base,'engine-boot-stage.txt'),s=await lstat(path)
  if(s.isFile()&&s.size<512) {
   const info=await readFile(path,'utf8')
   stage=info.match(/^stage=([a-zA-Z0-9_ .:-]{1,90})$/m)?.[1]??null
   epochMs=Number(info.match(/^epochMs=(\d{1,14})$/m)?.[1])||null
  }
 }catch{}
 let recentSignals=null
 try{
  const f=await open(join(base,'engine.log'),constants.O_NOFOLLOW|constants.O_RDONLY)
  try{
   const s=await f.stat()
   if(s.isFile()){
    const data=Buffer.alloc(Math.min(128*1024,s.size))
    await f.read(data,0,data.length,s.size-data.length)
    const log=data.toString()
    recentSignals={tailBytes:data.length,mcpTimeouts:(log.match(/^.*mcp.*(?:timed out|timeout).*$/gim)||[]).length,
     fatalLines:(log.match(/^.*(?:fatal error|out of memory|uncaught exception).*$/gim)||[]).length}
   }
  }finally{await f.close()}
 }catch{}
 return {stage,epochMs,recentSignals,checkpointAvailable:!!stage,note:'Signals can span multiple launches. Missing data is unknown.'}
}
export async function coreCall(name,a,ctx) {
 if(name==='mcp_task_view')return ctx.analyses.view(a)
 if(name==='mcp_schema_budget'){
  const tools=[...ctx.tools,...ctx.basicTools]
  const compact=tools.filter(t=>!ctx.routable.has(t.name))
  const measure=items=>({count:items.length,jsonBytes:Buffer.byteLength(JSON.stringify(items))})
  const full=measure(tools),small=measure(compact)
  return {active:ctx.compact?'compact':'full',full,compact:small,bytesSaved:full.jsonBytes-small.jsonBytes,
    basicCatalogPresent:ctx.basicTools.length>0,
    largest:tools.map(t=>({name:t.name,jsonBytes:Buffer.byteLength(JSON.stringify(t))})).sort((a,b)=>b.jsonBytes-a.jsonBytes).slice(0,10)}
 }
 if(name==='catalog_search')return search(a,ctx)
 if(name==='artifact_page')return page(a)
 if(name==='startup_report')return startup()
 if(name==='tool_route'){
  const item=[...ctx.tools,...ctx.basicTools].find(t=>t.name===a.name)
  if(!item)throw Error('unknown built-in tool')
  if(a.arguments===undefined)return {tool:item,canRoute:ctx.routable.has(a.name)}
  if(!ctx.routable.has(a.name))throw Error('use the original MCP entry for this tool')
  if(!a.arguments||typeof a.arguments!=='object'||Array.isArray(a.arguments))throw Error('arguments must be an object')
  return ctx.call(a.name,a.arguments)
 }
 if(name!=='shizuku_status'&&name!=='device_profile')throw Error('unknown lab tool')
 const state=await readStatus('device.json')
 const now=Date.now(),age=now-state?.sampledAtMs
 const stale=!Number.isFinite(age)||age<0||age>60000
 const shared=state?.sharedPressure
 const values={}
 if(name==='shizuku_status'&&!stale&&state?.shizuku?.canProbe===true&&
    Number.isSafeInteger(shared?.sampledAtMs)&&shared.sampledAtMs<=state.sampledAtMs&&
    now-shared.sampledAtMs<=60000){
  for(const [key,value] of Object.entries(shared.pressure??{})){
   if(!Number.isFinite(value)||value<0)continue
   const memory=/^(?:memTotal|memAvailable|swapTotal|swapFree)KiB$/.test(key)
   if(memory?Number.isSafeInteger(value):/^(?:cpu|io|memory)Some(?:10|60|300)$/.test(key)&&value<=100)values[key]=value
  }
 }
 return {available:!!state,stale,sampledAtMs:state?.sampledAtMs??null,
  ...(Object.keys(values).length?{sharedPressure:{sampledAtMs:shared.sampledAtMs,values,scope:'Whole-device KiB and PSI some percent over 10, 60 or 300 seconds.'}}:{}),
  ...(name==='shizuku_status'?{shizuku:state?.shizuku??null}:{device:state?.device??null,accessibility:state?.accessibility??null}),
  ...(stale?{action:'Return to DSH foreground to refresh the snapshot.'}:{})}
}

// This mode is only used by the native dialog. Never forward other MCP requests.
export async function nativeRequest(input,ctx) {
 const {name,args}=input
 if(!ctx.routable.has(name)||!args||typeof args!=='object'||Array.isArray(args))throw Error('unsupported workbench request')
 const root=await realpath(process.cwd())
 const check=async value=>{
  if(typeof value!=='string'||!value)throw Error('file required')
  const file=await realpath(resolve(root,value))
  if(!file.startsWith(root+sep)||!(await lstat(file)).isFile())throw Error('file outside current workspace')
  return file
 }
 const props=ctx.tools.find(t=>t.name===name).inputSchema.properties
 for(const key of Object.keys(args)){
  if(!Object.hasOwn(props,key))throw Error('unknown argument: '+key)
  if(/path$/i.test(key))args[key]=await check(args[key])
  if(key==='splits'){
   if(!Array.isArray(args[key])||args[key].length>24)throw Error('invalid splits')
   args[key]=await Promise.all(args[key].map(check))
  }
 }
 return ctx.call(name,args)
}
