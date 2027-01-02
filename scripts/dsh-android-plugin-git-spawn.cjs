'use strict'
// Android's app-private /files tree is noexec on modern devices. A PATH entry
// cannot make an ELF or #! script spawnable: Node child_process must use the
// trusted /system/bin/sh + Android linker bridge. This preload was originally
// Git-only and now handles explicit bundled native commands and private paths.
// Never concatenate argv into shell source, rewrite /system or /apex commands,
// or interfere with shell:true (whose expansion semantics must stay intact).
const childProcess = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const {syncBuiltinESMExports} = require('node:module')
const {fileURLToPath} = require('node:url')

const prefix = process.env.TERMUX__PREFIX || process.env.PREFIX || ''
const active = process.env.DSH_ANDROID_STANDALONE === '1' &&
  /^\/data\/(?:data|user\/\d+)\/[^/]+\/files\/usr\/?$/.test(prefix)
const root = prefix.replace(/\/+$/, '')
const privateFiles = path.dirname(root)
const binary = root + '/bin/git'
const bridge = root + '/libexec/dsh-mobile/android-exec.sh'

// Only these bare names are unambiguously supplied by the embedded Termux
// runtime. Do not hijack platform tools (sh, am, pm, logcat, getprop, etc.)
// or arbitrary binaries from a user's PATH.
const bundled = new Set([
  'node','npm','npx','pnpm','pnpx',
  'git','gh','ssh','python','python3','pip','pip3','bash','perl',
  'rg','fd','fzf','clang','clang++','cc','c++','gcc','g++',
  'make','cmake','ninja','ld.lld','pkg-config','qemu-x86_64',
  'lua-language-server','java','javac','curl','wget',
  'openssl','jq','yq','7zz','aapt2'
])

