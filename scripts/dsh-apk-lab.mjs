// Read-only APK laboratory. No entry names are used as output paths. Large
// packages are hashed incrementally. Only selected members are decompressed.
import {createHash} from 'node:crypto'
import {open, mkdtemp, lstat, rm, stat, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {promisify} from 'node:util'
import * as zlib from 'node:zlib'

const MiB=1024*1024, inflate=promisify(zlib.inflateRaw)
const path={type:'string',minLength:1,maxLength:4096}
const splits={type:'array',maxItems:24,items:path}
const page={offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:100}}
const search={...page,query:{type:'string',maxLength:256}}
const tool=(name,description,more={},required=[])=>({name,description,inputSchema:{
 type:'object',properties:{path,...more},required:['path',...required],additionalProperties:false}})
export const apkLabTools=[
 tool('apk_case','Fingerprint a local APK and optional split APKs. Return manifest, split consistency, DEX header counts, ABI and paged file metadata. Signature verification is separate.',{splits,...search}),
 tool('apk_delta','Compare two APKs by manifest, DEX class definitions and method IDs, ABI and resource kind. Reports compressed and original sizes.',{otherPath:path,...page},['otherPath']),
 tool('apk_signing','Verify APK certificates and compare SHA-256 signer sets for versions or splits using apksigner.',{splits,otherPath:path}),
 tool('apk_resources','Search packaged resources and possible duplicates. Pass layout for an XML tree, or table for aapt2 resource IDs.',{...search,layout:path,table:{type:'boolean'}}),
 tool('dex_index','Search defined classes or method references in DEX files. Narrow with dex, e.g. classes2.dex.',{...search,dex:path,view:{type:'string',enum:['classes','methods']}}),
 tool('apk_source_view','View one class of your own build using JADX or inspect DEX code units. Optional ProGuard class mapping. Offset and limit are lines or code units.',{
  ...page,className:{type:'string',maxLength:512},mappingPath:path,dex:path,view:{type:'string',enum:['java','bytecode']},methodIndex:{type:'integer',minimum:0}},['className']),
 tool('apk_native_map','Compare APK native libraries by ABI, size, ELF machine, build ID and dependencies.',{...search,otherPath:path}),
 tool('apk_provenance','Read embedded Maven and AndroidX dependency evidence. Optionally compare with a build dependency text report.',{...search,dependenciesPath:path}),
]
function ensure(ok,message){if(!ok)throw Error(message)}
function argsFor(name,a) {
 const spec=apkLabTools.find(t=>t.name===name)?.inputSchema
 ensure(spec,'Unknown APK tool')
 function check(k,v,s) {
  if(s.type==='array') {
   ensure(Array.isArray(v)&&v.length<=s.maxItems,'Invalid '+k)
   for(const part of v)check(k,part,s.items)
  } else if(s.type==='integer')ensure(Number.isSafeInteger(v)&&v>=s.minimum&&v<=(s.maximum??Number.MAX_SAFE_INTEGER),'Invalid '+k)
  else if(s.type==='string')ensure(typeof v==='string'&&v.length>=(s.minLength||0)&&v.length<=(s.maxLength||4096)&&!v.includes('\0')&&(!s.enum||s.enum.includes(v)),'Invalid '+k)
  else ensure(typeof v===s.type,'Invalid '+k)
 }
 for(const key of spec.required)ensure(Object.hasOwn(a,key),'Missing '+key)
 for(const [key,value] of Object.entries(a)) {
  ensure(Object.hasOwn(spec.properties,key),'Unexpected APK argument')
  check(key,value,spec.properties[key])
 }
 return {offset:0,limit:40,query:'',...a}
}
function paged(all,{offset,limit}){
 return {total:all.length,offset,nextOffset:offset+limit<all.length?offset+limit:null,items:all.slice(offset,offset+limit)}
}
const match=(s,q)=>!q||s.toLowerCase().includes(q.toLowerCase())
const u32=(b,i)=>b.readUInt32LE(i)
const u16=(b,i)=>b.readUInt16LE(i)
async function bytes(fd,pos,len) {
 const buf=Buffer.allocUnsafe(len)
 for(let n=0;n<len;) {
  const {bytesRead}=await fd.read(buf,n,len-n,pos+n)
  ensure(bytesRead,'Unexpected end of file')
  n+=bytesRead
 }
 return buf
}
async function digest(fd,size,signal) {
 const hash=createHash('sha256'),buf=Buffer.allocUnsafe(MiB)
 for(let pos=0;pos<size;) {
  signal?.throwIfAborted()
  const {bytesRead}=await fd.read(buf,0,Math.min(size-pos,MiB),pos)
  ensure(bytesRead,'APK changed while hashing')
  hash.update(buf.subarray(0,bytesRead))
  pos+=bytesRead
 }
 return hash.digest('hex')
}
// A normal APK uses a single, non-ZIP64 central directory. Locate EOCD
// backwards and validate all offsets before allocating any entry data.
async function directory(fd,size) {
 const len=Math.min(size,65535+22),tail=await bytes(fd,size-len,len)
 let end=len-22
 while(end>=0&&(u32(tail,end)!==0x06054b50||end+22+u16(tail,end+20)!==len))end--
 ensure(end>=0,'Missing APK ZIP directory')
 const count=u16(tail,end+10),length=u32(tail,end+12),at=u32(tail,end+16)
 ensure(u32(tail,end+4)===0&&u16(tail,end+8)===count&&count<65535&&length<=16*MiB&&at+length===size-len+end,'Unsupported APK ZIP directory or ZIP64')
 const list=await bytes(fd,at,length),entries=new Map()
 let i=0
 for(let n=0;n<count;n++) {
  ensure(i+46<=length&&u32(list,i)===0x02014b50,'Invalid APK ZIP entry')
  const size=u32(list,i+24),packed=u32(list,i+20),offset=u32(list,i+42)
  const nameLen=u16(list,i+28),next=i+46+nameLen+u16(list,i+30)+u16(list,i+32)
  ensure(next<=length&&nameLen>0&&nameLen<=1024&&offset+30+packed<=at&&size<0xffffffff,'Invalid ZIP member bounds')
  const name=list.toString('utf8',i+46,i+46+nameLen)
  ensure(!entries.has(name)&&!/[\x00-\x1f\\\ufffd]/.test(name)&&!name.startsWith('/')&&!name.split('/').includes('..'),'Unsafe or duplicate ZIP name')
  ensure(!(u16(list,i+8)&1),'Encrypted APK member')
  entries.set(name,{name,size,packed,crc:u32(list,i+16),method:u16(list,i+10),offset})
  i=next
 }
 ensure(i===length&&entries.has('AndroidManifest.xml'),'Missing AndroidManifest.xml or invalid APK directory length')
 return {entries,at}
}
async function memberStart(apk,e) {
 apk.signal?.throwIfAborted()
 const h=await bytes(apk.fd,e.offset,30),n=u16(h,26)
 ensure(u32(h,0)===0x04034b50&&u16(h,8)===e.method&&n<=1024&&!(u16(h,6)&1),'Invalid APK member header')
 const start=e.offset+30+n+u16(h,28)
 ensure(start+e.packed<=apk.at&&(await bytes(apk.fd,e.offset+30,n)).toString()===e.name,'APK member mismatch')
 ensure(e.method===0||e.method===8,'Unsupported APK compression')
 ensure(e.method!==0||e.packed===e.size,'Stored ZIP member size mismatch')
 return start
}
async function member(apk,e,cap) {
 ensure(e&&e.size<=cap&&e.packed<=cap+MiB,'APK member exceeds read limit')
 const start=await memberStart(apk,e)
 const raw=await bytes(apk.fd,start,e.packed)
 const data=e.method===8?await inflate(raw,{maxOutputLength:Math.max(e.size,1)}):raw
 ensure(data.length===e.size&&(!zlib.crc32||zlib.crc32(data)===e.crc),'APK member size or CRC mismatch')
 return data
}
async function withApk(ctx,input,fn) {
 ctx.signal?.throwIfAborted()
 const f=await ctx.checkedPath(input),fd=await open(f.path,'r')
 try {
  const from=await fd.stat()
  ensure(from.isFile()&&from.size===f.size&&from.size<=1024*MiB,'APK changed or too large')
  const data=await fn({...f,fd,signal:ctx.signal,...await directory(fd,f.size)})
  ctx.signal?.throwIfAborted()
  const to=await stat(f.path)
  ensure(from.ino===to.ino&&from.dev===to.dev&&from.size===to.size&&from.mtimeMs===to.mtimeMs,'APK changed during analysis')
  return data
 } finally {await fd.close()}
}
const dexFile=name=>/^classes(?:[2-9]|[1-9]\d+)?\.dex$/.test(name)
const nativeFile=name=>/^lib\/[^/]+\/[^/]+\.so$/.test(name)
const fields=['packageName','versionName','versionCode','versionCodeMajor','split','configForSplit','minSdk','targetSdk','applicationLabel','launchableActivity']
// Android binary XML stores indices in a single UTF-8 or UTF-16 string
// pool. Resolve literal attributes only. Resource references stay as IDs.
function stringPool(b) {
 const header=u16(b,2),count=u32(b,8),base=u32(b,20),utf8=u32(b,16)&0x100
 ensure(header>=28&&header+4*count<=base&&base<=b.length,'Invalid manifest string pool')
 return id=>{
  ensure(id<count,'Invalid manifest string reference')
  let pos=base+u32(b,header+4*id)
  function length8(){
   const n=b.readUInt8(pos++)
   return n&128?(n&127)*256+b.readUInt8(pos++):n
  }
  let len
  if(utf8) {
   length8()
   len=length8()
  } else {
   let n=u16(b,pos);pos+=2
   if(n&0x8000){n=(n&0x7fff)*65536+u16(b,pos);pos+=2}
   len=2*n
  }
  ensure(len<=4096&&pos+len<=b.length,'Oversized or invalid Android string')
  return b.toString(utf8?'utf8':'utf16le',pos,pos+len)
 }
}
function binaryManifest(b) {
 ensure(u16(b,0)===3&&u16(b,2)===8&&u32(b,4)===b.length,'Expected binary XML')
 const out={...Object.fromEntries(fields.map(k=>[k,null])),source:'binary-xml',permissions:[],components:[],partial:false}
 let string,activity,filter,rootSeen=false,nodes=0,attributes=0
 const stack=[]
 out.usesSplits=[]
 function collect(list,item) {
  if(list.length<256&&item.length<=256)list.push(item)
  else out.partial=true
 }
 for(let pos=8;pos<b.length;) {
  ensure(++nodes<=65536,'Manifest chunk budget exceeded')
  const type=u16(b,pos),header=u16(b,pos+2),size=u32(b,pos+4)
  ensure(header>=8&&size>=header&&pos+size<=b.length,'Invalid manifest chunk')
  if(type===1) {
   ensure(!string,'Unexpected manifest string pool')
   string=stringPool(b.subarray(pos,pos+size))
  }
  if(type===0x102||type===0x103) {
   const ext=pos+header
   ensure(string&&header>=16&&size>=header+8,'Invalid manifest node')
   const tag=string(u32(b,ext+4))
   if(type===0x102) {
    ensure(stack.length<256&&size>=header+20,'Invalid manifest start')
    if(!stack.length) {
     ensure(!rootSeen&&tag==='manifest','Expected a single manifest root')
     rootSeen=true
    }
    stack.push(tag)
    const start=ext+u16(b,ext+8),stride=u16(b,ext+10),count=u16(b,ext+12)
    ensure(start>=ext+20&&stride>=20&&start+stride*count<=pos+size,'Invalid manifest attributes')
    attributes+=count
    ensure(attributes<=65536&&count<=1024,'Manifest attribute budget exceeded')
    const attrs=Object.create(null)
    for(let i=0;i<count;i++) {
     const p=start+i*stride,key=string(u32(b,p+4))
     if(!['package','versionName','versionCode','versionCodeMajor','minSdkVersion','targetSdkVersion','label','name','split','configForSplit'].includes(key))continue
     const ns=u32(b,p)
     if(ns!==0xffffffff&&string(ns)!=='http://schemas.android.com/apk/res/android')continue
     ensure(!Object.hasOwn(attrs,key)&&u16(b,p+12)===8,'Invalid or duplicate manifest attribute')
     const raw=u32(b,p+8),kind=b[p+15],data=u32(b,p+16)
     const value=raw!==0xffffffff?string(raw):kind===3?string(data):kind===1?'@0x'+data.toString(16):String(data)
     attrs[key]=value.slice(0,512)
     if(value.length>512)out.partial=true
    }
    if(tag==='manifest'&&stack.length===1) {
     out.packageName=attrs.package??null
     out.versionName=attrs.versionName??null
     out.versionCode=attrs.versionCode??null
     out.versionCodeMajor=attrs.versionCodeMajor??null
     out.split=attrs.split||null
     out.configForSplit=attrs.configForSplit||null
    }
    if(stack.length===2&&tag==='uses-split'&&attrs.name)collect(out.usesSplits,attrs.name)
    if(stack.length===2&&tag==='uses-sdk'){out.minSdk=attrs.minSdkVersion??null;out.targetSdk=attrs.targetSdkVersion??null}
    if(stack.length===2&&tag==='application')out.applicationLabel=attrs.label??null
    if(stack.length===2&&/^uses-permission(?:-sdk-?\d+)?$/.test(tag)&&attrs.name)collect(out.permissions,attrs.name)
    if(stack.length===3&&stack[1]==='application'&&['activity','activity-alias','provider','receiver','service'].includes(tag)&&attrs.name) {
     collect(out.components,tag+' '+attrs.name)
     if(tag.startsWith('activity'))activity=attrs.name
    }
    if(activity&&tag==='intent-filter')filter={}
    if(filter&&tag==='action'&&attrs.name==='android.intent.action.MAIN')filter.main=true
    if(filter&&tag==='category'&&attrs.name==='android.intent.category.LAUNCHER')filter.launcher=true
   } else {
    ensure(stack.pop()===tag,'Mismatched manifest end')
    if(tag==='intent-filter') {
     if(filter?.launcher&&filter.main)out.launchableActivity??=activity
     filter=null
    }
    if(tag==='activity'||tag==='activity-alias')activity=null
   }
  }
  pos+=size
 }
 ensure(!stack.length&&out.packageName,'Incomplete binary manifest')
 return out
}
// APK overview and version comparison need only the 112-byte standalone
// header, never the whole DEX pool. This is deliberately not a CRC test.
// Full class and method views still use member() and verify the whole blob.
async function dexOverview(apk,entries) {
 const summary={scope:'standalone headers only',files:entries.length,read:0,size:0,packed:0,
  classes:0,methodReferences:0,partial:false}
 const dex=[]
 for(const e of entries) {
  apk.signal?.throwIfAborted()
  summary.packed+=e.packed
  summary.size+=e.size
  if(dex.length>=256){summary.partial=true;continue}
  const row=fileInfo(e)
  dex.push(row)
  if(dex.length>64){summary.partial=true;continue}
  try {
   const start=await memberStart(apk,e)
   ensure(e.size>=112,'Incomplete DEX header')
   let data
   if(e.method===0)data=await bytes(apk.fd,start,112)
   else for(const n of [512,4096]) {
    const prefix=await bytes(apk.fd,start,Math.min(e.packed,n))
    data=await inflate(prefix,{finishFlush:zlib.constants.Z_SYNC_FLUSH,maxOutputLength:Math.min(e.size,5*MiB)})
    if(data.length>=112||n>=e.packed)break
   }
   const header=dexHeader(data,e.size)
   row.version=header.version
   row.classes=header.classes.count
   row.methodReferences=header.methods.count
   summary.classes+=row.classes
   summary.methodReferences+=row.methodReferences
   summary.read++
  } catch(e) {
   row.error=String(e.message).slice(0,160)
   summary.partial=true
  }
 }
 if(summary.partial) {
  summary.classes=null
  summary.methodReferences=null
  summary.omitted=Math.max(0,entries.length-64)
 }
 return {dex,dexSummary:summary}
}
function compareDex(x,y) {
 const partial=x.partial||y.partial
 return {files:y.files-x.files,sizeDelta:y.size-x.size,packedDelta:y.packed-x.packed,partial,
  classes:partial?null:y.classes-x.classes,methodReferences:partial?null:y.methodReferences-x.methodReferences}
}
async function inspect(ctx,apk,includeDex=true) {
 const sha256=await digest(apk.fd,apk.size,ctx.signal)
 ctx.signal?.throwIfAborted()
 let manifest=null,manifestError,binaryManifestError
 try {
  const data=await member(apk,apk.entries.get('AndroidManifest.xml'),8*MiB)
  try {manifest=binaryManifest(data)}
  catch(e) {
   binaryManifestError=String(e.message).slice(0,160)
   manifest=await inspectWithAapt(ctx,apk)
  }
 } catch(e) {manifestError=String(e.message).slice(0,256)}
 ctx.signal?.throwIfAborted()
 const abiNames=new Set(),dexEntries=[]
 for(const e of apk.entries.values()) {
  if(nativeFile(e.name))abiNames.add(e.name.split('/')[1])
  if(includeDex&&dexFile(e.name))dexEntries.push(e)
 }
 const abis=[...abiNames]
 return {path:apk.path,size:apk.size,sha256,manifest,manifestError,binaryManifestError,
  abis:abis.slice(0,64),abisPartial:abis.length>64,files:apk.entries.size,
  ...(includeDex?await dexOverview(apk,dexEntries):{})}
}
async function inspectWithAapt(ctx,apk) {
  const data=await ctx.apkInspect(apk.path)
  ensure(data?.packageName,'No package name in aapt2 report')
  const tree=(data.manifestTree?.output||'').slice(0,262144)
  const components=[]
  let tag
  for(const line of tree.split('\n')) {
   const element=line.match(/\bE: ([\w-]+)/)
   if(element)tag=element[1]
   if(!['activity','activity-alias','receiver','provider','service'].includes(tag))continue
   const name=line.match(/\bA: (?:android:)?name(?:\([^)]*\))?="([^"]+)"/)
   if(name){components.push(tag+' '+name[1].slice(0,256));tag=null}
  }
  return {source:'aapt2',...Object.fromEntries(fields.map(k=>[k,data[k]==null?null:String(data[k]).slice(0,512)])),
   permissions:(data.permissions||[]).slice(0,256).map(p=>p.slice(0,256)),components:components.slice(0,256),
   partial:components.length>256||!tree||tree.length>=262144||tree.startsWith('[xmltree unavailable]')||!!data.manifestTree?.truncated||!!data.badging?.truncated||data.permissions?.length>256}
}
function fileInfo({name,packed,size,crc}) {return {name,packed,size,crc32:crc.toString(16).padStart(8,'0')}}
function difference(a,b){
 const first=new Set(a),second=new Set(b)
 return {added:[...second].filter(k=>!first.has(k)),removed:[...first].filter(k=>!second.has(k))}
}
function diffManifest(a,b) {
 if(!a||!b)return {available:false}
 return {available:true,partial:a.partial||b.partial||a.source!==b.source,fields:Object.fromEntries(fields.filter(k=>a[k]!==b[k]).map(k=>[k,{before:a[k],after:b[k]}])),
  permissions:difference(a.permissions,b.permissions),components:difference(a.components,b.components)}
}
function resourceKind(name) {
 if(name==='resources.arsc')return name
 if(name.startsWith('assets/'))return 'assets'
 if(!name.startsWith('res/'))return null
 // Keep configuration qualifiers together, e.g. layout and layout-v21.
 const kind=name.match(/^res\/([a-zA-Z0-9_]+)(?:-[^/]*)?\/./)?.[1]
 return kind?'res/'+kind:'res/other'
}
function delta(first,second,a){
 const groups=new Map(),abis=new Map(),resources=new Map(),changes=[]
 const counts={added:0,removed:0,changed:0}
 function visit(name,x,y) {
  const sizeDelta=(y?.size||0)-(x?.size||0),packedDelta=(y?.packed||0)-(x?.packed||0)
  if(!sizeDelta&&!packedDelta&&x?.crc===y?.crc&&x?.method===y?.method)return
  const status=!x?'added':!y?'removed':'changed'
  counts[status]++
  function add(map,group) {
   const row=map.get(group)||{group,added:0,removed:0,changed:0,fileDelta:0,sizeDelta:0,packedDelta:0}
   row.sizeDelta+=sizeDelta
   row.packedDelta+=packedDelta
   row[status]++
   row.fileDelta=row.added-row.removed
   map.set(group,row)
  }
  const slash=name.indexOf('/')
  add(groups,slash>=0?name.slice(0,slash+1):'(root)')
  if(nativeFile(name))add(abis,name.split('/')[1])
  const kind=resourceKind(name)
  if(kind&&!name.endsWith('/'))add(resources,kind)
  changes.push({name,status,sizeDelta,packedDelta})
 }
 // Avoid materializing a union of two large central directories.
 for(const [name,x] of first.entries)visit(name,x,second.entries.get(name))
 for(const [name,y] of second.entries)if(!first.entries.has(name))visit(name,null,y)
 const bySize=(x,y)=>Math.abs(y.packedDelta)-Math.abs(x.packedDelta)||Math.abs(y.sizeDelta)-Math.abs(x.sizeDelta)||
  (x.name||x.group).localeCompare(y.name||y.group)
 const directories=[...groups.values()].sort(bySize)
 return {entries:paged(changes.sort(bySize),a),counts,directories:directories.slice(0,64),directoryCount:directories.length,
  abiDeltas:[...abis.values()].sort(bySize).slice(0,64),abiCount:abis.size,
  resourceDeltas:[...resources.values()].sort(bySize).slice(0,64),resourceCount:resources.size,
  overheadDelta:second.size-first.size-directories.reduce((s,d)=>s+d.packedDelta,0)}
}
function splitConsistency(base,splits) {
 // index=0 is the primary archive. Positive indices match split selection order.
 const issues=[],names=new Set()
 let unknown=false,failed=false
 function issue(index,code,split,definite=true) {
  if(definite)failed=true
  else unknown=true
  if(issues.length<64)issues.push({index,code,split})
 }
 if(base?.split)issue(0,'expected_base',base.split)
 else if(!splits.length)return {status:'single',issues}
 if(!base||base.source!=='binary-xml'||base.partial)issue(0,'incomplete_manifest',undefined,false)
 for(const [i,row] of splits.entries()) {
  if(row.duplicateOf)issue(i+1,'duplicate_archive',row.split)
  if(!row.complete)issue(i+1,'incomplete_manifest',row.split,false)
  if(row.matchesBase===false)issue(i+1,'package_or_version_mismatch',row.split)
  if(row.matchesBase==null)issue(i+1,'unknown_identity',row.split,false)
  if(!row.split) {
   if(row.complete)issue(i+1,'missing_split_name')
  }else if(names.has(row.split))issue(i+1,'duplicate_split_name',row.split)
  else names.add(row.split)
 }
 // An unreadable member could provide a missing dependency. Preserve uncertainty.
 const allNamed=splits.every(row=>row.complete&&row.split)
 const rows=[base,...splits],edges=new Map()
 for(const [index,row] of rows.entries()) {
  const targets=[]
  for(const name of new Set([row?.configForSplit,...(row?.usesSplits||[])])) {
   if(!name)continue
   if(name===row.split)issue(index,'self_dependency',name)
   else if(!names.has(name))issue(index,'missing_dependency',name,allNamed)
   else targets.push(name)
  }
  if(row?.split)edges.set(row.split,{index,targets})
 }
 // At most 24 splits. Check cycles without retaining all paths.
 const visiting=new Set(),done=new Set()
 function visit(name) {
  if(done.has(name))return
  const {index,targets}=edges.get(name)
  if(visiting.has(name)){issue(index,'dependency_cycle',name);return}
  visiting.add(name)
  for(const target of targets)visit(target)
  visiting.delete(name)
  done.add(name)
 }
 for(const name of names)visit(name)
 return {status:failed?'inconsistent':unknown?'unknown':'consistent',issues}
}
async function caseReport(ctx,apk,a) {
 const base=await inspect(ctx,apk),splits=[],seen=new Map([[base.sha256,base.path]])
 let totalBytes=apk.size
 for(const part of a.splits||[]) {
  const split=await withApk(ctx,part,async other=>{
   totalBytes+=other.size
   ensure(totalBytes<=1536*MiB,'Split set exceeds 1.5 GiB')
   return inspect(ctx,other,false)
  })
  const {sha256,path,size,manifest,manifestError,abis}=split
  const known=base.manifest?.packageName&&manifest?.packageName&&base.manifest?.versionCode&&manifest.versionCode
  const matchesBase=known?base.manifest.packageName===manifest.packageName&&base.manifest.versionCode===manifest.versionCode&&
    (base.manifest.versionCodeMajor??'0')===(manifest.versionCodeMajor??'0'):null
  splits.push({sha256,path,size,abis,packageName:manifest?.packageName,versionCode:manifest?.versionCode,
   versionCodeMajor:manifest?.versionCodeMajor,manifestError,split:manifest?.split,configForSplit:manifest?.configForSplit,
   usesSplits:manifest?.usesSplits?.slice(0,16),
   complete:manifest?.source==='binary-xml'&&!manifest.partial&&manifest.usesSplits.length<=16,
   matchesBase,duplicateOf:seen.get(sha256)??null})
  if(!seen.has(sha256))seen.set(sha256,path)
 }
 const entries=paged([...apk.entries.values()].filter(e=>match(e.name,a.query)),a)
 return {...base,splits,splitCheck:splitConsistency(base.manifest,splits),uniqueSamples:seen.size,entries:{...entries,items:entries.items.map(fileInfo)}}
}
async function invoke(ctx,bin,argv,opts={}) {
 try {
  const r=await ctx.runProcess(bin,argv,{timeoutMs:15000,maxOutputBytes:256*1024,...opts})
  if(r.exitCode!==0||r.timedOut||r.cancelled)return {ok:false,error:r.timedOut?'timeout':(r.stderr||r.stdout||bin+' failed').slice(0,512)}
  return {ok:true,output:r.stdout,truncated:!!r.truncated}
 } catch(e){return {ok:false,error:String(e.message).slice(0,512)}}
}
async function signing(ctx,apk,a) {
 async function verify(part) {
  const r=await invoke(ctx,'apksigner',['verify','--print-certs','--verbose',part.path])
  if(!r.ok)return {path:part.path,verified:/^DOES NOT VERIFY\s*$/m.test(r.error)?false:null,error:r.error}
  const fingerprints=[...r.output.matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([a-f\d]{64})\s*$/gmi)].map(m=>m[1].toLowerCase()).sort()
  return {path:part.path,verified:true,fingerprints,truncated:r.truncated}
 }
 const base=await verify(apk),comparisons=[]
 for(const item of [...(a.splits||[]),...(a.otherPath?[a.otherPath]:[])]) {
  const other=await withApk(ctx,item,verify)
  const known=base.fingerprints?.length&&other.fingerprints?.length&&!base.truncated&&!other.truncated
  comparisons.push({...other,sameSigners:known?base.fingerprints.join()===other.fingerprints.join():null})
 }
 return {...base,comparisons}
}
async function resources(ctx,apk,a) {
 const files=[...apk.entries.values()].filter(e=>e.name.startsWith('res/')||e.name==='resources.arsc'||e.name.startsWith('assets/'))
 const counts=new Map()
 const key=f=>f.crc+':'+f.size
 for(const f of files)counts.set(key(f),(counts.get(key(f))||0)+1)
 const page=paged(files.filter(e=>match(e.name,a.query)),a)
 const report={...page,items:page.items.map(f=>({...fileInfo(f),duplicateCandidates:counts.get(key(f))-1}))}
 if(a.layout) {
  ensure(/^res\/layout[^/]*\/[^/]+\.xml$/.test(a.layout)&&apk.entries.has(a.layout),'Expected an APK layout XML entry')
  report.layout=await invoke(ctx,'aapt2',['dump','xmltree',apk.path,'--file',a.layout],{maxOutputBytes:32768})
 }
 if(a.table) {
  const r=await invoke(ctx,'aapt2',['dump','resources',apk.path],{maxOutputBytes:MiB})
  report.table=r.ok?{...paged(r.output.split('\n').filter(s=>match(s,a.query)&&s.trim()).map(s=>s.slice(0,512)),a),truncated:r.truncated}:r
 }
 return report
}

