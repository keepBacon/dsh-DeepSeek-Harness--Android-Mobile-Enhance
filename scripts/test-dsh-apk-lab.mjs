#!/usr/bin/env node
// Tests construct deterministic local APKs. No network or Android SDK required.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {mkdtemp,readFile,realpath,rm,stat,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {crc32,deflateRawSync} from 'node:zlib'
import {apkLabTools,apkLabCall} from './dsh-apk-lab.mjs'

const folder=await mkdtemp(join(tmpdir(),'dsh-apk-test-'))
const file=name=>join(folder,name)
const w=(buf,pos,value)=>buf.writeUInt32LE(value,pos)
const h=(buf,pos,value)=>buf.writeUInt16LE(value,pos)
const sha=b=>createHash('sha256').update(b).digest('hex')

function zip(entries) {
 const local=[],central=[]
 let pos=0
 for(const [name,value,stored=false] of entries) {
  const bytes=Buffer.from(value),packed=stored?bytes:deflateRawSync(bytes)
  const header=Buffer.alloc(30),row=Buffer.alloc(46)
  w(header,0,0x04034b50);h(header,4,20);h(header,8,stored?0:8)
  w(header,14,crc32(bytes));w(header,18,packed.length);w(header,22,bytes.length)
  h(header,26,Buffer.byteLength(name))
  w(row,0,0x02014b50);h(row,4,20);header.copy(row,6,4,30);w(row,42,pos)
  local.push(header,Buffer.from(name),packed)
  central.push(row,Buffer.from(name))
  pos+=header.length+Buffer.byteLength(name)+packed.length
 }
 const directory=Buffer.concat(central),end=Buffer.alloc(22)
 w(end,0,0x06054b50);h(end,8,entries.length);h(end,10,entries.length)
 w(end,12,directory.length);w(end,16,pos)
 return Buffer.concat([...local,directory,end])
}

// UTF-8 and UTF-16 string pool variants plus typed integer SDK attributes.
function binaryXml(utf8,root={},uses=[],extra=0) {
 const strings=[],nodes=[]
 function id(s) {
  if(!strings.includes(s))strings.push(s)
  return strings.indexOf(s)
 }
 function chunk(type,size,header=16) {
  const b=Buffer.alloc(size)
  h(b,0,type);h(b,2,header);w(b,4,size)
  return b
 }
 function node(tag,attrs={},children=()=>{}) {
  const entries=Object.entries(attrs)
  const start=chunk(258,36+entries.length*20)
  w(start,16,0xffffffff);w(start,20,id(tag));h(start,24,20);h(start,26,20);h(start,28,entries.length)
  for(const [i,[k,v]] of entries.entries()) {
   const p=36+20*i
   w(start,p,0xffffffff);w(start,p+4,id(k));w(start,p+8,0xffffffff);h(start,p+12,8)
   if(typeof v==='string'){start[p+15]=3;w(start,p+16,id(v))}
   else{start[p+15]=16;w(start,p+16,v)}
  }
  nodes.push(start);children()
  const end=chunk(259,24)
  w(end,16,0xffffffff);w(end,20,id(tag));nodes.push(end)
 }
 node('manifest',{package:'io.demo',versionCode:123,...root},()=>{
  for(const name of uses)node('uses-split',{name})
  for(let i=0;i<extra;i++)node('uses-permission',{name:'demo.permission.'+i})
  node('uses-sdk',{minSdkVersion:23,targetSdkVersion:35})
  node('uses-permission',{name:'android.permission.INTERNET'})
  node('application',{label:'调试版'},()=>{
   node('activity',{name:'.Launcher'},()=>{
    node('intent-filter',{},()=>{
     node('action',{name:'android.intent.action.MAIN'})
     node('category',{name:'android.intent.category.LAUNCHER'})
    })
   })
  })
 })
 const data=strings.map(s=>{
  const raw=Buffer.from(s,utf8?'utf8':'utf16le')
  return Buffer.concat([Buffer.from([s.length,utf8?raw.length:0]),raw,Buffer.alloc(utf8?1:2)])
 })
 const start=28+strings.length*4
 const pool=chunk(1,Math.ceil((start+Buffer.concat(data).length)/4)*4,28)
 w(pool,8,strings.length);w(pool,16,utf8?256:0);w(pool,20,start)
 let pos=start
 for(const [i,s] of data.entries()){w(pool,28+i*4,pos-start);s.copy(pool,pos);pos+=s.length}
 const xml=Buffer.concat([chunk(3,8,8),pool,...nodes]);w(xml,4,xml.length)
 return xml
}

