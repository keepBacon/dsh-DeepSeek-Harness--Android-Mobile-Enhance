#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
const require=createRequire(import.meta.url)
const resolverFile=fileURLToPath(new URL('./dsh-android-lifecycle-bin.cjs',import.meta.url))
const {resolveJsBin}=require(resolverFile)
const shellFile=fileURLToPath(new URL('./dsh-android-package-lifecycle.sh',import.meta.url))
const adapterFile=fileURLToPath(new URL('./dsh-android-plugin-git-spawn.cjs',import.meta.url))
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-lifecycle-'))
const privateFiles=path.join(temp,'files')
const prefix=path.join(privateFiles,'usr')
const cwd=path.join(privateFiles,'home','plugin with spaces')
const mods=path.join(cwd,'node_modules')
const bin=path.join(mods,'.bin')
const put=(file,data)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,data)}
const pkg=(name, command, target, contents)=>{
 const root=path.join(mods,name)
 put(path.join(root,'package.json'),JSON.stringify({name,bin:{[command]:target}}))
 put(path.join(root,target),contents)
 return path.join(root,target)
}
try {
 fs.mkdirSync(bin,{recursive:true})
 const tsc=pkg('typescript','tsc','bin/tsc',
  '#!/usr/bin/env node\nrequire("node:fs").writeFileSync("compiled.json",JSON.stringify(process.argv.slice(2)))')
 const scoped=pkg('@fixture/cli','vite','cli.cjs',
  '#!/usr/bin/env node\nconsole.log("scoped cli")')
 // A generated shim must never execute directly in lifecycle mode.
 for(const name of ['tsc','vite','native','ambiguous','escape'])
   put(path.join(bin,name),'#!/bin/sh\nexit 98\n')
 pkg('native-bin','native','bin/native','\x7fELF\x00')
 pkg('first','ambiguous','bin/one.js','console.log(1)')
 pkg('second','ambiguous','bin/two.js','console.log(2)')
 const outside=path.join(temp,'outside.js')
 put(outside,'console.log("outside")')
 put(path.join(mods,'escape-pkg','package.json'),JSON.stringify({name:'escape-pkg',bin:{escape:'bin.js'}}))
 fs.symlinkSync(outside,path.join(mods,'escape-pkg','bin.js'))
 const binPath=bin+path.delimiter+'/usr/bin'
 assert.equal(resolveJsBin('tsc',binPath,privateFiles,cwd),tsc)
 assert.equal(resolveJsBin('vite',binPath,privateFiles,cwd),scoped)
 for(const name of ['native','ambiguous','escape','absent','../node',';touch'])
   assert.equal(resolveJsBin(name,binPath,privateFiles,cwd),null,name)
 assert.equal(resolveJsBin('tsc',binPath,privateFiles,temp),null)
 assert.equal(resolveJsBin('tsc','/usr/bin',privateFiles,cwd),null)
 fs.unlinkSync(path.join(bin,'ambiguous'))
 fs.symlinkSync(path.join(mods,'first/bin/one.js'),path.join(bin,'ambiguous'))
 assert.equal(resolveJsBin('ambiguous',binPath,privateFiles,cwd),path.join(mods,'first/bin/one.js'))

 // Use the production adapter to calculate exactly the Android argv/env
 // for every stage. Rebase only platform paths for a host POSIX-shell
 // fixture. In particular, no BASH_ENV startup and no executable .bin PATH.
 const hostShellEnv=path.join(temp,'lifecycle-init.sh')
 put(hostShellEnv,fs.readFileSync(shellFile,'utf8')
   .replaceAll('/system/bin/sh','/bin/sh')
   .replace('PATH=/system/bin:/system/xbin','PATH=/usr/bin:/bin'))
 put(path.join(prefix,'bin','node'),'host Node fixture')
 put(path.join(prefix,'libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs'),'module.exports={};')
 put(path.join(prefix,'libexec/dsh-mobile/android-exec.sh'),
  '#!/bin/sh\n[ "$1" = "$DSH_TEST_PREFIX/bin/node" ] || exit 96\nshift\nexec "$DSH_TEST_NODE" "$@"\n')
 put(path.join(prefix,'libexec/dsh-mobile/dsh-android-lifecycle-bin.cjs'),
  'const path=require("node:path");const m=require('+JSON.stringify(resolverFile)+');\n'+
  'const f=m.resolveJsBin(process.argv[2],process.env.DSH_ANDROID_PNPM_BIN_PATH,path.dirname(process.env.TERMUX__PREFIX));\n'+
  'if (!f) process.exit(127); console.log(f);')
 put(path.join(prefix,'lib/node_modules/pnpm/bin/pnpm.cjs'),'console.log("nested pnpm",process.argv.slice(2).join(" "))')
 put(path.join(cwd,'install.js'),'require("node:fs").appendFileSync("installed.txt","node started\\n")')
 put(path.join(cwd,'scripts','copy-assets.mjs'),'import fs from "node:fs";fs.writeFileSync("assets.txt","copied")')
 put(path.join(cwd,'plugin-src','client','build.mjs'),'import fs from "node:fs";fs.writeFileSync("bundle.txt","built")')
 put(path.join(cwd,'scripts','sync-bootstrap-lib.mjs'),'import fs from "node:fs";fs.writeFileSync("bootstrap.txt","synced")')
 const fakePrefix='/data/user/0/com.dshmobile.shell/files/usr'
 const fakeCwd='/data/user/0/com.dshmobile.shell/files/home/fixture'
 const poison=path.join(temp,'poison-bash-env.sh')
 put(poison,'exit 99\n')
 const routingCode=`
  const m=require(process.argv[1])
  const prefix=process.env.TERMUX__PREFIX
  const cwd=process.argv[2],event=process.argv[3],script=process.argv[4]
  process.argv[1]=prefix+'/lib/node_modules/pnpm/bin/pnpm.cjs'
  const route=m.adaptPnpmLifecycle('/system/bin/sh',['-c',script],{
    cwd,env:{npm_lifecycle_event:event,npm_lifecycle_script:script,
      npm_package_json:cwd+'/package.json',BASH_ENV:process.argv[5],
      PATH:cwd+'/node_modules/.bin:/system/bin',CUSTOM:'kept'}
  })
  if (!route) process.exit(97)
  console.log(JSON.stringify(route))
 `
 const route=(event,script)=>{
  const p=spawnSync(process.execPath,['-e',routingCode,adapterFile,fakeCwd,event,script,poison],
    {env:{DSH_ANDROID_STANDALONE:'1',TERMUX__PREFIX:fakePrefix,PREFIX:fakePrefix},encoding:'utf8',timeout:15000})
  assert.equal(p.status,0,p.stderr)
  return JSON.parse(p.stdout)
 }
 const run=(event,script)=>{
  const r=route(event,script)
  assert.equal(r.command,'/system/bin/sh')
  assert.equal(r.options.env.BASH_ENV,undefined)
  assert.equal(r.options.env.CUSTOM,'kept')
  const env={...r.options.env,TERMUX__PREFIX:prefix,PREFIX:prefix,
    DSH_ANDROID_PNPM_BIN_PATH:binPath,DSH_ANDROID_LIFECYCLE_INIT:hostShellEnv,
    DSH_TEST_PREFIX:prefix,DSH_TEST_NODE:process.execPath,
    NODE_OPTIONS:'--require='+path.join(prefix,'libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs')}
  delete env.LD_LIBRARY_PATH
  const args=r.args.map(x=>x.startsWith(fakePrefix+'/')?prefix+x.slice(fakePrefix.length):x)
  return spawnSync('/bin/sh',args,{cwd,env,encoding:'utf8',timeout:15000})
 }
 // Exact esbuild postinstall command from both versions in the Android log.
 for(const version of ['0.24.0','0.28.2']){
  const result=run('postinstall','node install.js')
  assert.equal(result.status,0,version+': '+result.stderr)
 }
 const prep=run('prepare','tsc -p "tsconfig with spaces.json" && node scripts/copy-assets.mjs && node plugin-src/client/build.mjs && node scripts/sync-bootstrap-lib.mjs && vite')
 assert.equal(prep.status,0,prep.stderr)
 assert.match(prep.stdout,/scoped cli/)
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd,'compiled.json'),'utf8')),['-p','tsconfig with spaces.json'])
 assert.equal(fs.readFileSync(path.join(cwd,'installed.txt'),'utf8'),'node started\nnode started\n')
 for(const file of ['assets.txt','bundle.txt','bootstrap.txt']) assert.ok(fs.existsSync(path.join(cwd,file)))
 assert.match(run('build','pnpm --version').stdout,/nested pnpm --version/)
 assert.equal(run('build','native').status,127)
 assert.equal(run('build','missing-command').status,127)
 assert.equal(spawnSync(process.execPath,[resolverFile,'tsc'],{env:{DSH_ANDROID_STANDALONE:'1',DSH_ANDROID_PNPM_LIFECYCLE:'1',TERMUX__PREFIX:prefix},encoding:'utf8'}).status,127)
 console.log('[DSH] actual adapter argv, POSIX startup without BASH_ENV, direct Node postinstall, compound prepare and fail-closed routing: OK (host fixture)')
} finally { fs.rmSync(temp,{recursive:true,force:true}) }
