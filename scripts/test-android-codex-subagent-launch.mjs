#!/usr/bin/env node
// Exercises the patched production argv function with an Android linker-valued
// execPath, without executing Android paths on the build host. Pass --bundle
// PATH to validate an existing published lib/index.js, or --published to pack
// the pinned optional product package separately from the runtime graph.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { runInNewContext } from 'node:vm'
import { patchCodexSubagentLaunch } from './android-codex-subagent-launch-patch.mjs'

const fixture = `const CODEX_PACKAGE_BIN = "/fixture/@openai/codex/bin/codex.js";
function codexAppServerArgv() {
\treturn [
\t\tprocess.execPath,
\t\tCODEX_PACKAGE_BIN,
\t\t"app-server",
\t\t"--stdio"
\t];
}
export { codexAppServerArgv };
`
const prefix = '/data/data/com.dshmobile.shell/files/usr'
const linker = '/apex/com.android.runtime/bin/linker64'
const wrapper = '/data/data/com.dshmobile.shell/files/with spaces/@openai/codex/bin/codex.js'
const marker = 'DSH_ANDROID_CODEX_SUBAGENT_NODE_LAUNCH_V1'
const packageName = '@deepseek-ai/dsh-subagent-codex'
const packageVersion = '0.2.2-rc.5'
const options = process.argv.slice(2)
const publishedMode = options.length === 1 && options[0] === '--published'
if (options.length && !publishedMode && (options.length !== 2 || options[0] !== '--bundle')) {
  throw new Error('usage: test-android-codex-subagent-launch.mjs [--bundle PATH | --published]')
}
const temporary = mkdtempSync(join(tmpdir(), 'dsh-codex-launch-'))
const entry = join(temporary, 'index.js')

function packageCommand(command, args) {
  const result = spawnSync(command, args, {
    cwd: temporary,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, npm_config_fetch_retries: '0', npm_config_fetch_timeout: '30000' },
  })
  if (result.error || result.status !== 0) {
    throw new Error(`${command} failed: ${result.error?.message || result.stderr || result.stdout}`)
  }
  return result.stdout
}

function publishedBundle() {
  const packed = JSON.parse(packageCommand('npm', [
    'pack', `${packageName}@${packageVersion}`, '--ignore-scripts', '--json', '--pack-destination', temporary,
  ]))
  assert.ok(Array.isArray(packed), 'npm pack must return package metadata')
  assert.equal(packed.length, 1, 'pack exactly the optional product package')
  const metadata = packed[0]
  assert.equal(metadata.name, packageName)
  assert.equal(metadata.version, packageVersion)
  assert.equal(typeof metadata.filename, 'string')
  assert.equal(basename(metadata.filename), metadata.filename, 'archive must stay inside the temporary directory')
  assert.ok(metadata.filename.endsWith('.tgz'), 'npm pack must produce a package archive')
  packageCommand('tar', ['-xzf', join(temporary, metadata.filename), '-C', temporary])
  const manifest = JSON.parse(readFileSync(join(temporary, 'package/package.json'), 'utf8'))
  assert.equal(manifest.name, packageName)
  assert.equal(manifest.version, packageVersion)
  return join(temporary, 'package/lib/index.js')
}

function productionArgv(source, env, execPath = linker) {
  const declarations = [...source.matchAll(/^function codexAppServerArgv\(\)\s*\{[\s\S]*?^\}/gm)]
  assert.equal(declarations.length, 1, 'expected exactly one production argv function')
  return Array.from(runInNewContext(`(${declarations[0][0]})()`, {
    process: { execPath, env },
    CODEX_PACKAGE_BIN: wrapper,
  }, { timeout: 1000 }))
}

function verifyArgv(source) {
  assert.deepEqual(productionArgv(source, { DSH_ANDROID_STANDALONE:'1', TERMUX__PREFIX:prefix }),
    [prefix + '/bin/node', wrapper, 'app-server', '--stdio'])
  assert.deepEqual(productionArgv(source, { DSH_ANDROID_STANDALONE:'1', PREFIX:prefix + '///' }),
    [prefix + '/bin/node', wrapper, 'app-server', '--stdio'])
  assert.equal(productionArgv(source, {
    DSH_ANDROID_STANDALONE:'1', TERMUX__PREFIX:prefix, PREFIX:'/other/prefix',
  })[0], prefix + '/bin/node', 'TERMUX__PREFIX takes precedence')
  assert.deepEqual(productionArgv(source, { PREFIX:'../bad' }, '/usr/local/bin/node'),
    ['/usr/local/bin/node', wrapper, 'app-server', '--stdio'], 'desktop launch stays unchanged')
  assert.equal(productionArgv(source, { DSH_ANDROID_STANDALONE:'0' })[0], linker,
    'Android behavior requires an explicit standalone flag')
  for (const invalid of [undefined, '', 'relative/usr', '/data/../usr', '/data/\0usr']) {
    assert.throws(() => productionArgv(source, { DSH_ANDROID_STANDALONE:'1', PREFIX:invalid }),
      /embedded Node prefix unavailable/)
  }
}