// Minimal DEX tables plus class_data_item and a two-byte return-void.
function dex(name) {
 const b=Buffer.alloc(320)
 b.write('dex\n039\0');w(b,32,b.length);w(b,36,112);w(b,40,0x12345678)
 for(const [i,n,pos] of [[56,3,112],[64,2,124],[72,1,132],[88,1,144],[96,1,152]]) {
  w(b,i,n);w(b,i+4,pos)
 }
 let start=184
 for(const [i,s] of ['Ldemo/'+name+';','V','hello'].entries()) {
  w(b,112+i*4,start);b[start]=s.length;b.write(s,start+1);start+=s.length+2
 }
 w(b,128,1);w(b,132,1);w(b,136,1);w(b,148,2)
 w(b,152+24,240);b.set([0,0,1,0,0,9,0x80,2],240)
 w(b,256+12,1);h(b,256+16,14)
 return b
}
function elf() {
 const b=Buffer.alloc(400)
 b.write('\x7fELF');b[4]=2;b[5]=1;h(b,18,183);w(b,32,64);h(b,54,56);h(b,56,3)
 for(const [i,type,offset,size] of [[64,1,0,400],[120,4,240,20],[176,2,272,48]]) {
  w(b,i,type);w(b,i+8,offset);w(b,i+32,size)
 }
 w(b,240,4);w(b,244,4);w(b,248,3);b.write('GNU\0',252);b.set([1,2,3,4],256)
 w(b,272,5);w(b,280,336);w(b,288,1);w(b,296,1);b.write('libc.so\0',337)
 return b
}
const base=file('base file.apk'),other=file('v2.apk'),split=file('split.apk')
const common=[['AndroidManifest.xml','<manifest/>'],['classes.dex',dex('Main')],
 ['classes2.dex',dex('Test'),true],['lib/arm64-v8a/libdemo.so',elf()],
 ['res/layout/main.xml','layout'],['res/layout-v21/main.xml','layout'],
 ['META-INF/androidx.core_core.version','1.16.0\n']]
