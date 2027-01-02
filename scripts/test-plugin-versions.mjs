import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
if (process.argv[2]) {
  const client = readFileSync(process.argv[2]+'/dsh-client-ui-plugin-manager/lib/client.js','utf8')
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
  const method = client.match(/checkVersions\(packageName\)\{const inFlight=.+?(?=async checkAllVersions\()/)?.[0]
  assert.ok(method,'Expected controller version check')
  const checks = []
  const control = {
    ...controller, versionChecks:new Map(), patchVersions(id,state){ checks.push(state) },
    ctx:{remote:{pluginManager:{async listVersions(){ throw Error('offline') }}}},
    ...Function('return ({'+method+'})')(),
  }
  await Promise.all([control.checkVersions(name),control.checkVersions(name)])
  assert.deepEqual(checks.map(c=>c.phase),['checking','done'])
  assert.equal(checks[1].list.status,'refused')
  assert.equal(control.versionChecks.size,0)
}
console.log('Plugin discovery fixtures passed: 12 GitHub checks = 2 HTTP reads, 20 npm versions = 1 HTTP read, batch peak = 2')
