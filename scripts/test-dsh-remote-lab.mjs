#!/usr/bin/env node
// Offline fixtures and a recording adapter. No CLI invocation or network.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {remoteTools,remoteCall} from './dsh-remote-lab.mjs'

const folder=await mkdtemp(join(tmpdir(),'dsh-remote-'))
const home=process.env.HOME
process.env.HOME=folder
const repo='sample/dsh',profile='my-dsh'
const pin={id:456,full_name:repo,permissions:{push:true}}
const head='f'.repeat(40)
const branch='feat/android-analysis-workbench'
const run={id:45,path:'.github/workflows/build-arm64-dsh.yml',run_number:89,run_attempt:2,head_sha:head,
 repository:{...pin},status:'in_progress',name:'private'}
const jobs=[{id:504,run_id:45,name:'native-runtime',steps:[{number:4,conclusion:'failure',name:'private'}]}]
const blob='local-zip',digest=createHash('sha256').update(blob).digest('hex')
const artifacts=[{id:3,workflow_run:{id:45},name:'DSH-ARM64-APK-89',size_in_bytes:blob.length,digest:'sha256:'+digest}]
const logs={504:'##[warning] private\nerror: unresolved reference: private\nSUCCESS'}
const evidencePath=join(folder,'build.json'),path=join(folder,'archive.zip')
const calls=[]
let failure=false,unknown=false,tip=head
const ctx={
 checkedPath:async path=>({path}),
 async runProcess(command,args,opts){
  assert.equal(command,'gh')
  assert.deepEqual(args.slice(0,4),['api','--hostname','github.com','--method'])
  assert.ok(opts.timeoutMs>0&&opts.maxOutputBytes<=1048576)
  calls.push(args)
  const endpoint=args[5]
  assert.ok(endpoint.startsWith('repos/'+repo))
  const route=endpoint.slice(6+repo.length)
  if(failure)return {exitCode:1,stderr:'private'}
  if(args[4]==='POST')return unknown?{timedOut:true,stderr:'private'}:{exitCode:0,stdout:''}
  assert.equal(args[4],'GET')
  const responses={
   '':pin,
   '/branches/feat%2Fandroid-analysis-workbench':{name:branch,commit:{sha:tip}},
   '/actions/runs/45':run,
   '/actions/workflows/build-arm64-dsh.yml/runs?per_page=20':{workflow_runs:[run]},
   '/actions/runs/45/jobs?per_page=100':{jobs},
   '/actions/runs/45/artifacts?per_page=100':{artifacts},
   '/actions/jobs/504/logs':logs[504]
  }
  assert.ok(Object.hasOwn(responses,route))
  const value=responses[route]
  return {exitCode:0,stdout:typeof value==='string'?value:JSON.stringify(value)}
 }
}
const p=a=>remoteCall('remote_profile',a,ctx)
const b=a=>remoteCall('remote_build',a,ctx)
const live=(action,extras)=>b({action,profile,runId:45,...extras})
const dispatch=confirm=>b({action:'dispatch',profile,workflow:'arm64',...(confirm?{confirm}:{})})
const posted=()=>calls.filter(c=>c[4]==='POST')
try{
 assert.equal(remoteTools.length,2)
 await writeFile(evidencePath,JSON.stringify({run,jobs,artifacts,logs}))
 await writeFile(path,blob)
 const offline=(action,args)=>b({action,evidencePath,...args})
 const status=await offline('status')
 assert.equal(status.source,'offline-unverified')
 assert.deepEqual(status.jobs[0].failedSteps,[4])
 assert.ok(!JSON.stringify(status).includes('private'))
 assert.equal((await offline('verify',{artifactId:3,path})).matches,true)
 await writeFile(path,'local-Zip')
 assert.equal((await offline('verify',{artifactId:3,path})).matches,false)
 const page=await offline('log',{jobId:504,limit:2})
 assert.equal(page.nextOffset,2)
 assert.deepEqual(page.entries[1],{line:2,tags:['compiler','error']})
 assert.ok(!JSON.stringify(page).includes('private'))
 await assert.rejects(offline('log',{jobId:333}),/jobId/)
 await assert.rejects(offline('status',{runId:66}),/Wrong run/)
 await assert.rejects(offline('cancel'),/Offline/)
 await assert.rejects(offline('dispatch'),/Offline/)
 await assert.rejects(p({action:'register',profile:'../test',repo}),/Invalid/)
 await assert.rejects(p({action:'register',profile,repo:'https://example.org'}),/Invalid/)
 await assert.rejects(b({action:'status',runId:45,command:'unwanted'}),/Invalid/)
 assert.equal(calls.length,0)
 assert.equal((await p({action:'register',profile,repo})).id,456)
 await assert.rejects(p({action:'register',profile,repo}),/exists/)
 assert.equal((await p({action:'list'})).profiles.length,1)
 assert.equal((await p({action:'check',profile})).repo,repo)
 pin.id=111
 await assert.rejects(live('status'),/identity/)
 pin.id=456
 pin.permissions.push=false
 await assert.rejects(live('status'),/access/)
 pin.permissions.push=true
 assert.equal((await b({action:'runs',profile,workflow:'arm64'})).runs[0].runId,45)
 assert.equal((await live('status')).jobs[0].jobId,504)
 assert.equal((await live('artifacts')).artifacts[0].sha256,digest)
 const log=await live('log',{jobId:504,offset:2})
 assert.equal(log.nextOffset,null)
 assert.deepEqual(log.entries,[{line:3,tags:['success']}])
 failure=true
 await assert.rejects(live('status'),e=>e.message.includes('CLI')&&!e.message.includes('private'))
 failure=false
 const preview=await dispatch()
 assert.equal(preview.preview.publishRelease,false)
 assert.equal(posted().length,0)
 tip='a'.repeat(40)
 await assert.rejects(dispatch(preview.confirm),/expired/)
 tip=head
 const another=await dispatch()
 const results=await Promise.allSettled([dispatch(another.confirm),dispatch(another.confirm)])
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1)
 await assert.rejects(dispatch(preview.confirm),/consumed/)
 assert.equal(posted().length,1)
 assert.deepEqual(posted()[0].slice(5),['repos/'+repo+'/actions/workflows/build-arm64-dsh.yml/dispatches','-f','ref='+branch,'-F','inputs[publish_release]=false'])
 const cancel=await live('cancel')
 assert.equal(cancel.requiresApproval,true)
 unknown=true
 await assert.rejects(live('cancel',{confirm:cancel.confirm}),/outcome unknown/)
 await assert.rejects(live('cancel',{confirm:cancel.confirm}),/consumed/)
 assert.equal(posted().length,2)
 assert.equal(posted()[1][5],'repos/'+repo+'/actions/runs/45/cancel')
 run.status='completed'
 await assert.rejects(live('cancel'),/not cancellable/)
 run.path='.github/workflows/unrelated.yml'
 await assert.rejects(live('status'),/unsupported/)
 const abort=new AbortController()
 abort.abort()
 await assert.rejects(remoteCall('remote_build',{action:'status',evidencePath},{...ctx,signal:abort.signal}),{name:'AbortError'})
 await p({action:'remove',profile})
 assert.equal((await p({action:'list'})).profiles.length,0)
 await assert.rejects(live('status'),/profile/)
 console.log('Remote CI profile identity, offline evidence, filtered pages, ZIP checks and single-use requests passed')
}finally{
 if(home===undefined)delete process.env.HOME
 else process.env.HOME=home
 await rm(folder,{recursive:true,force:true})
}
