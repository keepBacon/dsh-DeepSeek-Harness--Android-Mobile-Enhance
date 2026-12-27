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
const shellFile=fileURLToPath(new URL('./dsh-android-bash-env.sh',import.meta.url))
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
 const scoped=pkg('@fixture/cli','fixture-cli','cli.cjs',
  '#!/usr/bin/env node\nconsole.log("scoped cli")')
 // A generated shim must never execute directly in lifecycle mode.
 for(const name of ['tsc','fixture-cli','native','ambiguous','escape'])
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
 assert.equal(resolveJsBin('fixture-cli',binPath,privateFiles,cwd),scoped)
 for(const name of ['native','ambiguous','escape','absent','../node',';touch'])
   assert.equal(resolveJsBin(name,binPath,privateFiles,cwd),null,name)
 assert.equal(resolveJsBin('tsc',binPath,privateFiles,temp),null)
 assert.equal(resolveJsBin('tsc','/usr/bin',privateFiles,cwd),null)
 fs.unlinkSync(path.join(bin,'ambiguous'))
 fs.symlinkSync(path.join(mods,'first/bin/one.js'),path.join(bin,'ambiguous'))
 assert.equal(resolveJsBin('ambiguous',binPath,privateFiles,cwd),path.join(mods,'first/bin/one.js'))

 // Exercise the real Bash lifecycle dispatcher through an ordinary host
 // Node interpreter. Only the Android-specific system paths are rebased in
 // this fixture: production always uses its existing Android bridge.
 const hostShellEnv=path.join(temp,'bash-env.sh')
 put(hostShellEnv,fs.readFileSync(shellFile,'utf8')
   .replaceAll('/system/bin/sh','/bin/sh')
   .replace('PATH=/system/bin:/system/xbin','PATH=/usr/bin:/bin'))
 put(path.join(prefix,'bin','node'),'host Node fixture')
 put(path.join(prefix,'libexec/dsh-mobile/android-exec.sh'),
  '#!/bin/sh\n[ "$1" = "$DSH_TEST_PREFIX/bin/node" ] || exit 96\nshift\nexec "$DSH_TEST_NODE" "$@"\n')
 // Use the actual resolver algorithm in the host fixture; its production
 // CLI additionally requires an Android app-private prefix.
 put(path.join(prefix,'libexec/dsh-mobile/dsh-android-lifecycle-bin.cjs'),
  'const path=require("node:path");const m=require('+JSON.stringify(resolverFile)+');\n'+
  'const f=m.resolveJsBin(process.argv[2],process.env.DSH_ANDROID_PNPM_BIN_PATH,path.dirname(process.env.TERMUX__PREFIX));\n'+
  'if (!f) process.exit(127); console.log(f);')
 put(path.join(cwd,'install.js'),'require("node:fs").appendFileSync("installed.txt",process.argv[2]+"\\n")')
 put(path.join(cwd,'scripts','copy-assets.mjs'),'import fs from "node:fs";fs.writeFileSync("assets.txt","copied")')
 put(path.join(cwd,'plugin-src','client','build.mjs'),'import fs from "node:fs";fs.writeFileSync("bundle.txt","built")')
 put(path.join(cwd,'scripts','sync-bootstrap-lib.mjs'),'import fs from "node:fs";fs.writeFileSync("bootstrap.txt","synced")')
 const env={...process.env,DSH_ANDROID_STANDALONE:'1',DSH_ANDROID_PNPM_LIFECYCLE:'1',
  DSH_ANDROID_PNPM_BIN_PATH:binPath,TERMUX__PREFIX:prefix,PREFIX:prefix,
  DSH_TEST_PREFIX:prefix,DSH_TEST_NODE:process.execPath,BASH_ENV:hostShellEnv}
 delete env.NODE_OPTIONS
 const run=(command)=>spawnSync('/bin/bash',['-c',command],{cwd,env,encoding:'utf8',timeout:15000})
 // Two independent postinstall calls, followed by the real-shaped compound
 // prepare command with TypeScript and three Node ESM scripts.
 for(const version of ['0.24.0','0.28.2']){
  const result=run('node install.js '+version)
  assert.equal(result.status,0,result.stderr)
 }
 const prep=run('tsc -p "tsconfig with spaces.json" && node scripts/copy-assets.mjs && node plugin-src/client/build.mjs && node scripts/sync-bootstrap-lib.mjs && fixture-cli')
 assert.equal(prep.status,0,prep.stderr)
 assert.match(prep.stdout,/scoped cli/)
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd,'compiled.json'),'utf8')),['-p','tsconfig with spaces.json'])
 assert.equal(fs.readFileSync(path.join(cwd,'installed.txt'),'utf8'),'0.24.0\n0.28.2\n')
 for(const file of ['assets.txt','bundle.txt','bootstrap.txt']) assert.ok(fs.existsSync(path.join(cwd,file)))
 assert.equal(run('native').status,127)
 assert.equal(run('missing-command').status,127)
 assert.equal(spawnSync(process.execPath,[resolverFile,'tsc'],{env:{...env},encoding:'utf8'}).status,127)
 console.log('[DSH] Node lifecycle, declared TS/JS bins, compound prepare and fail-closed routing: OK (host fixture)')
} finally { fs.rmSync(temp,{recursive:true,force:true}) }
