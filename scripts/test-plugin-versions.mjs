import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as discovery from './plugin-discovery.mjs'
import * as api from './android-plugin-versions.mjs'

const before = '27dcc885af069d35671079140368b062c5ca698f'
const after = '1ba0f5ed42dba33a3f142786f0f1075f11529ace'
const name = 'dsh-providers-hub'
const version = '0.3.0-rc.19'
const pkg = {name,version,source:'github:iJetLi/dsh-providers-hub#' + before,update:'git'}
const target = {kind:'git',source:pkg.source,installed:version}
const latest = {name,version:'0.4.0-rc.9',dsh:{bundle:{}},peerDependencies:{core:'^0.3'}}
const valid = value => /^\d+\.\d+\.\d+/.test(value)
let now = 0
let calls = []
const reader = api.androidVersionReader(async (url,options) => {
  calls.push(url)
  assert.equal(options.redirect,'error')
  assert.equal(options.credentials,'omit')
  if (url.endsWith('/commits/HEAD')) return new Response(after)
  assert.ok(url.endsWith('/' + after + '/package.json'))
  return Response.json(latest)
}, () => now)
const check = signal => reader.read(name,target,undefined,undefined,signal,valid)
const breaker = new AbortController()
const cancelled = check(breaker.signal)
const results = Promise.all(Array.from({length:12}, () => check()))
breaker.abort()
await assert.rejects(cancelled)
const found = (await results)[0]
assert.deepEqual(found.detail(latest.version).answer,latest)
assert.deepEqual(found.listing.answer.versions,[latest.version])
await check()
assert.equal(calls.length,2)
now += 20001
await check()
assert.equal(calls.length,4)
const list = {...found.listing,installed:version}
assert.deepEqual(api.androidUpdateSource(pkg,list),{kind:'git',spec:pkg.source.replace(before,after)})
assert.equal(api.androidUpdateSource({...pkg,version:'1.0.0'},list),undefined)
assert.equal(api.androidUpdateSource(pkg,{...list,registry:'https://github.com/wrong/owner/commit/'+after}),undefined)
for (const source of ['github:a/b#main','https://user:pass@github.com/a/b#'+before,pkg.source+'&path:../hidden',pkg.source+'&other']) {
  assert.equal(api.androidCanList({...pkg,source}),false)
}
const sub = {...pkg,source:'git+https://github.com/iJetLi/dsh-providers-hub.git#path:pkg/x&'+before}
assert.equal(api.androidUpdateSource(sub,list).spec,sub.source.replace(before,after))
assert.equal(api.androidGithub(sub.source).file,'pkg/x/package.json')
assert.ok(api.androidChannel(version,{...latest,prerelease:true}))
assert.ok(!api.androidChannel('0.3.0',{...latest,prerelease:true}))
assert.ok(!api.androidChannel('0.3.0-beta.1',{...latest,prerelease:true}))
assert.ok(api.androidExpired({phase:'done',checkedAt:Date.now()-6000,list:{status:'refused'}}))
assert.ok(!api.androidExpired({phase:'checking'}))
let tries = 0
const flaky = api.androidVersionReader(async () => {
  if (!tries++) return new Response('',{status:403})
  return new Response(before)
})
assert.equal((await flaky.read(name,target)).status,'refused')
assert.deepEqual((await flaky.read(name,target)).listing.answer.versions,[])
for (const manifest of [{...latest,name:'other'},{...latest,version:'bad'}]) {
  const mismatch = api.androidVersionReader(async url => url.endsWith('HEAD') ? new Response(after) : Response.json(manifest))
  assert.equal((await mismatch.read(name,target,null,null,null,valid)).status,'refused')
}
let reads = 0
const registry = 'https://registry.npmjs.org/'
const versions = Object.fromEntries(Array.from({length:20}, (_,i) => ['1.0.'+i,{...latest,version:'1.0.'+i}]))
versions['1.0.0'] = { name, version:'1.0.0', dsh:{bundle:{}} }
const npm = api.androidVersionReader(async () => {
  reads++
  return Response.json({name,versions})
})
for (const [id,source] of [[name,'https://private.invalid/'],['@private/pkg',registry],[name,null]])
  assert.equal(await npm.read(id,{kind:'registry'},null,source),undefined)
