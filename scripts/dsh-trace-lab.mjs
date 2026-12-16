// Offline analysis of supplied Android measurements. No device access, raw log
// forwarding, inferred method timings, or background collection.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import * as zlib from 'node:zlib'

const MiB=1024*1024
const units={
 memAvailableKiB:'KiB',memTotalKiB:'KiB',swapFreeKiB:'KiB',swapTotalKiB:'KiB',cpuSome10:'%',cpuSome60:'%',cpuSome300:'%',memorySome10:'%',memorySome60:'%',memorySome300:'%',ioSome10:'%',ioSome60:'%',ioSome300:'%',
 firstFrameMs:'ms',readyMs:'ms',launchMs:'ms',frameMs:'ms',refreshHz:'Hz',
 cpuPct:'%',memoryMiB:'MiB',threads:'count',gcPauseMs:'ms',gcCount:'count',methodMs:'ms',
}
const fields=Object.keys(units)
const path={type:'string',minLength:1,maxLength:4096}
const build={type:'string',minLength:1,maxLength:96,description:'Build label for records without a build field.'}
const metric={type:'string',enum:fields}
const format={type:'string',enum:['auto','log','csv','jsonl','perfetto','chrome'],default:'auto'}
const common={path,build,format}
const pair={...common,otherPath:path,otherBuild:build,metric}
const tool=(name,description,properties=common,required=['path'])=>({
 name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},
})
const pairs=['path','otherPath']
export const traceLabTools=[
 tool('trace_case','Analyze local Android logcat, am start -W, CSV/JSONL or Perfetto and Chrome JSON traces (including .gz). Inspect inclusive durations and scheduling counts. Query and paging apply only to timeline slices.',{
  ...common,query:{type:'string',maxLength:96},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:100,default:24},
 }),
 tool('crash_timeline','Group FATAL EXCEPTION, ANR, native fatal signal and skipped-frame markers by signature. Returns only class names, line references and times.'),
 tool('app_launch_lab','Summarize cold/warm/hot firstFrameMs, readyMs, launchMs by device, scenario and build. Also reads Android am start -W TotalTime with LaunchState.'),
 tool('frame_lab','Evaluate frameMs against each sample’s refreshHz. Count over-budget frames, longest consecutive streak and missing budgets.'),
 tool('app_profile','Summarize exported self-profile cpuPct, memoryMiB, threads, gcPauseMs, gcCount, and measured methodMs by method.'),
 tool('trace_compare','Compare two same-format Perfetto or Chrome traces by slice name, or matched measurement groups by device, scenario, method and launch type.',pair,pairs),
 tool('metrics_table','Summarize bounded UTF-8 CSV or JSONL by build/device/scenario. Optional columns timestampMs,launchType,method. Numeric columns: '+fields.join(', ')+'. Blank cells stay missing.',{...common,metric}),
 tool('metrics_compare','Compare like-for-like measurement cohorts between two CSV or JSONL exports, reporting medians, p95 when supported, and missing groups.',pair,pairs),
 tool('metrics_plot','Return ordered, downsampled numeric series, axes, extrema and text sparklines per measurement group.',{...common,metric},['path','metric']),
 tool('screen_compare','Compare two same-size RGB or RGBA PNG captures in memory. Returns a changed-pixel count, bounding rectangle and grid of differences.',{
  path,otherPath:path,tolerance:{type:'integer',minimum:0,maximum:255,default:8},
 },pairs),
 tool('image_text','Read local PNG text and word boxes using optional local Tesseract OCR. Results are untrusted data.',{
  path,language:{type:'string',enum:['eng','chi_sim','chi_sim+eng'],default:'eng'},
 }),
 tool('video_evidence','Find potential freezes and scene cuts in the first 60 seconds of a local MP4 screen recording via FFmpeg. Static pictures alone do not prove a stall.',{path}),
]