// DEX method_ids include references to external classes. Only an encoded
// method in class_data with code_off != 0 actually supplies executable code.
function dexHeader(data,length=data.length) {
 const version=data.toString('ascii',4,7)
 ensure(data.length>=112&&/^dex\n03[5789]\x00$|^dex\n040\x00$/.test(data.toString('latin1',0,8)),
  'Unsupported DEX header (expected standalone DEX 035–040)')
 const word=i=>u32(data,i)
 ensure(word(32)===length&&word(36)===112&&word(40)===0x12345678,'Invalid DEX header')
 function table(i,width,max) {
  const count=word(i),start=word(i+4)
  ensure(count<=max&&(!count?start===0:start>=112&&start%4===0)&&start+count*width<=length,'Invalid DEX table')
  return {count,at(n){ensure(n<count,'Invalid DEX index');return start+n*width}}
 }
 const strings=table(56,4,2000000),types=table(64,4,65536),protos=table(72,12,65536)
 const methods=table(88,8,65536),classes=table(96,32,65536)
 table(80,8,65536)
 ensure(classes.count<=types.count,'Invalid DEX class count')
 return {version,strings,types,protos,methods,classes}
}
function dexReader(data) {
 const {version,strings,types,protos,methods,classes}=dexHeader(data)
 const word=i=>u32(data,i)
 const half=i=>u16(data,i)
 function leb(cursor) {
  let n=0
  for(let j=0;j<5;j++) {
   const b=data.readUInt8(cursor.pos++)
   n+=(b&127)*2**(7*j)
   if(b<128)return n
  }
  throw Error('Invalid DEX ULEB128')
 }
 function string(id) {
  const c={pos:word(strings.at(id))}
  leb(c)
  const bytes=data.subarray(c.pos,c.pos+1025)
  const end=bytes.indexOf(0)
  ensure(end>=0,'Missing or oversized DEX string')
  // DEX MUTF-8 encodes supplementary code points as UTF-16 surrogates.
  const s=bytes.toString('latin1',0,end)
  if(/^[\x01-\x7f]*$/.test(s))return s
  let out=''
  for(let i=0;i<end;) {
   const b=bytes[i++]
   if(b<128){out+=String.fromCharCode(b);continue}
   ensure(b>=192&&b<240&&i<end&&(bytes[i]&192)===128,'Invalid DEX string')
   if(b<224)out+=String.fromCharCode(((b&31)<<6)|(bytes[i++]&63))
   else {
    ensure(i+1<end&&(bytes[i+1]&192)===128,'Invalid DEX string')
    out+=String.fromCharCode(((b&15)<<12)|((bytes[i++]&63)<<6)|(bytes[i++]&63))
   }
  }
  return out
 }
 const descriptor=id=>string(word(types.at(id)))
 const dotted=id=>descriptor(id).replace(/^L(.+);$/,'$1').replaceAll('/','.')
 const className=id=>dotted(word(classes.at(id)))
 function method(id,details=true) {
  const p=methods.at(id),type=half(p),methodName=string(word(p+4))
  const result={className:dotted(type),methodIndex:id,methodName}
  if(details) {
   const proto=protos.at(half(p+2)),params=word(proto+8),count=params?word(params):0
   ensure(count<=256,'Oversized DEX prototype')
   let args=''
   for(let i=0;i<count&&args.length<1024;i++)args+=descriptor(half(params+4+2*i))
   result.signature='('+args.slice(0,1024)+(args.length>=1024?'…':'')+')'+descriptor(word(proto+4))
  }
  return result
 }
 function definitions(id) {
  const c={pos:word(classes.at(id)+24)}
  if(!c.pos)return []
  const fields=leb(c)+leb(c),direct=leb(c),virtual=leb(c)
  ensure(fields<=65536&&direct+virtual<=methods.count,'Invalid DEX member counts')
  for(let i=0;i<fields;i++){leb(c);leb(c)}
  const rows=[]
  for(const count of [direct,virtual]) {
   let index=0
   for(let i=0;i<count;i++) {
    index+=leb(c)
    ensure(half(methods.at(index))===word(classes.at(id)),'DEX method owner mismatch')
    leb(c)
    rows.push({methodIndex:index,codeOffset:leb(c)})
   }
  }
  return rows
 }
 function code(classId,a) {
  const rows=definitions(classId)
  if(a.methodIndex==null) {
   const page=paged(rows,a)
   return {...page,items:page.items.map(r=>({...method(r.methodIndex),...r}))}
  }
  const row=rows.find(r=>r.methodIndex===a.methodIndex)
  ensure(row,'Method index is not defined by that class')
  const p=row.codeOffset
  ensure(p,'Method has no bytecode')
  const count=word(p+12)
  ensure(p+16+2*count<=data.length,'DEX code exceeds member bounds')
  const end=Math.min(count,a.offset+a.limit),units=[]
  for(let i=a.offset;i<end;i++)units.push(half(p+16+2*i).toString(16).padStart(4,'0'))
  return {...method(a.methodIndex),codeOffset:p,registers:half(p),total:count,offset:a.offset,
   nextOffset:end<count?end:null,codeUnits:units}
 }
 return {version,classes:classes.count,methodReferences:methods.count,className,method,code}
}
async function dexScan(apk,a,bytecode=false) {
 const entries=[...apk.entries.values()].filter(e=>dexFile(e.name)&&(!a.dex||a.dex===e.name))
 ensure(entries.length,'No matching DEX entry')
 const reports=[],items=[]
 let total=0,read=0,inspected=0,partial=false
 const methods=a.view==='methods'
 for(const entry of entries) {
  apk.signal?.throwIfAborted()
  if(reports.length>=64||read+entry.size>192*MiB||inspected>=500000) {
   partial=true
   reports.push({dex:entry.name,error:'Scan budget reached. Select a single dex by name.'})
   break
  }
  read+=entry.size
  const dex=entry.name
  try {
   const d=dexReader(await member(apk,entry,48*MiB))
   reports.push({dex,version:d.version,classes:d.classes,methodReferences:d.methodReferences})
   const count=methods?d.methodReferences:d.classes
   for(let i=0;i<count;i++) {
    inspected++
    const row=methods?d.method(i,false):{className:d.className(i)}
    if(bytecode) {
     if(row.className===a.className)return {available:true,dex,...row,...d.code(i,a)}
    } else if(match(row.className+(methods?'#'+row.methodName:''),a.query)) {
     if(total>=a.offset&&items.length<a.limit)items.push({dex,...(methods?d.method(i):row)})
     total++
    }
   }
  } catch(e) {
   partial=true
   const error=String(e.message).slice(0,256)
   if(reports.at(-1)?.dex===dex)reports.at(-1).error=error
   else reports.push({dex,error})
  }
 }
 if(bytecode)return {available:false,reports,error:partial?(reports.find(r=>r.error)?.error||'Incomplete DEX analysis'):'Class not defined in selected DEX'}
 return {view:a.view||'classes',total,offset:a.offset,nextOffset:a.offset+a.limit<total?a.offset+a.limit:null,items,reports,partial}
}
async function smallText(file,max) {
 const fd=await open(file,'r')
 try {
  const st=await fd.stat()
  ensure(st.isFile()&&st.size<=max,'Report exceeds read limit')
  return (await bytes(fd,0,st.size)).toString('utf8')
 } finally {await fd.close()}
}
async function sourceView(ctx,apk,a) {
 const valid=name=>/^[\p{L}\p{N}_$-]+(?:\.[\p{L}\p{N}_$-]+)*$/u.test(name)&&name.length<=512&&!name.startsWith('-')
 ensure(valid(a.className),'Use a dotted class name, e.g. com.example.MainActivity')
 let className=a.className,mapping=null
 if(a.mappingPath) {
  const map=await smallText((await ctx.checkedPath(a.mappingPath)).path,16*MiB)
  for(const m of map.matchAll(/^([^\s]+) -> ([^\s]+):\r?$/gm)) {
   if((m[1]===a.className||m[2]===a.className)&&valid(m[1])&&valid(m[2])) {
    mapping={original:m[1],packaged:m[2]}
    className=m[2]
    break
   }
  }
 }
 if(a.view==='bytecode')return {mapping,...await dexScan(apk,{...a,className},true)}
 // Only APKs can be delegated to JADX. Its CLI also accepts executable script
 // inputs. Do not accept those suffixes or user-controlled command switches.
 ensure(/\.apk$/i.test(apk.path),'Expected an APK for JADX')
 const dex=[...apk.entries.values()].filter(f=>dexFile(f.name)&&(!a.dex||f.name===a.dex))
 ensure(dex.length&&dex.length<=64&&dex.reduce((n,f)=>n+f.size,0)<=192*MiB,'No DEX, or DEX set exceeds JADX budget')
 const cwd=await mkdtemp(join(tmpdir(),'dsh-apk-view-'))
 try {
  // A workbench selection is specific to a DEX, even if another DEX
  // declares the same class. Only write the bounded member to a fixed name.
  let input=apk.path
  if(a.dex) {
   const bytes=await member(apk,dex[0],48*MiB)
   dexReader(bytes)
   input=join(cwd,'selected.dex')
   await writeFile(input,bytes,{flag:'wx',mode:0o600})
  }
  const out=join(cwd,'Class.java')
  const result=await invoke(ctx,'jadx',['-r','-j','1','--single-class',className,'--single-class-output',out,input],
   {cwd,timeoutMs:45000,maxOutputBytes:8192})
  if(!result.ok)return {available:false,className,mapping,error:result.error}
  if(!(await lstat(out).catch(()=>null))?.isFile())return {available:false,className,mapping,error:'JADX produced no class file'}
  const source=await smallText(out,2*MiB)
  const lines=source.split(/\r?\n/),page=paged(lines,a)
  const code=page.items.join('\n')
  return {className,mapping,dex:a.dex,available:true,approximate:true,total:page.total,offset:a.offset,nextOffset:page.nextOffset,
   source:code.slice(0,65536),truncated:code.length>65536,unresolved:source.includes('Method not decompiled')||source.includes('JADX ERROR')}
 } finally {await rm(cwd,{recursive:true,force:true})}
}