assert.equal(reads,0)
const all = await npm.read(name,{kind:'registry'},null,registry)
for (const v of all.listing.answer.versions) assert.equal(all.detail(v).answer.version,v)
assert.deepEqual(all.detail('1.0.0').answer, versions['1.0.0'])
assert.deepEqual(all.detail('1.0.1').answer, versions['1.0.1'])
assert.equal(reads,1)
const oversized = api.androidVersionReader(async () => new Response('',{headers:{'content-length':'99999999'}}))
assert.equal(await oversized.read(name,{kind:'registry'},registry),undefined)
let count = 0, active = 0, peak = 0
const host = {
  getSnapshot: () => ({packages:[pkg,...Array(8).fill({update:'registry'}),{}, {update:'git'}]}),
  async checkVersions() {
    peak = Math.max(peak,++active)
    await new Promise(resolve=>setTimeout(resolve,1))
    active--
  }
}
await api.androidCheckAll(host,(i,total) => { assert.equal(i,++count); assert.equal(total,9) })
assert.equal(peak,2)
assert.equal(count,9)
// VC59 skipped the exact no-hash spec recorded by pnpm. Exercise it through
// discovery, source validation, the badge and the read-only version panel.
const floating = { name:'dsh-purge-safe', version:'2.0.5', source:'github:CallMeGuLab/dsh-purge-safe', installed:true, availability:'profile', official:false }
const remote = { name:floating.name, version:'3.0.0', dsh:{bundle:{patch:'bundle.yml'}} }
const manual = discovery.androidDiscoveryTarget(floating,floating,undefined,valid)
assert.equal(manual.manual,true)
assert.ok(api.androidCanList(floating))
assert.equal(api.androidUpdateSource(floating,{installed:floating.version}),undefined)
assert.equal(discovery.androidManual({...floating,official:true}),false)
assert.equal(discovery.androidManual({...floating,readOnlyReason:'management-required'}),false)
assert.equal(discovery.androidManual({...floating,availability:'installation'}),false)
for (const source of ['file:/path/x.zip','link:/path/x','file:../plugins/x']) {
  const local = {...floating,source}
  assert.equal(typeof discovery.androidDiscoveryTarget(local,floating,null,valid),'string')
  assert.deepEqual(discovery.androidDiscoveryTarget(local,floating,'CallMeGuLab/dsh-purge-safe',valid),manual)
  assert.deepEqual(discovery.androidDiscoveryTarget(local,{...floating,repository:{url:'git+https://github.com/CallMeGuLab/dsh-purge-safe.git',directory:'modules/a'}},null,valid).origin,
    {repo:'CallMeGuLab/dsh-purge-safe',file:'modules/a/package.json'})
}
for(const source of ['github:org/plugin#main','git@github.com:org/plugin.git','git+ssh://git@github.com/org/plugin.git#v1','https://github.com/org/plugin/archive/refs/heads/main.zip','https://codeload.github.com/org/plugin/tar.gz/main']) {
  assert.equal(discovery.androidRepository(source)?.repo,'org/plugin')
}
for(const bad of ['https://github.com.evil.invalid/a/b','https://user:secret@github.com/a/b','a/b#path:../x','https://localhost/dev/b','../b','a/..','a/b#path:%2e%2e','a//b']) {
  assert.equal(discovery.androidRepository(bad),undefined)
}
let requests = []
const mock = async url => {
  requests.push(url)
  assert.equal(url,'https://raw.githubusercontent.com/CallMeGuLab/dsh-purge-safe/HEAD/package.json')
  return Response.json(remote)
}
const readOnly = api.androidVersionReader(mock)
const revision = await readOnly.read(floating.name,manual,null,null,null,valid)
assert.deepEqual(revision.listing.answer.versions,['3.0.0'])
assert.equal(requests.length,1)
const recovered = await api.androidVersionReader(async url => url.startsWith('https://api.github.com/') ?
  Response.json(remote) : new Response('',{status:503})).read(floating.name,manual,null,null,null,valid)
