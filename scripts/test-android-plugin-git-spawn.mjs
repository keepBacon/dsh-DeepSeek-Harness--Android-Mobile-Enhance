#!/usr/bin/env node
// Ensure Node's pnpm/DSH child-process Git invocations are bridged on Android.
// Host CI validates exact command/argv routing, not physical Android execve.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
const preload=fileURLToPath(new URL('./dsh-android-plugin-git-spawn.cjs',import.meta.url))
const prefix='/data/data/com.dshmobile.shell/files/usr'
const testCode=`
const assert=require('node:assert/strict')
const cp=require('node:child_process')
const mod=require(process.argv[1])
const p=process.env.TERMUX__PREFIX
const shell='/system/bin/sh'
const expected=[p+'/libexec/dsh-mobile/android-exec.sh',p+'/bin/git']
for(const [name,args] of [
 ['git',['ls-remote','https://github.com/iJetLi/dsh-providers-hub.git','HEAD']],
 [p+'/bin/git',['--version']],
 [p+'/libexec/dsh/wrappers/git',['status']]
]){
 const routed=mod.adaptGitCommand(name,args)
 assert.equal(routed.command,shell)
 assert.deepEqual(routed.args,[...expected,...args])
}
// Non-Git binaries and app-private workspace programs must also go through
// the system-shell linker bridge, preserving exact arguments and child cwd.
for(const [name,args,target] of [
 ['node',['-e','console.log("ok")'],p+'/bin/node'],
 ['npm',['--version'],p+'/bin/npm'],
 ['python3',['-c','print(123)'],p+'/bin/python3'],
 ['rg',['--version'],p+'/bin/rg'],
 [p+'/bin/node',['--check','script.js'],p+'/bin/node'],
 [p+'/libexec/dsh/wrappers/python3',['--version'],p+'/libexec/dsh/wrappers/python3'],
 [p+'/../home/workspace/execute',['argument with spaces',';echo unsafe'],
  require('node:path').normalize(p+'/../home/workspace/execute')]
]){
 const result=mod.adaptAndroidCommand(name,args)
 assert.equal(result.command,shell,name)
 assert.deepEqual(result.args,[p+'/libexec/dsh-mobile/android-exec.sh',target,...args],name)
}
assert.deepEqual(
 mod.adaptAndroidCommand('./task.js',['foo'],{cwd:p+'/../home/workspace'}).args,
 [p+'/libexec/dsh-mobile/android-exec.sh',p+'/../home/workspace/task.js','foo'].map(
  (value,index)=>index===1?require('node:path').normalize(value):value))
for(const name of ['sh','echo','getprop','logcat','unknown','github',
 '/system/bin/sh','/apex/com.android.runtime/bin/linker64','/usr/bin/false',
 '/data/data/another.app/files/usr/bin/node']){
 assert.equal(mod.adaptAndroidCommand(name,['argument']),null,name)
}
// The high-level exec APIs default to /bin/sh, which Android does not
// provide for the embedded app. Ensure a model's original shell command is
// passed unchanged, with BASH_ENV dispatch and inherited caller options.
const shellCommand='node -e "console.log(42)" && git --version'
const adaptedShell=mod.adaptShellCommand(shellCommand,{cwd:'/tmp',encoding:'utf8'})
assert.equal(adaptedShell.command,shell)
assert.deepEqual(adaptedShell.args,[p+'/libexec/dsh-mobile/android-exec.sh',
 p+'/bin/bash','-c',shellCommand])
assert.equal(adaptedShell.options.cwd,'/tmp')
assert.equal(adaptedShell.options.shell,false)
assert.equal(adaptedShell.options.env.BASH_ENV,p+'/libexec/dsh-mobile/android-bash-env.sh')
assert.equal(adaptedShell.options.env.LD_PRELOAD,undefined)
const minimalShell=mod.adaptShellCommand('node --version',{env:{CUSTOM:'kept'}})
assert.equal(minimalShell.options.env.CUSTOM,'kept')
assert.equal(minimalShell.options.env.TERMUX__PREFIX,p)
assert.equal(minimalShell.options.env.PREFIX,p)
assert.equal(minimalShell.options.env.DSH_ANDROID_STANDALONE,'1')
assert.equal(minimalShell.options.env.LD_LIBRARY_PATH,p+'/lib')
assert.equal(mod.adaptShellCommand('echo ok',{shell:'/custom/bash'}),null)
assert.equal(mod.adaptShellCommand('echo ok',{shell:'/system/bin/sh'}),null)
assert.equal(mod.adaptShellCommand('echo ok',{shell:false}),null)
assert.throws(()=>cp.execSync(shellCommand,{encoding:'utf8'}), error =>
  error.code==='ENOENT' || error.errno===-2)
let execCallback=false
cp.exec(shellCommand,{cwd:'/tmp'},error=>{
 execCallback=true
 assert.equal(error.path,shell)
})
// pnpm 11.28.5 Git prepare stage uses spawn('sh', ['-c', trap + command])
// rather than Node's default shell:true. Reproduce its actual lifecycle env.
const oldArg=process.argv[1]
process.argv[1]=p+'/lib/node_modules/pnpm/bin/pnpm.cjs'
const prepareCwd=p+'/../home/.local/share/pnpm/store/v11/tmp/_tmp_fixture'
const prepEnv={
 npm_lifecycle_event:'pnpm-install',
 npm_lifecycle_script:'pnpm install',
 npm_package_json:prepareCwd+'/package.json',
 CUSTOM:'kept'
}
const prepOptions={cwd:prepareCwd,env:prepEnv,detached:true,stdio:'pipe'}
const trapPrefix="trap 'if [ \\"$?\\" -eq 130 ]; then trap - INT; kill -s INT $$; fi; trap \\"trap - INT; kill -s INT $$\\" INT' INT; "
for(const shellName of ['sh','/bin/sh','/system/bin/sh']){
 for(const body of ['pnpm install',trapPrefix+'pnpm install']){
  const route=mod.adaptPnpmPrepareInstall(shellName,['-c',body],prepOptions)
  assert.equal(route.command,shell)
  assert.deepEqual(route.args,[p+'/libexec/dsh-mobile/android-exec.sh',
   p+'/bin/node',process.argv[1],'install'])
  assert.equal(route.options.cwd,prepareCwd)
  assert.equal(route.options.detached,true)
  assert.equal(route.options.stdio,'pipe')
  assert.equal(route.options.env.CUSTOM,'kept')
  assert.equal(route.options.env.GH_TOKEN,undefined)
  assert.equal(route.options.env.NODE_OPTIONS,'--require='+p+'/libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs')
  assert.equal(prepOptions.env.NODE_OPTIONS,undefined)
 }
}
for(const [sh,args,opts] of [
 ['sh',['-c','pnpm install && echo unrelated'],prepOptions],
 ['sh',['-c','pnpm install --ignore-scripts'],prepOptions],
 ['sh',['-c','pnpm install'],{...prepOptions,shell:true}],
 ['/custom/sh',['-c','pnpm install'],prepOptions],
 ['sh',['-c','pnpm install'],{...prepOptions,env:{...prepEnv,npm_lifecycle_event:'prepare'}}],
 ['sh',['-c','pnpm install'],{...prepOptions,env:{...prepEnv,npm_package_json:'/tmp/package.json'}}],
 ['sh',['-c','pnpm install'],{...prepOptions,cwd:'/tmp'}]
]) assert.equal(mod.adaptPnpmPrepareInstall(sh,args,opts),null)
const nested=cp.spawnSync('sh',['-c',trapPrefix+'pnpm install'],prepOptions)
assert.equal(nested.error?.path,shell)
process.argv[1]='/tmp/not-bundled-pnpm.cjs'
assert.equal(mod.adaptPnpmPrepareInstall('sh',['-c','pnpm install'],prepOptions),null)
process.argv[1]=oldArg
// Both esbuild postinstall scripts and a multi-command prepare use the
// same lifecycle contract. Preserve shell syntax and package-local PATH
// without putting noexec directories directly on the system shell PATH.
process.argv[1]=p+'/lib/node_modules/pnpm/bin/pnpm.cjs'
const binPath=prepareCwd+'/node_modules/.bin:/system/bin'
for(const [event,script] of [
 ['postinstall','node install.js'],
 ['prepare','tsc -p tsconfig.json && node scripts/copy-assets.mjs && node plugin-src/client/build.mjs'],
 ['build','pnpm run build:client'],
]){
 const lifecycleOpts={...prepOptions,env:{...prepEnv,
  npm_lifecycle_event:event,npm_lifecycle_script:script,PATH:binPath}}
 for(const body of [script,trapPrefix+script]){
  const result=mod.adaptPnpmLifecycle('/system/bin/sh',['-c',body],lifecycleOpts)
  assert.equal(result.command,shell)
  if(event==='postinstall') {
    assert.deepEqual(result.args,[p+'/libexec/dsh-mobile/android-exec.sh',p+'/bin/node','install.js'])
  } else {
    assert.deepEqual(result.args,['-c','. "$DSH_ANDROID_LIFECYCLE_INIT" || exit $?;\\n'+body])
  }
  assert.equal(result.options.cwd,prepareCwd)
  assert.equal(result.options.detached,true)
  assert.equal(result.options.stdio,'pipe')
  assert.equal(result.options.env.DSH_ANDROID_PNPM_LIFECYCLE,'1')
  assert.equal(result.options.env.DSH_ANDROID_PNPM_BIN_PATH,binPath)
  assert.equal(result.options.env.BASH_ENV,undefined)
  assert.equal(result.options.env.DSH_ANDROID_LIFECYCLE_INIT,p+'/libexec/dsh-mobile/android-package-lifecycle.sh')
  assert.match(result.options.env.NODE_OPTIONS,/--require=/)
  assert.equal(result.options.env.CUSTOM,'kept')
 }
 const lifecycle=cp.spawnSync('/system/bin/sh',['-c',trapPrefix+script],lifecycleOpts)
 assert.equal(lifecycle.error?.path,shell)
 assert.equal(mod.adaptPnpmLifecycle('/custom/sh',['-c',script],lifecycleOpts),null)
 assert.equal(mod.adaptPnpmLifecycle('sh',['-c',script+';echo extra'],lifecycleOpts),null)
 assert.equal(mod.adaptPnpmLifecycle('sh',['-c',script],{...lifecycleOpts,env:{...lifecycleOpts.env,npm_package_json:'/tmp/package.json'}}),null)
 process.argv[1]='/tmp/untrusted-pnpm.cjs'
 assert.equal(mod.adaptPnpmLifecycle('sh',['-c',script],lifecycleOpts),null)
 process.argv[1]=p+'/lib/node_modules/pnpm/bin/pnpm.cjs'
}
const esmNative=p+'/../home/store/node_modules/@esbuild/android-arm64/bin/esbuild'
assert.deepEqual(mod.adaptAndroidCommand(esmNative,['--version']).args,
 [p+'/libexec/dsh-mobile/android-exec.sh',require('node:path').normalize(esmNative),'--version'])
process.argv[1]=oldArg
// pnpm/execa may give the same app path with the other Android user-0 alias.
const alias=p.includes('/data/data/') ? p.replace('/data/data/','/data/user/0/') : p.replace('/data/user/0/','/data/data/')
assert.deepEqual(mod.adaptAndroidCommand(alias+'/bin/git',['ls-remote','https://github.com/example/repo.git']).args,
 [...expected,'ls-remote','https://github.com/example/repo.git'])
assert.equal(mod.adaptAndroidCommand(p.replace('/data/data/','/data/user/0/').replace('/user/0/','/user/10/')+'/bin/git',[]),null)
assert.equal(mod.adaptAndroidCommand(alias.replace('com.dshmobile.shell','other.app')+'/bin/git',[]),null)
assert.equal(mod.defaultForkNode('/system/bin/linker64'),p+'/bin/node')
assert.equal(mod.defaultForkNode('/apex/com.android.runtime/bin/linker64'),p+'/bin/node')
assert.equal(mod.defaultForkNode('/system/bin/sh'),'/system/bin/sh')
// Minimal child env must retain the runtime paths and Git CA, but must never
// accidentally restore the parent credentials or override caller settings.
process.env.GIT_EXEC_PATH=p+'/libexec/git-core'
process.env.GIT_SSL_CAINFO=p+'/etc/tls/cert.pem'
process.env.GH_TOKEN='fixture-parent-secret'
process.env.HTTPS_PROXY='http://fixture-parent-secret.invalid'
const childEnv={CUSTOM:'kept',GIT_SSL_CAINFO:'/custom/ca.pem',HTTPS_PROXY:'http://explicit.invalid'}
const adaptedGit=mod.adaptAndroidCommand('git',['--version'],{env:childEnv,cwd:'/tmp'})
assert.equal(adaptedGit.options.cwd,'/tmp')
assert.equal(adaptedGit.options.env.TERMUX__PREFIX,p)
assert.equal(adaptedGit.options.env.PREFIX,p)
assert.equal(adaptedGit.options.env.LD_LIBRARY_PATH,p+'/lib')
assert.equal(adaptedGit.options.env.GIT_EXEC_PATH,p+'/libexec/git-core')
assert.equal(adaptedGit.options.env.GIT_SSL_CAINFO,'/custom/ca.pem')
assert.equal(adaptedGit.options.env.GIT_TERMINAL_PROMPT,'0')
assert.equal(adaptedGit.options.env.HTTPS_PROXY,'http://explicit.invalid')
assert.equal(adaptedGit.options.env.GH_TOKEN,undefined)
assert.equal(childEnv.TERMUX__PREFIX,undefined)
const stripped=mod.adaptAndroidCommand('git',['--version'],{env:{}}).options.env
assert.equal(stripped.GIT_SSL_CAINFO,p+'/etc/tls/cert.pem')
assert.equal(stripped.HTTPS_PROXY,undefined)
assert.equal(stripped.GH_TOKEN,undefined)
assert.equal(mod.adaptAndroidCommand('node',['--version'],{env:{}}).options.env.GIT_EXEC_PATH,undefined)
assert.equal(mod.adaptAndroidCommand('node',['--version'],{env:{}}).options.env.NODE_OPTIONS,undefined)
const expectedPreload='--require='+p+'/libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs'
assert.equal(mod.adaptAndroidCommand('pnpm',['--version'],{env:{}}).options.env.NODE_OPTIONS,expectedPreload)
assert.equal(mod.adaptAndroidCommand('node',[p+'/lib/node_modules/pnpm/bin/pnpm.cjs'],{env:{}}).options.env.NODE_OPTIONS,expectedPreload)
assert.equal(mod.adaptAndroidCommand('npm',['--version'],{env:{NODE_OPTIONS:'--no-warnings'}}).options.env.NODE_OPTIONS,'--no-warnings')

assert.equal(mod.adaptAndroidCommand('./task.js',[],{cwd:new URL('file://'+p+'/../home/workspace/')}).args[1],
 require('node:path').normalize(p+'/../home/workspace/task.js'))
delete process.env.GH_TOKEN
delete process.env.HTTPS_PROXY
assert.equal(mod.adaptGitCommand('node',['--version']),null)
assert.equal(mod.adaptGitCommand('github',['foo']),null)
assert.equal(mod.adaptGitCommand('/system/bin/git',['status']),null)
assert.equal(mod.adaptGitCommand(p+'/bin/git-extra',['status']),null)
assert.deepEqual(mod.adaptGitCommand('git',['arg with spaces',';echo unsafe']).args.slice(2),
 ['arg with spaces',';echo unsafe'])
// A true Node child-process call must fail trying the *system shell* on a
// non-Android runner, not a direct Git ENOENT.
const result=cp.spawnSync('git',['--version'],{encoding:'utf8',env:{CUSTOM:'test'}})
assert.equal(result.error?.path,shell)

// Child process functions must route calls to the *system shell* even though
// /system/bin/sh is absent on host Linux CI. This tests the real wrappers.
for(const executable of ['git','node','python3']){
 const result=cp.spawnSync(executable,['--version'],{encoding:'utf8'})
 assert.equal(result.error?.path,shell,executable)
}
const workspace=cp.spawnSync(p+'/../home/workspace/mytool',['arg'],{encoding:'utf8'})
assert.equal(workspace.error?.path,shell)

// fork() bypasses the exported spawn binding internally. Verify its real
// execPath/execArgv mapping, not just that the ESM export was refreshed.
const forked=cp.fork('/tmp/dsh-unreachable-fixture.js',[],{
 execPath:p+'/bin/node',execArgv:[],silent:true
})
assert.equal(forked.spawnfile,shell)
assert.deepEqual(forked.spawnargs.slice(0,3),[
 shell,p+'/libexec/dsh-mobile/android-exec.sh',p+'/bin/node'])
forked.on('error',(error)=>{
 assert.equal(error.path,shell)
})

const ignored=cp.spawnSync('node',['--version'],{shell:true,encoding:'utf8'})
assert.equal(ignored.status,0)
assert.match(ignored.stdout,/^v[0-9]+/m)
let callbackCalled=false
cp.execFile('node',['--version'],(error)=>{
 callbackCalled=true
 assert.equal(error.path,shell)
})

;(async()=>{
 const named=await import('node:child_process')
 assert.equal(named.spawn,cp.spawn)
 assert.equal(named.spawnSync,cp.spawnSync)
 assert.equal(named.execFile,cp.execFile)
 assert.equal(named.execFileSync,cp.execFileSync)
 assert.equal(named.exec,cp.exec)
 assert.equal(named.execSync,cp.execSync)
 assert.equal(named.fork,cp.fork)
 console.log('Git bridge: spawn/sync/execFile/ESM mapping OK')
})().catch(e=>{console.error(e);process.exitCode=1})
`
const base={...process.env,DSH_ANDROID_STANDALONE:'1',
 TERMUX__PREFIX:prefix,PREFIX:prefix}
for(const testPrefix of [prefix,prefix.replace('/data/data/','/data/user/0/')]){
const on=spawnSync(process.execPath,['-e',testCode,preload],{
 env:{...base,TERMUX__PREFIX:testPrefix,PREFIX:testPrefix},encoding:'utf8',timeout:12000})
assert.equal(on.status,0,on.stderr+'\n'+on.stdout)
assert.match(on.stdout,/Git bridge:/)
}
const off=spawnSync(process.execPath,['-e',`
const assert=require('node:assert/strict')
const m=require(process.argv[1])
assert.equal(m.adaptGitCommand('git',['version']),null)
`,preload],{env:{...base,DSH_ANDROID_STANDALONE:'0'},encoding:'utf8',timeout:12000})
assert.equal(off.status,0,off.stderr)
console.log('[DSH] Android pnpm Git child-process (spawn, execFile, ESM and argv) compatibility: OK')
