// Project review is opt-in. Never traverse an entire workspace, evaluate Gradle
// files or invoke an executable from a user-supplied tool definition.
import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { crc32 } from 'node:zlib'
import { privateDir, tool } from './dsh-lab-core.mjs'

const text={type:'string',minLength:1,maxLength:4096}
const group={...text,maxLength:64}
const digest={type:'string',pattern:'^[a-f0-9]{64}$'}
const fragment={...text,maxLength:16384}
const edit={type:'object',properties:{group,path:text,expectedSha256:digest,find:fragment,
 replace:{...fragment,minLength:0}},required:['group','path','expectedSha256','find','replace'],additionalProperties:false}
const action=(...options)=>({type:'string',enum:options})
export const reviewTools=[
 tool('code_review_map','Review selected project-relative files. Compare literal Android namespaces, AGP output-metadata.json variants and packaged resources with an optional local APK. Returns per-file SHA-256 for change_set.',{
  root:text,files:{type:'array',items:text,minItems:1,maxItems:32},apkPath:text,metadataPath:text},['root','files']),
 tool('change_set','Preview one exact text edit per project-relative file. Use returned planId with groups to apply, verify or roll back in this session (15 minutes). Both writes check source hashes and use workspace transactions.',{
  root:text,action:action('preview','apply','verify','rollback'),changes:{type:'array',items:edit,minItems:1,maxItems:24},
  planId:{type:'string',pattern:'^[a-f0-9]{32}$'},groups:{type:'array',items:group,minItems:1,maxItems:24}},['root','action']),
 tool('tool_author','Use example for a JSON template. Validate a project-relative manifestPath and its samples, publish with revision, then run by name and input. Only fixed data transformations. No system or network access by definitions.',{
  root:text,action:action('example','validate','publish','list','run','disable','enable'),
  manifestPath:text,name:{...group,pattern:'^local_[a-z][a-z0-9_]{0,47}$'},revision:digest,
  input:{type:'object',maxProperties:16}},['root','action'])
]

function check(condition,why){if(!condition)throw Error(why)}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const plain=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&
 (Object.getPrototypeOf(x)===Object.prototype||Object.getPrototypeOf(x)===null)
function keys(x,required,optional=[]){
 check(plain(x)&&required.every(k=>Object.hasOwn(x,k))&&
  Object.keys(x).every(k=>required.includes(k)||optional.includes(k)),'Expected fields: '+required.join(', '))
}
function str(s,max,empty=false){
 check(typeof s==='string'&&(empty||s.trim())&&s.length<=max&&!s.includes('\0')&&s.isWellFormed(),'Invalid text or path')
 return s
}
function list(a,max){
 check(Array.isArray(a)&&a.length>0&&a.length<=max,'Expected 1..'+max+' items')
 return a
}
function relativePath(name){
 const pieces=str(name,4096).split('/')
 check(pieces.every(p=>p&&!p.startsWith('.')&&!/[\\\p{Cc}]/u.test(p)),'Expected a project-relative path without hidden components')
 return name
}
async function projectFile(root,name,ctx){
 ctx.signal?.throwIfAborted()
 const file=join(root,relativePath(name))
 const checked=await ctx.checkedPath(file)
 check(checked.path===file&&await realpath(file)===file,'Symlinks are not supported')
 return file
}
const MiB=1024*1024
async function read(root,name,ctx,budget,max=MiB){
 const file=await projectFile(root,name,ctx)
 const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
 try{
  const stat=await fd.stat()
  check(stat.isFile()&&stat.size<=max&&(budget.bytes-=stat.size)>=0,'Expected a bounded regular project file')
  const data=Buffer.alloc(stat.size)
  for(let pos=0;pos<data.length;){
   ctx.signal?.throwIfAborted()
   const {bytesRead}=await fd.read(data,pos,data.length-pos,pos)
   check(bytesRead>0,'File changed during review')
   pos+=bytesRead
  }
  const end=await fd.stat()
  check(end.size===stat.size&&end.mtimeMs===stat.mtimeMs&&await realpath(file)===file,'File changed during review')
  return data
 }finally{await fd.close()}
}
function decode(data){
 const s=new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(data)
 check(!s.includes('\0'),'Expected UTF-8 text')
 return s
}
const json=data=>JSON.parse(decode(data).replace(/^\uFEFF/,''))

