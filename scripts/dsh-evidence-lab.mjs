// Explicit local replay and imported recordings. Only fixed presets, never user code.
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile, mkdtemp, rm, unlink, lstat } from 'node:fs/promises'
import { join, dirname, extname, resolve } from 'node:path'
import { privateDir, tool } from './dsh-lab-core.mjs'
import { traceLabTools } from './dsh-trace-lab.mjs'

const MiB=1024*1024
const hex=()=>randomBytes(16).toString('hex')
const sha=data=>createHash('sha256').update(data).digest('hex')
const hash=value=>sha(JSON.stringify(value))
const check=(ok,message)=>{if(!ok)throw Error(message)}
const path={type:'string',minLength:1,maxLength:4096}
const project={type:'string',minLength:1,maxLength:96}
const metric=traceLabTools.find(t=>t.name==='metrics_table').inputSchema.properties.metric
const presets=['metrics_table','frame_lab','app_profile','app_launch_lab','trace_case','trace_compare','metrics_compare','python_trend']
const pairs=new Set(['trace_compare','metrics_compare'])
const choice=values=>({type:'string',enum:values})
const integer=(minimum,maximum)=>({type:'integer',minimum,maximum})
export const evidenceTools=[
 tool('analysis_book','Record a fixed analysis in one project, inspect, list, forget, or replay by id using newly supplied file paths. Stores hashes, versions and numerical summaries only. Default metrics_table. python_trend requires a metric and local Python 3 for a single time-stamped CSV cohort.',{
  project,action:choice(['record','replay','list','inspect','forget']),id:{type:'string',pattern:'^[a-f0-9]{32}$'},
  path,otherPath:path,preset:choice(presets),metric,
 },['project','action']),
 tool('audio_notes','Inspect a local SRT/VTT timeline or export time-coded TXT next to it. Extract local WAV/MP3/MP4/M4A audio with FFmpeg, or transcribe locally with whisper-cli and modelPath (.bin). First 60s by default. No network, capture or overwrites. Text omitted unless includeText=true. Transcribe writes notes only with save=true.',{
  action:choice(['timeline','export','extract','transcribe']),path,modelPath:path,
  seconds:integer(1,120),offsetMs:integer(-86400000,86400000),durationMs:integer(1,86400000),
  offset:integer(0,10001),limit:integer(1,100),includeText:{type:'boolean'},save:{type:'boolean'}
 },['action','path'])
]

function validate(name,a){
 const schema=evidenceTools.find(t=>t.name===name)?.inputSchema
 check(schema&&a&&typeof a==='object'&&!Array.isArray(a),'expected evidence arguments')
 for(const key of schema.required)check(Object.hasOwn(a,key),'missing '+key)
 for(const [k,v] of Object.entries(a)){
  check(Object.hasOwn(schema.properties,k),'unexpected evidence parameter')
  const s=schema.properties[k]
  if(s.type==='string')check(typeof v==='string'&&v.trim()&&!v.includes('\0')&&
    (!s.maxLength||v.length<=s.maxLength)&&(!s.pattern||new RegExp(s.pattern).test(v))&&
    (!s.enum||s.enum.includes(v)),'invalid '+k)
  else if(s.type==='integer')check(Number.isSafeInteger(v)&&v>=s.minimum&&v<=s.maximum,'invalid '+k)
  else check(typeof v==='boolean','invalid '+k)
 }
}
function only(args,allowed){
 for(const key of Object.keys(args))check(allowed.includes(key),'unexpected '+key+' for '+args.action)
}
async function run(ctx,bin,args,timeoutMs) {
 ctx.signal?.throwIfAborted()
 let result
 try{result=await ctx.runProcess(bin,args,{timeoutMs,maxOutputBytes:65536})}
 catch{ctx.signal?.throwIfAborted();throw Error(bin+' unavailable')}
 ctx.signal?.throwIfAborted()
 check(!result.timedOut&&!result.cancelled&&!result.truncated,bin+' cancelled or exceeded processing budget')
 check(result.exitCode===0,bin+' unavailable or invalid local input. Check component and file compatibility.')
 return result.stdout
}

