#!/usr/bin/env node
// Run in a disposable HOME. Includes a first-generation database and a
// fresh Node process to check upgrade, persistence and scope boundaries.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp,mkdir,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { projectCall,projectTools } from './dsh-lab-project.mjs'
import { mobileDispatchToolCall } from './dsh-mobile-toolbox-mcp.mjs'

const original=process.env.HOME
const home=await mkdtemp(join(tmpdir(),'dsh-lab-memory-'))
process.env.HOME=home
const dir=join(home,'.dsh-android-lab')
const database=join(dir,'project-v1.sqlite')
const run=(name,args)=>projectCall(name,{project:'phone',...args})
const save=args=>run('memory_store',args)
const recall=args=>run('memory_recall',args)
const guard=args=>run('context_guard',args)
const checkpoint=args=>run('project_checkpoint',args)
const note={key:'rule',text:'只在自己的测试机执行。',source:'用户说明 📌',pinned:true}
try{
 await mkdir(dir)
 const old=new DatabaseSync(database)
 old.exec('CREATE TABLE notes(project TEXT,key TEXT,note TEXT,source TEXT,updated INTEGER,model TEXT,vec TEXT,PRIMARY KEY(project,key))')
 old.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?)').run('phone','v1','压缩上下文失败后恢复上一个检查点','旧记录',123,null,null)
 old.close()

 const legacy=(await recall({query:'上下文压缩'})).results[0]
 assert.equal(legacy.key,'v1')
 assert.equal(legacy.lexical,0)
 assert.ok(legacy.localCosine>0)
 assert.equal(legacy.source,'旧记录')
 assert.equal(legacy.updated,123)
 assert.equal((await recall({project:'other',query:'上下文压缩'})).total,0)

 const startup={key:'bench',text:'Cold startup benchmarks on Android',source:'metrics.csv#2',aliases:['冷启动','cold start','Café','⚙️']}
 const saved=await save(startup)
 assert.equal(saved.localModel,'char-ngram-v1')
 assert.ok(saved.localDimensions>0)
 const zh=(await recall({query:'冷启动'})).results[0]
 assert.equal(zh.source,startup.source)
 assert.equal(zh.matchedAlias,'冷启动')
 assert.equal(zh.revision,saved.revision)
 for(const query of ['ＣＯＬＤ　ＳＴＡＲＴ','CAFE\u0301','⚙️','startap benhmark','android startup cold']){
  assert.equal((await recall({query})).results[0].key,'bench')
 }
 assert.equal((await recall({query:'contraband'})).total,0)
 assert.equal((await recall({query:'" OR *'})).total,0)
 const db=new DatabaseSync(database)
 const indexed=db.prepare('SELECT length(features) AS bytes FROM local_index WHERE project=? AND key=?').get('phone','bench')
 assert.equal(indexed.bytes,4*saved.localDimensions)
 db.close()
 await assert.rejects(save({...startup,aliases:new Array(9).fill('x')}),/too many/)
 assert.equal((await recall({query:'冷启动'})).total,1)

 const embedded={key:'vec',text:'测试编译器工具链',source:'build.md',vector:[3,4],model:'external'}
 await save(embedded)
 assert.equal((await recall({model:'external',vector:[3,4]})).results[0].cosine,1)
 assert.equal((await recall({model:'other',vector:[3,4]})).total,0)
 assert.equal((await recall({model:'external',vector:[3,4,5]})).total,0)
 assert.equal((await recall({model:'other',vector:[3,4],query:'测试编译器'})).results[0].cosine,null)
 await assert.rejects(recall({model:'external',vector:[NaN,5]}),/invalid vector/)
 await save({...embedded,text:'编译记录已更换',model:undefined,vector:undefined})
 assert.equal((await recall({model:'external',vector:[3,4]})).total,0)

 const pin=await save(note)
 assert.equal((await recall({pinnedOnly:true})).total,1)
 assert.equal((await guard({summary:''})).missing[0].key,'rule')
 assert.equal((await guard({summary:note.text})).missing.length,0)
 assert.deepEqual((await guard({summary:note.text,keys:['rule','unknown']})).unknown,['unknown'])
 await assert.rejects(save({...note,pinned:false}),/requires ifRevision/)
 await assert.rejects(save({key:note.key,forget:true}),/requires ifRevision/)
 await assert.rejects(save({...note,ifRevision:'0'.repeat(64)}),/revision mismatch/)
 await assert.rejects(save({...note,ifRevision:pin.revision,source:''}))
 assert.equal((await recall({key:'rule'})).results[0].revision,pin.revision)
 await assert.rejects(checkpoint({action:'save',summary:'试验',keys:['missing']}),/unknown note/)
 await assert.rejects(checkpoint({action:'save',summary:'a'.repeat(32769)}))
 await assert.rejects(checkpoint({action:'save',summary:'s',nextSteps:new Array(13).fill('next')}))
 const savedCheckpoint=await checkpoint({action:'save',summary:'复核启动时间',keys:['bench','v1','v1'],nextSteps:['核对测试设备']})
 const {id}=savedCheckpoint
 assert.equal(savedCheckpoint.references,3)
 assert.equal((await checkpoint({action:'list'})).checkpoints.length,1)
 assert.equal((await checkpoint({project:'other',action:'list'})).checkpoints.length,0)
 await assert.rejects(checkpoint({project:'other',action:'preview',id}),/unknown checkpoint/)
 assert.equal((await checkpoint({action:'forget',project:'other',id})).forgotten,false)
 const preview=await checkpoint({action:'preview',id})
 assert.ok(preview.preview&&!preview.needsReview)
 assert.deepEqual(preview.nextSteps,['核对测试设备'])
 const newer=await save({...note,text:'更新后的自测约束',ifRevision:pin.revision,pinned:undefined})
 assert.ok(newer.pinned)
 await assert.rejects(save({...note,ifRevision:pin.revision,forget:true}),/revision mismatch/)
 await save({key:'bench',forget:true})
 await save({key:'new',source:'new source',pinned:true,text:'🧪'.repeat(620)})
 assert.ok(!(await recall({query:'冷启动'})).results.some(x=>x.key==='bench'))
 const changes=await checkpoint({action:'preview',id})
 assert.equal(changes.needsReview,true)
 const states=Object.fromEntries(changes.references.map(item=>[item.key,item.state]))
 assert.deepEqual(states,{rule:'changed',v1:'unchanged',bench:'missing',new:'new_pin'})
 const long=changes.references.find(x=>x.key==='new')
 assert.ok(long.truncated)
 assert.equal(long.text,'🧪'.repeat(600))
 assert.ok(!JSON.stringify(changes).includes('metrics.csv'))

 const moduleUrl=new URL('./dsh-lab-project.mjs',import.meta.url).href
 const script='import {projectCall} from '+JSON.stringify(moduleUrl)+';console.log(JSON.stringify(await projectCall("project_checkpoint",'+JSON.stringify({project:'phone',action:'preview',id})+')))'
 const reopened=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8'}))
 assert.deepEqual(reopened,changes)
 assert.equal((await save({key:note.key,ifRevision:newer.revision,forget:true})).forgotten,true)
 assert.equal((await checkpoint({action:'forget',id})).forgotten,true)
 await assert.rejects(checkpoint({action:'preview',id}),/unknown checkpoint/)

 for(let i=0;i<16;i++){
  await save({project:'limits',key:'k'+i,text:'fact',source:'manual',pinned:true})
  await checkpoint({project:'limits',action:'save',summary:'state '+i})
 }
 await assert.rejects(save({project:'limits',key:'k16',text:'fact',source:'manual',pinned:true}),/16 pins/)
 await assert.rejects(checkpoint({project:'limits',action:'save',summary:'full'}),/16 checkpoints/)
 assert.ok(projectTools.some(t=>t.name==='project_checkpoint'))
 const route=await mobileDispatchToolCall({name:'project_checkpoint',arguments:{action:'list',project:'limits'}})
 assert.equal(route.structuredContent.checkpoints.length,16)
 console.log('PASS: legacy memory, Unicode and typo recall, aliases, citations, model isolation, pin protection, bounded checkpoint preview and restart')
}finally{
 if(original===undefined)delete process.env.HOME
 else process.env.HOME=original
 await rm(home,{recursive:true,force:true})
}