assert.deepEqual(recovered.listing.answer.versions,['3.0.0'])
const stale = await api.androidVersionReader(async () => Response.json({...remote,name:'not-the-package'}))
  .read(floating.name,manual,null,null,null,valid)
assert.equal(stale.status,'refused')
const jsx = (tag,props) => {
  if (tag === 'input') assert.ok(!Object.hasOwn(props,'children'))
  return {tag,props}
}
const panel = discovery.androidDiscoveryPanel({jsx,jsxs:jsx},floating,
  {phase:'done',list:{status:'listed',versions:[remote],registry:revision.listing.registry}},()=>{},false,{})
assert.match(JSON.stringify(panel),/发现新版本 3\.0\.0/)
assert.match(JSON.stringify(panel),/手动更新/)
const stuck = {getSnapshot:()=>({packages:[floating]}),ctx:{remote:{pluginManager:{listVersions:()=>new Promise(()=>{})}}}}
assert.match((await discovery.androidCheckRemote(stuck,floating.name,10)).error.message,/超时/)
const resultsByName = []
await api.androidCheckAll({getSnapshot:()=>({packages:[floating,{...floating,official:true},pkg]}),
  checkVersions:async name=>resultsByName.push(name)},()=>{})
assert.deepEqual(resultsByName,[floating.name,pkg.name])
console.log('Floating GitHub, archive, link, metadata, timeout, fallback and read-only panel checks passed')