const original=zip([...common,['assets/old.bin','a']])
const updated=zip([...common,['assets/new.bin','abc']])
let tmpOutput
const ctx={
 async checkedPath(p){return {path:await realpath(p),size:(await stat(p)).size}},
 async apkInspect(p) {
  return {packageName:'demo',versionCode:p===other?'2':'1',permissions:p===other?['SCREEN']:[],
   manifestTree:{output:'E: application\n  E: activity (line=5)\n    A: android:name(0x01010003)="demo.'+(p===other?'Test':'Main')+'"'}}
 },
 async runProcess(bin,args,opts) {
  assert(opts.timeoutMs>0&&opts.maxOutputBytes<=1024*1024)
  const success=stdout=>({exitCode:0,stderr:'',stdout})
  if(bin==='aapt2')return success(args[1]==='resources'?'resource 0x01 Test':'E: LinearLayout')
  if(bin==='apksigner')return success('Signer #1 certificate SHA-256 digest: '+(args.at(-1)===other?'a':'b').repeat(64)+'\n')
  if(bin==='jadx') {
   if(args.at(-1)!==base)assert.deepEqual(await readFile(args.at(-1)),dex('Main'))
   assert.equal(args[args.indexOf('--single-class')+1],'demo.Main')
   tmpOutput=args[args.indexOf('--single-class-output')+1]
   await writeFile(tmpOutput,'class Main {\n  void hello() {}\n}')
   return success('')
  }
  throw Error('Unexpected command')
 }
}
const run=(tool,more={},overrides={})=>apkLabCall(tool,{path:base,...more},{...ctx,...overrides})
try {
 await writeFile(base,original)
 await writeFile(other,updated)
 await writeFile(split,zip([common[0],['assets/split.bin','asset']]))
 assert.equal(new Set(apkLabTools.map(t=>t.name)).size,8)
 const cancel=new AbortController()
 let readCount=0
 await assert.rejects(run('apk_case',{splits:[split,base]},{
  signal:cancel.signal,
  checkedPath(p){readCount++;return ctx.checkedPath(p)},
  apkInspect(){cancel.abort();throw Error('cancelled while reading manifest')}
 }),{name:'AbortError'})
 assert.equal(readCount,1,'Stop before opening another split on cancellation')
 const sample=await run('apk_case',{splits:[split,base],limit:1})
 assert.equal(sample.sha256,sha(original))
 assert.equal(sample.files,8)
 assert.equal(sample.entries.nextOffset,1)
 assert.equal(sample.splits[0].matchesBase,true)
 assert.equal(sample.splits[1].duplicateOf,base)
 assert.equal(sample.uniqueSamples,2)
 assert.equal(sample.dex.length,2)
 assert.equal(sample.dexSummary.classes,2)
 assert.equal(sample.dexSummary.methodReferences,2)
 assert.equal(sample.dexSummary.read,2)
 assert.equal(sample.dexSummary.partial,false)
 assert.equal(sample.dex[0].version,'039')
 assert.equal(sample.splitCheck.status,'inconsistent')
 assert.ok(sample.splitCheck.issues.some(r=>r.code==='duplicate_archive'&&r.index===2))
 assert.equal((await run('apk_case',{splits:[split]})).splitCheck.status,'unknown')
 assert.match(sample.binaryManifestError,/binary XML/)

 assert.deepEqual(sample.abis,['arm64-v8a'])
 const offline=await run('apk_case',{}, {apkInspect(){throw Error('aapt2 missing')}})
 assert.equal(offline.manifest,null)
 assert.match(offline.manifestError,/aapt2/)
 for(const utf8 of [false,true]) {
  const path=file('binary.apk')
  await writeFile(path,zip([['AndroidManifest.xml',binaryXml(utf8)]]))
  const parsed=await run('apk_case',{path},{apkInspect(){throw Error('no aapt2')}})
  assert.equal(parsed.manifest.source,'binary-xml')
  assert.equal(parsed.manifest.packageName,'io.demo')
  assert.equal(parsed.manifest.versionCode,'123')
  assert.equal(parsed.manifest.targetSdk,'35')
  assert.equal(parsed.manifest.applicationLabel,'调试版')
  assert.equal(parsed.manifest.launchableActivity,'.Launcher')
  assert.deepEqual(parsed.manifest.components,['activity .Launcher'])
  assert.deepEqual(parsed.manifest.permissions,['android.permission.INTERNET'])
 }
 const delta=await run('apk_delta',{otherPath:other})
 assert.equal(delta.sizeDelta,updated.length-original.length)
 assert.deepEqual(delta.manifest.fields.versionCode,{before:'1',after:'2'})
 assert.deepEqual(delta.manifest.permissions.added,['SCREEN'])
 assert.deepEqual(delta.manifest.components.removed,['activity demo.Main'])
 assert.equal(delta.entries.total,2)
 assert.equal(delta.directories[0].sizeDelta,2)
 assert.equal(delta.directories[0].packedDelta+delta.overheadDelta,delta.sizeDelta)
 assert.equal(delta.dexDelta.files,0)
 assert.equal(delta.dexDelta.classes,0)
 assert.equal(delta.dexDelta.methodReferences,0)
 assert.deepEqual(delta.counts,{added:1,removed:1,changed:0})
 assert.equal(delta.abiDeltas.length,0)
 assert.equal(delta.resourceDeltas[0].group,'assets')
 assert.equal(delta.resourceDeltas[0].sizeDelta,2)
 const build=async (name,xml,entries=[])=>{
  const path=file(name+'.apk')
  await writeFile(path,zip([['AndroidManifest.xml',xml],...entries]))
  return path
 }
 const feature=await build('feature',binaryXml(true,{split:'feature.demo'}))
 const config=await build('config',binaryXml(false,{split:'config.zh',configForSplit:'feature.demo'}))
 const language=await build('lang',binaryXml(true,{split:'lang'},['feature.demo']))
 const check=async (splits,path=file('binary.apk'))=>(await run('apk_case',{path,splits})).splitCheck
 assert.equal((await check([])).status,'single')
 assert.equal((await check([config,language,feature])).status,'consistent')
 assert.equal((await check([config])).status,'inconsistent')
 assert.ok((await check([language])).issues.some(r=>r.code==='missing_dependency'))
 assert.equal((await run('apk_case',{path:file('binary.apk'),splits:[config,split]},{apkInspect:async()=>({})})).splitCheck.status,'unknown')
 assert.equal((await check([],feature)).issues[0].code,'expected_base')
 for(const [fields,code] of [
  [{split:'feature.demo'},'duplicate_split_name'],
  [{split:'other',versionCode:124},'package_or_version_mismatch'],
  [{split:'other',versionCodeMajor:1},'package_or_version_mismatch'],
  [{split:'other',package:'different'},'package_or_version_mismatch'],
  [{split:'other',configForSplit:'other'},'self_dependency'],
  [{},'missing_split_name']
 ]) {
  const candidate=await build('candidate',binaryXml(false,fields))
  const report=await check([feature,candidate])
  assert.equal(report.status,'inconsistent')
  assert.ok(report.issues.some(row=>row.index===2&&row.code===code))
 }
 const cycleA=await build('cycle-a',binaryXml(true,{split:'left'},['right']))
 const cycleB=await build('cycle-b',binaryXml(false,{split:'right'},['left']))
 const cycle=await check([cycleA,cycleB])
 assert.equal(cycle.status,'inconsistent')
 assert.ok(cycle.issues.some(r=>r.code==='dependency_cycle'))
 const noManifest=await run('apk_case',{path:feature,splits:[config,language]})
 assert.equal(noManifest.splitCheck.status,'inconsistent')
 const hugeManifest=await build('many-permissions',binaryXml(true,{},[],300))
 const capped=await run('apk_case',{path:hugeManifest})
 assert.equal(capped.manifest.partial,true)
 assert.equal(capped.manifest.permissions.length,256)
 assert.equal((await check([feature],hugeManifest)).status,'unknown')
 const noPackage=await run('apk_case',{}, {apkInspect:async()=>({})})
 assert.equal(noPackage.manifest,null)
 assert.match(noPackage.manifestError,/package name/)
 const large=Buffer.alloc(6*1024*1024)
 dex('Bigger').copy(large)
 w(large,32,large.length)
 const bigger=await build('bigger',binaryXml(true),[
  ['classes.dex',large],
  ['lib/x86_64/libextra.so',elf(),true],
  ['res/layout/main.xml','layout2'],['res/layout-night/main.xml','layout2'],
  ['res/drawable-zh-mdpi/icon.png','icon'],['resources.arsc','table']
 ])
 const changed=await run('apk_delta',{otherPath:bigger,offset:2,limit:1})
 assert.equal(changed.entries.items.length,1)
 assert.ok(changed.entries.total>=8)
 assert.deepEqual(changed.abiDeltas.map(row=>[row.group,row.fileDelta,row.sizeDelta]).sort(),
    [['arm64-v8a',-1,-400],['x86_64',1,400]])
 assert.equal(changed.dexDelta.classes,-1)
 assert.equal(changed.dexDelta.methodReferences,-1)
 assert.equal(changed.dexDelta.sizeDelta,large.length-640)
 assert.equal(changed.dexDelta.files,-1)
 assert.equal(changed.after.dexSummary.read,1)
 assert.equal(changed.after.dexSummary.partial,false)
 const layout=changed.resourceDeltas.find(item=>item.group==='res/layout')
 assert.deepEqual([layout.added,layout.removed,layout.changed,layout.fileDelta,layout.sizeDelta],[1,1,1,0,2])
 assert.equal(changed.resourceDeltas.find(item=>item.group==='res/drawable').added,1)
 assert.equal(changed.resourceDeltas.find(item=>item.group==='resources.arsc').sizeDelta,5)
 assert.equal(changed.directories.reduce((sum,row)=>sum+row.packedDelta,0)+changed.overheadDelta,changed.sizeDelta)
 const badHeader=dex('Corrupt')
 w(badHeader,92,3000000)
 const badDex=await build('corrupt',binaryXml(true),[['classes.dex',badHeader],['classes2.dex',dex('Good')]])
 const incomplete=await run('apk_delta',{otherPath:badDex})
 assert.equal(incomplete.dexDelta.classes,null)
 assert.equal(incomplete.dexDelta.methodReferences,null)
 assert.equal(incomplete.dexDelta.partial,true)
 assert.equal(incomplete.after.dexSummary.read,1)
 assert.match(incomplete.after.dex[0].error,/Invalid DEX table/)
 const many=await build('many-dex',binaryXml(true),Array.from({length:65},(_,i)=>['classes'+(i?i+1:'')+'.dex',dex('Main'),true]))
 const partial=await run('apk_case',{path:many})
 assert.equal(partial.dexSummary.read,64)
 assert.equal(partial.dexSummary.omitted,1)
 assert.equal(partial.dexSummary.files,65)
 assert.equal(partial.dexSummary.classes,null)
 assert.equal(partial.dex.length,65)
 const signing=await run('apk_signing',{splits:[split],otherPath:other})
 assert.deepEqual(signing.comparisons.map(x=>x.sameSigners),[true,false])
 const missing={runProcess(){throw Error('missing executable')}}
 assert.equal((await run('apk_signing',{},missing)).verified,null)
 assert.equal((await run('apk_signing',{}, {runProcess(){return {exitCode:1,stderr:'DOES NOT VERIFY\n'}}})).verified,false)
 const res=await run('apk_resources',{layout:'res/layout/main.xml',table:true})
 assert.equal(res.items[0].duplicateCandidates,1)
 assert.match(res.layout.output,/LinearLayout/)
 assert.equal(res.table.total,1)
 await assert.rejects(run('apk_resources',{layout:'classes.dex'}),/layout/)
 const classes=await run('dex_index',{limit:1})
 assert.equal(classes.total,2)
 assert.equal(classes.items[0].className,'demo.Main')
 assert.equal((await run('dex_index',{offset:1})).items[0].dex,'classes2.dex')
 const methods=await run('dex_index',{view:'methods',query:'TEST#hello'})
 assert.equal(methods.items[0].signature,'()V')
 assert.equal(methods.items[0].className,'demo.Test')
 assert.equal(methods.partial,false)
 const view={className:'demo.Main',view:'bytecode'}
 const def=await run('apk_source_view',view)
 assert.equal(def.items[0].methodName,'hello')
 assert.deepEqual((await run('apk_source_view',{...view,methodIndex:0})).codeUnits,['000e'])
 await writeFile(file('mapping.txt'),'app.Original -> demo.Main:\n')
 const src=await run('apk_source_view',{className:'app.Original',mappingPath:file('mapping.txt'),offset:1,limit:1})
 assert.equal(src.source,'  void hello() {}')
 assert.equal(src.nextOffset,2)
 assert.equal(src.approximate,true)
 await assert.rejects(stat(tmpOutput),{code:'ENOENT'})
 const selected=await run('apk_source_view',{className:'demo.Main',dex:'classes.dex'})
 assert.equal(selected.dex,'classes.dex')
 await assert.rejects(stat(tmpOutput),{code:'ENOENT'})
 await assert.rejects(run('apk_source_view',{className:'../bad'}),/dotted/)
 await assert.rejects(run('apk_source_view',{className:'demo.Main',dex:'../../test'}),/No DEX/)
 assert.equal((await run('apk_source_view',{className:'demo.Main'},missing)).available,false)
 const libs=await run('apk_native_map')
 assert.equal(libs.items[0].buildId,'01020304')
 assert.equal(libs.items[0].bits,64)
 assert.deepEqual(libs.items[0].dependencies,['libc.so'])
 const removed=await run('apk_native_map',{otherPath:split})
 assert.equal(removed.items[0].sizeDelta,-400)
 await writeFile(file('deps.txt'),'androidx.core:core:1.16.0\n')
 const deps=await run('apk_provenance',{dependenciesPath:file('deps.txt')})
 assert.equal(deps.items[0].reportContainsText,true)
 for(const [bad,regex] of [[original.subarray(0,50),/ZIP/],[zip([common[0],common[0]]),/duplicate/],
   [zip([common[0],['../escape','x']]),/Unsafe/],[zip([common[1]]),/AndroidManifest/]]) {
  await writeFile(file('bad.apk'),bad)
  await assert.rejects(run('apk_case',{path:file('bad.apk')}),regex)
 }
 await writeFile(file('broken.apk'),zip([common[0],['classes.dex','broken']]))
 assert.equal((await run('dex_index',{path:file('broken.apk')})).partial,true)
 await assert.rejects(run('apk_case',{splits:new Array(25).fill(base)}),/splits/)
 await assert.rejects(run('dex_index',{limit:100000}),/limit/)
 // Exercise both consumers of the module, including the workspace boundary.
 const {mobileDispatchToolCall}=await import('./dsh-mobile-toolbox-mcp.mjs')
 const dispatched=await mobileDispatchToolCall({name:'apk_case',arguments:{path:file('binary.apk')}})
 assert.equal(dispatched.structuredContent.manifest.packageName,'io.demo')
 const script=fileURLToPath(new URL('./dsh-mobile-toolbox-mcp.mjs',import.meta.url))
 const cli=(name,args)=>JSON.parse(execFileSync(process.execPath,[script,'--lab-request'],
  {cwd:folder,input:JSON.stringify({name,args}),encoding:'utf8',timeout:10000}))
 const overview=cli('apk_delta',{path:base,otherPath:bigger,limit:1})
 assert.equal(overview.data.dexDelta.classes,-1)
 assert.equal(overview.data.abiCount,2)
 const indexed=cli('dex_index',{path:'base file.apk',limit:1})
 assert.equal(indexed.data.items[0].className,'demo.Main')
 const code=cli('apk_source_view',{path:base,...view,dex:'classes.dex',methodIndex:0})
 assert.deepEqual(code.data.codeUnits,['000e'])
 assert.match(cli('apk_case',{path:base,splits:[script]}).error,/outside current workspace/)
 assert.deepEqual(await readFile(base),original)
 console.log('[OK] APK laboratory: eight tools, manifest/split consistency, bounded DEX counters, ABI/resource deltas, native records, offline fallbacks, malformed inputs and cleanup')
} finally {await rm(folder,{recursive:true,force:true})}