function inside(file, directory) {
  return file.startsWith(directory + '/')
}
// Android exposes user 0 through both /data/data and /data/user/0.
// Compare aliases only for this app; never rewrite a different Android user.
function privatePath(file) {
  const normalized = path.normalize(file)
  const alias = privateFiles.startsWith('/data/data/')
    ? privateFiles.replace('/data/data/', '/data/user/0/')
    : privateFiles.startsWith('/data/user/0/')
      ? privateFiles.replace('/data/user/0/', '/data/data/') : ''
  return alias && inside(normalized,alias)
    ? privateFiles + normalized.slice(alias.length) : normalized
}
function matchGit(file) {
  if (!active || typeof file !== 'string') return false
  if (file === 'git') return true
  const target = path.isAbsolute(file) ? privatePath(file) : file
  return target === binary || target === root + '/libexec/dsh/wrappers/git'
}
function adaptGitCommand(file, argv=[]) {
  if (!matchGit(file)) return null
  return {command:'/system/bin/sh',args:[bridge,binary,...argv]}
}
function targetFor(file, options) {
  if (!active || typeof file !== 'string' || !file) return null
  if (matchGit(file)) return binary
  if (file.startsWith('/system/') || file.startsWith('/apex/')) return null
  // A bare name is bridged only for known bundled commands. The linker
  // bridge deliberately strips PATH, so pass the absolute Termux entrypoint.
  if (!file.includes('/')) return bundled.has(file) ? root + '/bin/' + file : null
  if (path.isAbsolute(file)) {
    const resolved = privatePath(file)
    return inside(resolved,privateFiles) ? resolved : null
  }
  // A workspace script under the app's private files directory is noexec too.
  // Resolve it against child cwd exactly as child_process would.
  const cwd = typeof options?.cwd === 'string' ? options.cwd
    : options?.cwd instanceof URL && options.cwd.protocol === 'file:'
      ? fileURLToPath(options.cwd) : process.cwd()
  const resolved = privatePath(path.resolve(cwd,file))
  return inside(resolved,privateFiles) ? resolved : null
}
// execa/pnpm and plugin subprocesses can replace env instead of inheriting it.
// Restore only non-secret runtime plumbing required by the linker bridge.
// Do NOT restore credentials, proxy auth, tokens, or other caller-stripped env.
function bridgeOptions(target, options, argv) {
  if (!options?.env || typeof options.env !== 'object') return options
  const env = {...options.env}
  const defaults = {
    TERMUX__PREFIX:root, PREFIX:root, DSH_ANDROID_STANDALONE:'1',
    LD_LIBRARY_PATH:root+'/lib'
  }
  for (const [key,value] of Object.entries(defaults))
    if (env[key] == null) env[key] = value
  // A package manager started by a plugin must load this bridge in its own
  // Node process as well. Do not reintroduce the parent's arbitrary Node flags.
  const packageManager = /^(?:npm|npx|pnpm|pnpx)$/.test(path.basename(target)) &&
    inside(target,root+'/bin') || target === root+'/bin/node' &&
    typeof argv[0] === 'string' &&
    inside(privatePath(argv[0]),root+'/lib/node_modules') &&
    /\/(?:npm|pnpm)\/bin\//.test(privatePath(argv[0]))
  if (packageManager && env.NODE_OPTIONS == null)
    env.NODE_OPTIONS = '--require='+root+'/libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs'
  if (target === binary) {
    for (const key of ['GIT_EXEC_PATH','GIT_TEMPLATE_DIR','GIT_CONFIG_SYSTEM',
      'GIT_SSL_CAINFO','SSL_CERT_FILE','CURL_CA_BUNDLE','LD_PRELOAD',
      'TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE','TERMUX_EXEC__EXECVE_CALL__INTERCEPT',
      'TERMUX__ROOTFS','TERMUX_APP__DATA_DIR','TERMUX_APP__LEGACY_DATA_DIR'])
      if (env[key] == null && process.env[key]) env[key] = process.env[key]
    if (env.GIT_TERMINAL_PROMPT == null) env.GIT_TERMINAL_PROMPT = '0'
  }
  return {...options,env}
}
function adaptAndroidCommand(file, argv=[], options={}) {
  const target = targetFor(file,options)
  if (!target) return null
  return {command:'/system/bin/sh',args:[bridge,target,...argv],
    options:bridgeOptions(target,options,argv)}
}
// pnpm 11's Git prepare-package path synthesizes the lifecycle command
// "pnpm install" after its normal build authorization check. The parent
// launches sh -c directly, so a PATH-only fix cannot find the bundled CLI.
// Reuse the current, known bundled pnpm entrypoint for this exact stage;
// never override arbitrary package scripts, explicit custom shells, build
// authorization, or dependency resolution options.
const PNPM_INTERRUPT_TRAP = "trap 'if [ \"$?\" -eq 130 ]; then trap - INT; kill -s INT $$; fi; trap \"trap - INT; kill -s INT $$\" INT' INT; "
function bundledPnpmEntry() {
  const arg = process.argv[1]
  if (!arg || !path.isAbsolute(arg)) return null
  let entry = privatePath(arg)
  if (entry === root+'/bin/pnpm') {
    try { entry = privatePath(fs.realpathSync(arg)) } catch { return null }
  }
  const allowed = ['pnpm.cjs','pnpm.mjs','pnpm.js']
    .map(name => root+'/lib/node_modules/pnpm/bin/'+name)
  return allowed.includes(entry) ? entry : null
}
function adaptPnpmPrepareInstall(command, argv=[], options={}) {
  if (!active || options?.shell || !['sh','/bin/sh','/system/bin/sh'].includes(command)) return null
  if (argv.length !== 2 || argv[0] !== '-c' ||
      !['pnpm install',PNPM_INTERRUPT_TRAP+'pnpm install'].includes(argv[1])) return null
  const env = options?.env
  if (env?.npm_lifecycle_event !== 'pnpm-install' || env.npm_lifecycle_script !== 'pnpm install') return null
  const cwd = typeof options.cwd === 'string' ? privatePath(options.cwd) : null
  if (!cwd || !path.isAbsolute(cwd) || !inside(cwd,privateFiles) ||
      typeof env.npm_package_json !== 'string' ||
      privatePath(env.npm_package_json) !== cwd+'/package.json') return null
  const entry = bundledPnpmEntry()
  if (!entry) return null
  // Direct argv dispatch retains cwd, stdio, process-group and cancellation
  // semantics without reparsing shell text. The Node CLI receives the same
  // environment/flags as the original approved nested install.
  return adaptAndroidCommand(root+'/bin/node',[entry,'install'],options)
}