// PT_NOTE, PT_DYNAMIC and PT_LOAD work on stripped Android shared objects.
function elfInfo(b) {
 ensure(b.length>=52&&b.toString('latin1',0,4)==='\x7fELF'&&[1,2].includes(b[4])&&b[5]===1,'Not an Android little-endian ELF')
 const wide=b[4]===2
 const value=i=>{
  const n=wide?Number(b.readBigUInt64LE(i)):u32(b,i)
  ensure(Number.isSafeInteger(n),'Invalid ELF offset')
  return n
 }
 const start=value(wide?32:28),width=u16(b,wide?54:42),count=u16(b,wide?56:44)
 ensure(width===(wide?56:32)&&count<=1024&&start+width*count<=b.length,'Invalid ELF program headers')
 const loads=[],needed=[],dependencies=[]
 let buildId=null,strtab=null
 for(let i=0;i<count;i++) {
  const p=start+width*i,type=u32(b,p)
  if(![1,2,4].includes(type))continue
  const offset=value(p+(wide?8:4)),address=value(p+(wide?16:8)),size=value(p+(wide?32:16))
  const end=offset+size
  ensure(end<=b.length,'Invalid ELF segment')
  if(type===1)loads.push({offset,address,size})
  if(type===2) {
   const stride=wide?16:8
   for(let j=offset;j+stride<=Math.min(end,offset+65536);j+=stride) {
    const key=value(j)
    if(!key)break
    if(key===1&&needed.length<128)needed.push(value(j+stride/2))
    if(key===5)strtab=value(j+stride/2)
   }
  }
  if(type===4) {
   for(let j=offset;j+12<=Math.min(end,offset+65536);) {
    const n=u32(b,j),s=u32(b,j+4),desc=j+12+4*Math.ceil(n/4)
    if(desc+s>end)break
    if(n===4&&s>0&&s<=128&&u32(b,j+8)===3&&b.toString('latin1',j+12,j+16)==='GNU\0')
     buildId=b.toString('hex',desc,desc+s)
    j=desc+4*Math.ceil(s/4)
   }
  }
 }
 if(strtab!=null) {
  const segment=loads.find(s=>s.address<=strtab&&strtab<s.address+s.size)
  if(segment)for(const offset of needed) {
   const p=segment.offset+(strtab-segment.address)+offset
   const window=b.subarray(p,Math.min(segment.offset+segment.size,p+256)),end=window.indexOf(0)
   if(end>0)dependencies.push(window.toString('utf8',0,end))
  }
 }
 return {bits:wide?64:32,machine:u16(b,18),buildId,dependencies,dependenciesPartial:dependencies.length!==needed.length||needed.length===128}
}
async function nativeMap(first,other,a) {
 const libs=apk=>[...apk.entries.keys()].filter(nativeFile)
 const names=libs(first),after=other?libs(other):[]
 const page=paged([...new Set([...names,...after])].filter(s=>match(s,a.query)).sort(),a)
 let budget=192*MiB
 async function details(apk,name) {
  const e=apk.entries.get(name)
  if(!e)return null
  const meta=fileInfo(e)
  if(e.size>budget||e.size>64*MiB)return {...meta,error:'Library exceeds remaining scan budget'}
  budget-=e.size
  try {return {...meta,...elfInfo(await member(apk,e,64*MiB))}}
  catch(e){return {...meta,error:String(e.message).slice(0,256)}}
 }
 const items=[]
 for(const name of page.items) {
  const before=await details(first,name),abi=name.split('/')[1]
  if(!other){items.push({abi,...before});continue}
  const next=await details(other,name)
  const dependencies=before?.dependencies&&next?.dependencies?difference(before.dependencies,next.dependencies):null
  items.push({name,abi,before,after:next,sizeDelta:(next?.size||0)-(before?.size||0),dependencies})
 }
 const abiCounts=files=>{
  const map=new Map()
  for(const file of files){const abi=file.split('/')[1];map.set(abi,(map.get(abi)||0)+1)}
  return Object.fromEntries([...map].slice(0,64))
 }
 return {...page,items,abis:abiCounts(names),otherAbis:other?abiCounts(after):undefined}
}
async function provenance(ctx,apk,a) {
 const metadata=[...apk.entries.values()].filter(e=>/^META-INF\/(?:maven\/[^/]+\/[^/]+\/pom\.properties|[^/]+\.version)$/.test(e.name)&&match(e.name,a.query))
 const page=paged(metadata,a),items=[]
 const deps=a.dependenciesPath?await smallText((await ctx.checkedPath(a.dependenciesPath)).path,2*MiB):null
 for(const entry of page.items) {
  try {
   const text=(await member(apk,entry,16384)).toString('utf8')
   const properties=Object.fromEntries([...text.matchAll(/^(groupId|artifactId|version)\s*=\s*([^\r\n]+)/gm)].map(m=>[m[1],m[2].trim().slice(0,256)]))
   const android=entry.name.match(/^META-INF\/([^/_]+)_([^/]+)\.version$/)
   const groupId=android?.[1]??properties.groupId,artifactId=android?.[2]??properties.artifactId
   const version=android?text.trim().slice(0,128):properties.version
   const coordinate=groupId&&artifactId&&version?[groupId,artifactId,version].join(':'):null
   items.push({name:entry.name,coordinate,version,reportContainsText:coordinate&&deps!=null?deps.includes(coordinate):null})
  } catch(e){items.push({name:entry.name,error:String(e.message).slice(0,128)})}
 }
 return {...page,items,coverage:'Embedded Maven and AndroidX metadata only'}
}
export async function apkLabCall(name,input,ctx) {
 const a=argsFor(name,input)
 return withApk(ctx,a.path,async apk=>{
  switch(name) {
   case 'apk_case':return caseReport(ctx,apk,a)
   case 'apk_delta':return withApk(ctx,a.otherPath,async other=>{
    const before=await inspect(ctx,apk),after=await inspect(ctx,other)
    return {before,after,dexDelta:compareDex(before.dexSummary,after.dexSummary),sizeDelta:other.size-apk.size,manifest:diffManifest(before.manifest,after.manifest),...delta(apk,other,a)}
   })
   case 'apk_signing':return signing(ctx,apk,a)
   case 'apk_resources':return resources(ctx,apk,a)
   case 'dex_index':return dexScan(apk,a)
   case 'apk_source_view':return sourceView(ctx,apk,a)
   case 'apk_native_map':return a.otherPath?withApk(ctx,a.otherPath,other=>nativeMap(apk,other,a)):nativeMap(apk,null,a)
   case 'apk_provenance':return provenance(ctx,apk,a)
  }
 })
}
