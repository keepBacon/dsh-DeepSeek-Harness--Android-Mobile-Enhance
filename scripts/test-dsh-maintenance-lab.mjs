#!/usr/bin/env node
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,rm,stat,writeFile,readFile,symlink,unlink,utimes} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import {maintenanceCall,maintenanceTools} from './dsh-maintenance-lab.mjs'

const root=await mkdtemp(join(tmpdir(),'dsh-maintenance-'))
const oldHome=process.env.HOME
process.env.HOME=root
const lab=join(root,'.dsh-android-lab')
const store=join(lab,'maintenance-v1.sqlite')
const ctx={
 checkedPath:async path=>({path,size:(await stat(path)).size}),
 call:async name=>{assert.equal(name,'plugin_list');return {packages:[{name:'@example/plugin',version:'1.0.1',config:'hidden'}]}}
}
const id='events'
const ch=(name,a)=>maintenanceCall(name,a,ctx)
const pack=(action,args={})=>ch('pack_manager',{id,action,...args})
const repair=(action,args={})=>ch('repair_plan',{id,action,...args})
const consent=row=>({confirm:true,ifRevision:row.revision})
const json=async (name,obj)=>{
 const path=join(root,name+'.json'),data=JSON.stringify(obj)
 await writeFile(path,data)
 return {path,sha256:createHash('sha256').update(data).digest('hex')}
}
const fixture=(version,arch='any')=>json('file'+version,{id,version,arch,entries:{task:'本地'+version,count:0,ok:false}})
function update(fn){
 const db=new DatabaseSync(store)
 try{fn(db)}finally{db.close()}
}
try{
 assert.equal(maintenanceTools.length,4)
 assert.deepEqual((await pack('status')).slots,{})
 assert.deepEqual((await repair('preview')).damaged,[])
 await assert.rejects(stat(lab),{code:'ENOENT'})
 const file=join(root,'test.zip')
 execFileSync('python3',['-c',`import zipfile,sys
with zipfile.ZipFile(sys.argv[1],"w",compression=zipfile.ZIP_DEFLATED) as z:
 z.writestr("a","a"*50000)
 z.writestr("b","b"*64)`,file])
 const pages=join(lab,'pages')
 await mkdir(pages,{recursive:true})
 const old=join(pages,'a'.repeat(32))
 await writeFile(old,'123')
 await utimes(old,1,1)
 await symlink(old,join(pages,'c'.repeat(32)))
 await writeFile(join(pages,'b'.repeat(32)),'active')
 const guard=await ch('storage_guard',{path:file})
 assert.equal(guard.unpackedBytes,50064)
 assert.equal(guard.entries,2)
 assert.equal(guard.pages.reclaimableBytes,3)
 assert.equal(guard.pages.files,2)
 assert.equal(await readFile(old,'utf8'),'123')
 assert.equal((await ch('storage_guard',{unpackedBytes:2**44})).fits,false)
 await assert.rejects(ch('storage_guard',{path:file,unpackedBytes:1}),/Use path/)
 await assert.rejects(ch('storage_guard',{path:old}),/Missing ZIP/)
 await assert.rejects(ch('storage_guard',{unpackedBytes:-1}),/Invalid byte/)
 const a=await fixture('1'),b=await fixture('2',process.arch)
 const invalid=await fixture('0','not-an-arch')
 await assert.rejects(pack('stage',invalid),/architecture/)
 await assert.rejects(pack('stage',{...a,sha256:b.sha256}),/SHA-256/)
 assert.equal((await pack('verify',a)).matchesDigest,true)
 await symlink(a.path,store)
 await assert.rejects(pack('stage',a),/Invalid component/)
 await unlink(store)
 const first=await pack('stage',a)
 assert.equal(first.slots.staged.sha256,a.sha256)
 await assert.rejects(pack('stage',b),/confirmation/)
 await assert.rejects(pack('activate'),/confirmation/)
 await assert.rejects(pack('activate',{confirm:true}),/Revision/)
 await pack('activate',consent(first))
 assert.equal((await pack('lookup',{key:'ok'})).value,false)
 assert.equal((await pack('lookup',{key:'__proto__'})).found,false)
 const second=await pack('stage',b)
 await assert.rejects(pack('activate',consent(first)),/Revision/)
 const now=await pack('activate',consent(second))
 assert.equal(now.slots.active.version,'2')
 assert.equal(now.slots.previous.version,'1')
 const back=await pack('rollback',consent(now))
 assert.equal((await pack('lookup',{key:'task'})).value,'本地1')
 assert.equal(back.slots.previous.version,'2')
 await assert.rejects(repair('apply',consent(back)),/No damaged/)
 update(db=>db.prepare("UPDATE slots SET data=? WHERE id=? AND slot='active'").run(Buffer.from('damaged'),id))
 const plan=await repair('preview')
 assert.deepEqual(plan.damaged,['active'])
 assert.equal(plan.activeAfterRepair,'previous')
 await assert.rejects(repair('apply',consent(back)),/Revision/)
 await assert.rejects(pack('lookup',{key:'task'}),/damaged/)
 // Force a mid-write fault. SQLite must roll back all slots and the head.
 update(db=>db.exec("CREATE TRIGGER interrupt_repair BEFORE INSERT ON slots BEGIN SELECT RAISE(ABORT,'interrupted'); END"))
 await assert.rejects(repair('apply',consent(plan)),/interrupted/)
 assert.deepEqual(await repair('preview'),plan)
 update(db=>db.exec('DROP TRIGGER interrupt_repair'))
 const done=await repair('apply',consent(plan))
 assert.equal(done.undoAvailable,true)
 assert.equal((await pack('lookup',{key:'task'})).value,'本地2')
 await assert.rejects(repair('undo',consent(plan)),/Revision/)
 const undone=await repair('undo',consent(done))
 assert.deepEqual(undone.slots,plan.slots)
 assert.equal(undone.undoAvailable,false)
 const fixed=await repair('apply',consent(undone))
 update(db=>db.prepare("UPDATE slots SET data=? WHERE id=? AND slot='backup.active'").run(Buffer.from('changed'),id))
 const modified=await repair('preview')
 assert.equal(modified.backupDamaged,true)
 await assert.rejects(repair('undo',consent(modified)),/No repair backup/)
 assert.equal(fixed.slots.active.version,'2')
 assert.equal((await pack('lookup',{key:'task'})).value,'本地2')
 await assert.rejects(pack('apply',consent(undone)),/Invalid maintenance action/)
 await assert.rejects(pack('stage',{...a,id:'../bad'}),/Invalid dictionary/)
 const abort=new AbortController()
 abort.abort()
 await assert.rejects(maintenanceCall('pack_manager',{id,action:'status'},{...ctx,signal:abort.signal}),{name:'AbortError'})
 const one={name:'base',builtIn:true,provides:['chat']}
 const two={name:'@example/test',provides:['chat'],requires:['chat']}
 const before=await json('before',[one,two]),after=await json('after',[two,one])
 const report=await ch('extension_lab',{path:before.path,otherPath:after.path,safeMode:true})
 assert.equal(report.baseline.collisions,1)
 assert.deepEqual(report.baseline.conflicts[0].indices,[0,1])
 assert.equal(report.candidate.missingOrLate,1)
 assert.equal(report.simulation.collisions,0)
 assert.equal(report.totalChanges,2)
 assert.equal((await ch('extension_lab',{path:before.path,exclude:['base']})).simulation.missingOrLate,1)
 assert.ok(!JSON.stringify(await ch('extension_lab',{})).includes('hidden'))
 assert.equal((await readFile(before.path,'utf8')),JSON.stringify([one,two]))
 console.log('Maintenance lab: ZIP and cache estimates, offline slot integrity, rollback, injected repair fault, plugin simulations passed')
}finally{
 if(oldHome===undefined)delete process.env.HOME
 else process.env.HOME=oldHome
 await rm(root,{recursive:true,force:true})
}