// Package-manager lifecycle scripts have already passed pnpm's own build
// authorization. Adapt only the actual bundled pnpm process and its exact
// lifecycle shell invocation; preserve command text, cwd, stdio and signals.
// Do not change approval policies or route unrelated explicit shells.
function bundledNpmEntry() {
  const arg = process.argv[1]
  if (!arg || !path.isAbsolute(arg)) return null
  let entry = privatePath(arg)
  if (entry === root+'/bin/npm' || entry === root+'/bin/npx') {
    try { entry = privatePath(fs.realpathSync(arg)) } catch { return null }
  }
  return ['npm-cli.js','npx-cli.js'].some(name=>entry===root+'/lib/node_modules/npm/bin/'+name)
    ? entry : null
}
function adaptPnpmLifecycle(command, argv=[], options={}) {
  if (!active || options?.shell || !['sh','/bin/sh','/system/bin/sh'].includes(command)) return null
  if (argv.length !== 2 || argv[0] !== '-c' || !(bundledPnpmEntry() || bundledNpmEntry())) return null
  const env = options?.env
  const script = env?.npm_lifecycle_script
  if (typeof env?.npm_lifecycle_event !== 'string' ||
      !env.npm_lifecycle_event || typeof script !== 'string' || !script) return null
  if (argv[1] !== script && argv[1] !== PNPM_INTERRUPT_TRAP+script) return null
  const cwd = typeof options.cwd === 'string' ? privatePath(options.cwd) : null
  if (!cwd || !path.isAbsolute(cwd) || !inside(cwd,privateFiles) ||
      typeof env.npm_package_json !== 'string' ||
      privatePath(env.npm_package_json) !== cwd+'/package.json') return null
  // Do not depend on Bash's implicit BASH_ENV startup. Some shipped
  // Android shell launchers enter sh-compatible/privileged modes that
  // ignore it. The exact Node postinstall can use the working Node CLI
  // directly, and other scripts explicitly source a POSIX startup file.
  const lifecycleEnv={...env,TERMUX__PREFIX:root,PREFIX:root,
    DSH_ANDROID_STANDALONE:'1',DSH_ANDROID_PNPM_LIFECYCLE:'1',
    DSH_ANDROID_PNPM_BIN_PATH:typeof env.PATH === 'string' ? env.PATH : '',
    DSH_ANDROID_LIFECYCLE_INIT:root+'/libexec/dsh-mobile/android-package-lifecycle.sh'}
  lifecycleEnv.LD_LIBRARY_PATH ||= root+'/lib'
  const requireFlag='--require='+root+'/libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs'
  if (!String(lifecycleEnv.NODE_OPTIONS||'').split(/\s+/).includes(requireFlag))
    lifecycleEnv.NODE_OPTIONS=[lifecycleEnv.NODE_OPTIONS,requireFlag].filter(Boolean).join(' ')
  delete lifecycleEnv.BASH_ENV
  delete lifecycleEnv.LD_PRELOAD
  if (env.npm_lifecycle_event==='postinstall' && script==='node install.js')
    return adaptAndroidCommand(root+'/bin/node',['install.js'],{...options,env:lifecycleEnv})
  // The fixed prefix has no package-supplied interpolation. The remainder
  // is the same already-authorized lifecycle shell text, with its original
  // quoting, conditional operators and pnpm interrupt handler unchanged.
  return {command:'/system/bin/sh',
    args:['-c','. "$DSH_ANDROID_LIFECYCLE_INIT" || exit $?;\n'+argv[1]],
    options:{...options,shell:false,env:lifecycleEnv}}
}

function defaultForkNode(execPath=process.execPath) {
  // Node launched by linker64 can report the linker as process.execPath.
  // Only repair implicit fork() targets, never explicit system executables.
  return active && /^\/(?:system\/bin|apex\/com\.android\.runtime\/bin)\/linker64$/.test(execPath)
    ? root+'/bin/node' : execPath
}
function spawnOptions(args, options) {
  return Array.isArray(args) || args == null ? options : args
}

// exec()/execSync() normally invoke /bin/sh -c; Android's system shell is
// /system/bin/sh, and a system-shell command cannot directly execve app-data
// Node/Bash executables. Run the caller's UNMODIFIED shell string via the
// known linker bridge and an embedded Bash with BASH_ENV command dispatch.
// Only default shell selections are adapted; explicit custom shells remain
// entirely under the caller's control.
function adaptShellCommand(command, options={}) {
  if (!active || typeof command !== 'string') return null
  if (options?.shell === false || (options?.shell && options.shell !== true)) return null
  const env = {...(options?.env || process.env)}
  // exec(command,{env:{...}}) may replace the entire environment. The
  // linker bridge and Bash dispatcher still need the internal Android
  // prefix and standalone marker; preserve all user-supplied variables.
  env.TERMUX__PREFIX ||= root
  env.PREFIX ||= root
  env.DSH_ANDROID_STANDALONE = '1'
  env.LD_LIBRARY_PATH ||= root + '/lib'
  env.BASH_ENV = root + '/libexec/dsh-mobile/android-bash-env.sh'
  // Embedded Bash receives a clean environment and routes native children
  // through Android's linker rather than inheriting a stale preloaded hook.
  delete env.LD_PRELOAD
  return {
    command:'/system/bin/sh',
    args:[bridge,root+'/bin/bash','-c',command],
    options:{...options,shell:false,env}
  }
}

