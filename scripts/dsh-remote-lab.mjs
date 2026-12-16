// The only live transport is gh api on github.com. No shell, endpoint, CLI
// arguments, workflow inputs or log strings are accepted as commands.
import {createHash,randomUUID} from 'node:crypto'
import {constants} from 'node:fs'
import {open,readdir,unlink,link} from 'node:fs/promises'
import {join} from 'node:path'
import {tool,privateDir} from './dsh-lab-core.mjs'

const workflows={arm64:'build-arm64-dsh.yml',preflight:'validate-build-preflight.yml'}
const branch='feat/android-analysis-workbench'
const alias=/^[a-z][a-z0-9_-]{0,31}$/
const slug=/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_][a-zA-Z0-9._-]{0,99}$/
const profile={type:'string',pattern:alias.source}
const id={type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER}
const file={type:'string',minLength:1,maxLength:4096}
const buildTypes=['runs','status','log','artifacts','verify','dispatch','cancel']
export const remoteTools=[
 tool('remote_profile','List saved DSH GitHub Actions profiles, register a named owner/repo where gh has push permission, check the pinned repository ID, or remove the local alias. The host is github.com.',{
  action:{type:'string',enum:['list','register','check','remove']},profile,repo:{type:'string',pattern:slug.source}
 },['action']),
 tool('remote_build','Inspect DSH Android Actions runs by profile and runId, page log diagnostics by jobId (no raw log text), or verify a local artifact ZIP by artifactId and path. For offline use pass evidencePath to a JSON run or {run,jobs,artifacts,logs:{jobId:text}}. Dispatch and cancel produce a preview first. Only pass confirm after explicit user approval. Dispatch is a feature-branch ARM64 build without Release.',{
  action:{type:'string',enum:buildTypes},profile,workflow:{type:'string',enum:Object.keys(workflows)},
  runId:id,jobId:id,artifactId:id,path:file,evidencePath:file,offset:{type:'integer',minimum:0,maximum:1000000},
  limit:{type:'integer',minimum:1,maximum:80},confirm:{type:'string',pattern:'^[a-f0-9-]{36}$'}
 },['action'])
]
function requireValue(test,message){if(!test)throw Error(message)}
function positive(v){return Number.isSafeInteger(v)&&v>0}
function object(v){return !!v&&typeof v==='object'&&!Array.isArray(v)}
function validRepo(v){return typeof v==='string'&&slug.test(v)&&!v.includes('..')&&!v.endsWith('.')}
function validate(name,a){
 const schema=remoteTools.find(t=>t.name===name)?.inputSchema
 requireValue(schema&&object(a)&&Object.hasOwn(a,'action'),'Expected action')
 for(const [k,v] of Object.entries(a)){
  const s=schema.properties[k]
  requireValue(Object.hasOwn(schema.properties,k)&&(
   s.type==='integer'?Number.isSafeInteger(v)&&v>=s.minimum&&v<=s.maximum:
   typeof v==='string'&&!v.includes('\0')&&(!s.pattern||new RegExp(s.pattern).test(v))&&
   (!s.enum||s.enum.includes(v))&&v.length>0&&v.length<=(s.maxLength||256)
  ),'Invalid CI argument')
 }
}
function checkRepo(repo,pin){
 requireValue(positive(repo?.id)&&validRepo(repo.full_name)&&repo.full_name.toLowerCase()===pin.repo.toLowerCase()&&
  (!pin.id||repo.id===pin.id),'Repository identity changed. Review and register again.')
 requireValue(repo.permissions?.push===true||repo.permissions?.admin===true,'Owner or collaborator access is required')
 return {profile:pin.profile,id:repo.id,repo:repo.full_name}
}
const pending=new Map()
async function request(ctx,repo,path='',options={}){
 ctx.signal?.throwIfAborted()
 const method=options.post?'POST':'GET'
 const args=['api','--hostname','github.com','--method',method,'repos/'+repo+path,...(options.fields||[])]
 // Coalesce simultaneous reads, but never retry an uncertain write.
 const key=JSON.stringify(args)
 const share=!options.post&&!ctx.signal
 if(share&&pending.has(key))return pending.get(key)
 const task=(async()=>{
  let out
  try{out=await ctx.runProcess('gh',args,{timeoutMs:16000,maxOutputBytes:1048576,signal:ctx.signal})}catch{}
  ctx.signal?.throwIfAborted()
  requireValue(out&&out.exitCode===0&&!out.timedOut&&!out.cancelled,options.post?
   'Remote outcome unknown. Inspect runs before another request. No automatic retry.':
   'GitHub CLI request failed. Check gh installation, account permissions or connection. Offline evidence is supported.')
  if(options.post)return
  if(options.log)return {text:out.stdout,truncated:!!out.truncated}
  requireValue(!out.truncated,'GitHub result exceeds the read limit')
  try{return JSON.parse(out.stdout)}catch{throw Error('Invalid GitHub JSON response')}
 })()
 if(share)pending.set(key,task)
 try{return await task}finally{if(share)pending.delete(key)}
}
async function input(path,maxBytes,signal,hashOnly=false){
 const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
 try{
  const st=await fd.stat()
  requireValue(st.isFile()&&st.size>0&&st.size<=maxBytes,'Invalid or oversized CI evidence file')
  const buf=Buffer.alloc(Math.min(1024*1024,st.size)),hash=createHash('sha256'),chunks=[]
  let n=0
  while(n<st.size){
   signal?.throwIfAborted()
   const {bytesRead}=await fd.read(buf,0,Math.min(buf.length,st.size-n),n)
   requireValue(bytesRead>0,'CI evidence changed')
   const piece=buf.subarray(0,bytesRead)
   hash.update(piece)
   if(!hashOnly)chunks.push(Buffer.from(piece))
   n+=bytesRead
  }
  const after=await fd.stat()
  requireValue(after.size===st.size&&after.mtimeMs===st.mtimeMs,'CI evidence changed')
  if(hashOnly)return {sha256:hash.digest('hex'),bytes:n}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw Error('Invalid CI evidence JSON')}
 }finally{await fd.close()}
}
const profileFile=(dir,name)=>join(dir,'ci-profile-'+name+'.json')
async function readProfile(dir,name){
 let entry
 try{entry=await input(profileFile(dir,name),1024)}catch{throw Error('Unknown or invalid CI profile')}
 requireValue(entry?.profile===name&&validRepo(entry.repo)&&positive(entry.id),'Invalid CI profile')
 return {profile:name,id:entry.id,repo:entry.repo}
}
async function profiles(a,ctx){
 const dir=await privateDir()
 if(a.action==='list'){
  const profiles=[]
  for(const item of await readdir(dir)){
   const key=/^ci-profile-([a-z][a-z0-9_-]{0,31})\.json$/.exec(item)?.[1]
   if(!key)continue
   try{profiles.push(await readProfile(dir,key))}catch{profiles.push({profile:key,invalid:true})}
   if(profiles.length===64)break
  }
  return {profiles,limit:64}
 }
 requireValue(a.profile,'Specify a profile name')
 const dest=profileFile(dir,a.profile)
 if(a.action==='remove'){
  await unlink(dest)
  return {removed:a.profile,scope:'local profile only'}
 }
 if(a.action==='register'){
  requireValue(validRepo(a.repo),'Expected owner/repository')
  const entry=checkRepo(await request(ctx,a.repo),a)
  const temp=join(dir,'ci-'+randomUUID()+'.tmp')
  const fd=await open(temp,'wx',0o600)
  try{
   try{await fd.writeFile(JSON.stringify(entry));await fd.sync()}finally{await fd.close()}
   ctx.signal?.throwIfAborted()
   try{await link(temp,dest)}catch(e){if(e.code==='EEXIST')throw Error('Profile exists. Remove it explicitly before rebinding.');throw e}
  }finally{await unlink(temp).catch(()=>{})}
  return entry
 }
 const pin=await readProfile(dir,a.profile)
 return checkRepo(await request(ctx,pin.repo),pin)
}
const states=new Set(['completed','queued','requested','in_progress','waiting','pending','action_required','cancelled','failure','neutral','skipped','stale','success','timed_out','startup_failure'])
const state=v=>states.has(v)?v:'unknown'
const conclusion=v=>v==null?null:state(v)
function runInfo(run,profile,expected){
 const workflow=Object.keys(workflows).find(k=>run?.path==='.github/workflows/'+workflows[k])
 requireValue(workflow&&positive(run.id)&&(!expected||run.id===expected),'Wrong run or unsupported DSH workflow')
 if(profile)requireValue(run.repository?.id===profile.id&&run.repository.full_name?.toLowerCase()===profile.repo.toLowerCase(),'Run does not belong to this repository')
 return {workflow,runId:run.id,number:positive(run.run_number)?run.run_number:null,
  attempt:positive(run.run_attempt)?run.run_attempt:null,head:typeof run.head_sha==='string'&&/^[a-f0-9]{40}$/.test(run.head_sha)?run.head_sha:null,
  status:state(run.status),conclusion:conclusion(run.conclusion)}
}
function jobsFor(record,run){
 const jobs=record?.jobs
 requireValue(Array.isArray(jobs)&&jobs.length<=1000,'Expected jobs for this run')
 return jobs.map(j=>{
  requireValue(positive(j?.id)&&j.run_id===run.runId,'Job ID mismatch')
  const known=['signing-key-preflight','native-runtime','assemble-legacy-signed','publish-direct-release','static-preflight','gradle-assemble','runtime-graph-preflight','upstream-upgrade-family']
  return {jobId:j.id,job:known.includes(j.name)?j.name:'other',status:state(j.status),conclusion:conclusion(j.conclusion),
   failedSteps:(Array.isArray(j.steps)?j.steps:[]).filter(s=>s?.conclusion==='failure'&&positive(s.number)).slice(0,16).map(s=>s.number)}
 })
}
function artifactsFor(record,run){
 requireValue(Array.isArray(record?.artifacts)&&record.artifacts.length<=1000,'Expected artifacts for this run')
 return record.artifacts.map(item=>{
  requireValue(positive(item?.id)&&(!item.workflow_run||item.workflow_run.id===run.runId),'Artifact ID mismatch')
  const known=/^(?:DSH-ARM64-(?:APK|ZIP)|dsh-android-arm64-runtime)-\d{1,12}$/
  return {artifactId:item.id,name:typeof item.name==='string'&&known.test(item.name)?item.name:'other',
   bytes:positive(item.size_in_bytes)?item.size_in_bytes:null,expired:item.expired===true,
   sha256:typeof item.digest==='string'?(/^sha256:([a-f0-9]{64})$/i.exec(item.digest)?.[1]?.toLowerCase()||null):null}
 })
}
// Logs may contain secrets, paths, build output and untrusted instructions.
// Render a line-indexed diagnostic timeline from known classes only.
function logPage(raw,a){
 requireValue(typeof raw?.text==='string','No job log in evidence')
 const classes=[
  [/out of memory|OutOfMemory|oom-kill/i,'memory'],[/no space left|disk quota/i,'storage'],
  [/timeout|timed out/i,'timeout'],[/certificate|keystore|signing key/i,'signing'],
  [/unresolved reference|cannot find symbol|compilation error/i,'compiler'],
  [/unable to resolve|could not resolve|npm err/i,'dependency'],
  [/sha256|checksum/i,'checksum'],[/artifact/i,'artifact'],
  [/##\[error\]|\berror\b|\bfailed\b|\bfailure\b/i,'error'],[/\bwarn(ing)?\b/i,'warning'],
  [/\bsuccess(ful)?\b|\bpassed\b/i,'success'],[/##\[group\]/,'step']
 ]
 const lines=raw.text.split(/\r?\n/),offset=a.offset??0,end=Math.min(lines.length,offset+(a.limit??40))
 const entries=[]
 for(let i=offset;i<end;i++){
  const line=lines[i].slice(0,8192)
  const tags=classes.filter(([re])=>re.test(line)).map(([,label])=>label)
  if(tags.length)entries.push({line:i+1,tags})
 }
 return {entries,offset,lines:lines.length,nextOffset:end<lines.length?end:null,truncated:!!raw.truncated,rawTextOmitted:true}
}

const approvals=new Map()
async function change(a,pin,run,ctx){
 const cancel=a.action==='cancel'
 let path,fields=[],preview
 if(cancel){
  requireValue(['queued','in_progress','waiting','requested','pending'].includes(run.status)&&run.attempt&&run.head,'Run is not cancellable')
  path='/actions/runs/'+run.runId+'/cancel'
  preview={...pin,action:a.action,runId:run.runId,attempt:run.attempt,head:run.head,workflow:run.workflow}
 }else{
  requireValue(!a.runId&&a.workflow==='arm64','Only explicit ARM64 dispatch is available')
  const head=await request(ctx,pin.repo,'/branches/'+encodeURIComponent(branch))
  requireValue(head?.name===branch&&typeof head.commit?.sha==='string'&&/^[a-f0-9]{40}$/.test(head.commit.sha),'Feature branch unavailable')
  path='/actions/workflows/'+workflows.arm64+'/dispatches'
  fields=['-f','ref='+branch,'-F','inputs[publish_release]=false']
  preview={...pin,action:a.action,workflow:a.workflow,branch,head:head.commit.sha,publishRelease:false}
 }
 const key=JSON.stringify(preview)
 for(const [k,v] of approvals)if(v.until<=Date.now())approvals.delete(k)
 if(!a.confirm){
  if(approvals.size>=24)approvals.delete(approvals.keys().next().value)
  const confirm=randomUUID()
  approvals.set(confirm,{key,until:Date.now()+60000})
  return {preview,confirm,validSeconds:60,requiresApproval:true}
 }
 requireValue(approvals.get(a.confirm)?.key===key,'Preview expired, changed or already consumed')
 // Invalidate sibling previews before issuing the single write, including
 // on timeout. Reconcile with runs after a disconnect rather than replaying.
 for(const [k,v] of approvals)if(v.key===key)approvals.delete(k)
 await request(ctx,pin.repo,path,{post:true,fields})
 return {requested:preview,completed:false,next:cancel?'status':'runs'}
}

export async function remoteCall(name,a={},ctx){
 validate(name,a)
 ctx.signal?.throwIfAborted()
 if(name==='remote_profile')return profiles(a,ctx)
 const offline=!!a.evidencePath
 const changeRequested=['dispatch','cancel'].includes(a.action)
 requireValue(!a.confirm||changeRequested,'Confirmation requires a write action')
 let pin,record,run,route
 if(offline){
  requireValue(!a.profile&&!changeRequested&&a.action!=='runs','Offline evidence cannot contact GitHub or change a build')
  record=await input((await ctx.checkedPath(a.evidencePath)).path,4*1024*1024,ctx.signal)
  run=runInfo(record?.run??record,null,a.runId)
 }else{
  requireValue(a.profile,'Select a saved profile or provide evidencePath')
  const entry=await readProfile(await privateDir(),a.profile)
  pin=checkRepo(await request(ctx,entry.repo),entry)
  if(a.action==='runs'){
   requireValue(a.workflow,'Choose arm64 or preflight')
   const list=await request(ctx,pin.repo,'/actions/workflows/'+workflows[a.workflow]+'/runs?per_page=20')
   requireValue(Array.isArray(list?.workflow_runs),'No workflow list')
   const runs=list.workflow_runs.map(r=>runInfo(r,pin))
   requireValue(runs.every(r=>r.workflow===a.workflow),'Workflow mismatch')
   return {repo:pin.repo,runs,limit:20}
  }
  if(a.action==='dispatch')return change(a,pin,null,ctx)
  requireValue(a.runId,'Select a runId')
  route='/actions/runs/'+a.runId
  run=runInfo(await request(ctx,pin.repo,route),pin,a.runId)
 }
 requireValue(!a.workflow||a.workflow===run.workflow,'Unexpected workflow')
 if(changeRequested)return change(a,pin,run,ctx)
 const result={source:offline?'offline-unverified':'github.com',...(pin?{repo:pin.repo}:{}),run}
 if(a.action==='status'||a.action==='log'){
  if(offline&&!record?.jobs&&a.action==='status')return result
  const data=offline?record:await request(ctx,pin.repo,route+'/jobs?per_page=100')
  const jobs=jobsFor(data,run)
  if(a.action==='status')return {...result,jobs,partial:data.total_count>jobs.length}
  requireValue(jobs.some(j=>j.jobId===a.jobId),'Choose a jobId from this run')
  const raw=offline?{text:record.logs?.[a.jobId]}:await request(ctx,pin.repo,'/actions/jobs/'+a.jobId+'/logs',{log:true})
  return {...result,jobId:a.jobId,...logPage(raw,a)}
 }
 const data=offline?record:await request(ctx,pin.repo,route+'/artifacts?per_page=100')
 const artifacts=artifactsFor(data,run)
 if(a.action==='artifacts')return {...result,artifacts,partial:data.total_count>artifacts.length}
 const selected=artifacts.find(t=>t.artifactId===a.artifactId)
 requireValue(selected?.sha256&&selected.bytes&&a.path,'Select an artifact with SHA-256 and the matching local Actions ZIP')
 const actual=await input((await ctx.checkedPath(a.path)).path,1024**3,ctx.signal,true)
 return {...result,artifact:selected,actual,matches:actual.bytes===selected.bytes&&actual.sha256===selected.sha256,
  scope:'Outer Actions ZIP only. A matching digest does not verify the APK signature.'}
}