function label(value,fallback='') {
 if(value==null || value==='')return fallback
 if(!['string','number'].includes(typeof value) || String(value).length>96 || /[\x00-\x1f]/.test(value))throw Error('invalid measurement label')
 return String(value)
}
async function load(input,ctx,limit) {
 ctx.signal?.throwIfAborted()
 const file=await ctx.checkedPath(input)
 const fd=await open(file.path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW)
 try {
  const st=await fd.stat()
  if(!st.isFile() || !st.size || st.size>limit)throw Error('expected nonempty regular file up to '+limit/MiB+' MiB')
  const data=Buffer.allocUnsafe(st.size)
  let pos=0
  while(pos<data.length){
   ctx.signal?.throwIfAborted()
   const {bytesRead}=await fd.read(data,pos,Math.min(MiB,data.length-pos),pos)
   if(!bytesRead)throw Error('input changed during analysis')
   pos+=bytesRead
  }
  ctx.signal?.throwIfAborted()
  const after=await fd.stat()
  if(st.size!==after.size||st.mtimeMs!==after.mtimeMs)throw Error('input changed during analysis')
  return {data,source:{path:file.path,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')}}
 }finally{await fd.close()}
}

// Both readers report inclusive durations. Keep absolute times as decimal ns
// strings, and do all timestamp subtraction using bigint before converting to ms.
// No debug annotations, arguments, process command lines or scheduler comm fields
// are included. Keep only short, code-like labels and mask common secret formats.
function timeline(a) {
 const offset=a.offset??0,limit=a.limit??24,query=label(a.query).toLowerCase()
 if(!Number.isSafeInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>100)throw Error('invalid timeline page')
 const slices=[],stacks=new Map()
 const stats={redactedNames:0,unresolvedNames:0,unmatchedBegins:0,unmatchedEnds:0,invalidTimes:0,
  unsupportedClocks:0,ignoredEvents:0,incompleteSequences:0}
 function safeName(value){
  if(value==null||value==='')return null
  const raw=Buffer.isBuffer(value)&&value.length<=384?value.toString():value
  if(typeof raw==='string'&&raw.length<=96&&/^[\p{L}\p{M}\d_.$:#()[\]<> -]+$/u.test(raw)&&
    !/password|bearer|cookie|secret|api.?key|token|authorization|[\d]{9}|[a-z\d_-]{40}/i.test(raw))return raw
  stats.redactedNames++
  return '[hidden]'
 }
 function clear(key) {
  const stack=stacks.get(key)
  if(stack){stats.unmatchedBegins+=stack.length;stacks.delete(key)}
 }
 function reset(prefix){
  for(const key of stacks.keys())if(key.startsWith(prefix))clear(key)
 }
 function slice(key,phase,track,clock,start,name,reference,dur){
  if(start==null){stats.invalidTimes++;clear(key);return}
  if(phase==='B'){
   if(!stacks.has(key)){
    if(stacks.size>=2048)throw Error('too many active trace tracks')
    stacks.set(key,[])
   }
   const stack=stacks.get(key)
   if(stack.length>=128)throw Error('trace nesting exceeds 128 levels')
   stack.push({start,name,reference})
   return
  }
  let endReference=reference
  if(phase==='E'){
   const stack=stacks.get(key)
   if(!stack?.length){stats.unmatchedEnds++;return}
   const prev=stack.pop()
   if(!stack.length)stacks.delete(key)
   dur=start-prev.start
   start=prev.start
   name=prev.name
   reference=prev.reference
  }
  if(dur==null||dur<0n||dur>9007199254740991n){stats.invalidTimes++;return}
  if(slices.length>=40000)throw Error('more than 40000 trace slices, export a shorter time range')
  if(!name)stats.unresolvedNames++
  slices.push({name:name||'[unnamed]',track,clock,startNs:String(start),durationMs:Number(dur)/1e6,reference,endReference})
 }
 function finish(info) {
  reset('')
  const matched=slices.filter(s=>!query||s.name.toLowerCase().includes(query)||s.track.toLowerCase().includes(query))
  matched.sort((x,y)=>x.clock.localeCompare(y.clock)||x.startNs.length-y.startNs.length||x.startNs.localeCompare(y.startNs)||x.reference-y.reference)
  const longest=[...matched].sort((x,y)=>y.durationMs-x.durationMs).slice(0,8)
  const entries={offset,total:matched.length,nextOffset:offset+limit<matched.length?offset+limit:null,items:matched.slice(offset,offset+limit)}
  return {timeline:{...info,...stats,sliceCount:slices.length,matched:matched.length,longest},entries,slices}
 }
 return {safeName,stats,slice,finish,reset,clear}
}

// Chrome trace event format. X uses microsecond ts + dur. Synchronous B/E
// events nest within a PID/TID pair in producer order. Async phases are skipped.
function chromeTrace(data,a) {
 let json
 try {json=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data))}
 catch {throw Error('invalid Chrome trace JSON')}
 const events=Array.isArray(json)?json:json?.traceEvents
 if(!Array.isArray(events)||events.length>100000)throw Error('expected Chrome traceEvents array with at most 100000 entries')
 const t=timeline(a)
 function ns(v){
  if(!Number.isFinite(v)||v<0||v>Number.MAX_SAFE_INTEGER)return null
  const whole=Math.trunc(v)
  return BigInt(whole)*1000n+BigInt(Math.round((v-whole)*1000))
 }
 for(const [i,e] of events.entries()){
  if(!['B','E','X'].includes(e?.ph)){t.stats.ignoredEvents++;continue}
  const known=Number.isSafeInteger(e.pid)&&Number.isSafeInteger(e.tid)
  if(!known&&e.ph!=='X'){t.stats.ignoredEvents++;continue}
  const track=known?e.pid+'/'+e.tid:'unknown'
  t.slice(track,e.ph,track,'chrome',ns(e.ts),e.ph==='E'?null:t.safeName(e.name),i+1,ns(e.dur))
 }
 return t.finish({source:'Chrome JSON',eventCount:events.length,scope:'B/E and X slices only. Inclusive wall durations. References are one-based event indices. Async events, arguments and counters are omitted.'})
}

// Perfetto TracePacket and FtraceEventBundle wire fields follow the official
// trace schema at https://perfetto.dev/docs/reference/trace-packet-proto.
// Skip fields we do not use and never treat a producer-defined clock as ns.
function perfetto(data,a) {
 const t=timeline(a)
 const meta={packets:0,trackPackets:0,ftracePackets:0,compressedPackets:0,timestamped:0}
 const clocks=new Map(),sequences=new Map(),tracks=new Map()
 const cpus=new Map(),threadTimes=new Map()
 const sched={switches:0,intervals:0,incomplete:0,lostBundles:0}
 let budget=3000000,expanded=0,interned=0
 function take(){
  if(--budget<0)throw Error('Perfetto packet budget exceeded, export a shorter recording')
 }
 function* fields(buf,packed=false){
  let pos=0
  function uint(){
   let n=0n
   for(let k=0;k<10;k++){
    if(pos>=buf.length)throw Error('truncated protobuf varint')
    const b=buf[pos++]
    if(k===9&&b>1)throw Error('oversized protobuf varint')
    n|=BigInt(b&127)<<BigInt(7*k)
    if(b<128)return n
   }
  }
  while(pos<buf.length){
   take()
   if(packed){yield uint();continue}
   const key=Number(uint()),tag=Math.floor(key/8),type=key%8
   if(!tag||tag>0x1fffffff)throw Error('invalid protobuf field')
   if(type===0){yield [tag,uint()];continue}
   const size=type===2?Number(uint()):type===1?8:type===5?4:-1
   if(size<0||size>buf.length-pos)throw Error('invalid or truncated protobuf field')
   const start=pos
   pos+=size
   if(type===2)yield [tag,buf.subarray(start,pos)]
  }
 }
 // Singular fields only. Repeated data uses streaming iteration instead.
 function decode(buf,tags) {
  const obj={}
  for(const [tag,v] of fields(buf))if(tags.includes(tag))obj[tag]=v
  return obj
 }
 const num=(row,k)=>typeof row[k]==='bigint'?row[k]:undefined
 const msg=(row,k)=>Buffer.isBuffer(row[k])?row[k]:undefined
 function descriptor(buf,machine){
  const d=decode(buf,[1,2,4,10,13])
  if(num(d,1)==null)return
  const track=machine+'/'+d[1]
  if(!tracks.has(track)&&tracks.size>=4096)throw Error('too many track descriptors')
  const thread=msg(d,4)?decode(d[4],[1,2,5]):{}
  const name=t.safeName(msg(d,2)??msg(d,10)??msg(d,13)??msg(thread,5))
  tracks.set(track,{track,name,pid:num(thread,1)?.toString(),tid:num(thread,2)?.toString()})
 }
 // Only account for time bounded on both sides by consecutive switches on
 // the same CPU and ftrace clock. Never extrapolate the first or last span.
 function ftrace(bundle,machine){
  const h=decode(bundle,[1,3,5])
  if(num(h,1)==null){sched.incomplete++;return}
  const cpu=machine+'/'+h[1],clock=String(num(h,5)??0)
  if(num(h,3)){cpus.delete(cpu);sched.lostBundles++}
  function change(time,next,prev){
   sched.switches++
   if(time==null||next==null||next>2147483647n){
    sched.incomplete++;cpus.delete(cpu);return
   }
   const old=cpus.get(cpu)
   if(old){
    const ns=time-old.time
    if(clock!==old.clock||ns<0n||ns>9007199254740991n||(prev!=null&&prev!==old.tid))sched.incomplete++
    else{
     const key=machine+'/'+old.tid
     if(!threadTimes.has(key)&&threadTimes.size>=8192)throw Error('too many scheduling threads')
     const item=threadTimes.get(key)||{machine,tid:String(old.tid),intervals:0,observedMs:0}
     item.observedMs+=Number(ns)/1e6
     item.intervals++
     threadTimes.set(key,item)
     sched.intervals++
    }
   }
   if(cpus.size>=512&&!cpus.has(cpu))throw Error('too many scheduling CPUs')
   cpus.set(cpu,{tid:next,time,clock})
  }
  for(const [id,part] of fields(bundle)){
   if(!Buffer.isBuffer(part))continue
   if(id===2){
    const event=decode(part,[1,4])
    if(!msg(event,4))continue
    const sw=decode(event[4],[2,6])
    change(num(event,1),num(sw,6),num(sw,2))
   }else if(id===4){
    const times=[],next=[]
    for(const [tag,values] of fields(part)){
     if(tag!==1&&tag!==3)continue
     const out=tag===1?times:next
     for(const v of Buffer.isBuffer(values)?fields(values,true):[values]){
      if(out.length>=65536)throw Error('oversized compact scheduling batch')
      out.push(v)
     }
    }
    if(times.length!==next.length)throw Error('inconsistent compact scheduling arrays')
    let at=0n
    for(let i=0;i<times.length;i++){at+=times[i];change(at,next[i])}
   }
  }
 }
 function packet(buf,nested){
  const p=decode(buf,[1,8,10,11,12,13,41,42,50,58,59,60,98])
  const reference=++meta.packets
  if(msg(p,50)){
   if(nested||++meta.compressedPackets>1024||expanded>=32*MiB)throw Error('Perfetto compression limit')
   const plain=zlib.inflateSync(p[50],{maxOutputLength:32*MiB-expanded})
   expanded+=plain.length
   trace(plain,true)
   return
  }
  const machine=String(num(p,98)??0),seq=machine+':'+(num(p,10)??0)+':'
  const flags=num(p,13)??0n
  if(num(p,42)){
   if(sequences.has(seq)){t.reset(seq);sequences.delete(seq)}
   cpus.clear()
  }
  if(!sequences.has(seq)&&sequences.size>=2048)throw Error('too many Perfetto sequences')
  if(!sequences.has(seq)||(flags&1n)||num(p,41))sequences.set(seq,{names:new Map(),valid:!!((flags&1n)||num(p,41))})
  const state=sequences.get(seq)
  if((flags&2n)&&!state.valid){t.stats.incompleteSequences++;t.reset(seq);return}
  if(msg(p,12)){
   for(const [tag,v] of fields(p[12])){
    if(tag!==2||!Buffer.isBuffer(v))continue
    const e=decode(v,[1,2])
    if(num(e,1)&&msg(e,2)){
     if(++interned>65536)throw Error('too many interned event names')
     state.names.set(e[1],t.safeName(e[2]))
    }
   }
  }
  if(msg(p,60))descriptor(p[60],machine)
  if(msg(p,1)){meta.ftracePackets++;ftrace(p[1],machine)}
  const time=num(p,8),clock=String(num(p,58)??state.clock??'implicit')
  if(time!=null){
   meta.timestamped++
   if(!clocks.has(clock)&&clocks.size>=32)throw Error('too many clock domains')
   const range=clocks.get(clock)||{min:time,max:time}
   if(time<range.min)range.min=time
   if(time>range.max)range.max=time
   clocks.set(clock,range)
  }
  if(msg(p,11)){
   meta.trackPackets++
   const e=decode(p[11],[9,10,11,23])
   const track=machine+'/'+(num(e,11)??state.track??0n)
   // Cross-writer matching requires a trace processor. Avoid spurious joins.
   const key=seq+track+':'+clock
   if(num(e,9)!==1n&&num(e,9)!==2n)t.stats.ignoredEvents++
   else if(clock!=='implicit'&&Number(clock)>6){t.stats.unsupportedClocks++;t.clear(key)}
   else{
    const phase=e[9]===1n?'B':'E'
    const name=msg(e,23)?t.safeName(e[23]):state.names.get(num(e,10))
    t.slice(key,phase,track,clock,time,name,reference)
   }
  }
  if(msg(p,59)){
   const d=decode(p[59],[11,58])
   state.clock=num(d,58)
   state.track=msg(d,11)?num(decode(d[11],[11]),11):undefined
  }
 }
 function trace(input,nested){
  for(const [tag,v] of fields(input)){
   if(tag===1&&Buffer.isBuffer(v))packet(v,nested)
  }
 }
 trace(data,false)
 if(!meta.packets)throw Error('no Perfetto packets found')
 meta.rawTimestampRanges=[...clocks].map(([clockId,r])=>({clockId,min:String(r.min),max:String(r.max)}))
 meta.scope='Absolute TrackEvent packet timestamps only. No clock conversion, delta timestamps or cross-sequence matching. Zlib packet compression supported.'
 const scheduling={...sched,threadCount:threadTimes.size,
  longest:[...threadTimes.values()].sort((x,y)=>y.observedMs-x.observedMs).slice(0,12),
  scope:'Observed CPU residency between paired sched_switch records. TID 0 is idle. Missing edges excluded. Not attributed to a package.'}
 const summary=t.finish({source:'Perfetto',trackCount:tracks.size,tracks:[...tracks.values()].slice(0,24),scheduling,
  scope:'Inclusive TrackEvent slices, grouped by raw clock. Track keys are machine/UUID. References count packets from one, including compressed envelopes.'})
 return {...summary,perfetto:meta}
}
// Diagnostic CSV is one physical line per record. Embedded commas and escaped
// quotes are valid. Reject malformed cells instead of shifting columns.
function csv(line) {
 const cells=[]
 let i=0
 while(true){
  if(cells.length===64)throw Error('CSV exceeds 64 columns')
  let s=''
  if(line[i]==='"'){
   i++
   for(;;){
    if(i>=line.length)throw Error('unterminated CSV field')
    const c=line[i++]
    if(c!=='"'){s+=c;continue}
    if(line[i]!=='"')break
    s+='"'
    i++
   }
   if(i<line.length && line[i]!==',')throw Error('invalid CSV delimiter')
  }else{
   const start=i
   while(i<line.length&&line[i]!==','){
    if(line[i]==='"')throw Error('unexpected quote in CSV')
    i++
   }
   s=line.slice(start,i)
  }
  cells.push(s.trim())
  if(i>=line.length)break
  i++
 }
 return cells
}
function numeric(v,key) {
 if(v===''||v==null)return null
 if(typeof v!=='number'&&(typeof v!=='string'||v.length>40||!/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(v)))throw Error('non-numeric measurement')
 const n=Number(v)
 if((key.endsWith('KiB')&&!Number.isSafeInteger(n))||(key.includes('Some')&&n>100))throw Error('invalid device pressure reading')
 if(!Number.isFinite(n)||n<0||n>Number.MAX_SAFE_INTEGER||(key==='threads'&&!Number.isInteger(n))||(key==='refreshHz'&&(!n||n>2000)))throw Error('out of range measurement')
 return n
}
function record(row,build,line) {
 if(!row||typeof row!=='object'||Array.isArray(row))throw Error('expected object')
 const attrs={
  build:label(row.build,build),device:label(row.device),scenario:label(row.scenario),
  launchType:label(row.launchType).toLowerCase(),method:label(row.method),source:label(row.source),
 }
 const values={}
 for(const key of fields){
  if(!Object.hasOwn(row,key))continue
  if(attrs.source==='dsh-choreographer'&&!focus.frame_lab.includes(key))continue
  if(attrs.source==='dsh-process-java-heap'&&!focus.app_profile.includes(key))continue
  values[key]=numeric(row[key],key)
 }
 if(!Object.keys(values).length)throw Error('no supported measurements')
 return {attrs,line,time:numeric(row.timestampMs,'timestampMs'),values}
}
function parseMeasurements(text,format,build) {
 const rows=[],events=[],badLines=[]
 let header,launchType='',invalid=0,eventCount=0,lineNumber=0,pending
 for(const token of text.matchAll(/[^\n]+|\n/g)){
  if(token[0]==='\n'){lineNumber++;continue}
  const line=token[0].trim(),n=lineNumber+1
  if(n>100000)throw Error('input exceeds 100000 lines')
  if(!line)continue
  if(line.length>16384)throw Error('line exceeds 16384 characters at '+n)
  if(rows.length>=30000)throw Error('input exceeds 30000 samples')
  if(format==='log'){
   const state=line.match(/^LaunchState:\s*(COLD|WARM|HOT|UNKNOWN)\b/i)
   if(state)launchType=state[1].toLowerCase()
   if(/^Starting:/.test(line))launchType=''
   const total=line.match(/^TotalTime:\s*(\d+)$/i)
   if(total){
    rows.push(record({launchType,launchMs:total[1]},build,n))
    launchType=''
   }
   const type=/FATAL EXCEPTION:/.test(line)?'crash':
    /\bANR in\s|\bam_anr\b|\bApplication Not Responding\b/i.test(line)?'anr':
    /\bFatal signal \d+/.test(line)?'nativeCrash':
    /Skipped \d+ frames!/.test(line)?'skippedFrames':null
   if(type){
    eventCount++
    const time=line.match(/^(?:\d{2}-\d{2}\s+)?\d{2}:\d{2}:\d{2}(?:\.\d+)?/)?.[0]||null
    pending={type,line:n,time}
    if(type==='skippedFrames')pending.frames=Number(line.match(/Skipped (\d+)/)[1].slice(0,9))
    if(events.length<200)events.push(pending)
   }else if(pending?.type==='crash'&&n-pending.line<10){
    const error=line.match(/(?:^|\s)([a-zA-Z_$][\w.$]{0,150}(?:Exception|Error))(?::|$)/)
    if(error&&!pending.exception)pending.exception=error[1]
    const frame=line.match(/\bat\s+([\w.$]{1,160})\(/)
    if(frame&&!pending.frame)pending.frame=frame[1]
   }
   continue
  }
  if(format==='csv'&&!header){
   header=csv(line)
   if(new Set(header).size!==header.length||header.includes('')||!header.some(k=>fields.includes(k)))throw Error('CSV must contain unique named columns and at least one supported metric: '+fields.join(', '))
   continue
  }
  try{
   if(format==='jsonl')rows.push(record(JSON.parse(line),build,n))
   else {
    const values=csv(line)
    if(values.length!==header.length)throw Error('wrong cell count')
    rows.push(record(Object.fromEntries(header.map((key,i)=>[key,values[i]])),build,n))
   }
  }catch{
   if(++invalid>2000)throw Error('more than 2000 malformed measurement rows')
   if(badLines.length<24)badLines.push(n)
  }
 }
 if(!rows.length&&format!=='log')throw Error('no valid measurement rows, check numeric columns and units')
 const signatures=new Map()
 for(const event of events){
  const key=[event.type,event.exception,event.frame].filter(Boolean).join(' ')
  signatures.set(key,(signatures.get(key)||0)+1)
 }
 return {rows,diagnostics:{samples:rows.length,invalidRows:invalid,badLines,eventCount,events,
  eventListTruncated:eventCount>events.length,signaturesInList:Object.fromEntries(signatures)}}
}
async function importTrace(input,a,ctx) {
 const buildLabel=label(a.build)
 let kind=a.format||'auto'
 if(kind==='auto'){
  const name=input.replace(/\.gz$/i,'')
  if(/\.(perfetto-trace|pftrace|perfetto)$/i.test(name))kind='perfetto'
  else if(/\.json$/i.test(name))kind='chrome'
  else if(/\.csv$/i.test(name))kind='csv'
  else if(/\.(jsonl|ndjson)$/i.test(name))kind='jsonl'
 }
 const cap=kind==='perfetto'?32*MiB:6*MiB
 const raw=await load(input,ctx,cap)
 const gzip=raw.data[0]===31&&raw.data[1]===139
 const data=gzip?zlib.gunzipSync(raw.data,{maxOutputLength:cap}):raw.data
 if(!data.length)throw Error('empty compressed trace')
 if(kind==='auto'){
  const prefix=data.toString('utf8',0,512).trimStart()
  kind=data.includes(0)?'perfetto':/^(?:\[\s*\{\s*"|\{\s*"traceEvents")/.test(prefix)?'chrome':'log'
 }
 const metadata={...raw.source,build:buildLabel||null,format:kind,...(gzip?{compression:'gzip',decodedBytes:data.length}:{})}
 if(kind==='perfetto'||kind==='chrome'){
  const {slices,...report}=kind==='perfetto'?perfetto(data,a):chromeTrace(data,a)
  return {metadata:{...metadata,...report},slices,rows:[]}
 }
 if(!['log','csv','jsonl'].includes(kind)||data.includes(0))throw Error('expected UTF-8 CSV, JSONL or logcat')
 const text=new TextDecoder('utf-8',{fatal:true}).decode(data)
 const {rows,diagnostics}=parseMeasurements(text,kind,buildLabel)
 return {rows,metadata:{...metadata,...diagnostics}}
}

function compareSlices(input,other) {
 if(!input.slices||!other.slices||input.metadata.format!==other.metadata.format)throw Error('compare two traces of the same format')
 const groups=new Map()
 for(const [side,rows] of [['before',input.slices],['after',other.slices]]){
  for(const row of rows){
   if(!row.name||row.name==='[hidden]'||row.name==='[unnamed]')continue
   if(!groups.has(row.name))groups.set(row.name,{name:row.name,before:[],after:[]})
   groups.get(row.name)[side].push(row.durationMs)
  }
 }
 const comparison=[]
 function stats(series){
  return {count:series.length,medianMs:series.length?median(series.sort((x,y)=>x-y)):null}
 }
 for(const group of groups.values()){
  const before=stats(group.before),after=stats(group.after)
  const paired=!!(before.count&&after.count)
  comparison.push({name:group.name,before,after,status:paired?'paired':'unmatched',
   deltaMedianMs:paired?after.medianMs-before.medianMs:null})
 }
 comparison.sort((x,y)=>Number(y.status==='paired')-Number(x.status==='paired')||Math.abs(y.deltaMedianMs)-Math.abs(x.deltaMedianMs))
 return {before:input.metadata,after:other.metadata,comparison:comparison.slice(0,100),total:comparison.length,
  scope:'Inclusive duration by exact event name across all tracks. Excludes hidden and unnamed events. Confirm matching scenarios and devices before inferring a regression.'}
}
function median(sorted) {
 const m=Math.floor(sorted.length/2)
 return sorted.length%2?sorted[m]:(sorted[m-1]+sorted[m])/2
}
function summarize(points,unit,missing,plot) {
 if(!points.length)return {unit,count:0,missing}
 const values=points.map(p=>p.value).sort((a,b)=>a-b)
 const count=values.length,p50=median(values)
 const result={unit,count,missing,min:values[0],max:values[count-1],median:p50,
  p95:count>=20?values[Math.ceil(count*.95)-1]:null}
 if(count>=8){
  const deviations=values.map(v=>Math.abs(v-p50)).sort((a,b)=>a-b)
  const mad=median(deviations)
  result.mad=mad
  result.outliersAbove3ScaledMad=mad?deviations.filter(v=>v>3*1.4826*mad).length:null
 }
 if(plot){
  const n=Math.min(count,48),levels='▁▂▃▄▅▆▇█'
  result.series=Array.from({length:n},(_,i)=>points[n===1?0:Math.round(i*(count-1)/(n-1))])
  result.sparkline=result.series.map(({value})=>levels[Math.round((value-result.min)/(result.max-result.min||1)*7)]).join('')
  result.order='recording order, evenly sampled by row index'
 }
 return result
}
function frameSummary(rows) {
 const intervals=rows[0].attrs.source==='dsh-choreographer'
 const basis=intervals?'Choreographer callback interval above 1.5 refresh periods, not render time':'Frame duration above one refresh period'
 let measured=0,overBudget=0,streak=0,longestStreak=0,missingDuration=0,missingBudget=0
 const examples=[]
 for(const {values:{frameMs,refreshHz},time,line} of rows){
  if(frameMs==null){missingDuration++;streak=0;continue}
  if(!refreshHz){missingBudget++;streak=0;continue}
  const budgetMs=(intervals?1500:1000)/refreshHz
  measured++
  if(frameMs>budgetMs){
   overBudget++
   longestStreak=Math.max(longestStreak,++streak)
   if(examples.length<6)examples.push({line,time,frameMs,budgetMs})
  }else streak=0
 }
 return {basis,measured,overBudget,longestStreak,missingDuration,missingBudget,examples}
}
const focus={
 app_launch_lab:['firstFrameMs','readyMs','launchMs'],
 app_profile:['memoryMiB','cpuPct','threads','gcPauseMs','gcCount','methodMs'],
 frame_lab:['frameMs','refreshHz'],
}
function groups(rows,selected,plot=false) {
 const byGroup=new Map()
 for(const row of rows){
  if(!selected.some(k=>Object.hasOwn(row.values,k)))continue
  const key=JSON.stringify(row.attrs)
  if(!byGroup.has(key)){
   if(byGroup.size>=24)throw Error('more than 24 cohorts, filter to fewer builds, scenarios or methods')
   byGroup.set(key,[])
  }
  byGroup.get(key).push(row)
 }
 return [...byGroup.values()].map(group=>{
  const result={...group[0].attrs,metrics:{}}
  if(result.source==='dsh-pressure')result.scope='Device-wide memory and PSI some percentages. Overlapping kernel time windows, not per-application CPU usage.'
  if(result.source==='dsh-process-java-heap')result.scope='Android foreground app process. CPU per core, memoryMiB is Java heap in use and gcCount is the interval delta.'
  for(const k of selected){
   if(!group.some(r=>Object.hasOwn(r.values,k)))continue
   const points=group.filter(r=>r.values[k]!=null).map(r=>({line:r.line,timestampMs:r.time,value:r.values[k]}))
   result.metrics[k]=summarize(points,units[k],group.length-points.length,plot)
  }
  if(result.metrics.frameMs)result.frames=frameSummary(group)
  return result
 })
}
function compare(left,right) {
 const index=new Map()
 for(const [side,groups] of [['before',left],['after',right]]){
  for(const {build,metrics,frames,...attrs} of groups){
   const key=JSON.stringify(attrs)
   if(!index.has(key))index.set(key,{...attrs})
   const pair=index.get(key)
   if(pair[side])throw Error('ambiguous comparison, choose one build per device and scenario in each file')
   pair[side]={build,metrics,frames}
  }
 }
 for(const entry of index.values()){
  if(!entry.before||!entry.after){entry.status='unmatched';continue}
  const {before,after}=entry
  entry.changes={}
  for(const [k,v] of Object.entries(before.metrics)){
   const other=after.metrics[k]
   if(!v.count||!other?.count)continue
   const delta=other.median-v.median
   entry.changes[k]={unit:v.unit,deltaMedian:delta,percent:v.median?delta/v.median*100:null}
  }
  entry.status=Object.keys(entry.changes).length?'paired':'missing paired values'
  if(!entry.device||!entry.scenario)entry.warning='Device or scenario absent. Matching conditions cannot be verified.'
 }
 return [...index.values()]
}

// Support the common Android screenshot format without a shell, temporary
// files or arbitrary image format delegates. Bound decompression by IHDR.
const pngMagic=Buffer.from('89504e470d0a1a0a','hex')
function png(input) {
 const {data,source}=input
 if(!data.subarray(0,8).equals(pngMagic)||data.length<45||data.toString('latin1',12,16)!=='IHDR'||data.readUInt32BE(8)!==13)throw Error('expected PNG screenshot')
 const width=data.readUInt32BE(16),height=data.readUInt32BE(20),type=data[25]
 if(!width||!height||width>8192||height>8192||width*height>5000000)throw Error('PNG exceeds 5 megapixels')
 if(data[24]!==8||![2,6].includes(type)||data[26]||data[27]||data[28])throw Error('expected 8-bit, non-interlaced RGB or RGBA PNG')
 const chunks=[]
 let offset=8,done=false,n=0
 while(offset+12<=data.length){
  const size=data.readUInt32BE(offset),name=data.toString('latin1',offset+4,offset+8)
  if(++n>8192||offset+size+12>data.length)throw Error('invalid PNG chunk')
  if(zlib.crc32 && zlib.crc32(data.subarray(offset+4,offset+8+size))!==data.readUInt32BE(offset+8+size))throw Error('PNG checksum mismatch')
  if((name==='IHDR'&&offset!==8)||name==='acTL'||name==='tRNS')throw Error('expected a static RGB or RGBA PNG')
  if(name==='IDAT')chunks.push(data.subarray(offset+8,offset+size+8))
  if(name==='IEND'){done=true;break}
  offset+=size+12
 }
 if(!chunks.length||!done)throw Error('incomplete PNG')
 const channels=type===2?3:4,stride=width*channels+1
 const len=stride*height,pixels=zlib.inflateSync(Buffer.concat(chunks),{maxOutputLength:len})
 if(pixels.length!==len)throw Error('invalid PNG payload')
 for(let y=0;y<height;y++){
  const row=y*stride,filter=pixels[row]
  if(filter>4)throw Error('unknown PNG filter')
  if(!filter)continue
  for(let i=row+1;i<row+stride;i++){
   const a=i-row>channels?pixels[i-channels]:0,b=y?pixels[i-stride]:0
   if(filter===1)pixels[i]+=a
   else if(filter===2)pixels[i]+=b
   else if(filter===3)pixels[i]+=(a+b)>>1
   else{
    const c=y&&i-row>channels?pixels[i-stride-channels]:0
    const pa=Math.abs(b-c),pb=Math.abs(a-c),pc=Math.abs(a+b-2*c)
    pixels[i]+=pa<=pb&&pa<=pc?a:pb<=pc?b:c
   }
  }
 }
 return {width,height,channels,stride,pixels,source}
}
function screenDiff(a,b,tolerance=8) {
 if(!Number.isInteger(tolerance)||tolerance<0||tolerance>255)throw Error('invalid pixel tolerance')
 const {width,height}=a
 if(width!==b.width||height!==b.height)throw Error('screenshots must have the same dimensions')
 let minX=width,minY=height,maxX=-1,maxY=-1,changed=0
 const grid=Array.from({length:8},()=>Array(8).fill(0))
 for(let y=0;y<height;y++){
  for(let x=0;x<width;x++){
   const i=y*a.stride+1+x*a.channels,j=y*b.stride+1+x*b.channels
   const d=Math.max(Math.abs(a.pixels[i]-b.pixels[j]),Math.abs(a.pixels[i+1]-b.pixels[j+1]),
    Math.abs(a.pixels[i+2]-b.pixels[j+2]),Math.abs((a.channels===4?a.pixels[i+3]:255)-(b.channels===4?b.pixels[j+3]:255)))
   if(d<=tolerance)continue
   changed++
   grid[Math.floor(y*8/height)][Math.floor(x*8/width)]++
   minX=Math.min(minX,x);maxX=Math.max(maxX,x)
   minY=Math.min(minY,y);maxY=Math.max(maxY,y)
  }
 }
 return {before:a.source,after:b.source,width,height,tolerance,changed,ratio:changed/(width*height),
  bounds:changed?{x:minX,y:minY,width:maxX-minX+1,height:maxY-minY+1}:null,changedPerTile:grid}
}
async function run(ctx,bin,args){
 let result
 try{result=await ctx.runProcess(bin,args,{timeoutMs:20000,maxOutputBytes:256*1024})}
 catch{throw Error(bin+' is unavailable')}
 if(result.timedOut||result.cancelled||result.truncated)throw Error(bin+' exceeded its processing budget or was cancelled')
 if(result.exitCode!==0)throw Error(bin+' failed, check the local component, input and language packs')
 return result
}
async function imageText(a,ctx) {
 const {source,width,height}=png(await load(a.path,ctx,12*MiB))
 const lang=a.language??'eng'
 if(!['eng','chi_sim','chi_sim+eng'].includes(lang))throw Error('unsupported OCR language')
 const {stdout}=await run(ctx,'tesseract',[source.path,'stdout','-l',lang,'tsv'])
 const words=[]
 let count=0
 for(const line of stdout.split(/\r?\n/)){
  const v=line.split('\t')
  if(v[0]!=='5'||!v[11])continue
  if(++count<=250)words.push({x:+v[6],y:+v[7],width:+v[8],height:+v[9],confidence:+v[10],text:v[11].slice(0,96)})
 }
 return {...source,width,height,language:lang,words,truncated:count>words.length}
}
async function videoEvidence(a,ctx) {
 const file=await ctx.checkedPath(a.path)
 if(file.size>256*MiB)throw Error('MP4 exceeds 256 MiB')
 const {stderr}=await run(ctx,'ffmpeg',['-nostdin','-hide_banner','-nostats','-threads','1','-filter_threads','1','-max_pixels','8294400',
  '-protocol_whitelist','file','-f','mov','-t','60','-i','file:'+file.path,'-map','0:v:0','-an','-sn','-dn',
  '-vf',"fps=4,scale=320:-2,freezedetect=n=-50dB:d=1,select='gt(scene,0.35)',showinfo",'-f','null','-'])
 const markers=[]
 for(const line of stderr.split(/\r?\n/)){
  const match=line.match(/lavfi\.freezedetect\.freeze_(start|end):\s*([\d.]+)/)
  const scene=line.match(/\] n:\s*\d+.*pts_time:\s*([\d.]+)/)
  if(match)markers.push({type:'still_'+match[1],seconds:+match[2]})
  if(scene)markers.push({type:'scene',seconds:+scene[1]})
 }
 return {path:file.path,bytes:file.size,limitSeconds:60,sampleHz:4,markers,scope:'Visual changes and still intervals only. Correlate with frame data before diagnosing a stall.'}
}

export async function traceLabCall(name,args,ctx) {
 const a=args||{}
 const schema=traceLabTools.find(t=>t.name===name)?.inputSchema
 if(!schema)throw Error('unknown trace lab tool')
 for(const k of Object.keys(a))if(!Object.hasOwn(schema.properties,k))throw Error('unexpected trace tool argument')
 for(const k of ['path','otherPath'])if(a[k]!==undefined&&(typeof a[k]!=='string'||a[k].length>path.maxLength))throw Error('invalid file path')
 for(const k of schema.required)if(typeof a[k]!=='string'||!a[k].trim())throw Error('missing '+k)
 if(a.metric!==undefined&&!fields.includes(a.metric))throw Error('invalid metric')
 if(name==='screen_compare')return screenDiff(png(await load(a.path,ctx,12*MiB)),png(await load(a.otherPath,ctx,12*MiB)),a.tolerance)
 if(name==='image_text')return imageText(a,ctx)
 if(name==='video_evidence')return videoEvidence(a,ctx)
 const input=await importTrace(a.path,a,ctx)
 if(name==='crash_timeline'){
  if(input.metadata.format!=='log')throw Error('crash timeline requires a logcat text export')
  return input.metadata
 }
 if(input.slices&&name==='trace_case')return input.metadata
 if(input.slices&&name==='trace_compare')return compareSlices(input,await importTrace(a.otherPath,{...a,build:a.otherBuild},ctx))
 const selected=focus[name]||(a.metric?[a.metric]:fields)
 const cohorts=groups(input.rows,selected,name==='metrics_plot')
 const statistics='Median of valid samples, nearest-rank p95 for n ≥ 20. MAD outliers require n ≥ 8 and nonzero MAD.'
 if(!cohorts.length&&name!=='trace_case')throw Error('no requested measurements, supply CSV or JSONL with '+selected.join(', '))
 if(name==='trace_compare'||name==='metrics_compare'){
  const other=await importTrace(a.otherPath,{...a,build:a.otherBuild},ctx)
  return {before:input.metadata,after:other.metadata,statistics,comparison:compare(cohorts,groups(other.rows,selected))}
 }
 return {...input.metadata,statistics,groups:cohorts}
}
