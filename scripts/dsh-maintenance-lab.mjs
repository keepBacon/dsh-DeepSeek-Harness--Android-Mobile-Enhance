// Opt-in local diagnostics. Component slots hold data dictionaries only.
// They are never resolved as plugins, executables, user settings or code.
import {constants} from 'node:fs'
import {lstat,open,opendir,statfs} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {createHash,randomBytes} from 'node:crypto'
import {freemem,totalmem} from 'node:os'
import {labHome,privateDir,tool} from './dsh-lab-core.mjs'

const MiB=1024*1024, reserve=16*MiB
const path={type:'string',minLength:1,maxLength:4096}
const id={type:'string',pattern:'^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$'}
const hash={type:'string',pattern:'^[a-f0-9]{64}$'}
const guarded={id,ifRevision:hash,confirm:{type:'boolean'}}
const pluginName={type:'string',pattern:'^(?:@[a-zA-Z0-9._-]+/)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$',maxLength:160}
export const maintenanceTools=[
 tool('storage_guard','Check free bytes for Android lab storage, estimated ZIP/APK extraction space and expired analysis pages. Read-only, never deletes files.',{path,unpackedBytes:{type:'integer',minimum:0,maximum:2**44}}),
 tool('pack_manager','Offline JSON dictionary {id,version,arch:"any" or Node arch,entries:{key:string|number|boolean}}. Verify or stage by path and expected sha256. Activate or rollback with confirm=true and ifRevision from status. Lookup reads one active key. No executables.',{
  ...guarded,path,sha256:hash,key:{type:'string',minLength:1,maxLength:128},
  action:{type:'string',enum:['status','verify','stage','activate','rollback','lookup']}
 },['id','action']),
 tool('repair_plan','Preview damaged local data pack slots by id. Apply after approval to save a backup and remove corrupt slots, reusing a healthy previous version if possible. Undo restores the exact saved slots. Apply/undo require confirm=true and current ifRevision. No profile changes.',{
  ...guarded,action:{type:'string',enum:['preview','apply','undo']}
 },['id','action']),
 tool('extension_lab','Compare ordered JSON arrays of {name,version?,enabled?,builtIn?,provides?:string[],requires?:string[]} by path and otherPath. Simulate exclusions or built-ins only in memory. Omit path for installed package inventory only. Never executes plugins.',{
  path,otherPath:path,exclude:{type:'array',maxItems:64,items:pluginName},safeMode:{type:'boolean'}
 }),
]
const ensure=(ok,message)=>{if(!ok)throw Error(message)}
const object=o=>!!o&&typeof o==='object'&&!Array.isArray(o)
const matches=(v,s)=>typeof v==='string'&&v.length<=(s.maxLength||160)&&new RegExp(s.pattern).test(v)
const sha=b=>createHash('sha256').update(b).digest('hex')
function parse(data){
 try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data))}
 catch{throw Error('Expected valid UTF-8 JSON')}
}
async function readExact(f,size,pos){
 const data=Buffer.alloc(size)
 for(let n=0;n<size;){
  const {bytesRead}=await f.read(data,n,size-n,pos+n)
  ensure(bytesRead>0,'Input changed while reading')
  n+=bytesRead
 }
 return data
}
async function input(ctx,name,zip=false){
 ensure(typeof name==='string'&&name.length>0&&name.length<=4096,'Expected a file path')
 const file=await ctx.checkedPath(name)
 const f=await open(file.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
 try{
  const info=await f.stat()
  ensure(info.isFile()&&info.size>0&&info.size<=(zip?1024:1)*MiB,'Invalid or oversized input')
  const result=zip?await zipEstimate(f,info.size):await readExact(f,info.size,0)
  const after=await f.stat()
  ensure(info.size===after.size&&info.mtimeMs===after.mtimeMs,'Input changed while reading')
  ctx.signal?.throwIfAborted()
  return result
 }finally{await f.close()}
}

// Count declared sizes without inflating or following any member paths.
async function zipEstimate(f,size){
 const length=Math.min(size,65557),tail=await readExact(f,length,size-length)
 let end=length-22
 while(end>=0&&(tail.readUInt32LE(end)!==0x06054b50||end+22+tail.readUInt16LE(end+20)!==length))end--
 ensure(end>=0,'Missing ZIP directory')
 const count=tail.readUInt16LE(end+10),bytes=tail.readUInt32LE(end+12),offset=tail.readUInt32LE(end+16)
 ensure(tail.readUInt32LE(end+4)===0&&count===tail.readUInt16LE(end+8)&&count<65535&&
  bytes<=8*MiB&&offset+bytes===size-length+end,'Unsupported ZIP64, multi-volume or invalid ZIP')
 const list=await readExact(f,bytes,offset)
 let cursor=0,unpackedBytes=0
 for(let i=0;i<count;i++){
  ensure(cursor+46<=bytes&&list.readUInt32LE(cursor)===0x02014b50,'Invalid ZIP entry')
  const n=list.readUInt32LE(cursor+24)
  ensure(n!==0xffffffff&&list.readUInt32LE(cursor+20)!==0xffffffff,'ZIP64 unsupported')
  unpackedBytes+=n
  cursor+=46+list.readUInt16LE(cursor+28)+list.readUInt16LE(cursor+30)+list.readUInt16LE(cursor+32)
 }
 ensure(cursor===bytes,'Inconsistent ZIP central directory')
 return {entries:count,archiveBytes:size,unpackedBytes}
}
async function storageRoot(){
 const root=labHome()
 try{ensure((await lstat(root)).isDirectory(),'Invalid lab storage')}
 catch(e){if(e.code==='ENOENT')return dirname(root);throw e}
 return root
}
async function space(estimate,entries=0){
 const fs=await statfs(await storageRoot(),{bigint:true})
 const availableBytes=Number(fs.bavail*fs.bsize)
 const requiredBytes=estimate+entries*Number(fs.bsize)+reserve
 return {availableBytes,requiredBytes,reserveBytes:reserve,fits:availableBytes>=requiredBytes}
}
async function storage(a,ctx){
 ensure(a.path===undefined||a.unpackedBytes===undefined,'Use path or unpackedBytes')
 const estimate=a.path===undefined?{unpackedBytes:a.unpackedBytes??0}:await input(ctx,a.path,true)
 ensure(Number.isSafeInteger(estimate.unpackedBytes)&&estimate.unpackedBytes>=0&&estimate.unpackedBytes<=2**48,'Invalid byte estimate')
 const result=await space(estimate.unpackedBytes,estimate.entries)
 const pages={files:0,bytes:0,expired:0,reclaimableBytes:0,partial:false}
 const folder=join(labHome(),'pages')
 try{
  ensure((await lstat(folder)).isDirectory(),'Invalid page directory')
  let seen=0
  for await(const item of await opendir(folder)){
   ctx.signal?.throwIfAborted()
   if(++seen>1024){pages.partial=true;break}
   if(!/^[a-f0-9]{32}$/.test(item.name))continue
   const info=await lstat(join(folder,item.name)).catch(()=>null)
   if(!info||!info.isFile()||info.nlink!==1)continue
   pages.files++;pages.bytes+=info.size
   if(Date.now()-info.mtimeMs>3600000){pages.expired++;pages.reclaimableBytes+=info.size}
  }
 }catch(error){if(error.code!=='ENOENT')throw error}
 return {...estimate,...result,pages,arch:process.arch,osFreeMemoryBytes:freemem(),osTotalMemoryBytes:totalmem(),
  scope:'Lab volume. Declared bytes plus one block per ZIP entry and reserve. No extraction or deletion. OS memory is not the app heap limit.'}
}

const slots=['active','previous','staged']
function dictionary(raw,expectedId){
 ensure(raw.length>0&&raw.length<=MiB,'Dictionary exceeds 1 MiB')
 const pack=parse(raw)
 ensure(object(pack)&&Object.keys(pack).every(k=>['id','version','arch','entries'].includes(k))&&
  pack.id===expectedId&&matches(pack.version,id),'Invalid dictionary id, version or shape')
 ensure(pack.arch==='any'||pack.arch===process.arch,'Incompatible architecture')
 ensure(object(pack.entries),'Expected an entries object')
 const entries=Object.entries(pack.entries)
 ensure(entries.length>0&&entries.length<=4096,'Expected 1 to 4096 entries')
 for(const [key,value] of entries){
  ensure(key.length>0&&key.length<=128&&!/[\x00-\x1f]/.test(key)&&
   (typeof value==='boolean'||Number.isFinite(value)||typeof value==='string'&&value.length<=4096),'Invalid dictionary entry')
 }
 return {entries:pack.entries,meta:{id:pack.id,version:pack.version,arch:pack.arch,count:entries.length,bytes:raw.length,sha256:sha(raw)}}
}
function examine(row,id){
 try{
  const {meta}=dictionary(row.data,id)
  if(meta.sha256===row.digest)return {...meta,valid:true}
 }catch{}
 return {valid:false,bytes:row.data.length}
}
function state(db,id){
 const rows=db?db.prepare('SELECT slot,digest,data FROM slots WHERE id=? ORDER BY slot').all(id):[]
 const fingerprint=items=>sha(JSON.stringify(items.map(r=>[r.slot.replace(/^backup[.]/,''),r.digest,sha(r.data)])))
 const snapshot=fingerprint(rows.filter(r=>slots.includes(r.slot)))
 const backup=rows.filter(r=>r.slot.startsWith('backup.'))
 const generation=db?.prepare('SELECT generation FROM heads WHERE id=?').get(id)?.generation||''
 const revision=sha(JSON.stringify([id,generation,rows.map(r=>[r.slot,r.digest,sha(r.data)])]))
 const live=new Map(rows.filter(r=>slots.includes(r.slot)).map(r=>[r.slot,r]))
 const report=Object.fromEntries([...live].map(([key,r])=>[key,examine(r,id)]))
 const invalid=Object.keys(report).filter(k=>!report[k].valid)
 const backupHash=backup.length?fingerprint(backup):null
 const undoAvailable=!!backupHash&&backupHash===generation.split('.')[1]
 return {live,snapshot,backupHash,invalid,public:{id,revision,slots:report,undoAvailable,backupDamaged:!!backupHash&&!undoAvailable}}
}
function confirmed(a,current){
 ensure(a.confirm===true,'Explicit confirmation required')
 ensure(a.ifRevision===current.public.revision,'Revision changed. Review current status first.')
}
function transact(db,id,a,repair,stage,signal){
 const current=state(db,id),{invalid,live}=current
 const result=current.public
 const valid=k=>result.slots[k]?.valid===true
 if(a.action==='status')return result
 if(a.action==='preview'){
  return {...result,damaged:invalid,backupBytes:[...live.values()].reduce((n,r)=>n+r.data.length,0),
   replaceOldBackup:result.undoAvailable&&invalid.length>0,
   activeAfterRepair:valid('active')?'unchanged':valid('previous')?'previous':'none'}
 }
 if(a.action==='lookup'){
  ensure(valid('active'),'Missing or damaged active pack')
  ensure(typeof a.key==='string'&&a.key.length>0&&a.key.length<=128,'Invalid key')
  const {entries}=dictionary(live.get('active').data,id)
  const found=Object.hasOwn(entries,a.key)
  return {id,revision:result.revision,found,...(found?{value:entries[a.key]}:{})}
 }
 if(a.action!=='stage'||live.has('staged'))confirmed(a,current)
 if(a.ifRevision!==undefined)ensure(a.ifRevision===result.revision,'Revision changed')
 if(a.action==='undo'){
  ensure(result.undoAvailable,'No repair backup for this revision')
  db.prepare("DELETE FROM slots WHERE id=? AND slot NOT LIKE 'backup.%'").run(id)
  db.prepare("UPDATE slots SET slot=substr(slot,8) WHERE id=?").run(id)
 }else{
  if(a.action==='apply'){
   ensure(invalid.length>0,'No damaged slots to repair')
   for(const slot of invalid)live.delete(slot)
   if(!live.has('active')&&live.has('previous')){
    live.set('active',live.get('previous'))
    live.delete('previous')
   }
  }else{
   ensure(!invalid.length,'Repair damaged slots before switching versions')
   if(a.action==='stage'){
    ensure(!current.backupHash||a.ifRevision===result.revision&&a.confirm===true,'Confirm replacing the repair backup')
    ensure(db.prepare('SELECT count(*) AS n FROM heads').get().n<32||
     db.prepare('SELECT 1 FROM heads WHERE id=?').get(id),'Pack limit reached')
    live.set('staged',stage)
   }else{
    const key=a.action==='activate'?'staged':'previous'
    ensure(live.has(key),'No '+key+' version')
    const old=live.get('active')
    live.set('active',live.get(key))
    live.delete(key)
    if(old)live.set('previous',old)
   }
  }
  db.prepare("DELETE FROM slots WHERE id=? AND slot LIKE 'backup.%'").run(id)
  if(repair)db.prepare("UPDATE slots SET slot='backup.' || slot WHERE id=?").run(id)
  else db.prepare('DELETE FROM slots WHERE id=?').run(id)
  const insert=db.prepare('INSERT INTO slots(id,slot,digest,data) VALUES (?,?,?,?)')
  for(const [slot,r] of live)insert.run(id,slot,r.digest,r.data)
 }
 const generation=randomBytes(16).toString('hex')+(a.action==='apply'?'.'+current.snapshot:'')
 db.prepare('INSERT OR REPLACE INTO heads VALUES(?,?)').run(id,generation)
 const checked=state(db,id)
 if(a.action==='apply')ensure(checked.public.undoAvailable,'Backup verification failed')
 if(a.action==='undo')ensure(checked.snapshot===current.backupHash,'Restored data verification failed')
 else{
  ensure(!checked.invalid.length&&checked.live.size===live.size,'Repair verification failed')
  for(const [slot,r] of live)ensure(r.digest===checked.live.get(slot)?.digest,'Version verification failed')
 }
 signal?.throwIfAborted()
 return {...checked.public,action:a.action,damaged:checked.invalid}
}
async function manage(a,ctx,repair){
 ensure(matches(a.id,id),'Invalid dictionary id')
 let stage
 if(['verify','stage'].includes(a.action)){
  const data=await input(ctx,a.path)
  const {meta}=dictionary(data,a.id)
  const matchesDigest=meta.sha256===a.sha256
  const disk=await space(12*MiB)
  if(a.action==='verify')return {...meta,matchesDigest:a.sha256===undefined?null:matchesDigest,disk}
  ensure(matchesDigest,'Expected matching SHA-256 from a trusted source')
  stage={data,digest:meta.sha256}
 }
 const write=!['preview','status','lookup'].includes(a.action)
 if(write)ensure((await space(12*MiB)).fits,'Insufficient space for rollback journal and data')
 if(write)await privateDir()
 else await storageRoot()
 const file=join(labHome(),'maintenance-v1.sqlite')
 let exists=false
 for(const suffix of ['','-wal','-shm','-journal']){
  try{
   const info=await lstat(file+suffix)
   ensure(info.isFile()&&info.nlink===1,'Invalid component store')
   if(!suffix)exists=true
  }catch(e){if(e.code!=='ENOENT')throw e}
 }
 ctx.signal?.throwIfAborted()
 if(!exists&&!write)return transact(null,a.id,a,repair,null,ctx.signal)
 const {DatabaseSync}=await import('node:sqlite')
 const db=new DatabaseSync(file,{allowExtension:false,readOnly:!write})
 try{
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1200; PRAGMA synchronous=FULL')
  db.exec(write?'BEGIN IMMEDIATE':'BEGIN')
  if(write)db.exec('CREATE TABLE IF NOT EXISTS heads(id TEXT PRIMARY KEY,generation TEXT NOT NULL)')
  if(write)db.exec('CREATE TABLE IF NOT EXISTS slots(id TEXT,slot TEXT,digest TEXT NOT NULL,data BLOB NOT NULL CHECK(length(data)<=1048576),PRIMARY KEY(id,slot))')
  const initialized=write||db.prepare("SELECT 1 FROM sqlite_schema WHERE name='heads'").get()
  const out=transact(initialized?db:null,a.id,a,repair,stage,ctx.signal)
  db.exec('COMMIT')
  return out
 }catch(e){
  if(db.isTransaction)db.exec('ROLLBACK')
  throw e
 }finally{db.close()}
}

function declarations(value){
 ensure(Array.isArray(value)&&value.length<=512,'Expected an ordered array of up to 512 plugin records')
 return value.map((row,index)=>{
  ensure(object(row)&&matches(row.name,pluginName),'Invalid plugin name')
  ensure(['builtIn','enabled'].every(k=>row[k]===undefined||typeof row[k]==='boolean'),'Invalid plugin flag')
  const names=key=>{
   const list=row[key]===undefined?[]:row[key]
   ensure(Array.isArray(list)&&list.length<=64&&list.every(v=>typeof v==='string'&&/^[A-Za-z0-9_@.:/-]{1,128}$/.test(v)),'Invalid declared capability names')
   return list
  }
  return {index,name:row.name,version:matches(row.version,id)?row.version:null,
   enabled:row.enabled!==false,builtIn:row.builtIn===true,provides:names('provides'),requires:names('requires')}
 })
}
function trial(rows,excluded,safe){
 const active=rows.filter(row=>row.enabled&&!excluded.has(row.name)&&(!safe||row.builtIn))
 const declared=new Set(active.flatMap(r=>r.provides))
 const owners=new Map(),conflicts=[],dependencies=[]
 let collisions=0,missing=0
 for(const row of active){
  for(const key of row.requires){
   if(owners.has('provide:'+key))continue
   missing++
   if(dependencies.length<64)dependencies.push({index:row.index,name:row.name,key,issue:declared.has(key)?'not_loaded_yet':'missing'})
  }
  for(const key of ['plugin:'+row.name,...row.provides.map(k=>'provide:'+k)]){
   const first=owners.get(key)
   if(!first){owners.set(key,row);continue}
   collisions++
   if(conflicts.length<64)conflicts.push({key,indices:[first.index,row.index],names:[first.name,row.name]})
  }
 }
 return {enabledCount:active.length,collisions,conflicts,missingOrLate:missing,dependencies,
  truncated:collisions>conflicts.length||missing>dependencies.length}
}
async function extensions(a,ctx){
 const exclude=a.exclude===undefined?[]:a.exclude
 ensure(Array.isArray(exclude)&&exclude.length<=64&&exclude.every(s=>matches(s,pluginName)),'Invalid exclusion list')
 ensure(a.safeMode===undefined||typeof a.safeMode==='boolean','Invalid safeMode')
 if(a.path===undefined){
  ensure(a.otherPath===undefined&&!exclude.length&&a.safeMode!==true,'An ordered input is required to simulate plugin activation')
  const {packages}=await ctx.call('plugin_list',{})
  const list=packages.filter(p=>matches(p.name,pluginName))
  const entries=list.slice(0,512).map(({name,version})=>({name,version:matches(version,id)?version:null}))
  return {scope:'Installed Web-profile packages only. Load order and enabled state unknown.',entries,partial:entries.length!==packages.length}
 }
 const before=declarations(parse(await input(ctx,a.path)))
 const after=a.otherPath!==undefined?declarations(parse(await input(ctx,a.otherPath))):before
 const order=list=>new Map(list.map((r,i)=>[r.name,{...r,i}]))
 const prev=order(before),next=order(after)
 const ambiguous=prev.size!==before.length||next.size!==after.length
 const changed=[]
 if(!ambiguous){
  for(const name of new Set([...prev.keys(),...next.keys()])){
   const a=prev.get(name),b=next.get(name)
   const summary=row=>row?{position:row.i,version:row.version,enabled:row.enabled}:null
   const left=summary(a),right=summary(b)
   if(JSON.stringify(left)!==JSON.stringify(right))changed.push({name,before:left,after:right})
  }
 }
 return {scope:'Isolated declaration simulation. Zero-based file order. Conflict pairs are candidates, no plugins executed or disabled.',
  baseline:trial(before,new Set(),false),...(a.otherPath===undefined?{}:{candidate:trial(after,new Set(),false),ambiguous,
   ...(!ambiguous?{changes:changed.slice(0,100),totalChanges:changed.length}:{})}),
  simulation:trial(after,new Set(exclude),a.safeMode===true),unknownExclusions:exclude.filter(s=>!next.has(s))}
}
export async function maintenanceCall(name,a={},ctx={}){
 const schema=maintenanceTools.find(t=>t.name===name)?.inputSchema
 ensure(schema&&object(a)&&Object.keys(a).every(k=>Object.hasOwn(schema.properties,k)),'Unknown maintenance tool or argument')
 ctx.signal?.throwIfAborted()
 if(name==='storage_guard')return storage(a,ctx)
 if(name==='extension_lab')return extensions(a,ctx)
 ensure(schema.properties.action.enum.includes(a.action),'Invalid maintenance action')
 return manage(a,ctx,name==='repair_plan')
}