if (active) {
  // When Android reports its system linker rather than the running Node
  // executable, package tools such as esbuild see the wrong process.execPath.
  // Correct only this known executable identity, leaving system commands and
  // explicitly chosen custom Node paths untouched.
  const actualNode = defaultForkNode()
  if (actualNode !== process.execPath && fs.existsSync(actualNode))
    process.execPath = actualNode
  const nativeSpawn = childProcess.spawn
  childProcess.spawn = function(command,args,options) {
    const argv = Array.isArray(args) ? args : []
    const opts = spawnOptions(args,options)
    const adapted = adaptPnpmPrepareInstall(command,argv,opts) ||
      adaptPnpmLifecycle(command,argv,opts) ||
      (!opts?.shell && adaptAndroidCommand(command,argv,opts))
    if (adapted) return nativeSpawn.call(this,adapted.command,adapted.args,adapted.options)
    return nativeSpawn.apply(this,arguments)
  }
  const nativeSpawnSync = childProcess.spawnSync
  childProcess.spawnSync = function(command,args,options) {
    const argv = Array.isArray(args) ? args : []
    const opts = spawnOptions(args,options)
    const adapted = adaptPnpmPrepareInstall(command,argv,opts) ||
      adaptPnpmLifecycle(command,argv,opts) ||
      (!opts?.shell && adaptAndroidCommand(command,argv,opts))
    if (adapted) return nativeSpawnSync.call(this,adapted.command,adapted.args,adapted.options)
    return nativeSpawnSync.apply(this,arguments)
  }
  const nativeExecFile = childProcess.execFile
  childProcess.execFile = function(file,args,options,callback) {
    const argv = Array.isArray(args) ? args : []
    const opts = spawnOptions(args,options)
    const adapted = !opts?.shell && adaptAndroidCommand(file,argv,opts)
    if (!adapted) return nativeExecFile.apply(this,arguments)
    // Retain every documented overload, callback, cwd and environment.
    const cb = typeof args === 'function' ? args :
      typeof options === 'function' ? options : callback
    return nativeExecFile.call(this,adapted.command,adapted.args,
      typeof adapted.options === 'object' && adapted.options !== null ? adapted.options : {},cb)
  }
  const nativeExecFileSync = childProcess.execFileSync
  childProcess.execFileSync = function(file,args,options) {
    const argv = Array.isArray(args) ? args : []
    const opts = spawnOptions(args,options)
    const adapted = !opts?.shell && adaptAndroidCommand(file,argv,opts)
    if (adapted) return nativeExecFileSync.call(this,adapted.command,adapted.args,adapted.options)
    return nativeExecFileSync.apply(this,arguments)
  }
  // Default Node exec() uses /bin/sh -c, which is unavailable on many
  // Android app runtimes. Use a real bundled Bash + BASH_ENV so 'node',
  // 'npm' and Termux tools resolve without unsafe PATH entries.
  const nativeExec = childProcess.exec
  childProcess.exec = function(command,options,callback) {
    const opts = options && typeof options === 'object' ? options : {}
    const adapted = adaptShellCommand(command,opts)
    if (!adapted) return nativeExec.apply(this,arguments)
    const cb = typeof options === 'function' ? options : callback
    return nativeExecFile.call(this,adapted.command,adapted.args,adapted.options,cb)
  }
  const nativeExecSync = childProcess.execSync
  childProcess.execSync = function(command,options) {
    const adapted = adaptShellCommand(command,options)
    if (!adapted) return nativeExecSync.apply(this,arguments)
    return nativeExecFileSync.call(this,adapted.command,adapted.args,adapted.options)
  }
  // Node fork() uses its own internal spawn implementation; patching the
  // exported spawn() alone cannot fix fork(process.execPath) on Android.
  // Route its execPath through the system shell, prefixing the fork's
  // execArgv with [bridge, realNode]. IPC stdio stays owned by native fork().
  const nativeFork = childProcess.fork
  childProcess.fork = function(modulePath,args,options) {
    const hasArgs = Array.isArray(args)
    const opts = spawnOptions(args,options)
    const nodePath = opts?.execPath || defaultForkNode()
    const adapted = adaptAndroidCommand(nodePath,[],opts)
    if (!adapted || opts?.shell) return nativeFork.apply(this,arguments)
    const next = {
      ...adapted.options,
      execPath: adapted.command,
      execArgv: [...adapted.args,...(opts?.execArgv || process.execArgv)]
    }
    return nativeFork.call(this,modulePath,hasArgs ? args : [],next)
  }
  // Refresh ESM named exports (spawn, fork, execFile, etc.) for pnpm/DSH.
  syncBuiltinESMExports()
}

module.exports = {adaptGitCommand,adaptAndroidCommand,adaptShellCommand,adaptPnpmPrepareInstall,adaptPnpmLifecycle,defaultForkNode}