// AGP output metadata describes a variant, not the source revision. Matching
// a file name alone never links a build to a package or proves provenance.
function androidMetadata(data,apkName,manifest){
 const m=json(data)
 const id=str(m.applicationId,256),variant=str(m.variantName,256)
 const outputs=list(m.elements,128).map(e=>{
  const outputFile=str(e.outputFile,512)
  const code=Number.isSafeInteger(e.versionCode)?String(e.versionCode):null
  const version=typeof e.versionName==='string'?str(e.versionName,256,true):null
  const sameName=apkName?outputFile===apkName:null
  const sameCode=code!==null&&manifest?.versionCode!=null?code===String(manifest.versionCode):null
  const sameVersion=version!==null&&manifest?.versionName!=null?version===manifest.versionName:null
  return {outputFile,versionCode:code,versionName:version,sameName,sameCode,sameVersion,
   matches:!!(sameName&&sameCode&&sameVersion!==false&&manifest?.packageName===id)}
 })
 return {applicationId:id,variant,outputs,matched:outputs.some(o=>o.matches)}
}
async function review(root,a,ctx){
 keys(a,['root','files'],['apkPath','metadataPath'])
 const files=list(a.files,32).map(relativePath)
 check(new Set(files).size===files.length,'Duplicate project file')
 const budget={bytes:12*MiB}
 const apk=a.apkPath===undefined?null:await projectFile(root,a.apkPath,ctx)
 const original=apk?await lstat(apk,{bigint:true}):null
 const sample=apk?await ctx.call('apk_case',{path:apk,limit:1}):null
 const manifest=sample?.manifest
 const metadata=a.metadataPath===undefined?null:androidMetadata(
  await read(root,a.metadataPath,ctx,budget),apk&&basename(apk),manifest)
 const rows=[]
 for(const path of files){
  const data=await read(root,path,ctx,budget,4*MiB)
  const row={path,sha256:sha(data),bytes:data.length}
  const split=path.match(/(?:^|\/)src\/([^/]+)\/(.*)$/)
  if(split)row.sourceSet=split[1]
  if(/\.(?:java|kt|gradle|gradle\.kts)$/.test(path)){
   const source=decode(data)
   const names=[]
   const gradle=/\.gradle(?:\.kts)?$/.test(path)
   const lines=source.split('\n',30001)
   if(lines.length>30000)row.scanTruncated=true
   for(let i=0;i<Math.min(lines.length,30000)&&names.length<24;i++){
    if(lines[i].length>4096){row.scanTruncated=true;continue}
    const line=lines[i].split('//',1)[0].trim().replace(/;$/,'').trimEnd()
    const hit=gradle?line.match(/^(namespace|applicationId|applicationIdSuffix)\b\s*(?:[=(]\s*)?["']([\w.]{1,256})["'](?:\s*\))?$/):
     line.match(/^(package)\s+([\w.]{1,256})$/)
    if(hit)names.push({field:hit[1],value:hit[2],line:i+1,
     equalsApkId:manifest?.packageName&&hit[1]!=='applicationIdSuffix'?hit[2]===manifest.packageName:null})
   }
   if(names.length===24)row.scanTruncated=true
   row.literals=names
  }
  if(split&&/^(res|assets)\//.test(split[2])){
   const entry=split[2]
   row.entry=entry
   row.status='unmatched'
   if(!apk)row.status='no_apk'
   else if(entry.length>256)row.status='query_too_long'
   else {
    const page=await ctx.call('apk_resources',{path:apk,query:entry,limit:100})
    const hit=page.items.find(item=>item.name===entry)
    if(hit){
     row.packaged={size:hit.size,packed:hit.packed,crc32:hit.crc32}
     row.status=hit.size===data.length&&hit.crc32===crc32(data).toString(16).padStart(8,'0')?
      'same_size_and_crc':'different_bytes'
    }else if(page.nextOffset!=null)row.status='query_truncated'
   }
  }
  rows.push(row)
 }
 if(apk){
  const after=await lstat(apk,{bigint:true})
  check(['dev','ino','size','ctimeNs','mtimeNs'].every(k=>after[k]===original[k])&&await realpath(apk)===apk,
   'APK changed between metadata and resource checks')
 }
 return {apk:sample?{path:a.apkPath,sha256:sample.sha256,applicationId:manifest?.packageName??null,
   versionCode:manifest?.versionCode??null,versionName:manifest?.versionName??null}:null,
  metadata,files:rows,scope:'Literal hints only. Namespace may differ from application ID. Resource compilation, merging, shrinking and renaming can change paths or bytes. CRC and AGP matches do not prove provenance.'}
}

// Only remember the submitted replacement fragments and offsets, never entire
// source files. The workspace writer checks every SHA again after acquiring locks.
const plans=new Map(),ttlMs=15*60*1000
function expire(){
 for(const [id,p] of plans)if(!p.busy&&p.until<=Date.now())plans.delete(id)
}
async function preview(root,a,ctx){
 keys(a,['root','action','changes'])
 const budget={bytes:8*MiB},edits=[],files=[],seen=new Set()
 let chars=0
 for(const change of list(a.changes,24)){
  keys(change,edit.required)
  const {path,find,replace,group,expectedSha256}=change
  check(typeof expectedSha256==='string'&&/^[a-f0-9]{64}$/.test(expectedSha256),'Expected baseline SHA-256')
  str(group,64)
  check(str(find,16384)!==str(replace,16384,true),'Replacement is unchanged')
  check((chars+=find.length+replace.length)<=131072,'Combined fragments exceed 128 Ki characters')
  check(!seen.has(path),'Only one edit per file per preview')
  seen.add(path)
  const data=await read(root,path,ctx,budget)
  const text=decode(data),hash=sha(data),offset=text.indexOf(find)
  const file={path,group,beforeSha256:hash}
  files.push(file)
  if(expectedSha256!==hash)file.conflict='stale_source'
  else if(offset<0)file.conflict='missing_match'
  else if(text.indexOf(find,offset+1)!==-1)file.conflict='ambiguous_match'
  else {
   const next=text.slice(0,offset)+replace+text.slice(offset+find.length)
   check(Buffer.byteLength(next)<=MiB,'Edited file exceeds 1 MiB')
   file.afterSha256=sha(next)
   file.line=text.slice(0,offset).split('\n').length
   file.sizeDelta=Buffer.byteLength(next)-data.length
   edits.push({file,offset,find,replace,applied:false})
  }
 }
 const groups=[...new Set(files.map(x=>x.group))]
 const blocked=groups.filter(group=>files.some(f=>f.group===group&&f.conflict))
 const allowed=groups.filter(group=>!blocked.includes(group))
 const result={files,groups,blocked,allowed,preview:true}
 if(!allowed.length)return result
 expire()
 check(plans.size<32,'Too many active previews. Wait for an old preview to expire.')
 const planId=randomBytes(16).toString('hex'),until=Date.now()+ttlMs
 plans.set(planId,{root,until,edits:edits.filter(e=>allowed.includes(e.file.group)),allowed,blocked,busy:false})
 const timer=setTimeout(expire,ttlMs+100)
 timer.unref()
 return {...result,planId,expiresAtMs:until}
}
async function statuses(root,selected,ctx){
 const states=[]
 const budget={bytes:12*MiB}
 for(const e of selected){
  ctx.signal?.throwIfAborted()
  const {path,group,beforeSha256,afterSha256}=e.file
  const expected=e.applied?afterSha256:beforeSha256
  let hash=null
  try{hash=sha(await read(root,path,ctx,budget))}
  catch{ctx.signal?.throwIfAborted()}
  states.push({path,group,applied:e.applied,sha256:hash,verified:hash===expected})
 }
 return {verified:states.every(x=>x.verified),files:states}
}
async function changes(root,a,ctx){
 if(a.action==='preview')return preview(root,a,ctx)
 keys(a,['root','action','planId'],['groups'])
 expire()
 const p=plans.get(str(a.planId,32))
 check(p&&p.root===root,'No unexpired preview in this project and session')
 check(!p.busy,'Change set is busy')
 check(!p.blocked.length||a.groups!==undefined,'Resolve conflicts or explicitly select allowed groups')
 const groups=a.groups===undefined?p.allowed:list(a.groups,24)
 check(groups.every(g=>p.allowed.includes(g))&&new Set(groups).size===groups.length,'Unknown, blocked or duplicate group')
 const selected=p.edits.filter(e=>groups.includes(e.file.group))
 p.busy=true
 try{
  if(a.action==='verify')return await statuses(root,selected,ctx)
  const undo=a.action==='rollback'
  check(selected.every(e=>e.applied===undo),'Select only applied groups to roll back or unapplied groups to apply')
  const operations=[],budget={bytes:12*MiB}
  for(const {file,offset,find,replace} of selected){
   const data=await read(root,file.path,ctx,budget)
   const expectedSha256=undo?file.afterSha256:file.beforeSha256
   check(sha(data)===expectedSha256,'Source changed; preview again before writing '+file.path)
   const text=decode(data)
   const content=text.slice(0,offset)+(undo?find:replace)+text.slice(offset+(undo?replace:find).length)
   check(sha(content)===(undo?file.beforeSha256:file.afterSha256),'Cannot reproduce preview')
   operations.push({type:'replace',path:file.path,content,expectedSha256})
  }
  ctx.signal?.throwIfAborted()
  check(Date.now()<p.until,'Preview expired during verification')
  // Let the journal commit/roll back even if cancellation arrives mid-transaction.
  const result=await ctx.call('workspace_refactor',{root,operations,verify:false})
  if(!result.ok)return {ok:false,error:result.error,rollback:result.rollback,transactionId:result.transactionId}
  for(const e of selected)e.applied=!undo
  const state=await statuses(root,selected,{...ctx,signal:undefined})
  return {ok:state.verified,committed:true,transactionId:result.transactionId,action:a.action,groups,...state}
 }finally{p.busy=false}
}

// Project tools are typed compositions over primitive values. They cannot
// interpolate expressions, resolve object paths, dispatch commands or load code.
const ops=new Map([
 ['trim',['string','string',s=>s.trim()]],['lower',['string','string',s=>s.toLowerCase()]],
 ['upper',['string','string',s=>s.toUpperCase()]],['length',['string','number',s=>Array.from(s).length]],
 ['sha256',['string','string',sha]],['abs',['number','number',Math.abs]],['round',['number','number',Math.round]],
 ['not',['boolean','boolean',x=>!x]]
])
const example={name:'local_label',input:{title:'string'},output:{label:'string',length:'number'},
 bindings:[{from:'title',to:'label',ops:['trim','upper']},{from:'title',to:'length',ops:['trim','length']}],
 samples:[{input:{title:' Dsh '},expected:{label:'DSH',length:3}}]}
function schema(def){
 check(plain(def)&&Object.keys(def).length>0&&Object.keys(def).length<=16,'Expected 1..16 typed fields')
 for(const [name,type] of Object.entries(def)){
  check(/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(name)&&!(name in Object.prototype)&&name!=='prototype','Invalid field name')
  check(['string','boolean','number'].includes(type),'Only primitive types are supported')
 }
}
function typed(x,t){
 check(typeof x===t,'Expected a '+t+' value')
 if(t==='number')check(Number.isFinite(x),'Expected a finite number')
 if(t==='string')str(x,4096,true)
 return x
}
function validateDefinition(def,ctx){
 keys(def,['name','input','output','bindings'])
 check(/^local_[a-z][a-z0-9_]{0,47}$/.test(str(def.name,54)),'Use a local_ project name')
 check(![...(ctx.tools??[]),...(ctx.basicTools??[])].some(t=>t.name===def.name),'Name is reserved by a built-in tool')
 schema(def.input);schema(def.output)
 const seen=new Set()
 for(const binding of list(def.bindings,16)){
  keys(binding,['from','to','ops'])
  const {from,to}=binding
  check(typeof from==='string'&&typeof to==='string'&&Object.hasOwn(def.input,from)&&
   Object.hasOwn(def.output,to)&&!seen.has(to),'Invalid or duplicate binding')
  seen.add(to)
  let type=def.input[from]
  for(const op of list(binding.ops,8)){
   const row=ops.get(op)
   check(row&&row[0]===type,'Unknown or incompatible transform')
   type=row[1]
  }
  check(type===def.output[to],'Binding output type mismatch')
 }
 check(seen.size===Object.keys(def.output).length,'Missing output binding')
}
function evaluate(def,input){
 keys(input,Object.keys(def.input))
 for(const [name,type] of Object.entries(def.input))typed(input[name],type)
 const result={}
 for(const {from,to,ops:names} of def.bindings){
  let value=input[from]
  for(const name of names){
   const [,type,fn]=ops.get(name)
   value=typed(fn(value),type)
  }
  result[to]=value
 }
 return result
}
async function readManifest(root,a,ctx){
 const bytes=await read(root,a.manifestPath,ctx,{bytes:65536})
 const manifest=json(bytes)
 keys(manifest,['name','input','output','bindings','samples'])
 const {samples,...def}=manifest
 validateDefinition(def,ctx)
 for(const row of list(samples,16)){
  keys(row,['input','expected'])
  const actual=evaluate(def,row.input)
  keys(row.expected,Object.keys(def.output))
  check(Object.keys(actual).every(k=>actual[k]===row.expected[k]),'Fixed sample mismatch')
 }
 return {def,revision:sha(bytes),passed:samples.length}
}
async function author(root,a,ctx){
 if(a.action==='example'){
  keys(a,['action','root'])
  return {manifest:structuredClone(example),transforms:[...ops].map(([name,[input,output]])=>({name,input,output}))}
 }
 const publishing=a.action==='publish',validating=a.action==='validate',toggle=['enable','disable'].includes(a.action)
 let candidate
 if(publishing||validating){
  keys(a,publishing?['action','root','manifestPath','revision']:['action','root','manifestPath'])
  candidate=await readManifest(root,a,ctx)
  if(validating)return candidate
  check(a.revision===candidate.revision,'Manifest changed; validate it again')
 }else if(a.action==='list')keys(a,['action','root'])
 else{
  keys(a,['action','root','name',toggle?'revision':'input'])
  str(a.name,54)
  if(toggle)str(a.revision,64)
 }
 const project=sha(root)
 const {DatabaseSync}=await import('node:sqlite')
 const path=join(await privateDir(),'review-v1.sqlite')
 for(const suffix of ['','-journal','-shm','-wal']){
  const state=await lstat(path+suffix).catch(e=>{if(e.code!=='ENOENT')throw e})
  check(!state||(state.isFile()&&state.nlink===1),'Invalid project tool storage')
 }
 ctx.signal?.throwIfAborted()
 const db=new DatabaseSync(path,{allowExtension:false})
 try{
  db.exec('PRAGMA busy_timeout=1500; PRAGMA trusted_schema=OFF; CREATE TABLE IF NOT EXISTS tools(project TEXT, name TEXT, definition TEXT, revision TEXT, enabled INTEGER, PRIMARY KEY(project,name))')
  if(a.action==='list'){
   const items=db.prepare('SELECT name,revision,enabled FROM tools WHERE project=? ORDER BY name LIMIT 65').all(project)
   return {items:items.map(row=>({...row,enabled:!!row.enabled}))}
  }
  if(publishing){
   db.exec('BEGIN IMMEDIATE')
   const {def,revision,passed}=candidate
   check(db.prepare('SELECT COUNT(*) AS total FROM tools WHERE project=?').get(project).total<64,'Project tool limit reached')
   const result=db.prepare('INSERT OR IGNORE INTO tools VALUES(?,?,?,?,1)').run(project,def.name,JSON.stringify(def),revision)
   check(result.changes===1,'Project name already published; use a new versioned name')
   db.exec('COMMIT')
   return {name:def.name,revision,enabled:true,passed}
  }
  if(toggle){
   const enabled=a.action==='enable'
   const update=db.prepare('UPDATE tools SET enabled=? WHERE project=? AND name=? AND revision=?')
   check(update.run(+enabled,project,a.name,a.revision).changes===1,'Unknown project tool or stale revision')
   return {name:a.name,revision:a.revision,enabled}
  }
  const saved=db.prepare('SELECT definition, revision FROM tools WHERE project=? AND name=? AND enabled=1 AND length(definition)<=65536').get(project,a.name)
  check(saved,'Project tool missing or disabled')
  const def=JSON.parse(saved.definition)
  validateDefinition(def,ctx)
  check(def.name===a.name,'Project definition mismatch')
  return {name:def.name,revision:saved.revision,output:evaluate(def,a.input)}
 }finally{db.close()}
}

export async function reviewCall(name,a={},ctx){
 const spec=reviewTools.find(t=>t.name===name)?.inputSchema
 check(spec&&plain(a)&&Object.hasOwn(a,'root'),'Unknown review tool or missing project root')
 if(spec.properties.action)check(Object.hasOwn(a,'action')&&spec.properties.action.enum.includes(a.action),'Expected action')
 ctx.signal?.throwIfAborted()
 const root=await realpath(resolve(str(a.root,4096)))
 check(root!=='/'&&(await lstat(root)).isDirectory(),'Expected a project directory')
 if(name==='code_review_map')return review(root,a,ctx)
 if(name==='change_set')return changes(root,a,ctx)
 return author(root,a,ctx)
}
