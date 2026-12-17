import assert from 'node:assert/strict'
import {androidRegistryViewPolicy, patchPluginRegistryNetwork} from './android-plugin-registry-patch.mjs'

const original = ['--config.fetch-retries=0']
assert.deepEqual(androidRegistryViewPolicy({timeoutMs:30000},false).flags,original)
assert.deepEqual(androidRegistryViewPolicy({timeoutMs:NaN},true).flags,original)
for (const budget of [2000,5000,6000,12000,15999,16000,20000,30000,60000]) {
  const {flags,env}=androidRegistryViewPolicy({timeoutMs:budget},true)
  assert.deepEqual(flags,[])
  const value=name=>Number(env['pnpm_config_'+name])
  assert.ok(value('fetch_retries')<=1)
  assert.ok((value('fetch_retries')+1)*value('fetch_timeout')+
    value('fetch_retries')*value('fetch_retry_maxtimeout')<budget)
}
assert.deepEqual(androidRegistryViewPolicy({timeoutMs:30000},true).env,{
  pnpm_config_fetch_retries:'1',pnpm_config_fetch_timeout:'11000',
  pnpm_config_fetch_retry_mintimeout:'1000',pnpm_config_fetch_retry_maxtimeout:'1000',
})

// Match the unminified published bundle shape; CI also applies the patch to
// the real locked dependency to catch upstream changes.
const fixture=`
const z={number:()=>({step:()=>({min:()=>({default:x=>x})})})}
const config={
 inspectTimeoutMs: z.number().step(1).min(1e3).default(2e4),
 versionLookupConcurrency: z.number().step(1).min(1).default(4),
}
async function viewProfilePackage(dir, spec, options) {
  return {dir, argv:[...options.args ?? [], "view",spec,...options.fields,"--json",
    ...(options.registry ? ["--registry="+options.registry] : []), "--config.fetch-retries=0"],
    env: options.env, timeout: options.timeoutMs, signal: options.signal}
}
async function installPackage(dir, spec, options) {
  return ["add",spec,"--config.fetch-retries=0"]
}
export {config,viewProfilePackage,installPackage}
`
const patched=patchPluginRegistryNetwork(fixture)
assert.equal(patchPluginRegistryNetwork(patched),patched)
assert.throws(()=>patchPluginRegistryNetwork(fixture.replace('viewProfilePackage','renamed')),/anchor changed/)
assert.throws(()=>patchPluginRegistryNetwork(fixture.replace('default(2e4)','default(100)')),/anchor changed/)
const prev=process.env.DSH_ANDROID_STANDALONE
try {
 for (const android of [false,true]) {
  process.env.DSH_ANDROID_STANDALONE=android?'1':'0'
  const mod=await import('data:text/javascript;base64,'+Buffer.from(patched+'\n// '+android).toString('base64'))
  assert.equal(mod.config.inspectTimeoutMs,android?30000:20000)
  assert.equal(mod.config.versionLookupConcurrency,android?2:4)
  const controller=new AbortController()
  const opts={fields:['versions'],args:['--custom'],registry:'https://private.example.invalid/',
    env:{HTTPS_PROXY:'http://existing-proxy.invalid:1234',CUSTOM:'keep'},timeoutMs:mod.config.inspectTimeoutMs,signal:controller.signal}
  const result=await mod.viewProfilePackage('/profile','@scope/package',opts)
  assert.deepEqual(result.argv,['--custom','view','@scope/package','versions','--json',
   '--registry='+opts.registry,...androidRegistryViewPolicy(opts,android).flags])
  assert.deepEqual(result.env,androidRegistryViewPolicy(opts,android).env)
  assert.equal(result.env.HTTPS_PROXY,opts.env.HTTPS_PROXY)
  assert.equal(opts.env.pnpm_config_fetch_timeout,undefined)
  assert.equal(result.signal,controller.signal)
  assert.equal(result.timeout,opts.timeoutMs)
  assert.deepEqual(await mod.installPackage('/profile','package',opts),['add','package',...original])
 }
} finally {
 if(prev===undefined) delete process.env.DSH_ANDROID_STANDALONE
 else process.env.DSH_ANDROID_STANDALONE=prev
}
console.log('[OK] Android registry deadline/retry budget, desktop parity, custom source/env, cancellation and mutation isolation')

// Run against a real pnpm when requested. Never contact an external registry:
// a local test endpoint refuses the first request, then returns valid metadata.
if(process.argv.includes('--real-pnpm')){
  const {createServer}=await import('node:http')
  const {mkdtemp,writeFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {spawn}=await import('node:child_process')
  const home=await mkdtemp(join(tmpdir(),'dsh-registry-test-'))
  let requests=0
  const server=createServer((req,res)=>{
    if(req.url!=='/dsh-network-fixture'){res.writeHead(404).end();return}
    requests++
    res.setHeader('Content-Type','application/json')
    if(requests===1){res.writeHead(503).end(JSON.stringify({error:'temporary outage'}));return}
    res.end(JSON.stringify({name:'dsh-network-fixture','dist-tags':{latest:'1.0.0'},
      versions:{'1.0.0':{name:'dsh-network-fixture',version:'1.0.0',dist:{tarball:'http://localhost/unused.tgz'}}}}))
  })
  try {
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
    const url='http://127.0.0.1:'+server.address().port+'/'
    await writeFile(join(home,'package.json'),JSON.stringify({name:'dsh-network-test',private:true}))
    const env={PATH:process.env.PATH,HOME:home,USERPROFILE:home,XDG_CACHE_HOME:home,
      npm_config_userconfig:join(home,'.npmrc'),pnpm_config_pm_on_fail:'ignore',
      NO_PROXY:'127.0.0.1,localhost',no_proxy:'127.0.0.1,localhost'}
    const policy=androidRegistryViewPolicy({timeoutMs:16000,env},true)
    const args=['view','dsh-network-fixture','version','--json','--registry='+url,
      ...policy.flags]
    const child=spawn(process.env.DSH_TEST_PNPM||'pnpm',args,{cwd:home,env:policy.env,stdio:['ignore','pipe','pipe']})
    let out='',err=''
    child.stdout.setEncoding('utf8').on('data',s=>out+=s)
    child.stderr.setEncoding('utf8').on('data',s=>err+=s)
    const timer=setTimeout(()=>child.kill('SIGKILL'),16000)
    let code
    try{code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)})}
    finally{clearTimeout(timer)}
    assert.equal(code,0,err+'\n'+out)
    assert.equal(JSON.parse(out),'1.0.0')
    assert.equal(requests,2,'pnpm must retry exactly once on transient 503')
    console.log('[OK] real pnpm recovered from a controlled HTTP 503 on its bounded retry')
  } finally {
    await new Promise(resolve=>server.close(resolve))
    await rm(home,{recursive:true,force:true})
  }
}