// The isolated interpreter loads only the standard library. Bound the CSV
// before parsing, keep one cohort, return no paths, rows or untrusted labels.
const trend=String.raw`
import csv, hashlib, io, json, math, os, stat, sys
fd=os.open(sys.argv[1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
with os.fdopen(fd,'rb') as f:
    if not stat.S_ISREG(os.fstat(fd).st_mode): raise ValueError()
    raw=f.read(6291457)
if not raw or len(raw)>6291456: raise ValueError()
reader=csv.DictReader(io.StringIO(raw.decode('utf-8-sig')))
metric=sys.argv[2]
fields=reader.fieldnames or []
if len(fields)>64 or len(set(fields))!=len(fields) or metric not in fields or 'timestampMs' not in fields: raise ValueError()
xs=[];ys=[];cohort=None;bad=missing=0
for index,r in enumerate(reader):
    if index>=50000: raise ValueError()
    if None in r or None in r.values(): bad+=1; continue
    if not r[metric].strip(): missing+=1; continue
    try:
        x=float(r['timestampMs']); y=float(r[metric])
        if not 0<=x<2**53 or not 0<=y<2**53: raise ValueError()
    except ValueError: bad+=1; continue
    group=[r.get(k,'') for k in ('device','build','scenario','source','method','launchType')]
    if cohort is not None and cohort!=group: raise ValueError()
    cohort=group; xs.append(x); ys.append(y)
if len(xs)<2: raise ValueError()
xm=math.fsum(xs)/len(xs); ym=math.fsum(ys)/len(ys)
slope=1000*math.fsum((x-xm)*(y-ym) for x,y in zip(xs,ys))/math.fsum((x-xm)**2 for x in xs)
print(json.dumps(dict(sha256=hashlib.sha256(raw).hexdigest(),bytes=len(raw),format='csv',python=sys.version.split()[0],
    samples=len(xs),invalidRows=bad,missing=missing,mean=ym,slopePerSecond=slope),allow_nan=False))
`
async function versions(preset){
 const digest=async name=>sha(await readFile(new URL(name,import.meta.url)))
 return {version:1,engine:preset==='python_trend'?'python3-stdlib':'dsh-trace-lab',node:process.versions.node,
  code:await digest('./dsh-evidence-lab.mjs'),analysis:preset==='python_trend'?sha(trend):await digest('./dsh-trace-lab.mjs')}
}
function recipe(preset='metrics_table',field){
 check(presets.includes(preset),'unknown preset')
 if(preset==='python_trend')check(field,'python_trend requires metric')
 if(field!==undefined)check(metric.enum.includes(field)&&['python_trend','metrics_table','metrics_compare'].includes(preset),'unsupported metric for preset')
 return {preset,...(field?{metric:field}:{})}
}
function inputsOf(raw){
 return (raw.before?[raw.before,raw.after]:[raw]).map(({sha256,bytes,format})=>{
  check(/^[a-f0-9]{64}$/.test(sha256)&&Number.isSafeInteger(bytes)&&bytes>0,'missing analysis fingerprint')
  return {sha256,bytes,format}
 })
}
// Only aggregate values go into the project book. Hash group labels for
// stable alignment when CSV rows are reordered. Never persist raw text.
function summary(raw){
 const numbers={}
 function take(object,prefix,keys){
  for(const k of keys)if(Number.isFinite(object?.[k]))numbers[prefix+k]=object[k]
 }
 const totals=['samples','invalidRows','eventCount','missing','mean','slopePerSecond']
 const timeline=['sliceCount','unmatchedBegins','unmatchedEnds','ignoredEvents','invalidTimes','incompleteSequences']
 for(const [prefix,part] of raw.before?[['before.',raw.before],['after.',raw.after]]:[['',raw]]){
  take(part,prefix,totals)
  take(part.timeline,prefix,timeline)
  take(part.timeline?.scheduling,prefix,['switches','intervals','lostBundles'])
  for(const [i,event] of (part.timeline?.longest||[]).entries()){
   take(event,prefix+'longest.'+i+'.'+hash(event.name||'').slice(0,24)+'.',['durationMs'])
  }
 }
 const rows=raw.groups||raw.comparison||[]
 const groups=[],seen=new Set(),multiple=new Set()
 const identity=row=>hash([row.name,row.device,row.scenario,row.method,row.launchType,row.source]).slice(0,24)
 for(const row of rows){
  const id=identity(row)
  if(seen.has(id))multiple.add(id)
  seen.add(id)
 }
 for(const [i,row] of rows.entries()){
  const id=identity(row)
  const key=multiple.has(id)?hash([id,row.build]).slice(0,24):id
  groups.push({index:i,key})
  const prefix=key+'.'
  take(row,prefix,['deltaMedianMs'])
  for(const side of ['before','after'])take(row[side],prefix+side+'.',['count','medianMs'])
  for(const k of metric.enum){
   take(row.metrics?.[k],prefix+k+'.',['count','missing','min','max','median','p95'])
   take(row.changes?.[k],prefix+k+'.',['deltaMedian','percent'])
   for(const side of ['before','after'])take(row[side]?.metrics?.[k],prefix+side+'.'+k+'.',['count','median'])
  }
  take(row.frames,prefix,['measured','overBudget','longestStreak','missingBudget'])
 }
 return {groups,numbers}
}
async function measure(plan,a,ctx){
 check(a.path,'path required')
 const {preset,metric}=plan
 check(pairs.has(preset)===!!a.otherPath,'provide otherPath only for a two-file preset')
 const engine=await versions(preset)
 let raw
 if(preset==='python_trend'){
  const source=await ctx.checkedPath(a.path)
  check(source.size<=6*MiB,'trend CSV exceeds 6 MiB')
  raw=JSON.parse(await run(ctx,'python3',['-I','-S','-B','-c',trend,source.path,metric],12000))
  engine.python=raw.python
 }else{
  raw=await ctx.call(preset,{path:a.path,...(a.otherPath?{otherPath:a.otherPath}:{}),...(metric?{metric}:{})})
 }
 ctx.signal?.throwIfAborted()
 const inputs=inputsOf(raw),report=summary(raw)
 return {plan,engine,inputs,...report,reportHash:hash(report)}
}
function compare(baseline,current){
 const changes=[]
 for(const k of new Set([...Object.keys(baseline.numbers),...Object.keys(current.numbers)])){
  const before=baseline.numbers[k]??null,after=current.numbers[k]??null
  if(before!==after)changes.push({key:k,before,after,delta:before===null||after===null?null:after-before})
 }
 const sameInputs=hash(baseline.inputs)===hash(current.inputs)
 const sameEngine=hash(baseline.engine)===hash(current.engine)
 const sameReport=baseline.reportHash===current.reportHash
 return {sameInputs,sameEngine,sameReport,reproduced:sameInputs&&sameEngine&&sameReport,
  changed:changes.length,changes:changes.slice(0,100),truncated:changes.length>100}
}
async function book(a,ctx){
 const {action,id}=a
 const args=['action','project']
 if(action!=='list'&&action!=='record'){check(id,'id required');args.push('id')}
 if(action==='record')args.push('preset','metric')
 if(action==='record'||action==='replay')args.push('path','otherPath')
 only(a,args)
 const scope=sha(a.project)
 const fresh=action==='record'?await measure(recipe(a.preset,a.metric),a,ctx):null
 const {DatabaseSync}=await import('node:sqlite')
 const storage=join(await privateDir(),'analysis-v1.sqlite')
 const file=await lstat(storage).catch(error=>{if(error.code!=='ENOENT')throw error})
 check(!file||file.isFile(),'invalid book storage')
 ctx.signal?.throwIfAborted()
 const db=new DatabaseSync(storage,{allowExtension:false})
 let saved
 try{
  db.exec('PRAGMA busy_timeout=750; CREATE TABLE IF NOT EXISTS runs(project TEXT NOT NULL,id TEXT NOT NULL,created INTEGER NOT NULL,preset TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(project,id))')
  if(action==='list')return {entries:db.prepare('SELECT id,created,preset FROM runs WHERE project=? ORDER BY created DESC,id LIMIT 32').all(scope)}
  if(fresh){
   const data=JSON.stringify(fresh)
   check(Buffer.byteLength(data)<=160*1024,'analysis too large for project book')
   const key=hex(),created=Date.now()
   const write=db.prepare('INSERT INTO runs SELECT ?,?,?,?,? WHERE (SELECT count(*) FROM runs WHERE project=?) < 32')
   check(write.run(scope,key,created,fresh.plan.preset,data,scope).changes===1,'book full, forget an older entry')
   return {id:key,created,...fresh}
  }
  if(action==='forget'){
   const deleted=db.prepare('DELETE FROM runs WHERE project=? AND id=?').run(scope,id)
   return {forgotten:deleted.changes===1}
  }
  const row=db.prepare('SELECT data FROM runs WHERE project=? AND id=? AND length(CAST(data AS BLOB))<=163840').get(scope,id)
  check(row,'unknown analysis entry for project')
  saved=JSON.parse(row.data)
  if(action==='inspect')return {id,...saved}
 }finally{db.close()}
 const current=await measure(recipe(saved.plan.preset,saved.plan.metric),a,ctx)
 return {id,...compare(saved,current),current}
}


