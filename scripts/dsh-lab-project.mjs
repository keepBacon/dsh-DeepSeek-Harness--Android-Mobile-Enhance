// Project-scoped notes, explicit context anchors, development and release evidence.
// All state is local. Never scan a project or start a remote job on model startup.
import { tool,privateDir } from './dsh-lab-core.mjs'
import { createHash,randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { open } from 'node:fs/promises'
import { constants } from 'node:fs'

const project={type:'string',maxLength:96,minLength:1,description:'Explicit project key. Choose a distinct key for each workspace.'}
const key={type:'string',minLength:1,maxLength:96}
const path={type:'string',minLength:1,maxLength:4096}
const text={type:'string',maxLength:8192}
const vector={type:'array',items:{type:'number'},minItems:2,maxItems:2048,description:'Optional supplied embedding. No external service is called.'}
const embed={vector,model:key}
const summary={...text,maxLength:32768}
const keys={type:'array',items:key,maxItems:32,minItems:1}
const aliases={type:'array',items:key,maxItems:8,description:'Alternate names, acronyms or translations for local text search.'}
const revision={type:'string',pattern:'^[a-f0-9]{64}$',description:'Current revision from memory_recall. Required to replace or forget a pinned note.'}
const checkpoint={project,action:{type:'string',enum:['save','list','preview','forget']},id:key,summary,keys,
 nextSteps:{type:'array',maxItems:12,items:{...text,maxLength:512,minLength:1}}}
export const projectTools=[
 tool('memory_store','Save text with source, aliases and optional pin in one project. Replacing or forgetting a pin requires its ifRevision. No automatic chat edits.',{project,key,text,source:{...text,maxLength:512},forget:{type:'boolean'},pinned:{type:'boolean'},aliases,ifRevision:revision,...embed},['project','key']),
 tool('memory_recall','Search local notes by exact key, aliases, Unicode n-gram similarity and optional same-model vector. Returns sources and revisions.',{project,key,pinnedOnly:{type:'boolean'},query:{...text,maxLength:512},limit:{type:'integer',minimum:1,maximum:25},...embed},['project']),
 tool('context_guard','Check every pinned fact and optional additional keys against the exact text of a proposed summary. Recover missing excerpts with sources.',{project,summary,keys},['project','summary']),
 tool('project_checkpoint','Save an explicit summary, optional nextSteps and note keys, list checkpoints, preview by id, or forget by id. Pins are included. Preview flags changes and never executes steps or restores files.',checkpoint,['project','action']),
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
// Hash local, Unicode-aware character n-grams into signed buckets. This is
// spelling similarity. It is independent of the optional supplied embedding.
const LOCAL_MODEL='char-ngram-v1'
const DIMENSIONS=1024
const normalize=s=>s.normalize('NFKC').toLowerCase().trim()
function localVector(parts){
 const out=new Float32Array(DIMENSIONS)
 for(const part of parts){
  for(const token of normalize(part).match(/[\p{L}\p{M}\p{N}]+/gu)??[]){
   const points=Array.from(token,c=>c.codePointAt(0))
   for(let i=0;i<points.length;i++){
    let h=0x811c9dc5
    for(let j=i;j<Math.min(i+3,points.length);j++){
     h=Math.imul(h^points[j],0x01000193)
     if(j===i&&points.length>1)continue
     const bin=(h^(h>>>16))&(DIMENSIONS-1)
     out[bin]+=h<0?-1:1
    }
   }
  }
 }
 const length=Math.hypot(...out)
 if(length)for(let i=0;i<out.length;i++)out[i]/=length
 return out
}
function similarity(a,b){
 let score=0
 for(let i=0;i<a.length;i++)score+=a[i]*b[i]
 return Math.min(1,Math.max(-1,score))
}
// Short ideographic tokens can carry meaning in just two characters.
// For longer alphabetic terms, demand a longer shared fragment.
function evidence(terms){
 const fragments=new Set()
 for(const term of terms){
  const chars=Array.from(term)
  const n=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(term)?2:
   chars.length>=6?4:chars.length>=4?3:2
  for(let i=0;i<=chars.length-n;i++)fragments.add(chars.slice(i,i+n).join(''))
 }
 return [...fragments]
}
function strings(items,maxItems,size){
 if(items===undefined)return []
 if(!Array.isArray(items)||items.length>maxItems)throw Error('invalid list or too many items')
 return items.map(item=>string(item,size))
}
function openSchema(db){
 // Keep the original notes schema intact. Legacy 0.2.2 clients insert seven
 // positional values. Notes without an index row are searchable immediately.
 db.exec('PRAGMA busy_timeout=1500; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON')
 db.exec('CREATE TABLE IF NOT EXISTS notes(project TEXT,key TEXT,note TEXT,source TEXT,updated INTEGER,model TEXT,vec TEXT,PRIMARY KEY(project,key))')
 db.exec('CREATE TABLE IF NOT EXISTS local_index(project TEXT,key TEXT,revision TEXT,pinned INTEGER,aliases TEXT,version TEXT,features BLOB,PRIMARY KEY(project,key),FOREIGN KEY(project,key) REFERENCES notes(project,key) ON DELETE CASCADE)')
 db.exec('CREATE TABLE IF NOT EXISTS checkpoints(project TEXT,id TEXT,created INTEGER,summary TEXT,steps TEXT,refs TEXT,PRIMARY KEY(project,id))')
 try{db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS lookup USING fts5(note,tokenize='trigram')");return true}
 catch{return false}
}
const notesQuery='SELECT n.rowid,n.key,n.note,n.source,n.updated,i.pinned,i.revision,i.aliases FROM notes n LEFT JOIN local_index i USING (project,key) WHERE n.project=?'
function version(project,row){
 return row.revision??createHash('sha256').update(JSON.stringify([project,row.key,row.note,row.source,row.updated])).digest('hex')
}
function citation(project,row){
 return {key:row.key,source:row.source,updated:row.updated,pinned:row.pinned===1,revision:version(project,row)}
}
function excerpt(project,row){
 const text=Array.from(row.note).slice(0,600).join('')
 return {...citation(project,row),text,truncated:text.length<row.note.length}
}
function saveNote(db,project,a,fts,byKey){
 const key=string(a.key,96),old=byKey.get(project,key)
 if(a.pinned!==undefined&&typeof a.pinned!=='boolean'||a.forget!==undefined&&typeof a.forget!=='boolean')throw Error('pinned and forget must be boolean')
 if(a.ifRevision!==undefined&&(!old||a.ifRevision!==version(project,old)))throw Error('revision mismatch, retrieve the current note first')
 if(old?.pinned&&a.ifRevision===undefined)throw Error('pinned note requires ifRevision')
 if(old&&fts)db.prepare('DELETE FROM lookup WHERE rowid=?').run(old.rowid)
 if(a.forget===true){
  db.prepare('DELETE FROM notes WHERE project=? AND key=?').run(project,key)
  return {project,key,forgotten:!!old}
 }
 const note=string(a.text,8192),source=string(a.source,512),v=embedding(a)
 const alt=[...new Set(strings(a.aliases,8,96))],pinned=a.pinned??(old?.pinned===1)
 if(!old&&db.prepare('SELECT count(*) n FROM notes WHERE project=?').get(project).n>=500)throw Error('500 notes per project, remove old notes first')
 if(!old?.pinned&&pinned&&db.prepare('SELECT count(*) n FROM local_index WHERE project=? AND pinned=1').get(project).n>=16)throw Error('16 pins per project, unpin an existing note first')
 const features=localVector([key,note,...alt])
 const updated=Math.max(Date.now(),(old?.updated??0)+1)
 const revision=createHash('sha256').update(JSON.stringify([project,key,note,source,updated,alt,pinned,a.model,v])).digest('hex')
 const changed=db.prepare('INSERT OR REPLACE INTO notes VALUES(?,?,?,?,?,?,?)').run(project,key,note,source,updated,a.model??null,v?JSON.stringify(v):null)
 db.prepare('INSERT OR REPLACE INTO local_index VALUES(?,?,?,?,?,?,?)').run(project,key,revision,Number(pinned),JSON.stringify(alt),LOCAL_MODEL,Buffer.from(features.buffer))
 if(fts)db.prepare('INSERT INTO lookup(rowid,note) VALUES (?,?)').run(changed.lastInsertRowid,note)
 return {project,key,saved:true,replaced:!!old,fts,dimensions:v?.length??0,localModel:LOCAL_MODEL,localDimensions:DIMENSIONS,pinned,revision}
}
function recall(db,project,a,fts){
 const v=embedding(a),query=normalize(string(a.query??'',512,true))
 const vector=query?localVector([query]):null
 const terms=[...new Set(query.match(/[\p{L}\p{M}\p{N}]+/gu)??[])]
 const fragments=evidence(terms)
 const matched=new Set()
 if(fts&&query.length>=3){
  const quoted='"'+query.replaceAll('"','""')+'"'
  for(const row of db.prepare('SELECT rowid FROM lookup WHERE lookup MATCH ? AND rowid IN (SELECT rowid FROM notes WHERE project=?)').iterate(quoted,project))matched.add(row.rowid)
 }
 if(a.key!==undefined)string(a.key,96)
 if(a.pinnedOnly!==undefined&&typeof a.pinnedOnly!=='boolean')throw Error('pinnedOnly must be boolean')
 const table=db.prepare('SELECT n.rowid,n.key,n.note,n.source,n.updated,i.pinned,i.revision,i.aliases,i.version,i.features,CASE WHEN n.model=? THEN n.vec END AS vec FROM notes n LEFT JOIN local_index i USING (project,key) WHERE n.project=?')
 const hits=[]
 for(const row of table.iterate(a.model??null,project)){
  if(a.key!==undefined&&row.key!==a.key||a.pinnedOnly&&!row.pinned)continue
  const aliases=row.aliases?JSON.parse(row.aliases):[]
  const stored=v&&row.vec?JSON.parse(row.vec):null
  const cosine=stored&&stored.length===v.length?similarity(v,stored):null
  let lexical=0,localCosine=null,coverage=0,alias=null
  if(query){
   const parts=[row.key,row.note,...aliases].map(normalize)
   alias=aliases.find(s=>normalize(s).includes(query))??null
   lexical=matched.has(row.rowid)||parts.some(t=>t.includes(query))?1:0
   if(terms.length)coverage=terms.filter(t=>parts.some(part=>part.includes(t))).length/terms.length
   const features=row.version===LOCAL_MODEL&&row.features?.length===DIMENSIONS*4
    ?new Float32Array(row.features.buffer,row.features.byteOffset,DIMENSIONS):localVector(parts)
   localCosine=similarity(vector,features)
   // Require textual evidence for approximate hits to avoid hash collisions.
   if(!lexical&&cosine===null&&coverage<0.5&&
      (localCosine<0.12||!fragments.some(t=>parts.some(part=>part.includes(t)))))continue
  }else if(v&&cosine===null)continue
  const score=lexical+coverage*0.4+Math.max(0,localCosine??0)*0.4+(cosine??0)*0.5
  hits.push({...citation(project,row),text:row.note,aliases,matchedAlias:alias,lexical,localCosine,cosine,score})
 }
 hits.sort((x,y)=>y.score-x.score||Number(y.pinned)-Number(x.pinned)||y.updated-x.updated||x.key.localeCompare(y.key))
 const limit=Number.isInteger(a.limit)?Math.max(1,Math.min(a.limit,25)):6
 return {project,fts,vectorModel:a.model??null,localModel:LOCAL_MODEL,localDimensions:DIMENSIONS,total:hits.length,results:hits.slice(0,limit)}
}
function currentPins(db,project){
 return db.prepare(notesQuery+' AND i.pinned=1 ORDER BY n.key').all(project)
}
function anchors(db,project,a){
 const selected=strings(a.keys,32,96)
 return new Set([...currentPins(db,project).map(row=>row.key),...selected])
}
function checkpoints(db,project,a,byKey){
 if(a.action==='list'){
  const rows=db.prepare('SELECT id,created,substr(summary,1,120) AS excerpt FROM checkpoints WHERE project=? ORDER BY created DESC,rowid DESC').all(project)
  return {project,checkpoints:rows}
 }
 if(a.action==='save'){
  const summary=string(a.summary,32768),steps=strings(a.nextSteps,12,512)
  if(db.prepare('SELECT count(*) n FROM checkpoints WHERE project=?').get(project).n>=16)throw Error('16 checkpoints per project, forget an old checkpoint first')
  const refs=[]
  for(const key of anchors(db,project,a)){
   const row=byKey.get(project,key)
   if(!row)throw Error('checkpoint contains an unknown note key')
   refs.push({key,revision:version(project,row)})
  }
  // Store only references, never copies of note contents. The caller-supplied
  // summary and next steps persist independently until explicitly forgotten.
  const id=randomUUID(),created=Date.now()
  db.prepare('INSERT INTO checkpoints VALUES(?,?,?,?,?,?)').run(project,id,created,summary,JSON.stringify(steps),JSON.stringify(refs))
  return {project,id,created,references:refs.length,saved:true}
 }
 const id=string(a.id,96)
 if(a.action==='forget')return {project,id,forgotten:db.prepare('DELETE FROM checkpoints WHERE project=? AND id=?').run(project,id).changes===1}
 if(a.action!=='preview')throw Error('unknown checkpoint action')
 const saved=db.prepare('SELECT * FROM checkpoints WHERE project=? AND id=?').get(project,id)
 if(!saved)throw Error('unknown checkpoint')
 const refs=new Map(JSON.parse(saved.refs).map(r=>[r.key,r.revision]))
 for(const pin of currentPins(db,project))if(!refs.has(pin.key))refs.set(pin.key,null)
 const references=[]
 for(const [key,revision] of refs){
  const current=byKey.get(project,key)
  if(!current){references.push({key,state:'missing'});continue}
  const state=!revision?'new_pin':version(project,current)===revision?'unchanged':'changed'
  references.push({...excerpt(project,current),state})
 }
 return {project,id,preview:true,created:saved.created,summary:saved.summary,nextSteps:JSON.parse(saved.steps),references,
  needsReview:references.some(r=>r.state!=='unchanged'||r.truncated)}
}
async function memory(name,a){
 const project=string(a.project,96)
 const {DatabaseSync}=await import('node:sqlite')
 const db=new DatabaseSync(join(await privateDir(),'project-v1.sqlite'),{allowExtension:false})
 try{
  const fts=openSchema(db)
  const write=name==='memory_store'||name==='project_checkpoint'&&['save','forget'].includes(a.action)
  db.exec(write?'BEGIN IMMEDIATE':'BEGIN')
  const byKey=db.prepare(notesQuery+' AND n.key=?')
  let result
  if(name==='memory_store')result=saveNote(db,project,a,fts,byKey)
  else if(name==='memory_recall')result=recall(db,project,a,fts)
  else if(name==='project_checkpoint')result=checkpoints(db,project,a,byKey)
  else{
   const summary=string(a.summary,32768,true),unknown=[],missing=[]
   for(const key of anchors(db,project,a)){
    const row=byKey.get(project,key)
    if(!row)unknown.push(key)
    else if(!summary.includes(row.note))missing.push(excerpt(project,row))
   }
   result={project,unknown,missing,summaryBytes:Buffer.byteLength(summary),check:'exact text, not semantic equivalence'}
  }
  db.exec('COMMIT')
  return result
 }catch(e){
  if(db.isTransaction)db.exec('ROLLBACK')
  throw e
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
 if(['memory_store','memory_recall','context_guard','project_checkpoint'].includes(name))return memory(name,a)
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
