// Exercise the actual scanner/selected-package pipeline rather than just
// helper functions. Mock the exact pinned source seams in minimal packages.
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
const prefix=await mkdtemp(join(tmpdir(),'dsh-network-patches-'))
const manager='@deepseek-ai/dsh-plugin-manager',retry='@deepseek-ai/dsh-llm-retry'
try{
 for(const [name,source] of [
 [manager,`const config={inspectTimeoutMs: z.number().step(1).min(1000).default(2e4),versionLookupConcurrency: z.number().step(1).min(1).default(4)};
async function viewProfilePackage(dir, spec, options) {
  return ["view",spec,"--config.fetch-retries=0"];
}
async function install(args) {
  const beforeDependencies={}, installedBefore=new Map(), exemptions={}, preflight=[], incompatible=[];
  function namedSpecs() {return [];}
  function parseInstallSpec() {}
  function evaluatePluginCompatibility() {}
  function incompatiblePlugin() {}
  async function rejected() {}
  if (preflight.length > 0) return await rejected(preflight, "nothing was installed");
}
`],
 [retry,`async function recover(agent,turn,step,failure,provider,policy,policyKey,retry,retryId,signal) {
 let delayMs=500;
 return backoff(agent, turn, step, failure, provider, policy, policyKey, retry, retryId, delayMs, signal);
}`]
 ]){
  const p=join(prefix,'lib/node_modules',name)
  await mkdir(join(p,'lib'),{recursive:true})
  await writeFile(join(p,'package.json'),JSON.stringify({name,type:'module',version:'0.2.2-rc.5'}))
  await writeFile(join(p,'lib/index.js'),source)
 }
 const patch=()=>spawnSync(process.execPath,['scripts/android-runtime-patch.mjs',prefix],{
  cwd:new URL('..',import.meta.url).pathname,encoding:'utf8',
  env:{...process.env,DSH_TARGET_VERSION:'0.2.2-rc.5',DSH_COMPAT_ONLY_PACKAGES:[manager,retry].join(',')}
 })
 const a=patch()
 assert.equal(a.status,0,a.stderr)
 assert.equal(JSON.parse(a.stdout).patches.filter(x=>x.status==='patched').length,3)
 const m=await readFile(join(prefix,'lib/node_modules',manager,'lib/index.js'),'utf8')
 assert.match(m,/DSH Android compat: preflight untouched incompatible plugins/)
 assert.match(m,/DSH Android compat: bounded pnpm registry metadata queries/)
 const n=await readFile(join(prefix,'lib/node_modules',retry,'lib/index.js'),'utf8')
 assert.match(n,/DSH_ANDROID_TRANSIENT_BACKOFF_V1/)
 const b=patch()
 assert.equal(b.status,0,b.stderr)
 assert.equal(JSON.parse(b.stdout).patches.filter(x=>x.status==='already').length,3)
 await rm(join(prefix,'lib/node_modules',retry),{recursive:true,force:true})
 const missing=patch()
 assert.notEqual(missing.status,0)
 assert.match(missing.stderr,/mandatory package not found/)
 console.log('[OK] Actual package scanner applies all three network/install patches, reruns idempotently, rejects missing dependency')
}finally{await rm(prefix,{recursive:true,force:true})}