async function bounded(path,max){
 const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
 try{
  const before=await handle.stat()
  check(before.isFile()&&before.size>0&&before.size<=max,'invalid or oversized local evidence')
  const data=Buffer.allocUnsafe(before.size)
  let pos=0
  while(pos<data.length){
   const {bytesRead}=await handle.read(data,pos,data.length-pos,pos)
   check(bytesRead>0,'evidence file changed')
   pos+=bytesRead
  }
  const now=await handle.stat()
  check(before.size===now.size&&before.mtimeMs===now.mtimeMs,'evidence file changed')
  return data
 }finally{await handle.close()}
}
async function deliver(file,data,extension,ctx){
 ctx.signal?.throwIfAborted()
 const path=join(dirname(file),'dsh-audio-'+hex()+extension)
 const output=await open(path,'wx',0o600)
 try{
  try{await output.writeFile(data,{signal:ctx.signal});await output.sync()}
  finally{await output.close()}
  ctx.signal?.throwIfAborted()
 }catch(e){await unlink(path).catch(()=>{});throw e}
 return {path,bytes:data.length,sha256:sha(data)}
}
function milliseconds(value){
 const match=/^(?:(\d{1,2}):)?([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(value)
 if(!match)return null
 const ms=((Number(match[1]||0)*60+Number(match[2]))*60+Number(match[3]))*1000+Number(match[4])
 return ms<=86400000?ms:null
}
function stamp(ms){return ms===86400000?'24:00:00.000':new Date(ms).toISOString().slice(11,23)}
function cleanText(text){
 return text.replace(/<[^>\n]{1,180}>/gu,'').replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/gu,' ').trim()
  .replace(/https?:\/\/\S+|[^\s@]{1,96}@[^\s@]{1,160}\.[^\s@]{1,64}|\+?\b\d[\d -]{7,}\d\b/giu,'[已隐藏]')
  .replace(/(?:\b(?:password|token|authorization|api[_-]?key|bearer)\b|密码|验证码).*$/iu,'[已隐藏]')
}
async function notes(src,file,a,ctx){
 const offset=a.offsetMs??0
 const text=new TextDecoder('utf-8',{fatal:true}).decode(src).replace(/\r\n?/g,'\n').trim()
 const cues=[]
 let invalid=0,clipped=0,excluded=0
 const blocks=text.split(/\n[ \t]*\n+/)
 check(blocks.length<=5000,'too many subtitle blocks')
 for(const block of blocks){
  if(!block||/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(block))continue
  const lines=block.split('\n')
  const i=lines[0].includes('-->')?0:1
  const match=/^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/.exec(lines[i]?.trim()||'')
  const start=match&&milliseconds(match[1]),end=match&&milliseconds(match[2])
  const body=lines.slice(i+1).join(' ')
  if(start===null||end===null||end<=start||!body.trim()||body.includes('-->')||body.length>4096){invalid++;continue}
  const content=cleanText(body)
  if(!content){invalid++;continue}
  const startMs=Math.max(0,start+offset),endMs=Math.min(end+offset,a.durationMs??86400000)
  if(startMs>=endMs){excluded++;continue}
  if(startMs!==start+offset||endMs!==end+offset)clipped++
  cues.push({startMs,endMs,type:'cue',text:content})
 }
 check(cues.length||excluded,'no valid time-coded subtitles')
 cues.sort((a,b)=>a.startMs-b.startMs||a.endMs-b.endMs)
 let cursor=0,overlaps=0
 const all=[]
 function gap(endMs){
  if(endMs>cursor)all.push({startMs:cursor,endMs,type:'gap'})
 }
 for(const cue of cues){
  if(cue.startMs<cursor)overlaps++
  gap(cue.startMs)
  all.push(cue)
  cursor=Math.max(cursor,cue.endMs)
 }
 if(a.durationMs)gap(a.durationMs)
 const from=a.offset??0,limit=a.limit??24
 const items=all.slice(from,from+limit).map(({text,...times})=>text&&a.includeText?{...times,text:text.slice(0,512),truncated:text.length>512}:times)
 const report={sha256:sha(src),offsetMs:offset,cues:cues.length,gaps:all.length-cues.length,overlaps,invalid,excluded,clipped,
  offset:from,total:all.length,nextOffset:from+limit<all.length?from+limit:null,items,untrustedText:!!a.includeText,
  scope:'Gaps mean no supplied caption. Coverage does not establish silence, speech or transcription accuracy.'}
 if(a.action==='export'||a.save){
  const lines=['DSH 复现笔记','空白时段表示没有字幕。请在分享前检查敏感信息和转写内容。',
   '字幕 SHA-256  '+report.sha256,'时间偏移  '+offset+' ms    无效区段  '+invalid,'']
  for(const entry of all)lines.push(stamp(entry.startMs)+' – '+stamp(entry.endMs)+'  '+(entry.text??'[无字幕]'))
  report.exported=await deliver(file,Buffer.from(lines.join('\n')+'\n'),'.txt',ctx)
 }
 return report
}
let mediaBusy=false
async function audio(a,ctx){
 const shared=['path','action'],timing=['offsetMs','durationMs','includeText','limit','offset']
 const media=['extract','transcribe'].includes(a.action)
 if(!media)only(a,[...shared,...timing])
 else only(a,[...shared,'seconds',...(a.action==='transcribe'?[...timing,'save','modelPath']:[])])
 const source=await ctx.checkedPath(a.path)
 const ext=extname(source.path).toLowerCase()
 if(!media){
  check(['.srt','.vtt'].includes(ext),'expected local SRT or VTT')
  return notes(await bounded(source.path,512*1024),source.path,a,ctx)
 }
 const formats={'.mp4':'mov','.m4a':'mov','.wav':'wav','.mp3':'mp3'}
 check(formats[ext]&&source.size>0&&source.size<=256*MiB,'expected local MP4/M4A/MP3/WAV up to 256 MiB')
 let model
 if(a.action==='transcribe'){
  check(a.modelPath,'supply a local whisper.cpp .bin modelPath')
  model=await ctx.checkedPath(a.modelPath)
  check(extname(model.path).toLowerCase()==='.bin'&&model.size>0&&model.size<=512*MiB,'expected local .bin model up to 512 MiB')
 }
 check(!mediaBusy,'audio processing already active')
 mediaBusy=true
 let temp
 try{
  temp=await mkdtemp(join(await privateDir(),'media-'))
  const wav=join(temp,'excerpt.wav'),seconds=a.seconds??60
  await run(ctx,'ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-n','-threads','1','-filter_threads','1',
   '-protocol_whitelist','file','-f',formats[ext],'-i','file:'+resolve(source.path),'-t',String(seconds),
   '-map','0:a:0','-map_metadata','-1','-vn','-sn','-dn','-ac','1','-ar','16000','-c:a','pcm_s16le','-f','wav',wav],18000)
  const data=await bounded(wav,seconds*32000+65536)
  check(data.length>44&&data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WAVE','invalid audio conversion')
  if(!model)return {limitSeconds:seconds,sampleRate:16000,channels:1,exported:await deliver(source.path,data,'.wav',ctx)}
  const base=join(temp,'notes')
  await run(ctx,'whisper-cli',['-m',resolve(model.path),'-f',wav,'-l','auto','-t','2','-osrt','-of',base],35000)
  const result=await notes(await bounded(base+'.srt',512*1024),source.path,a,ctx)
  return {engine:'whisper-cli',limitSeconds:seconds,excerptSha256:sha(data),...result}
 }finally{
  try{if(temp)await rm(temp,{recursive:true,force:true})}
  finally{mediaBusy=false}
 }
}
export async function evidenceCall(name,args,ctx){
 validate(name,args)
 ctx.signal?.throwIfAborted()
 return name==='analysis_book'?book(args,ctx):audio(args,ctx)
}
