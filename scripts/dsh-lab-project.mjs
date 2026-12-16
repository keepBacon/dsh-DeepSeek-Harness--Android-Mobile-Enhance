// Project-scoped notes, explicit context anchors, development and release evidence.
// All state is local. Never scan a project or start a remote job on model startup.
import { tool,privateDir } from './dsh-lab-core.mjs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { open } from 'node:fs/promises'
import { constants } from 'node:fs'

const project={type:'string',maxLength:96,minLength:1,description:'Explicit project key. Choose a distinct key for each workspace.'}
const key={type:'string',minLength:1,maxLength:96}
const path={type:'string',minLength:1,maxLength:4096}
const text={type:'string',maxLength:8192}
const vector={type:'array',items:{type:'number'},minItems:2,maxItems:2048,description:'Optional supplied embedding. No external service is called.'}
const embed={vector,model:key}
export const projectTools=[
 tool('memory_store','Save an explicit project note with source, replace by key or forget. Never writes chat history.',{project,key,text,source:{...text,maxLength:512},forget:{type:'boolean'},...embed},['project','key']),
 tool('memory_recall','Search one project by text and optional same-model vector. Reports the matching source and search mode.',{project,query:{...text,maxLength:512},limit:{type:'integer',minimum:1,maximum:25},...embed},['project']),
 tool('context_guard','Check which pinned project keys are missing from a proposed summary. Return a bounded recovery list with sources.',{project,summary:{...text,maxLength:32768},keys:{type:'array',items:key,maxItems:32,minItems:1}},['project','summary','keys']),
 tool('build_triage','Read a local Gradle or compiler log and group failed tasks, source positions and repeated diagnostics. No command execution.',{path},['path']),
 tool('regression_lab','Compare two test outcome reports (JSON array of name, status, optional durationMs), preserving repeat runs.',{path,otherPath:path},['path','otherPath']),
 tool('transfer_plan','Compare two relative file inventories (JSON arrays of path, sha256, bytes). Identify transfers, unchanged files and excluded paths without sending or deleting files.',{path,otherPath:path},['path','otherPath']),
 tool('release_stage','Check version manifest, build digest and size against a local candidate before distribution. No publishing.',{path,manifestPath:path},['path','manifestPath']),
]
function string(value,max,empty=false){
 if(typeof value!=='string'||value.length>max||(!empty&&!value.trim())||value.includes('\0'))throw Error('invalid or missing string')
 return value
}
function embedding(a){
 if(a.vector===undefined&&a.model===undefined)return null
 string(a.model,96)
 if(!Array.isArray(a.vector)||a.vector.length<2||a.vector.length>2048||!a.vector.every(Number.isFinite))throw Error('invalid vector')
 const len=Math.hypot(...a.vector)
 if(!Number.isFinite(len)||len===0)throw Error('invalid vector length')
 return a.vector.map(x=>x/len)
}
async function memory(name,a){
 const project=string(a.project,96)
 const v=embedding(a)
 const {DatabaseSync}=await import('node:sqlite')
 const db=new DatabaseSync(join(await privateDir(),'project-v1.sqlite'),{allowExtension:false})
 try{
  db.exec('PRAGMA busy_timeout=1500; PRAGMA trusted_schema=OFF; CREATE TABLE IF NOT EXISTS notes(project TEXT,key TEXT,note TEXT,source TEXT,updated INTEGER,model TEXT,vec TEXT,PRIMARY KEY(project,key))')
  let fts=true
  try{db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS lookup USING fts5(note,tokenize='trigram')")}catch{fts=false}
  const byKey=db.prepare('SELECT rowid,key,note,source,updated FROM notes WHERE project=? AND key=?')
  if(name==='memory_store'){
   const key=string(a.key,96)
   db.exec('BEGIN IMMEDIATE')
   const old=byKey.get(project,key)
   if(old&&fts)db.prepare('DELETE FROM lookup WHERE rowid=?').run(old.rowid)
   if(a.forget===true){
    db.prepare('DELETE FROM notes WHERE project=? AND key=?').run(project,key)
    db.exec('COMMIT')
    return {project,key,forgotten:!!old}
   }
   const note=string(a.text,8192),source=string(a.source,512)
   if(!old&&db.prepare('SELECT count(*) n FROM notes WHERE project=?').get(project).n>=500)throw Error('500 notes per project, remove old notes first')
   db.prepare('INSERT OR REPLACE INTO notes VALUES(?,?,?,?,?,?,?)').run(project,key,note,source,Date.now(),a.model??null,v?JSON.stringify(v):null)
   if(fts)db.prepare('INSERT INTO lookup(rowid,note) VALUES (?,?)').run(byKey.get(project,key).rowid,note)
   db.exec('COMMIT')
   return {project,key,saved:true,replaced:!!old,fts,dimensions:v?.length??0}
  }
  if(name==='context_guard'){
   const summary=string(a.summary,32768,true)
   if(!Array.isArray(a.keys)||!a.keys.length||a.keys.length>32)throw Error('expected 1–32 keys')
   const unknown=[],missing=[]
   for(const key of new Set(a.keys)){
    const row=byKey.get(project,string(key,96))
    if(!row)unknown.push(key)
    else if(!summary.includes(row.note))missing.push({key,text:row.note.slice(0,600),source:row.source,truncated:row.note.length>600})
   }
   return {project,unknown,missing,summaryBytes:Buffer.byteLength(summary),check:'exact text, not semantic equivalence'}
  }
  const query=string(a.query??'',512,true).trim().toLowerCase()
  const matched=new Set()
  if(fts&&query.length>=3){
   const quoted='"'+query.replaceAll('"','""')+'"'
   for(const row of db.prepare('SELECT rowid FROM lookup WHERE lookup MATCH ? AND rowid IN (SELECT rowid FROM notes WHERE project=?)').iterate(quoted,project))matched.add(row.rowid)
  }
  const hits=[]
  for(const row of db.prepare('SELECT rowid,* FROM notes WHERE project=?').iterate(project)){
   const lexical=query&&(matched.has(row.rowid)||(row.key+' '+row.note).toLowerCase().includes(query))?1:0
   const stored=v&&row.model===a.model&&row.vec?JSON.parse(row.vec):null
   const cosine=stored&&stored.length===v.length?v.reduce((s,x,i)=>s+x*stored[i],0):null
   if((query||v)&&!lexical&&cosine===null)continue
   hits.push({key:row.key,text:row.note,source:row.source,updated:row.updated,lexical,cosine,score:lexical+(cosine===null?0:0.5*cosine)})
  }
  hits.sort((x,y)=>y.score-x.score||y.updated-x.updated)
  return {project,fts,vectorModel:a.model??null,total:hits.length,results:hits.slice(0,Number.isInteger(a.limit)?Math.max(1,Math.min(a.limit,25)):6)}
 }finally{db.close()}
}
async function read(path,ctx,asJson=true){
 const file=await ctx.checkedPath(path)
 if(file.size>2*1024*1024)throw Error('input exceeds 2 MiB')
 const f=await open(file.path,constants.O_NOFOLLOW|constants.O_RDONLY)
 try{
  const data=Buffer.alloc(file.size)
  const {bytesRead}=await f.read(data,0,data.length,0)
  if(bytesRead!==file.size)throw Error('input changed')
  return asJson?JSON.parse(data.toString()):data.toString()
 }finally{await f.close()}
}
async function digest(path,ctx){
 const file=await ctx.checkedPath(path)
 const f=await open(file.path,constants.O_NOFOLLOW|constants.O_RDONLY)
 try{
  const hash=createHash('sha256')
  for await(const buf of f.createReadStream({autoClose:false,start:0,end:file.size}))hash.update(buf)
  const s=await f.stat()
  if(s.size!==file.size)throw Error('input changed')
  return {sha256:hash.digest('hex'),bytes:file.size}
 }finally{await f.close()}
}
function index(items,test){
 if(!Array.isArray(items)||items.length>10000)throw Error('expected at most 10000 entries')
 const rows=new Map()
 for(const item of items){
  if(test){
   const name=string(item.name,300),status=string(item.status,20)
   if(!['pass','fail','skip'].includes(status))throw Error('test status must be pass, fail or skip')
   if(!rows.has(name))rows.set(name,[])
   rows.get(name).push(status)
  }else{
   const key=string(item.path,512)
   if(rows.has(key)||!Number.isSafeInteger(item.bytes)||item.bytes<0||!/^[0-9a-f]{64}$/.test(item.sha256))throw Error('invalid or duplicate file entry')
   rows.set(key,{sha256:item.sha256,bytes:item.bytes})
  }
 }
 return rows
}
export async function projectCall(name,a,ctx){
 if(['memory_store','memory_recall','context_guard'].includes(name))return memory(name,a)
 if(name==='build_triage'){
  const lines=(await read(a.path,ctx,false)).split(/\r?\n/)
  const tasks=new Set(),issues=new Map()
  for(const [i,line] of lines.entries()){
   const task=line.match(/(?:Execution failed for task '(:[^']+)'|> Task (:\S+) FAILED)/)
   if(task)tasks.add((task[1]||task[2]).slice(0,240))
   const trimmed=line.trim().slice(0,400)
   if(!/^(?:e: |error: |Caused by: |.*\.(?:kt|java|cpp|ts|mjs):\d+[:(])/i.test(trimmed))continue
   const message=trimmed.replace(/(?:https?:\/\/\S+|(?:password|token|authorization|secret)\s*[=:].*)/gi,'[redacted]')
   if(!issues.has(message)&&issues.size<100)issues.set(message,{message,line:i+1,count:0})
   const item=issues.get(message)
   if(item)item.count++
  }
  return {lines:lines.length,failedTasks:[...tasks].slice(0,100),firstFailedTask:tasks.values().next().value??null,errors:[...issues.values()],limited:issues.size===100}
 }
 if(name==='release_stage'){
  const manifest=await read(a.manifestPath,ctx)
  const version=string(manifest.version,100),actual=await digest(a.path,ctx)
  return {version,...actual,match:manifest.sha256===actual.sha256&&manifest.bytes===actual.bytes,published:false}
 }
 if(!['regression_lab','transfer_plan'].includes(name))throw Error('unknown project operation')
 const test=name==='regression_lab'
 const first=index(await read(a.path,ctx),test),second=index(await read(a.otherPath,ctx),test)
 if(test){
  const results=[]
  for(const name of new Set([...first.keys(),...second.keys()])){
   const before=first.get(name)??[],after=second.get(name)??[]
   const flaky=after.includes('pass')&&after.includes('fail')
   const state=!after.length?'missing':flaky?'flaky':after.includes('fail')?(before.includes('fail')?'still failing':before.includes('pass')?'regression':'failed'):after.includes('pass')?(before.includes('fail')?'fixed':'pass'):'skipped'
   results.push({name,before,after,state})
  }
  return {count:results.length,results}
 }
 const send=[],excluded=[]
 let bytes=0,unchanged=0
 for(const [path,file] of first){
  if(/[\\:\x00-\x1f]/.test(path)||path.split('/').some(x=>!x||x.startsWith('.')||/^(?:id_rsa|id_ed25519|credentials|secrets?|node_modules|local\.properties)$|\.(?:jks|p12|keystore|key|pem)$/i.test(x))){excluded.push(path);continue}
  if(second.get(path)?.sha256===file.sha256){unchanged++;continue}
  send.push(path);bytes+=file.bytes
  if(!Number.isSafeInteger(bytes))throw Error('total size out of range')
 }
 return {preview:true,sent:0,send,bytes,excluded,unchanged}
}