function rejectUntouched(source, expected) {
  writeFileSync(entry, source)
  assert.throws(() => patchCodexSubagentLaunch(entry), expected)
  assert.equal(readFileSync(entry, 'utf8'), source, 'rejected source must not be written')
}

try {
  writeFileSync(entry, fixture)
  assert.equal(patchCodexSubagentLaunch(entry), 'patched')
  const patched = readFileSync(entry, 'utf8')
  assert.equal(patched.split(marker).length, 2)
  verifyArgv(patched)
  assert.equal(patchCodexSubagentLaunch(entry), 'already')
  assert.equal(readFileSync(entry, 'utf8'), patched, 'reapplying must preserve exact bytes')
  rejectUntouched(fixture.replace('process.execPath,', 'customNode,'), /upstream launch seam/)
  rejectUntouched(fixture + fixture, /unique codexAppServerArgv declaration/)
  rejectUntouched(fixture + '\nconst broken = ;\n', /syntax validation failed/)
  rejectUntouched(patched.replace('"/bin/node"', '"/bin/other-node"'), /existing launch patch has changed/)
  rejectUntouched(fixture + '// ' + marker + '\n', /existing launch patch has changed/)

  // Run the asset's actual syntax-check functions with a fake linker path and
  // a spawn recorder; check parsing with the host Node while preserving stdin.
  const asset = readFileSync(new URL('../app/src/main/assets/codex-subagent-compat.mjs', import.meta.url), 'utf8')
  const start = asset.indexOf('function syntaxCheckLaunch() {')
  const end = asset.indexOf('\nfunction plan(', start)
  assert.ok(start >= 0 && end > start, 'syntax-check production seam is required')
  const checkSource = asset.slice(start, end)
  function loadCheck(env, spawn, execPath = linker) {
    return runInNewContext(checkSource + '\ncheck', {
      process: { execPath, env }, spawnSync:spawn,
    }, { timeout:1000 })
  }
  const calls = []
  const check = loadCheck({ DSH_ANDROID_STANDALONE:'1', TERMUX__PREFIX:prefix },
    (command, args, configuration) => {
      calls.push({ command, args:Array.from(args), configuration })
      return spawnSync(process.execPath, Array.from(args).slice(1), configuration)
    })
  const valid = 'export const exactInput = "quoted value";\n'
  assert.equal(check(valid), true)
  assert.equal(check('export const broken = ;\n'), false, 'invalid source must fail actual Node parsing')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].command, '/system/bin/linker64')
  assert.deepEqual(calls[0].args, [prefix + '/bin/node', '--input-type=module', '--check'])
  assert.equal(calls[0].configuration.input, valid, 'syntax validation must preserve source stdin')
  assert.equal(calls[0].configuration.timeout, 6000)
  assert.equal(calls[0].configuration.maxBuffer, 2 * 1024 * 1024)
  assert.equal(calls[0].configuration.encoding, 'utf8')
  assert.equal(loadCheck({ DSH_ANDROID_STANDALONE:'1', PREFIX:prefix + '/' }, (command, args) => {
    assert.equal(command, '/system/bin/linker64')
    assert.equal(args[0], prefix + '/bin/node')
    return { status:0 }
  })(valid), true)
  assert.equal(loadCheck({}, (command, args) => {
    assert.equal(command, '/usr/bin/node')
    assert.deepEqual(Array.from(args), ['--input-type=module', '--check'])
    return { status:0 }
  }, '/usr/bin/node')(valid), true)
  for (const invalid of [undefined, '', 'relative', '/data/../usr', '/data/\0usr']) {
    let spawned = false
    const rejected = loadCheck({ DSH_ANDROID_STANDALONE:'1', PREFIX:invalid }, () => {
      spawned = true
      return { status:0 }
    })
    assert.equal(rejected(valid), false)
    assert.equal(spawned, false, 'invalid Android prefix must not launch a process')
  }
  assert.equal(loadCheck({}, () => ({ status:0, error:new Error('failed') }))(valid), false)
  assert.equal(loadCheck({}, () => ({ status:null, error:new Error('timeout') }))(valid), false)
  assert.equal(loadCheck({}, () => { throw new Error('spawn failed') })(valid), false)

  if (options.length) {
    const bundle = publishedMode ? publishedBundle() : options[1]
    writeFileSync(entry, readFileSync(bundle, 'utf8'))
    assert.equal(patchCodexSubagentLaunch(entry), 'patched', 'published bundle must expose the supported seam')
    const published = readFileSync(entry, 'utf8')
    verifyArgv(published)
    assert.equal(patchCodexSubagentLaunch(entry), 'already')
    assert.equal(readFileSync(entry, 'utf8'), published)
    console.log('[DSH] Published subagent-codex bundle launch patch, syntax and idempotence: OK')
  }
  console.log('[DSH] Codex Android Node argv, desktop parity, fail-closed patch and bounded syntax-check launch: OK')
} finally {
  rmSync(temporary, { recursive:true, force:true })
}