if (process.argv[2]) {
  const server = readFileSync(process.argv[2]+'/dsh-plugin-manager/lib/index.js','utf8')
  const body = server.match(/\n([ \t]+)(async listVersions\(name, options, signal\) \{[\s\S]+?\n\1\})/)?.[2]
  assert.ok(body,'Expected the compiled Host version reader')
  // Run the patched method with in-memory profile data, no package install.
  const fixture = {
    updateRefusal:()=> 'untracked', bundleManifest:()=>floating, androidManual:discovery.androidManual,
    androidDiscoveryTarget:discovery.androidDiscoveryTarget, androidVersionLookup:readOnly,
    readProfileVersionExemptions:()=>({}), evaluatePluginCompatibility:()=>undefined,
    newerVersions:answer=>answer.versions.map(version=>({version})),
    versionFacts:m=>({manifest:m,bundle:!!m.dsh?.bundle}),
    mapConcurrent:async (items,n,fn)=>Promise.all(items.map(fn)),
    [body.match(/v => (\w+)\.valid\(v\)/)[1]]:{valid}
  }
  const service = Function(...Object.keys(fixture),'return ({'+body+'})')(...Object.values(fixture))
  Object.assign(service,{listing:()=>[floating],profile:{},versionListLimit:20,versionLookupConcurrency:4})
  const result = await service.listVersions(floating.name,{}).catch(error => {
    console.error(body.slice(0,3400))
    throw error
  })
  assert.equal(result.status,'listed')
  assert.equal(result.versions[0].version,'3.0.0')
  const client = readFileSync(process.argv[2]+'/dsh-client-ui-plugin-manager/lib/client.js','utf8')
  const panelIndex = client.indexOf('if(androidManual(pkg))return androidDiscoveryPanel(')
  assert.ok(panelIndex > 0)
  const context = client.slice(panelIndex-500,panelIndex)
  for (const identifier of ['pkg','check','onCheck','busy','listsVersions']) assert.ok(context.includes(identifier),context)
  assert.ok(client.includes('react_jsx_runtime.jsxs)') || client.includes('react_jsx_runtime.jsxs('))
  const fn = client.match(/function updateCandidate\(list\)\{[^{}]+\}/)?.[0]
  assert.ok(fn,'Expected the patched update selector')
  const select = Function('installable','androidChannel','return '+fn)(v=>v.bundle&&!v.incompatible,api.androidChannel)
  const rc = {version:latest.version,bundle:true,prerelease:true}
  const selectFor = installed => select({status:'listed',installed,versions:[{...rc,incompatible:{}},{...rc,deprecated:'old'},rc]})
  assert.equal(selectFor(version),rc)
  assert.equal(selectFor('0.3.0'),undefined)
  // Invoke the actual patched dialog action and the controller's rejection path.
  const action = client.split('openUpdate:').at(-1).split(',openGitUpdate:')[0]
  const dialogs = []
  const controller = {
    getSnapshot: () => ({packages:[pkg],versions:{[name]:{phase:'done',list:{...list,status:'listed'}}}}),
    openUpdateDialog(...args) { dialogs.push(args) },
  }
  Function('androidUpdateSource','return '+action).call(controller,api.androidUpdateSource)(name,rc.version)
  assert.deepEqual(dialogs,[[name,version,rc.version,{kind:'git',spec:pkg.source.replace(before,after)}]])
  // Exercise the compiled updater with a disposable in-memory Git profile.
  const demo = {name:'demo',version:'2.0.5',availability:'profile',source:'github:org/demo',installed:true,enabled:false}
  const next = {name:'demo',version:'3.0.0',dsh:{bundle:{patch:'bundle.yaml'}}}
  const checked = {...demo,update:'git'}
  const pinned = demo.source+'#'+after
  const resolver = api.androidVersionReader(async url => {
    if (url.endsWith('/commits/HEAD')) return new Response('',{status:403})
    if (url.endsWith('.git/info/refs?service=git-upload-pack'))
      return new Response('001e# service=git-upload-pack\n00000040'+after+' HEAD\0multi_ack\n')
    assert.equal(url,'https://raw.githubusercontent.com/org/demo/'+after+'/package.json')
    return Response.json(next)
  })
  const compiled = key => {
    const method = server.match(new RegExp('\\n([ \\t]+)((?:async )?'+key+'\\([^\\n]+\\) \\{[\\s\\S]+?\\n\\1\\})'))?.[2]
    assert.ok(method,key)
    return method
  }
  const fnOf = key => {
    const value = server.match(new RegExp('(?:async )?function '+key+'\\([\\s\\S]+?\\n\\}'))?.[0]
    assert.ok(value,key)
    return value
  }
  const vars = { ...fixture, androidGithub:api.androidGithub, androidVersionLookup:resolver,
    androidReplace:Symbol(), parseInstallSpec:spec=>({kind:'git',spec}),
    FULL_COMMIT:/^[a-f0-9]{40}$/i, GIT_SHORTHAND_HOSTS:{github:'github.com'},
    parsedForRegistry:spec=>({kind:'git',spec}), specPackageName:()=>undefined,
    registryPlan:()=>[null], registryArguments:()=>[], checkGithubConnection:async()=>undefined,
    chooseGitTransport:async parsed=>parsed.spec, resolveBundleDir:()=>'/plugins/demo',
    assertBundlePlatform:()=>{}, bundlePatchPaths:()=>[], recordPendingBuilds:async()=>[],
    managementError:e=>({diagnostic:e.message}), ManagementFailure:Error,
    readProfileManifest:()=>({dependencies:{demo:recorded}}), bundleManifest:()=>disk,
    [body.match(/v => (\w+)\.valid\(v\)/)[1]]:{valid,gt:(a,b)=>a>b}
  }
  delete vars.updateRefusal
  const host = Function(...Object.keys(vars),
    ['updateRefusal','pinnedGitOrigin','androidRepairReplacement'].map(fnOf).join('\n')+
    '\nreturn ({'+['listing','listVersions','planGitUpdate','updateBundle','installBundle'].map(compiled).join(',')+'})'
  )(...Object.values(vars))
  let disk = demo, recorded = demo.source, failure = false, repairs = 0, adds = 0
  Object.assign(host,{
    profile:{dir:'/test'}, abort:new AbortController(), packageOperations:new Set(), installedFrom:new Map(),
    readBundles:()=>[demo], versionListLimit:10, versionLookupConcurrency:2, registryFor:()=>null,
    ownerContext:{get:()=>({})}, registries:async()=>({}),
    change:async (run,result)=>{result.application=await run(result);return result},
    readRestoredFiles:async()=>new Map([['/test/pnpm-lock.yaml','locked']]),
    restoreFiles:async()=>{recorded=demo.source},
    async runPnpm(args,signal,id,expected){
      if(args[0]==='install'){
        assert.deepEqual(args,['install','--offline','--frozen-lockfile','--ignore-scripts'])
        repairs++
        disk=demo
        return {exitCode:0}
      }
      adds++
      assert.deepEqual(args,['add',pinned])
      assert.deepEqual(expected,{name:'demo',version:'3.0.0'})
      recorded=pinned
      disk=next
      return failure ? {exitCode:1,output:'interrupted'} : {exitCode:0}
    }
  })
  assert.deepEqual(host.listing()[0],checked)
  const offer = await host.listVersions('demo',{})
  assert.equal(offer.versions[0].version,next.version)
  const git = {kind:'git',spec:pinned}
  for(const source of [demo.source,'git+https://github.com/org/demo.git','https://github.com/org/demo'])
    assert.deepEqual(api.androidUpdateSource({...checked,source},offer),git)
  const nativeController = {...controller,getSnapshot:()=>({packages:[checked],versions:{demo:{phase:'done',list:offer}}})}
  Function('androidUpdateSource','return '+action).call(nativeController,api.androidUpdateSource)('demo',next.version)
  assert.deepEqual(dialogs.at(-1),['demo',demo.version,next.version,git])
  for(const spec of [demo.source,'github:other/demo#'+after,pinned+'&path:pkg',demo.source+'#main'])
    assert.equal((await host.updateBundle('demo',next.version,{spec})).step,'check')
  assert.equal((await host.updateBundle('demo',demo.version,git)).step,'check')
  recorded='link:/other'
  assert.equal((await host.updateBundle('demo',next.version,git)).result.application,'failed')
  assert.equal(adds,0)
  recorded=demo.source
  failure=true
  const failed=await host.updateBundle('demo',next.version,git)
  assert.equal(failed.result.error.diagnostic,'interrupted')
  assert.equal(recorded,demo.source)
  assert.equal(repairs,1)
  assert.equal(disk,demo)
  failure=false
  const updated=await host.updateBundle('demo',next.version,git)
  assert.equal(updated.result.application,'restart-required',JSON.stringify(updated))
  assert.equal(updated.result.enabled,false)
  assert.equal(updated.result.version,'3.0.0')
  assert.equal(recorded,pinned)
  console.log('Compiled GitHub update: discovery, confirmation, source checks, recovery and replacement passed')
  const method = client.match(/checkVersions\(packageName\)\{const inFlight=.+?(?=async checkAllVersions\()/)?.[0]
  assert.ok(method,'Expected controller version check')
  const checks = []
  const control = {
    ...controller, versionChecks:new Map(), patchVersions(id,state){ checks.push(state) },
    ctx:{remote:{pluginManager:{async listVersions(){ throw Error('offline') }}}},
    ...Function('androidCheckRemote','return ({'+method+'})')(discovery.androidCheckRemote),
  }
  await Promise.all([control.checkVersions(name),control.checkVersions(name)])
  assert.deepEqual(checks.map(c=>c.phase),['checking','done'])
  assert.equal(checks[1].list.status,'refused')
  assert.equal(control.versionChecks.size,0)
}
console.log('Plugin discovery fixtures passed: 12 GitHub checks = 2 HTTP reads, 20 npm versions = 1 HTTP read, batch peak = 2')
