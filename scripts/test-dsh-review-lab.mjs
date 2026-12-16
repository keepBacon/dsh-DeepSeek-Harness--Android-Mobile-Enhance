#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, realpath, stat, readFile, writeFile, symlink, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { crc32 } from 'node:zlib'
import { projectFileCall } from './dsh-workspace-files.mjs'
import { reviewTools,reviewCall } from './dsh-review-lab.mjs'

const temp=await realpath(await mkdtemp(join(tmpdir(),'dsh-review-')))
const root=join(temp,'alpha'),other=join(temp,'beta')
const prior=new Map()
for(const [name,value] of Object.entries({HOME:temp,DSH_WORKSPACE_JOURNAL_DIR:join(temp,'journal'),
 DSH_CODE_ENGINE_STATE_DIR:join(temp,'engine')})){
 prior.set(name,process.env[name]);process.env[name]=value
}
const sha=b=>createHash('sha256').update(b).digest('hex')
const name1='app/src/main/java/module/Home.kt',name2='app/src/debug/assets/guide.txt',manifestPath='custom.json'
const base='\ufeffpackage app.demo\r\nclass Home { val label = "Hello" }\r\n',guide='中文指南\n'
const file=name=>join(root,name)
const put=async (name,content)=>{
 const path=file(name)
 await mkdir(join(path,'..'),{recursive:true})
 await writeFile(path,content)
}
const read=name=>readFile(file(name),'utf8')
const ctx={
 async checkedPath(path){return {path:await realpath(path),size:(await stat(path)).size}},
 async call(name,args){
  if(name==='workspace_refactor'){
   assert.equal(args.verify,false)
   assert.ok(args.operations.every(op=>op.type==='replace'&&op.expectedSha256))
   return projectFileCall(name,args)
  }
  assert.equal(args.path,file('app-debug.apk'))
  if(name==='apk_case')return {sha256:sha('apk fixture'),manifest:{packageName:'app.demo.debug',versionCode:'12',versionName:'2.2'}}
  assert.equal(name,'apk_resources')
  if(args.query==='assets/guide.txt')return {items:[{name:args.query,size:Buffer.byteLength(guide),
   crc32:crc32(guide).toString(16).padStart(8,'0'),packed:7}]}
  if(args.query==='res/layout/main.xml')return {items:[{name:args.query,size:200,packed:140,crc32:'0f000aaa'}]}
  return {items:[]}
 }
}
const call=(name,args,context=ctx)=>reviewCall(name,{root,...args},context)
const change=(action,args,context)=>call('change_set',{action,...args},context)
const author=(action,args,context)=>call('tool_author',{action,...args},context)
try{
 assert.deepEqual(reviewTools.map(t=>t.name),['code_review_map','change_set','tool_author'])
 await mkdir(other)
 await put(name1,base)
 await put(name2,guide)
 const gradle='app/build.gradle.kts',layout='app/src/main/res/layout/main.xml',missing='app/src/main/res/xml/absent.xml'
 await put(gradle,'android {\n namespace = "app.demo"\n applicationId "app.demo.debug"\n applicationIdSuffix ".debug"\n}\n')
 await put(layout,'<LinearLayout/>')
 await put(missing,'<data/>')
 await put('app-debug.apk','apk fixture')
 const metadata={applicationId:'app.demo.debug',variantName:'debug',elements:[{versionCode:12,versionName:'2.2',outputFile:'app-debug.apk'}]}
 await put('output-metadata.json',JSON.stringify(metadata))
 const request={files:[name1,name2,gradle,layout,missing],apkPath:'app-debug.apk',metadataPath:'output-metadata.json'}
 const report=await call('code_review_map',request)
 assert.equal(report.metadata.matched,true)
 const [source,asset,build,compiled,unmapped]=report.files
 assert.equal(source.sha256,sha(base))
 assert.equal(source.literals[0].value,'app.demo')
 assert.equal(source.literals[0].equalsApkId,false)
 assert.deepEqual(build.literals.map(l=>l.equalsApkId),[false,true,null])
 assert.equal(asset.status,'same_size_and_crc')
 assert.equal(asset.sourceSet,'debug')
 assert.equal(compiled.status,'different_bytes')
 assert.equal(unmapped.status,'unmatched')
 metadata.elements[0].versionCode=9
 await put('output-metadata.json',JSON.stringify(metadata))
 assert.equal((await call('code_review_map',request)).metadata.matched,false)
 assert.equal((await call('code_review_map',{files:[name2]})).files[0].status,'no_apk')
 await assert.rejects(call('code_review_map',request,{...ctx,async call(name,args){
  if(name==='apk_resources')await put('app-debug.apk','new package')
  return ctx.call(name,args)
 }}),/APK changed/)
 await symlink(file(name1),file('link'))
 for(const paths of [['link'],['.env'],['../alpha/'+name1],[name1,name1],[file(name1)],[]]){
  await assert.rejects(call('code_review_map',{files:paths}))
 }
 await assert.rejects(call('code_review_map',{files:[name1],unknown:true}))
 await assert.rejects(call('code_review_map',request,{...ctx,signal:AbortSignal.abort()}),{name:'AbortError'})
 const edit={path:name1,group:'ui',find:'Hello',replace:'你好',expectedSha256:source.sha256}
 const guideEdit={path:name2,group:'docs',find:'中文',replace:'',expectedSha256:asset.sha256}
 const changes=[edit,guideEdit]
 const preview=await change('preview',{changes})
 assert.deepEqual(preview.allowed,['ui','docs'])
 assert.equal(preview.files[0].line,2)
 assert.equal(await read(name1),base)
 const {planId}=preview
 await assert.rejects(change('apply',{root:other,planId}),/unexpired/)
 await assert.rejects(change('apply',{planId,groups:['absent']}),/blocked/)
 await assert.rejects(change('apply',{planId},{...ctx,signal:AbortSignal.abort()}),{name:'AbortError'})
 assert.equal((await change('apply',{planId,groups:['ui']})).verified,true)
 assert.equal(await read(name1),base.replace('Hello','你好'))
 assert.equal(await read(name2),guide)
 await assert.rejects(change('apply',{planId,groups:['ui']}),/unapplied/)
 assert.equal((await change('apply',{planId,groups:['docs']})).ok,true)
 assert.equal(await read(name2),'指南\n')
 assert.equal((await change('verify',{planId})).verified,true)
 await put(name1,'external change')
 await assert.rejects(change('rollback',{planId}),/Source changed/)
 assert.equal(await read(name2),'指南\n')
 assert.equal((await change('verify',{planId})).verified,false)
 await put(name1,base.replace('Hello','你好'))
 assert.equal((await change('rollback',{planId})).verified,true)
 assert.equal(await read(name1),base)
 assert.equal(await read(name2),guide)
 await assert.rejects(change('preview',{changes:[edit,edit]}),/one edit/)
 await assert.rejects(change('preview',{changes:[{...edit,expectedSha256:'abc'}]}),/SHA-256/)
 assert.deepEqual((await change('preview',{changes:[{...edit,find:'l'}]})).blocked,['ui'])
 const subset=await change('preview',{changes:[edit,{...guideEdit,expectedSha256:sha('other')}]})
 assert.deepEqual(subset.allowed,['ui'])
 assert.equal(subset.files[1].conflict,'stale_source')
 await assert.rejects(change('apply',{planId:subset.planId}),/explicitly/)
 assert.equal((await change('verify',{planId:subset.planId,groups:['ui']})).verified,true)
 const blocked=await change('preview',{changes:[edit,{...guideEdit,group:'ui',find:'missing'}]})
 assert.equal(blocked.planId,undefined)
 await put(name2,'changed after preview')
 await assert.rejects(change('apply',{planId}),/Source changed/)
 assert.equal(await read(name1),base)
 await put(name2,guide)
 const racing=await change('preview',{changes})
 await assert.rejects(change('apply',{planId:racing.planId},{...ctx,async call(name,args){
  await put(name2,'concurrent edit')
  return projectFileCall(name,args)
 }}),/stale source/)
 assert.equal(await read(name1),base)
 assert.equal(await read(name2),'concurrent edit')

 const {manifest}=await author('example')
 const save=m=>put(manifestPath,JSON.stringify(m))
 await save(manifest)
 const checked=await author('validate',{manifestPath})
 assert.equal(checked.passed,1)
 const publication={manifestPath,revision:checked.revision}
 const invoke={name:manifest.name,input:{title:'  三  '}}
 const toggle={name:manifest.name,revision:publication.revision}
 await assert.rejects(author('publish',{...publication,revision:sha('other')}),/validate/)
 await author('publish',publication)
 await assert.rejects(author('publish',publication),/already/)
 assert.deepEqual((await author('run',invoke)).output,{label:'三',length:1})
 assert.deepEqual((await author('list')).items,[{...toggle,enabled:true}])
 assert.deepEqual((await author('list',{root:other})).items,[])
 await assert.rejects(author('run',{...invoke,root:other}),/missing/)
 await assert.rejects(author('disable',{...toggle,revision:sha('wrong')}),/revision/)
 await author('disable',toggle)
 await assert.rejects(author('run',invoke),/disabled/)
 await author('enable',toggle)
 assert.deepEqual((await author('run',invoke)).output,{label:'三',length:1})
 for(const input of [{title:42},{title:'ok',extra:'no'},{title:'z'.repeat(4097)},null,[]]){
  await assert.rejects(author('run',{...invoke,input}))
 }
 for(const alter of [m=>m.name='fs_write',m=>m.bindings[0].ops=['eval'],m=>m.bindings[0].ops=['abs'],
  m=>m.bindings[0].ops=[],m=>m.bindings[0].from='constructor',m=>m.bindings[0].to='__proto__',
  m=>m.bindings.push(m.bindings[0]),m=>m.samples[0].expected.length=500,m=>m.samples=[],
  m=>m.command='never executed',m=>m.output.label='array']){
  const changed=structuredClone(manifest)
  alter(changed)
  await save(changed)
  await assert.rejects(author('validate',{manifestPath}))
 }
 await save(manifest)
 await assert.rejects(author('validate',{manifestPath},{...ctx,tools:[{name:manifest.name}]}),/reserved/)
 await assert.rejects(author('validate',{manifestPath:'link'}),/Symlinks/)
 await assert.rejects(author('validate',{manifestPath:'../alpha/'+manifestPath}),/relative/)
 console.log('Project review, grouped journal changes, concurrent edits, rollback and declarative tool isolation passed')
}finally{
 for(const [key,value] of prior)if(value===undefined)delete process.env[key];else process.env[key]=value
 await rm(temp,{recursive:true,force:true})
}
