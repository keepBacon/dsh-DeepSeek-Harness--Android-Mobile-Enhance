#!/usr/bin/env node
/**
 * Android compatibility patcher for the published DeepSeek Harness package graph.
 *
 * The Android APK uses one embedded Node process, so unavailable desktop-only
 * native helpers are adapted only at their platform boundary.  Every rewrite
 * is idempotent and anchored; mandatory boot patches fail closed when upstream
 * changes instead of silently producing a broken APK.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'
import { guardSkillApply } from './safe-mode-skill-patch.mjs'
import { patchSubagentModelRouting } from './android-subagent-model-routing-patch.mjs'
import { patchSubagentForkModel } from './android-subagent-fork-model-patch.mjs'
import { patchCodexSubagentLaunch } from './android-codex-subagent-launch-patch.mjs'
import {
  patchSubagentBaseDelegation,
  patchSubagentForkPreset,
  patchSubagentModelSettings,
} from './android-subagent-ui-presets-patch.mjs'

const STRIP_WRAP = { prefix: 'async function __dsh_program__() {\n', suffix: '\n}' }

function unwrapAndroidRunCodeFence(program) {
  const source = String(program)
  const match = /^\s*```(?:ts|typescript|js|javascript)?[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(source)
  return match ? match[1] : source
}

function androidBacktickEscaped(source, index) {
  let slashes = 0
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i--) slashes++
  return slashes % 2 === 1
}

function androidStripCandidate(program) {
  const stripped = stripTypeScriptTypes(STRIP_WRAP.prefix + program + STRIP_WRAP.suffix)
  return stripped.slice(STRIP_WRAP.prefix.length, stripped.length - STRIP_WRAP.suffix.length)
}

function repairAndroidMarkdownTemplateLiteral(program) {
  if (program.length > 1024 * 1024) return program
  const anchor = /(?:\b(?:content|text|body|plan|prompt|markdown|message|patch|html|xml|sql|script|data)\s*:\s*|\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*)`/g
  let found = 0
  for (let match; (match = anchor.exec(program)) !== null && found < 16;) {
    found++
    const open = match.index + match[0].lastIndexOf('`')
    const ticks = []
    for (let i = open + 1; i < program.length && ticks.length < 128; i++) {
      if (program[i] === '`' && !androidBacktickEscaped(program, i)) ticks.push(i)
    }
    if (ticks.length < 3) continue
    for (let k = 2; k < ticks.length; k++) {
      const close = ticks[k]
      const tail = program.slice(close + 1).match(/^\s*/)?.[0].length ?? 0
      const next = program[close + 1 + tail] ?? ''
      if (next && !',;)}].'.includes(next)) continue
      const span = program.slice(open + 1, close)
      if (span.length < 80 && !span.includes('\n')) continue
      const interior = new Set(ticks.slice(0, k))
      let candidate = ''
      for (let i = 0; i < program.length; i++) {
        if (interior.has(i)) candidate += '\\'
        candidate += program[i]
      }
      try {
        androidStripCandidate(candidate)
        return candidate
      } catch {}
    }
  }
  return program
}

function formatAndroidRunCodeSyntaxError(error, program) {
  const raw = error instanceof Error ? error.message : String(error)
  const message = raw.length > 3500 ? raw.slice(0, 3500) + '…' : raw
  const location = /\[(\d+):(\d+)\]/.exec(raw)
  let excerpt = ''
  if (location) {
    const bodyLine = Math.max(1, Number(location[1]) - 1)
    const column = Number(location[2])
    const lines = String(program).split(/\r?\n/)
    const start = Math.max(0, bodyLine - 3)
    const end = Math.min(lines.length, bodyLine + 2)
    const shown = []
    for (let i = start; i < end; i++) shown.push(`${i + 1} | ${lines[i]}`)
    excerpt = `\nProgram location: line ${bodyLine}, column ${column}\n${shown.join('\n')}`
  }
  return `${message}${excerpt}\nDSH Android syntax guard: run_code accepts TypeScript source, not Markdown. Do not wrap Markdown, code fences, HTML, JSON, shell scripts, or arbitrary long text in JavaScript backtick template literals; embedded backticks can terminate the literal and cause Expression expected. Keep the program small and pass text with JSON-safe quoted strings or content-oriented tool calls.`
}

function androidStripRunCodeProgram(program) {
  const source = unwrapAndroidRunCodeFence(program)
  try {
    return androidStripCandidate(source)
  } catch (firstError) {
    const repaired = repairAndroidMarkdownTemplateLiteral(source)
    if (repaired !== source) {
      try { return androidStripCandidate(repaired) } catch {}
    }
    throw new SyntaxError(formatAndroidRunCodeSyntaxError(firstError, source))
  }
}

function runAndroidCodeModeCompatSelfTest() {
  const valid = 'const value: number = 7; return value'
  if (!androidStripRunCodeProgram(valid).includes('return value')) throw new Error('valid TypeScript strip failed')
  const fenced = ['```ts', 'const value: number = 9; return value', '```'].join('\n')
  if (!androidStripRunCodeProgram(fenced).includes('return value')) throw new Error('fenced TypeScript unwrap failed')
  const broken = [
    'const payload = { plan: `# Build plan',
    'Use `*.xmf` and `mesh.h` in the generated Markdown.',
    '` };',
    'return payload.plan;',
  ].join('\n')
  let rejected = false
  try { androidStripCandidate(broken) } catch { rejected = true }
  if (!rejected) throw new Error('broken Markdown template unexpectedly parsed')
  const repaired = androidStripRunCodeProgram(broken)
  if (!repaired.includes('\\`*.xmf\\`')) throw new Error('Markdown backtick repair did not run')
  const safe = 'const a = `x`; const b = `y`; return a + b'
  if (!androidStripRunCodeProgram(safe).includes('const a')) throw new Error('valid template literals changed')
  try {
    androidStripRunCodeProgram('const value = { a: 1 b: 2 }; return value')
    throw new Error('invalid object unexpectedly parsed')
  } catch (error) {
    if (!String(error).includes('syntax guard')) throw error
  }
  console.log('[DSH] Android run_code TypeScript compatibility self-test: OK')
}

if (process.argv[2] === '--self-test') {
  runAndroidCodeModeCompatSelfTest()
  process.exit(0)
}

const prefix = path.resolve(process.argv[2] || '')
if (!prefix || prefix === path.resolve('.')) {
  console.error('usage: node android-runtime-patch.mjs <runtime-prefix>')
  process.exit(2)
}
const modulesRoot = path.join(prefix, 'lib', 'node_modules')
const report = []

const targetVersion = process.env.DSH_TARGET_VERSION || ''
function parseSemver(value) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?/.exec(String(value).trim())
  if (!m) return null
  const rank = m[4] === 'alpha' ? 0 : m[4] === 'beta' ? 1 : m[4] === 'rc' ? 2 : 3
  return [Number(m[1]), Number(m[2]), Number(m[3]), rank, Number(m[5] || 0)]
}
function versionAtLeast(value, floor) {
  const a = parseSemver(value), b = parseSemver(floor)
  if (!a || !b) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return true
}
const requireBuiltinMandatory = versionAtLeast(targetVersion, '0.1.6-alpha.2')
const androidStableStorageMandatory = versionAtLeast(targetVersion, '0.1.5-rc.1')
const androidFlockMandatory = versionAtLeast(targetVersion, '0.1.5-rc.1')
const androidPermissionPresetGuardMandatory = versionAtLeast(targetVersion, '0.1.5-rc.2')
const androidLegacyToolOutputSchemaCompatMandatory = versionAtLeast(targetVersion, '0.1.5-rc.2')
const androidDuplicateLoaderCompatMandatory = versionAtLeast(targetVersion, '0.1.5-rc.2') && !versionAtLeast(targetVersion, '0.1.6-alpha.0')
const androidCodeModeCompatMandatory = versionAtLeast(targetVersion, '0.1.5-rc.2') && !versionAtLeast(targetVersion, '0.1.6-alpha.0')
const androidPtcNodeLaunchMandatory = versionAtLeast(targetVersion, '0.2.2-rc.5')
const warn = (msg) => console.error(`[DSH Android compat] WARN: ${msg}`)
const info = (name, status, file = '') => report.push({ name, status, file: file ? path.relative(prefix, file) : '' })

function read(file) { try { return fs.readFileSync(file, 'utf8') } catch { return '' } }
function write(file, text) { fs.writeFileSync(file, text) }

function packageDirsByName(wanted) {
  const out = []
  const seen = new Set()
  const stack = [modulesRoot]
  while (stack.length) {
    const dir = stack.pop()
    let ents
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    const manifest = path.join(dir, 'package.json')
    if (fs.existsSync(manifest)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'))
        if (wanted.has(pkg.name) && !seen.has(dir)) { seen.add(dir); out.push(dir) }
      } catch {}
    }
    for (const ent of ents) {
      if (!ent.isDirectory()) continue
      if (ent.name === '.cache' || ent.name === '.git' || ent.name === 'build' || ent.name === 'prebuilds') continue
      stack.push(path.join(dir, ent.name))
    }
  }
  return out
}

const wanted = new Set([
  'node-addon-require-builtin',
  '@deepseek-ai/node-addon-system',
  '@deepseek-ai/dsh-session-persistence-jsonl',
  '@deepseek-ai/dsh-attachment-local',
  '@deepseek-ai/dsh-fs-local',
  '@deepseek-ai/dsh-tool-fs-search',
  '@vscode/ripgrep',
  '@deepseek-ai/dsh-settings',
  '@deepseek-ai/dsh-permission-presets',
  '@deepseek-ai/dsh-llm-pi-ai',
  '@deepseek-ai/dsh-client-modules',
  '@deepseek-ai/dsh-code-runtime-worker-thread',
  '@deepseek-ai/dsh-ptc-runtime-node',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/cordis-plugin-loader',
  '@deepseek-ai/dsh-sandbox-local',
  '@deepseek-ai/dsh-subprocess-local',
  '@deepseek-ai/dsh-bash-local',
  '@deepseek-ai/dsh-terminal-bash',
  '@deepseek-ai/dsh-web-fetch-http',
  '@deepseek-ai/dsh-tool-web',
  '@deepseek-ai/dsh-skill-filesystem',
  '@deepseek-ai/dsh-tool-skill',
  '@deepseek-ai/dsh-tool-subagent',
  '@deepseek-ai/dsh-subagent',
  '@deepseek-ai/dsh-subagent-codex',
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-client-ui-settings-subagent',
])
const dirs = packageDirsByName(wanted)
const byName = new Map()
for (const dir of dirs) {
  try {
    const name = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name
    if (!byName.has(name)) byName.set(name, [])
    byName.get(name).push(dir)
  } catch {}
}

function eachPackage(name, relFile, fn, { mandatory = false, requiredIfPresent = false } = {}) {
  // Preflight inspects only the actual loader. Other mandatory patches must
  // not execute against an incomplete test fixture or mutate the runtime.
  if (process.env.DSH_COMPAT_PREFLIGHT_ONLY === '1') return
  const selected = process.env.DSH_COMPAT_ONLY_PACKAGES?.split(',').filter(Boolean)
  if (selected?.length && !selected.includes(name)) return
  const packages = byName.get(name) ?? []
  if (!packages.length) {
    if (mandatory) throw new Error(`mandatory package not found: ${name}`)
    warn(`${name} not installed; skip`)
    info(name, 'missing')
    return
  }
  let ok = 0
  for (const dir of packages) {
    const file = path.join(dir, relFile)
    if (!fs.existsSync(file)) {
      if (mandatory || requiredIfPresent) throw new Error(`required patch target missing: ${file}`)
      warn(`${name}: ${relFile} missing; skip this instance`)
      info(name, 'target-missing', file)
      continue
    }
    const status = fn(file)
    info(name, status, file)
    if (status === 'patched' || status === 'already' || status === 'upstream-safe') ok++
  }
  if ((mandatory || requiredIfPresent) && ok !== packages.length) {
    throw new Error(`required Android compatibility patch incomplete: ${name} (${ok}/${packages.length})`)
  }
}


function checkPatchedJavaScript(file) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`patched JavaScript failed syntax check: ${file}\n${result.stderr || result.stdout}`)
}

// Legacy 0.2.2 compatibility only. The 0.3 release family owns live model
// selection settings at the Host; the old Session policy transformation is
// incompatible with that contract. Preserve the upstream authorization and
// preset defaults rather than porting the old policy override.
if (versionAtLeast(targetVersion, '0.2.2-rc.5') && !versionAtLeast(targetVersion, '0.3.0-alpha.0')) {
  eachPackage('@deepseek-ai/dsh-tool-subagent', 'lib/index.js', patchSubagentModelRouting, { mandatory: true })
  eachPackage('@deepseek-ai/dsh-subagent', 'lib/index.js', patchSubagentForkModel, { mandatory: true })
  eachPackage('@deepseek-ai/dsh-base', 'cordis.patch.yml', patchSubagentBaseDelegation, { mandatory: true })
  for (const preset of ['standard', 'ptc', 'cordis']) {
    eachPackage('@deepseek-ai/dsh-web-app', `presets/${preset}.patch.yml`, patchSubagentForkPreset, { mandatory: true })
  }
  eachPackage('@deepseek-ai/dsh-client-ui-settings-subagent', 'lib/client.js', patchSubagentModelSettings, { mandatory: true })
}
// Optional legacy Codex launcher is independently verified on the pinned 0.2.2
// package; the 0.3 family must not inherit an unreviewed launcher rewrite.
if (versionAtLeast(targetVersion, '0.2.2-rc.5') && !versionAtLeast(targetVersion, '0.3.0-alpha.0')) {
  eachPackage('@deepseek-ai/dsh-subagent-codex', 'lib/index.js', patchCodexSubagentLaunch, { requiredIfPresent: true })
}
if (versionAtLeast(targetVersion, '0.3.0-alpha.0')) {
  eachPackage('@deepseek-ai/dsh-tool-subagent', 'lib/index.js', file => {
    const source = read(file)
    if (!source.includes('subagentModelSelection') || !source.includes('allowedRoutes') ||
        !source.includes('MODEL_ROUTE_NOT_ALLOWED')) {
      throw new Error('upstream Host model selection authorization seam changed: ' + file)
    }
    return 'upstream-safe'
  }, { mandatory: true })
  eachPackage('@deepseek-ai/dsh-tool-subagent', 'lib/model-selection-settings.js', file => {
    const source = read(file)
    if (!source.includes('allowedRoutes') || !source.includes('INVALID_MODEL_SELECTION_SETTINGS')) {
      throw new Error('upstream live model selection settings seam changed: ' + file)
    }
    return 'upstream-safe'
  }, { mandatory: true })
}

function patchCodeRuntimeWorker(indexFile) {
  let txt = read(indexFile)
  const marker = 'DSH Android compat: resilient run_code TypeScript syntax'
  if (txt.includes(marker)) return 'already'
  if (!txt.includes('stripTypeScriptTypes') || !txt.includes('request.program')) {
    warn(`code-runtime worker strip target changed: ${indexFile}`)
    return 'anchor-missing'
  }
  const insertionAnchor = /function\s+waitForPipeDrain\s*\(/
  const insertionMatches = txt.match(new RegExp(insertionAnchor.source, 'g')) ?? []
  if (insertionMatches.length !== 1) {
    warn(`code-runtime worker helper anchor changed (${insertionMatches.length}): ${indexFile}`)
    return 'anchor-missing'
  }
  const helpers = [
    `// ${marker}.`,
    unwrapAndroidRunCodeFence.toString(),
    androidBacktickEscaped.toString(),
    repairAndroidMarkdownTemplateLiteral.toString(),
    formatAndroidRunCodeSyntaxError.toString(),
    `function androidStripCandidate(program) {\n  const stripped = stripTypeScriptTypes(STRIP_WRAP.prefix + program + STRIP_WRAP.suffix);\n  return stripped.slice(STRIP_WRAP.prefix.length, stripped.length - STRIP_WRAP.suffix.length);\n}`,
    `function androidStripRunCodeProgram(program) {\n  const source = unwrapAndroidRunCodeFence(program);\n  try { return androidStripCandidate(source); } catch (firstError) {\n    const repaired = repairAndroidMarkdownTemplateLiteral(source);\n    if (repaired !== source) { try { return androidStripCandidate(repaired); } catch {} }\n    throw new SyntaxError(formatAndroidRunCodeSyntaxError(firstError, source));\n  }\n}`,
  ].join('\n\n') + '\n\n'
  txt = txt.replace(insertionAnchor, helpers + insertionMatches[0])

  const stripBlock = /const\s+stripped\s*=\s*stripTypeScriptTypes\(\s*STRIP_WRAP\.prefix\s*\+\s*request\.program\s*\+\s*STRIP_WRAP\.suffix\s*\)\s*;?\s*code\s*=\s*stripped\.slice\(\s*STRIP_WRAP\.prefix\.length\s*,\s*stripped\.length\s*-\s*STRIP_WRAP\.suffix\.length\s*\)\s*;?/
  const stripMatches = txt.match(new RegExp(stripBlock.source, 'g')) ?? []
  if (stripMatches.length !== 1) {
    warn(`code-runtime worker strip block changed (${stripMatches.length}): ${indexFile}`)
    return 'anchor-missing'
  }
  txt = txt.replace(stripBlock, 'code = androidStripRunCodeProgram(request.program);')
  write(indexFile, txt)
  checkPatchedJavaScript(indexFile)
  return 'patched'
}

function patchCodeModeGuidance(indexFile) {
  const packageDir = path.resolve(path.dirname(indexFile), '..')
  const files = walkJavaScriptFiles(path.join(packageDir, 'lib'))
  const guidance = ' Keep run_code programs small. Never embed Markdown, code fences, HTML, JSON, shell scripts, or arbitrary user text inside JavaScript template literals; those payloads may contain backticks and make the TypeScript invalid. Prefer JSON-safe quoted strings or a content-oriented tool call.'
  let changed = 0
  let already = false
  for (const file of files) {
    let txt = read(file)
    if (!txt) continue
    if (txt.includes('Never embed Markdown, code fences, HTML, JSON, shell scripts')) { already = true; continue }
    const anchor = 'Tool arguments must be lossless JSON.'
    if (!txt.includes(anchor)) continue
    txt = txt.replace(anchor, anchor + guidance)
    write(file, txt)
    checkPatchedJavaScript(file)
    changed++
  }
  if (changed > 0) return 'patched'
  if (already) return 'already'
  warn(`dsh-tools Code Mode guidance anchor changed under: ${packageDir}`)
  return 'anchor-missing'
}


// Android's linker64 is process.execPath when Node is loaded through the
// system linker. The PTC subprocess runtime must launch the *actual* Node
// executable, otherwise linker64 interprets --max-old-space-size=512 as an
// executable path and fails before run_code can start.
eachPackage('@deepseek-ai/dsh-ptc-runtime-node', 'lib/index.js', file => {
  let txt = read(file)
  const marker = 'DSH Android compat: PTC embedded Node launch and startup env'
  if (txt.includes(marker)) return 'already'
  const launchSeam = /(\bconst\s+launch\s*=\s*config\s*\?\?\s*\{[\s\S]{0,240}?\bexecutable:\s*)process\.execPath(?=\s*[,}])/g
  const launchMatches = [...txt.matchAll(launchSeam)]
  if (launchMatches.length !== 1 || !/kind:\s*["']pkg["']\s+in\s+process/.test(launchMatches[0][0])) {
    throw new Error('PTC 0.2.2 resolveLaunch default executable seam changed (' + launchMatches.length + '): ' + file)
  }
  txt = txt.replace(launchSeam, (_match, before) => before + [
    '(process.env.DSH_ANDROID_STANDALONE === "1" ? (() => {',
    '  const prefix = process.env.TERMUX__PREFIX || process.env.PREFIX;',
    '  if (!prefix || !prefix.startsWith("/") || prefix.split("/").includes(".."))',
    '    throw new Error("Android PTC launch: embedded Node prefix unavailable");',
    '  return prefix.replace(/\\/+$/, "") + "/bin/node";',
    '})() : process.execPath)',
  ].join('\n'))
  // The upstream PTC worker intentionally strips inherited credentials.
  // Retain only the non-secret Android bootstrap paths required by the
  // system-shell ELF bridge and dynamic linker, and never forward tokens.
  // The worker still calls clearProgramEnvironment before evaluating code.
  const spawnSeam = /(\bconst\s+handle\s*=\s*this\.ctx\.subprocess\.spawn\s*\(\s*\{\s*argv:\s*this\.confined\?\.argv\s*\?\?\s*argv)/g
  const spawnMatches = [...txt.matchAll(spawnSeam)]
  if (spawnMatches.length !== 1) {
    throw new Error('PTC 0.2.2 worker spawn env seam changed (' + spawnMatches.length + '): ' + file)
  }
  const setup = [
    '// ' + marker,
    'if (process.env.DSH_ANDROID_STANDALONE === "1") {',
    '  const prefix = process.env.TERMUX__PREFIX || process.env.PREFIX;',
    '  if (!prefix || !prefix.startsWith("/") || prefix.split("/").includes(".."))',
    '    throw new Error("Android PTC worker: embedded Node prefix unavailable");',
    '  env.TERMUX__PREFIX = prefix;',
    '  env.PREFIX = prefix;',
    '  if (process.env.LD_LIBRARY_PATH) env.LD_LIBRARY_PATH = process.env.LD_LIBRARY_PATH;',
    '  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;',
    '}',
  ].join('\n') + '\n'
  txt = txt.replace(spawnSeam, (_match, before) => setup + before)
  write(file, txt)
  checkPatchedJavaScript(file)
  return 'patched'
}, { mandatory: androidPtcNodeLaunchMandatory })

// PTC snapshots model-visible tool functions at the instant run_code starts.
// MCP reconnection may publish a newly ready generation just after that
// snapshot. In that case a program raises "tools.<name> is not a function"
// even though the tool becomes available a moment later.
// Only delay runs that REFER to an absent MCP name. No global sleep, no fake
// binding, and no stale definition is copied across agent tool scopes.
function patchPtcMcpStartupBarrier(indexFile) {
  const marker = 'DSH Android compat: wait for referenced MCP bindings'
  const dir = path.resolve(path.dirname(indexFile), '..')
  const files = walkJavaScriptFiles(path.join(dir, 'lib'))
  let changed = 0
  let already = 0
  const anchor = /for\s*\(\s*const\s+schema\s+of\s+tools\.schemas\(\s*exec\.agent\s*,\s*exec\.toolSet\s*\)\s*\)\s*\{/
  const injected = [
    '// ' + marker,
    'const androidMcpReferences = [...new Set(String(args.code).match(/\\bmcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+\\b/g) || [])];',
    'if (androidMcpReferences.length) {',
    '  const androidMissing = () => {',
    '    const registered = new Set(Array.from(tools.schemas(exec.agent, exec.toolSet), schema => schema.name));',
    '    return androidMcpReferences.filter(name => !registered.has(name));',
    '  };',
    '  let missing = androidMissing();',
    '  const deadline = Date.now() + 4000;',
    '  while (missing.length && Date.now() < deadline) {',
    '    runController.signal.throwIfAborted();',
    '    await new Promise(resolve => setTimeout(resolve, 100));',
    '    missing = androidMissing();',
    '  }',
    '  if (missing.length) throw new Error("MCP tool binding not registered: " + missing.join(", ") + ". Check MCP connection or retry when initialized.");',
    '}',
  ].join('\n')
  for (const file of files) {
    let source = read(file)
    if (!source || !source.includes('tools.schemas') || !source.includes('exec.toolSet')) continue
    if (source.includes(marker)) { already++; continue }
    const matches = source.match(new RegExp(anchor.source, 'g')) || []
    if (!matches.length) continue
    if (matches.length !== 1 || !source.includes('runController.signal')) {
      warn('PTC binding seam ambiguous: ' + file)
      return 'anchor-missing'
    }
    source = source.replace(anchor, injected + '\n' + matches[0])
    write(file, source)
    checkPatchedJavaScript(file)
    changed++
  }
  if (changed === 1) return 'patched'
  if (changed === 0 && already === 1) return 'already'
  warn('PTC binding seam not located uniquely in ' + dir)
  return 'anchor-missing'
}
eachPackage('@deepseek-ai/dsh-tool-executor-ptc', 'lib/index.js', patchPtcMcpStartupBarrier, {
  requiredIfPresent: androidStableStorageMandatory,
})

// Android-specific hardening for Code Mode syntax failures. The runtime first
// accepts accidental outer Markdown fences, then repairs only the narrow,
// parser-verified case where a long text/template literal contains Markdown
// backticks. All other syntax failures stay failures, but now include a useful
// location/excerpt and an explicit recovery instruction instead of the bare
// "Expression expected" loop.
eachPackage('@deepseek-ai/dsh-code-runtime-worker-thread', 'lib/index.js', patchCodeRuntimeWorker, {
  requiredIfPresent: androidCodeModeCompatMandatory,
})
eachPackage('@deepseek-ai/dsh-tools', 'lib/index.js', patchCodeModeGuidance)

// DSH 0.2.2's pi-ai adapter supports per-request fetch options, but does
// not explicitly supply one to the OpenAI SDK. In the embedded Android Node,
// model discovery and inference can both hit transport failures even when
// Termux curl works. Retry only the *initial transport failure* for the exact
// SenseNova HTTPS Chat Completions endpoint. Never change other providers,
// global fetch, proxy routing, certificate checks, or user config.
if (versionAtLeast(targetVersion, '0.2.2-rc.5')) {
  eachPackage('@deepseek-ai/dsh-llm-pi-ai', 'lib/index.js', file => {
    let txt = read(file)
    const marker = 'DSH Android compat: SenseNova scoped streaming transport'
    if (txt.includes(marker)) return 'already'
    const fn = /function\s+profileOptions\s*\(/g
    const funcs = [...txt.matchAll(fn)]
    if (funcs.length !== 1) throw new Error('SenseNova profileOptions seam changed ('+
      funcs.length+'): '+file)
    const seam = /maxRetries:\s*0\s*,/g
    const matches = [...txt.matchAll(seam)]
    if (matches.length !== 1) throw new Error('SenseNova model request options seam changed ('+
      matches.length+'): '+file)
    const helper = fs.readFileSync(
      new URL('./dsh-android-sensenova-completions.mjs', import.meta.url),
      'utf8').replace(/^export async function /gm, 'async function ')
      .replace(/^export function /gm, 'function ')
    txt = txt.replace(fn, '// '+marker+'\n'+helper+'\nfunction profileOptions(')
    txt = txt.replace(seam, match => match+'\n    ...process.env.DSH_ANDROID_STANDALONE === "1"'+
      ' && /^https:\\/\\/token\\.sensenova\\.cn\\/v1\\/?$/.test(String(profile.baseURL || ""))'+
      ' ? { fetch: androidSenseNovaCompletionsFetch } : {},')
    write(file, txt)
    checkPatchedJavaScript(file)
    return 'patched'
  }, { requiredIfPresent: true })
}

// StepFun Plan can emit an in-band EOF diagnostic after already streaming
// usable assistant content. DSH 0.1.5-rc.2 classifies every such pi-ai error as
// TRANSPORT, so llm-retry repeats the entire request up to its retry budget.
// Normalize only this provider + these known terminal wordings at the DSH-owned
// adapter seam. Real socket/network failures and every other provider remain
// errors and keep the normal retry behavior.
eachPackage('@deepseek-ai/dsh-llm-pi-ai', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: StepFun Plan incomplete-terminal normalization'
  if (txt.includes(marker)) return 'already'

  const functionAnchor = /function\s+mapStopReason\s*\(\s*message\s*,\s*contextWindow\s*\)\s*\{/
  const matches = txt.match(new RegExp(functionAnchor.source, 'g')) ?? []
  if (matches.length !== 1) {
    throw new Error(`StepFun Plan mapStopReason anchor changed (${matches.length} matches): ${file}`)
  }
  const injection = `${matches[0]}
  // ${marker}.
  const stepFunPlanProvider = typeof message.provider === "string"
    && (message.provider === "stepfun-plan" || message.provider.startsWith("stepfun-plan:"));
  const stepFunPlanTerminalText = typeof message.errorMessage === "string"
    && /(?:upstream\\s+)?stream ended before a completion event|stream ended without finish_reason/i.test(message.errorMessage);
  if (message.stopReason === "error"
    && stepFunPlanProvider
    && Array.isArray(message.content)
    && message.content.length > 0
    && stepFunPlanTerminalText) {
    return message.content.some((block) => block?.type === "toolCall")
      ? { kind: "tool-calls" }
      : { kind: "stop" };
  }`
  txt = txt.replace(functionAnchor, injection)
  write(file, txt)
  return 'patched'
}, { requiredIfPresent: versionAtLeast(targetVersion, '0.1.5-rc.2') })

// Upstream 0.2.2's plugin transaction checks direct dependencies *after*
// pnpm has rebuilt node_modules. An old unchanged sidebar (0.19.x, built
// for DSH 0.1.5) can then invalidate an unrelated ZCode upgrade; rollback
// restores manifest/lockfile but may fail to reconstruct the previous tree.
// Detect unchanged installed incompatibilities before any destructive pnpm
// mutation. Updating the incompatible plugin itself remains allowed.
if (versionAtLeast(targetVersion, '0.2.2-rc.5')) {
  eachPackage('@deepseek-ai/dsh-plugin-manager', 'lib/index.js', file => {
    let txt = read(file)
    const marker = 'DSH Android compat: preflight untouched incompatible plugins'
    if (txt.includes(marker)) return 'already'
    const anchor = /if\s*\(\s*preflight\.length\s*>\s*0\s*\)\s*return\s+await\s+rejected\(\s*preflight\s*,\s*["']nothing was installed["']\s*\)\s*;?/g
    const matches = [...txt.matchAll(anchor)]
    if (matches.length !== 1) throw new Error('plugin preflight anchor changed (' +
      matches.length + '): ' + file)
    for (const name of ['beforeDependencies', 'installedBefore', 'namedSpecs',
      'parseInstallSpec', 'evaluatePluginCompatibility', 'exemptions']) {
      if (!txt.includes(name)) throw new Error('plugin preflight lacks ' + name + ': ' + file)
    }
    const helper = fs.readFileSync(new URL('./dsh-android-plugin-update-preflight.mjs',
      import.meta.url), 'utf8').replace(/^export function /gm, 'function ')
    txt = helper + '\n' + txt
    txt = txt.replace(anchor, match => [
      'if (process.env.DSH_ANDROID_STANDALONE === "1" && namedSpecs(args).length > 0) {',
      '  const stale = androidUnchangedIncompatiblePlugins(beforeDependencies, installedBefore,',
      '    namedSpecs(args), parseInstallSpec, evaluatePluginCompatibility, exemptions);',
      '  for (const entry of stale) {',
      '    preflight.push("Installed " + entry.name + "@" + entry.version +',
      '      " requires a different DSH runtime. Update that plugin to its DSH 0.2.2-compatible',
      ' release before modifying other plugins; the existing node_modules was not changed.");',
      '    incompatible.push(incompatiblePlugin(entry.issue));',
      '  }',
      '}',
      match,
    ].join('\n'))
    write(file, txt)
    checkPatchedJavaScript(file)
    return 'patched'
  }, { requiredIfPresent: true })
}

// DSH 0.1.5-rc.2's /plugins/?? combo route is unreliable when the package
// graph is installed under a non-default prefix (the Android runtime always is).
// Patch the published HOST artifact, not the browser bundle: npm lib/client.js is
// bundled/transformed and is intentionally not used as a source-shape anchor.
// Android publishes one direct /plugins/<package>/client.js?rev=... response per
// startup row and schedules one row per batch. The response table is built from
// the same rewritten URLs, so serving and advertising stay internally consistent.
// HOME/profile/session/workspace data are not touched.
eachPackage('@deepseek-ai/dsh-client-modules', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: direct single-resource client routes'
  if (txt.includes(marker)) return 'already'

  const comboAnchor = /function\s+comboUrl\s*\(\s*ids\s*,\s*rev\s*,\s*sourceMap\s*=\s*false\s*\)\s*\{/
  const comboMatches = txt.match(new RegExp(comboAnchor.source, 'g')) ?? []
  if (comboMatches.length !== 1) {
    throw new Error(`client-modules comboUrl anchor changed (${comboMatches.length} matches): ${file}`)
  }
  const comboInjection = `${comboMatches[0]}
  // ${marker}
  if (process.env.DSH_ANDROID_STANDALONE === "1" && ids.length === 1) {
    const resource = ids[0] + "/client.js" + (sourceMap ? ".map" : "");
    return "/plugins/" + resource + "?rev=" + rev;
  }`
  txt = txt.replace(comboAnchor, comboInjection)

  const partitionAnchor = /function\s+partitionComboRecords\s*\(\s*records\s*\)\s*\{/
  const partitionMatches = txt.match(new RegExp(partitionAnchor.source, 'g')) ?? []
  if (partitionMatches.length !== 1) {
    throw new Error(`client-modules partition anchor changed (${partitionMatches.length} matches): ${file}`)
  }
  const partitionInjection = `${partitionMatches[0]}
  if (process.env.DSH_ANDROID_STANDALONE === "1") {
    return records.map((record) => [record]);
  }`
  txt = txt.replace(partitionAnchor, partitionInjection)

  write(file, txt)
  return 'patched'
}, { requiredIfPresent: versionAtLeast(targetVersion, '0.1.5-rc.2') })


// Android cannot rely on desktop Linux bwrap/Landlock from an ordinary app UID.
// Keep the DSH sandbox seam active instead of falling through to
// danger-full-access: confined calls go through our explicit runner and report
// partial enforcement. fs-sandbox continues to enforce model file mutations by
// canonical workspace containment; Android's app UID is the outer OS boundary.
eachPackage('@deepseek-ai/dsh-sandbox-local', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: partial app-UID sandbox runner'
  const oldArgv = 'argv: [runner, policy.mode, policy.workspaceRoot, "--", ...argv]'
  const bridgedArgv = 'argv: ["/system/bin/sh", runner, policy.mode, policy.workspaceRoot, "--", ...argv]'
  const newBridgedArgv = 'argv: ["/system/bin/sh", runner, policy.mode, canonicalPath(policy.workspaceRoot), "--", ...argv]'
  if (txt.includes(marker)) {
    if (txt.includes(bridgedArgv) || txt.includes(newBridgedArgv)) return 'already'
    if (!txt.includes(oldArgv)) throw new Error('sandbox-local existing Android runner entry changed: ' + file)
    txt = txt.replace(oldArgv, bridgedArgv)
    write(file, txt)
    checkPatchedJavaScript(file)
    return 'patched'
  }
  // 0.2.2 exposes async confine(argv, policy, signal); old releases used
  // the two-argument sync API. Do not alter other sandbox entry points.
  const anchor = versionAtLeast(targetVersion, '0.2.0-rc.1')
    ? /async\s+confine\s*\(\s*argv\s*,\s*policy\s*,\s*signal\s*\)\s*\{/
    : /confine\s*\(\s*argv\s*,\s*policy\s*\)\s*\{/
  const matches = txt.match(new RegExp(anchor.source, 'g')) ?? []
  if (matches.length !== 1) throw new Error(`sandbox-local confine anchor changed (${matches.length}): ${file}`)
  const injection = `${matches[0]}
    // ${marker}.
    if (process.env.DSH_ANDROID_STANDALONE === "1") {
      ${versionAtLeast(targetVersion, '0.2.0-rc.1') ? 'signal?.throwIfAborted();' : ''}
      const runner = process.env.DSH_ANDROID_SANDBOX_RUNNER;
      if (!runner) {
        throw new Error("DSH Android sandbox runner path is missing");
      }
      return {
        argv: ["/system/bin/sh", runner, policy.mode, ${versionAtLeast(targetVersion, '0.2.0-rc.1') ? 'canonicalPath(policy.workspaceRoot)' : 'policy.workspaceRoot'}, "--", ...argv],
        enforcement: "partial",
        denialSignatures: ["permission denied", "read-only file system", "operation not permitted"],
        runnerFailureRules: [{
          allowedExitCodes: [125],
          fatalSignatures: ["dsh-android-sandbox: runner failure:"]
        }]
      };
    }`
  txt = txt.replace(anchor, injection)
  write(file, txt)
  checkPatchedJavaScript(file)
  return 'patched'
}, { mandatory: androidPermissionPresetGuardMandatory })

// subprocess-local sees Android Node as linux. Its desktop Linux containment
// path probes systemd-run / native Linux helpers that are unavailable or
// meaningless inside an Android app sandbox. Force the provider's documented
// fallback containment mode; node-pty and ordinary spawn remain the same.
eachPackage('@deepseek-ai/dsh-subprocess-local', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: skip desktop linux-scope'
  const execMarker = 'DSH Android compat: executable spawn via system linker'
  // GitHub's signed seed already contains Android-subprocess adjustments in a
  // different compiled layout. Its containment method cannot be re-patched.
  // Only the NEW model Bash environment fix is permitted on this seed;
  // fresh release-family installations still receive the original rewrites.
  const seededCompatOnly = process.env.DSH_COMPAT_SEED_SUBPROCESS_ONLY === "1"
  let changed = false
  if (!seededCompatOnly && !txt.includes(marker)) {
    const anchor = /selectContainmentMode\s*\(\s*kind\s*\)\s*\{/
    const matches = txt.match(new RegExp(anchor.source, 'g')) ?? []
    if (matches.length !== 1) throw new Error('subprocess-local containment anchor changed: ' + file)
    txt = txt.replace(anchor, match => match + [
      '',
      '    // ' + marker,
      '    if (process.env.DSH_ANDROID_STANDALONE === "1") {',
      '      this.warnFallback?.(kind, "Android app runtime uses the app UID/process-session boundary");',
      '      return "fallback";',
      '    }',
    ].join('\n'))
    changed = true
  }
  if (!seededCompatOnly && !txt.includes(execMarker)) {
    // The published index bundle exposes Runtime.spawn(spec), while the
    // underlying spawn.ts function is folded into a different bundle chunk.
    // Transform its API request, preserving the entire spec and exact argv.
    // This covers both ordinary and non-confined Bash/CLI child launches.
    const modern = versionAtLeast(targetVersion, '0.2.0-rc.1')
    // 0.2.2 passes a per-call object with the spill handler merged in.
    const internalsArg = modern ? 'internals' : 'this.internals'
    const anchor = modern
      ? /spawnSubprocess\(\s*spec\s*,\s*internals\s*\)/g
      : /spawnSubprocess\(\s*spec\s*,\s*this\.internals\s*\)/g
    const matches = txt.match(anchor) ?? []
    if (matches.length !== 1) {
      const sample = [...txt.matchAll(/[^\n]{0,90}spawnSubprocess[^\n]{0,170}/g)]
        .slice(0, 6).map(m => m[0])
      throw new Error('subprocess-local Runtime.spawn anchor changed (' +
        matches.length + '): ' + file + ' candidates=' + JSON.stringify(sample))
    }
    txt = txt.replace(anchor, [
      'spawnSubprocess((() => {',
      '  // ' + execMarker,
      '  if (process.env.DSH_ANDROID_STANDALONE !== "1") return spec;',
      '  const prefix = process.env.TERMUX__PREFIX || process.env.PREFIX || "";',
      '  if (!prefix || !Array.isArray(spec.argv) || spec.argv.length === 0) return spec;',
      '  const program = String(spec.argv[0]);',
      '  if (program.startsWith("/system/") || program.startsWith("/apex/")) return spec;',
      '  return { ...spec, argv: ["/system/bin/sh", prefix + "/libexec/dsh-mobile/android-exec.sh", ...spec.argv] };',
      '})(), ' + internalsArg + ')',
    ].join('\n'))
    changed = true
  }
  if (!changed) return 'already'
  write(file, txt)
  checkPatchedJavaScript(file)
  return 'patched'
}, { mandatory: androidPermissionPresetGuardMandatory })


// Model discovery in published DSH 0.2.2 uses Node's fetch() from the
// llm-pi-ai server bundle. Android's embedded Node HTTP stack may fail before
// reaching the service even when Termux curl succeeds. Keep the upstream
// request as primary; only its idempotent GET /models may try a bounded native
// HTTP(S) fallback, with explicit proxy policies still taking precedence.
// Fail loudly if upstream changes the seam: never ship an unpatched APK.
if (versionAtLeast(targetVersion, '0.2.2-rc.5')) {
  eachPackage('@deepseek-ai/dsh-llm-pi-ai', 'lib/index.js', (file) => {
    let txt = read(file)
    const marker = 'DSH Android compat: model discovery native transport fallback'
    if (txt.includes(marker)) return 'already'
    const discovery = /async function discoverModels\s*\(/g
    const starts = [...txt.matchAll(discovery)]
    if (starts.length !== 1) throw new Error('model discovery function anchor changed (' +
      starts.length + '): ' + file)
    const call = /response\s*=\s*await\s+fetch\s*\(\s*url\s*,\s*\{/g
    const calls = [...txt.matchAll(call)]
    if (calls.length !== 1) throw new Error('model discovery fetch anchor changed (' +
      calls.length + '): ' + file)
    const error = /`could not reach \$\{url\}`/g
    const messages = [...txt.matchAll(error)]
    if (messages.length !== 1) throw new Error('model discovery error anchor changed (' +
      messages.length + '): ' + file)
    const helperFile = new URL('./dsh-android-model-discovery-fallback.mjs', import.meta.url)
    const helper = fs.readFileSync(helperFile, 'utf8')
      .replace(/^export (async function|function) /gm, '$1 ')
    // Same private transport provider as Chat Completions: do not introduce
    // another global fetch, Cordis service container, or API shim.
    const curlHelper = fs.readFileSync(
      new URL('./dsh-android-curl-transport.mjs', import.meta.url), 'utf8')
      .replace(/^export (async function|function) /gm, '$1 ')
    txt = txt.replace(discovery, '// ' + marker + '\n' + curlHelper +
      '\n' + helper + '\nasync function discoverModels(')
    txt = txt.replace(call, 'response = await androidModelDiscoveryFetch(url, {')
    txt = txt.replace(error, '`could not reach ${url} (${androidModelDiscoveryFailureHint(error)})`')
    write(file, txt)
    checkPatchedJavaScript(file)
    return 'patched'
  }, { requiredIfPresent: true })
}

// The model-facing one-shot bash executor (dsh-bash-local) is independent
// of the sidebar PTY and the Android MCP toolboxes. The model invokes
// "bash -c" through subprocess-local; Android does not permit direct execve
// of app-private binaries. Run the actual embedded Bash ELF via the system
// linker bridge, preserving exact command, cwd, env and the subprocess
// provider's existing cancellation/permission policy. No shell interpolation.
eachPackage('@deepseek-ai/dsh-bash-local', 'lib/index.js', (file) => {
  let source = read(file)
  const marker = 'DSH Android compat: model Bash via system linker'
  const envMarker = 'DSH Android compat: model Bash environment without preload'
  let changed = false
  if (!source.includes(marker)) {
    // 0.3 declares Bash through this.program.executable; keep the exact
    // upstream executable expression on desktop and the existing Android
    // embedded Bash path only on Android.
    const call = /this\.(executeArgv|runArgv)\(\s*spec\s*,\s*\[\s*(["']bash["']|this\.program\.executable)\s*,\s*["']-c["']\s*,\s*spec\.command\s*\]\s*\)/g
    const matches = [...source.matchAll(call)]
    if (matches.length !== 1) throw new Error('bash-local linker seam changed (' + matches.length + '): ' + file)
    const replacement = (_match, method, executable) => `this.${method}(spec, process.env.DSH_ANDROID_STANDALONE === "1"
      ? ["/system/bin/sh", (process.env.TERMUX__PREFIX || process.env.PREFIX) + "/libexec/dsh-mobile/android-exec.sh",
         (process.env.TERMUX__PREFIX || process.env.PREFIX) + "/bin/bash", "-c", spec.command]
      : [${executable}, "-c", spec.command]) /* ${marker} */`
    source = source.replace(call, replacement)
    changed = true
  }
  if (!source.includes(envMarker)) {
    // The packaged seed may already contain the linker rewrite, whereas
    // the full published package only has the original Bash argv call.
    // Always inject the model Bash child environment at its own provider
    // boundary, never into an upstream subprocess-local build variant.
    const seam = /this\.(executeArgv|runArgv)\(\s*spec\s*,\s*process\.env\.DSH_ANDROID_STANDALONE\s*===\s*["']1["']/g
    const matches = [...source.matchAll(seam)]
    if (matches.length !== 1) throw new Error('bash-local environment seam changed (' + matches.length + '): ' + file)
    source = source.replace(seam, (_match, method) => `this.${method}((process.env.DSH_ANDROID_STANDALONE === "1"
      ? { ...spec, env: { ...spec.env, LD_PRELOAD: undefined,
          BASH_ENV: (process.env.TERMUX__PREFIX || process.env.PREFIX) + "/libexec/dsh-mobile/android-bash-env.sh",
          DSH_ANDROID_STANDALONE: "1",
          TERMUX__PREFIX: process.env.TERMUX__PREFIX || process.env.PREFIX,
          PREFIX: process.env.TERMUX__PREFIX || process.env.PREFIX } }
      : spec), process.env.DSH_ANDROID_STANDALONE === "1" /* ${envMarker} */`)
    changed = true
  }
  if (!changed) return 'already'
  write(file, source)
  checkPatchedJavaScript(file)
  return 'patched'
}, { requiredIfPresent: true })

// terminal-bash defaults to /bin/bash on POSIX desktops. Android has no /bin
// Bash; the APK already publishes the relocated embedded shell through
// DSH_SIDEBAR_SHELL/SHELL.
eachPackage('@deepseek-ai/dsh-terminal-bash', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: embedded Bash default'
  const bridgeMarker = 'DSH Android compat: Bash PTY via system sh and linker bridge'
  let changed = false
  if (!txt.includes(marker)) {
    const anchor = /((?:const|let|var)\s+DEFAULT_BASH_SHELL\s*=\s*)["']\/bin\/bash["']/
    const matches = txt.match(new RegExp(anchor.source, 'g')) ?? []
    if (matches.length !== 1) {
      if ((!process.env.DSH_COMPAT_ONLY_PACKAGES && !versionAtLeast(targetVersion, '0.2.0-rc.1')) || matches.length !== 0)
        throw new Error('terminal-bash DEFAULT_BASH_SHELL anchor changed: ' + file)
      // The signed seed already has its own Bash default rewrite. Do not
      // touch it; only update the PTY argv bridge below.
      warn('preserving old seed terminal-bash default: ' + file)
    } else {
      txt = txt.replace(anchor, (_m, prefix) =>
        prefix + 'process.env.DSH_ANDROID_STANDALONE === "1" ? (process.env.DSH_SIDEBAR_SHELL || process.env.SHELL || "/bin/bash") : "/bin/bash" /* ' + marker + ' */')
      changed = true
    }
  }
  if (!txt.includes(bridgeMarker)) {
    // node-pty uses execve(argv[0]). An app-private wrapper script is subject
    // to SELinux/noexec even when its shebang points to a system executable.
    // Launch /system/bin/sh with the Termux runner as an argument instead.
    const anchor = /(?:const|let|var)\s+argv\s*=\s*\[\s*config\.shellPath\s*,\s*\.\.\.config\.shellArgs\s*\]\s*;?/
    const matches = txt.match(new RegExp(anchor.source, 'g')) ?? []
    if (matches.length !== 1) {
      const sample = [...txt.matchAll(/[^\n]{0,140}(?:shellPath|shellArgs|spawnArgv|argv =)[^\n]{0,160}/g)]
        .slice(0, 8).map(m => m[0])
      throw new Error('terminal-bash spawnArgv anchor changed (' + matches.length +
        '): ' + file + ' candidates=' + JSON.stringify(sample))
    }
    txt = txt.replace(anchor, match => match + '\n    // ' + bridgeMarker + '\n' + [
      "    if (process.env.DSH_ANDROID_STANDALONE === \"1\" && config.shellDialect === \"bash\") {",
      "      const runner = process.env.DSH_ANDROID_TERMUX_RUN;",
      "      const prefix = process.env.TERMUX__PREFIX || \"\";",
      "      if (runner && (config.shellPath === \"/bin/bash\" ||",
      "          (prefix && String(config.shellPath).startsWith(prefix + \"/\")))) {",
      "        argv.splice(0, 1, \"/system/bin/sh\", runner, \"bash\");",
      "      }",
      "    }"
    ].join('\n'))
    changed = true
  }
  if (!changed) return 'already'
  write(file, txt)
  checkPatchedJavaScript(file)
  return 'patched'
}, { mandatory: androidPermissionPresetGuardMandatory })

// Preserve the exact permission defaults composed by the active plugin stack.
  // Upstream 0.1.5-rc.2 deliberately throws when sandbox + approval form a valid
  // custom pair that is not named in the configured preset table. On Android
  // that turns an otherwise-working plugin into a permanent Host boot failure.
  //
  // Add one stable internal preset mirroring the effective composed defaults.
  // Existing presets stay first, so ordinary read-only/workspace-write/full
  // access behavior is unchanged whenever it already matches. When a plugin
  // intentionally composes a different valid pair, the synthetic preset makes
  // that exact pair representable without disabling, rewriting, or removing
  // any plugin bundle.
  eachPackage('@deepseek-ai/dsh-permission-presets', 'lib/index.js', (file) => {
    let txt = read(file)
    const marker = 'DSH Android compat: preserve composed permission defaults'
    if (txt.includes(marker)) return 'already'

    const assignment = /this\.presets\s*=\s*config\.presets\s*;?/
    if (!assignment.test(txt)) {
      if (androidPermissionPresetGuardMandatory) throw new Error(`permission preset constructor anchor changed: ${file}`)
      warn(`permission preset constructor anchor changed: ${file}`)
      return 'anchor-missing'
    }

    const replacement = `this.presets = { ...config.presets };
      // ${marker}. This preset follows the plugin-composed deployment defaults.
      // Standard configured presets remain earlier in insertion order and win
      // whenever they already describe the same sandbox/approval pair.
      const androidComposedDefault = "__dsh_android_composed_default__";
      this.presets[androidComposedDefault] = {
        sandbox: ctx.shell.sandboxMode,
        approval: ctx.approval.config.policy ?? "ask",
        name: "Follow plugin default",
        description: "Uses the sandbox and approval defaults composed by the active plugin stack."
      };`

    write(file, txt.replace(assignment, replacement))
    return 'patched'
  }, { mandatory: androidPermissionPresetGuardMandatory })

// Cordis keeps rejecting conflicting duplicate loader IDs, but older profile
// patches can repeat exactly the same bundle declaration. Collapse only these
// strictly identical entries, in memory, before upstream's original guard.
// Never touch user profile YAML, installed plugins or their manifests.
function locateEntryGroupUpdate(source, targetFile) {
  // Published npm builds use both named classes and "var EntryGroup = class".
  const cls = /\b(?:class\s+EntryGroup\b|(?:var|let|const)\s+EntryGroup\s*=\s*class\b)/g
  const classes = [...source.matchAll(cls)]
  if (classes.length !== 1) throw new Error('expected one EntryGroup class in ' + targetFile + ', found ' + classes.length)
  const from = classes[0].index + classes[0][0].length
  const suffix = source.slice(from, from + 20000)
  const update = /\basync\s+update\s*\(\s*config\s*\)\s*\{/g
  const methods = [...suffix.matchAll(update)]
  if (!methods.length) throw new Error('EntryGroup.update(config) missing in ' + targetFile)
  const first = methods[0]
  const beforeBody = suffix.slice(0, first.index)
  if (/\b(?:class\s+Group\b|(?:var|let|const)\s+Group\s*=\s*class\b)/.test(beforeBody)) {
    throw new Error('EntryGroup.update(config) not found inside EntryGroup: ' + targetFile)
  }
  const after = suffix.slice(first.index, first.index + 8000)
  if (!after.includes('duplicate loader entry id')) {
    throw new Error('EntryGroup.update missing expected duplicate guard in ' + targetFile)
  }
  return from + first.index + first[0].length
}

const androidDuplicateLoaderInjection = "// DSH Android compat: identical duplicate loader entry collapse\n    // Reject ambiguous duplicates. The upstream guard remains in place.\n    const androidEntryCanonical = (value, trail = new WeakSet()) => {\n      if (value === null) return \"null\";\n      const kind = typeof value;\n      if (kind === \"undefined\") return \"undefined\";\n      if (kind === \"bigint\" || kind === \"symbol\" || kind === \"function\") return kind + \":\" + String(value);\n      if (kind !== \"object\") return JSON.stringify(value);\n      if (trail.has(value)) throw new TypeError(\"circular loader entry cannot be compared safely\");\n      trail.add(value);\n      let result;\n      if (Array.isArray(value)) {\n        result = \"[\" + value.map((entry) => androidEntryCanonical(entry, trail)).join(\",\") + \"]\";\n      } else {\n        result = \"{\" + Object.keys(value).sort().map((key) =>\n          JSON.stringify(key) + \":\" + androidEntryCanonical(value[key], trail)).join(\",\") + \"}\";\n      }\n      trail.delete(value);\n      return result;\n    };\n    const androidSeen = new Map();\n    const androidUnique = [];\n    for (const androidEntry of config) {\n      const androidId = this.tree.ensureId(androidEntry);\n      if (androidSeen.has(androidId)) {\n        if (androidEntryCanonical(androidSeen.get(androidId)) !== androidEntryCanonical(androidEntry)) {\n          throw new TypeError(\"duplicate loader entry id: \" + androidId);\n        }\n        this.ctx.logger?.warn?.(\"[DSH Android compat] collapsed identical loader entry: \" + androidId);\n        continue;\n      }\n      androidSeen.set(androidId, androidEntry);\n      androidUnique.push(androidEntry);\n    }\n    config = androidUnique;"

function checkAndroidGeneratedLoaderCompatibility(source, targetFile) {
  const offset = locateEntryGroupUpdate(source, targetFile)
  const candidate = source.slice(0, offset) + '\n' + androidDuplicateLoaderInjection + '\n' + source.slice(offset)
  const syntax = spawnSync(process.execPath, ['--input-type=module', '--check', '-'], {
    input: candidate,
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024
  })
  if (syntax.status !== 0) {
    throw new Error('Cordis loader compatibility generates invalid JavaScript in ' + targetFile +
      '\n' + (syntax.stderr || syntax.stdout || '(no compiler diagnostic)'))
  }
  return candidate
}

if (process.env.DSH_COMPAT_PREFLIGHT_ONLY === '1') {
  const loaders = byName.get('@deepseek-ai/cordis-plugin-loader') ?? []
  if (androidDuplicateLoaderCompatMandatory && !loaders.length) {
    throw new Error('Android compatibility preflight: cordis-plugin-loader is missing')
  }
  for (const dir of loaders) {
    const file = path.join(dir, 'lib/index.js')
    if (!fs.existsSync(file)) throw new Error('Android compatibility preflight: missing ' + file)
    const txt = read(file)
    if (!txt.includes('DSH Android compat: identical duplicate loader entry collapse')) {
      // Match the exact installed runtime and syntax-check the result without
      // changing a byte. This runs before native node-pty compilation.
      checkAndroidGeneratedLoaderCompatibility(txt, file)
    } else {
      checkPatchedJavaScript(file)
    }
  }
  console.log('[DSH] Cordis loader compatibility preflight: OK (' + loaders.length + ' installation(s))')
  process.exit(0)
}

// Scoped safe-mode guard: do not rewrite user Skills on disk. Web presets
// mount their own skill providers, so disabling a host-level YAML row alone
// cannot suppress Skills in agents. Abort registration inside each provider
// and its model-facing tool while keeping the Android-native installer alive.
function patchSafeModeSkillRegistration(file) {
  const original = read(file)
  const { status, content } = guardSkillApply(original)
  if (status === 'already') { checkPatchedJavaScript(file); return status }
  write(file, content)
  try {
    checkPatchedJavaScript(file)
  } catch (error) {
    write(file, original)
    throw error
  }
  return status
}

eachPackage('@deepseek-ai/dsh-skill-filesystem', 'lib/index.js', patchSafeModeSkillRegistration, { requiredIfPresent: true })
eachPackage('@deepseek-ai/dsh-tool-skill', 'lib/index.js', patchSafeModeSkillRegistration, { requiredIfPresent: true })

eachPackage('@deepseek-ai/cordis-plugin-loader', 'lib/index.js', (file) => {
  const txt = read(file)
  const marker = 'DSH Android compat: identical duplicate loader entry collapse'
  if (txt.includes(marker)) return 'already'
  // The identical preflight transformation is used for the real write.
  const patched = checkAndroidGeneratedLoaderCompatibility(txt, file)
  write(file, patched)
  try { checkPatchedJavaScript(file) } catch (error) { write(file, txt); throw error }
  return 'patched'
}, { requiredIfPresent: androidDuplicateLoaderCompatMandatory })

// Some community/legacy plugins publish output JSON Schemas using a broader
// vocabulary than DSH 0.1.5-rc.2's enforced subset. Upstream throws during
// tool registration, and Cordis then treats that one entry as a profile boot
// failure. Keep parameter schemas strict; only legacy *output* type nodes get
// a non-destructive Android compatibility normalization. Plugin files are never
// rewritten, disabled, deleted, or migrated.
eachPackage('@deepseek-ai/dsh-tools', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: legacy tool output schema fail-soft'
  if (txt.includes(marker)) return 'already'

  const anchor = 'assertSupportedJsonSchema(output.schema);'
  const matches = txt.split(anchor).length - 1
  if (matches !== 1) {
    if (androidLegacyToolOutputSchemaCompatMandatory) throw new Error(`dsh-tools register schema anchor changed (${matches} matches): ${file}`)
    warn(`dsh-tools register schema anchor changed (${matches} matches): ${file}`)
    return 'anchor-missing'
  }

  const replacement = `// ${marker}.
		try {
			assertSupportedJsonSchema(output.schema);
		} catch (androidSchemaError) {
			if (!(androidSchemaError && typeof androidSchemaError === "object" && androidSchemaError.code === "UNSUPPORTED_SCHEMA")) throw androidSchemaError;
			const allowedTypes = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
			let changed = false;
			const normalizeLegacyOutputSchema = (node, seen = new WeakMap()) => {
				if (!node || typeof node !== "object" || Array.isArray(node)) return node;
				if (seen.has(node)) return seen.get(node);
				const clone = { ...node };
				seen.set(node, clone);
				if (Object.prototype.hasOwnProperty.call(clone, "type")
					&& !Array.isArray(clone.type)
					&& (typeof clone.type !== "string" || !allowedTypes.has(clone.type))) {
					delete clone.type;
					delete clone.properties;
					delete clone.required;
					delete clone.additionalProperties;
					delete clone.items;
					delete clone.enum;
					delete clone.const;
					changed = true;
					return clone;
				}
				if (clone.properties && typeof clone.properties === "object" && !Array.isArray(clone.properties)) {
					const properties = { ...clone.properties };
					for (const key of Object.keys(properties)) properties[key] = normalizeLegacyOutputSchema(properties[key], seen);
					clone.properties = properties;
				}
				if (Object.prototype.hasOwnProperty.call(clone, "items")) clone.items = normalizeLegacyOutputSchema(clone.items, seen);
				if (Array.isArray(clone.oneOf)) clone.oneOf = clone.oneOf.map((branch) => normalizeLegacyOutputSchema(branch, seen));
				return clone;
			};
			const normalizedSchema = normalizeLegacyOutputSchema(output.schema);
			if (!changed) throw androidSchemaError;
			assertSupportedJsonSchema(normalizedSchema);
			definition = { ...definition, output: { ...output, schema: normalizedSchema } };
			console.warn(\`[DSH Android compat] normalized legacy output schema for tool "\${name}"; plugin source was left untouched.\`);
		}`;

  txt = txt.replace(anchor, replacement)
  write(file, txt)
  checkPatchedJavaScript(file)
  return 'patched'
}, { mandatory: androidLegacyToolOutputSchemaCompatMandatory })

  // DSH 0.1.6-alpha.2: profile resolution loads node-addon-require-builtin in
// host preparation, but that package publishes no android-arm64 binary.  The
// package is an unrestricted proxy around require(); --expose-internals is
// already supplied by EngineManager, so a JS fallback preserves its contract.
eachPackage('node-addon-require-builtin', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: node-addon-require-builtin JS fallback'
  if (txt.includes(marker)) return 'already'
  const anchor = "const api = createEntryApi(node_path_1.default.resolve(__dirname, '..'));"
  if (!txt.includes(anchor)) throw new Error(`node-addon-require-builtin anchor changed: ${file}`)
  const replacement = `/* ${marker}.  Android has no published native binding;\n   EngineManager starts Node with --expose-internals, so direct require keeps\n   the unrestricted requireBuiltin contract. */\nlet api;\ntry {\n  api = createEntryApi(node_path_1.default.resolve(__dirname, '..'));\n} catch (nativeError) {\n  api = {\n    requireBuiltin: (moduleId) => require(moduleId),\n    isAllowedInternalId: () => true,\n    getBindingInfo: () => ({ source: 'android-js-fallback' }),\n  };\n}`
  write(file, txt.replace(anchor, replacement))
  return 'patched'
}, { mandatory: requireBuiltinMandatory })

// Session leases use flock for cross-process writer exclusion.  This APK owns
// one DSH engine process, while the in-process claim still serializes writers.
eachPackage('@deepseek-ai/node-addon-system', 'lib/flock.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: single-process flock fallback'
  if (txt.includes(marker)) return 'already'
  const anchor = '    const { platform, arch } = process;'
  if (!txt.includes(anchor)) { warn(`flock anchor changed: ${file}`); return 'anchor-missing' }
  const block = `${anchor}\n    // ${marker}.\n    if (platform === 'android') {\n        binding = { tryLock: (_fd, callback) => callback(0) };\n        return binding;\n    }`
  write(file, txt.replace(anchor, block))
  return 'patched'
}, { mandatory: androidFlockMandatory })

function ensureFsPromisesImport(text, names) {
  const re = /(import\s*\{)([^}]*)(\}\s*from\s*["']node:fs\/promises["'];?)/
  const m = re.exec(text)
  if (!m) return text
  const have = new Set(m[2].split(',').map(v => v.trim()).filter(Boolean))
  const missing = names.filter(n => !have.has(n))
  if (!missing.length) return text
  const middle = m[2].trimEnd() + (m[2].trim() ? ', ' : '') + missing.join(', ')
  return text.slice(0, m.index) + m[1] + middle + m[3] + text.slice(m.index + m[0].length)
}

// DSH 0.2.2 materializes zstd JSONL session artifacts with link(tmp, final).
// Android app-UID storage can reject hard links even within one private tree.
// Preserve the upstream no-replace, synced publication contract: COPYFILE_EXCL
// on a denied link is safe; rename(tmp, final) is NOT (it overwrites races).
// This patch is version-scoped to the exact 0.2.2 release-family shape.
eachPackage('@deepseek-ai/dsh-session-persistence-jsonl', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: exclusive session copy fallback'
  if (txt.includes(marker)) return 'already'
  const anchor = 'await link(tmp, finalPath);'
  const count = txt.split(anchor).length - 1
  if (count !== 1) throw new Error('session materialize hard-link anchor missing or ambiguous (' + count + '): ' + file)
  const replacement = `// ${marker}: do not overwrite an existing session.
      try {
        await link(tmp, finalPath);
      } catch (androidLinkError) {
        if (!(androidLinkError && ["EACCES", "EPERM", "ENOTSUP", "EOPNOTSUPP"].includes(androidLinkError.code))) throw androidLinkError;
        // COPYFILE_EXCL is 1 in node:fs.constants; unlike rename this refuses
        // an existing finalPath and preserves cross-process session isolation.
        await copyFile(tmp, finalPath, 1);
        // copyFile creates a fresh inode: sync it, not just its parent directory.
        const androidCopyHandle = await open(finalPath, "r");
        try { await androidCopyHandle.sync(); }
        finally { await androidCopyHandle.close(); }
      }`
  txt = txt.replace(anchor, replacement)
  txt = ensureFsPromisesImport(txt, ['copyFile'])
  // The generated import can be formatted across lines; the syntax checker
  // below also validates the final module before the APK is assembled.
  if (!txt.includes('node:fs/promises') || !txt.includes('copyFile')) {
    throw new Error('session copyFile import not found: ' + file)
  }
  write(file, txt)
  checkPatchedJavaScript(file)
  return 'patched'
}, { mandatory: androidStableStorageMandatory })

// The 0.2.2 background generation migrator uses a second hard-link entry
// point. A failed link can be recovered without weakening competing-writer
// detection, again using exclusive copy and syncing the resulting inode.
// Published npm 0.2.2 bundles generation.ts into lib/index.js.
eachPackage('@deepseek-ai/dsh-session-persistence-jsonl', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: exclusive migration copy fallback'
  if (txt.includes(marker)) return 'already'
  const anchor = 'await internals.fs.link(staged, currentPath);'
  const count = txt.split(anchor).length - 1
  if (count !== 1) throw new Error('session migration hard-link anchor missing or ambiguous (' + count + '): ' + file)
  txt = txt.replace(anchor, `// ${marker}: preserve EEXIST false-result semantics.
    try {
      await internals.fs.link(staged, currentPath);
    } catch (androidLinkError) {
      if (!(androidLinkError && ["EACCES", "EPERM", "ENOTSUP", "EOPNOTSUPP"].includes(androidLinkError.code))) throw androidLinkError;
      await copyFile(staged, currentPath, 1);
      const androidCopyHandle = await fsOpen(currentPath, "r");
      try { await androidCopyHandle.sync(); }
      finally { await androidCopyHandle.close(); }
    }`)
  txt = ensureFsPromisesImport(txt, ['copyFile'])
  write(file, txt)
  checkPatchedJavaScript(file)
  return 'patched'
}, { mandatory: versionAtLeast(targetVersion, '0.2.0-rc.1') })

// Immutable attachments have TWO hard-link sites: content publication and
// alias creation. Keep upstream EEXIST/digest verification intact: only
// translate a denied hard link into a no-replace, fsynced copy. This means a
// successful Android fallback can use more space than a POSIX hard-link alias.
eachPackage('@deepseek-ai/dsh-attachment-local', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: immutable attachment exclusive copy'
  if (txt.includes(marker)) return 'already'
  const anchors = ['await link(source, target)', 'await link(staged.path, target)']
  for (const anchor of anchors) {
    const count = txt.split(anchor).length - 1
    if (count !== 1) {
      throw new Error('attachment hard-link anchor missing or ambiguous (' + count + '): ' + anchor + ' at ' + file)
    }
    txt = txt.replace(anchor,
      anchor.replace('await link(', 'await dshAndroidAttachmentLinkOrCopy('))
  }
  // A function declaration is hoisted, so both original publication call
  // sites retain their surrounding EEXIST -> SHA256 integrity checks.
  txt += `\n// ${marker}
async function dshAndroidAttachmentLinkOrCopy(source, target) {
  try {
    await link(source, target);
  } catch (linkError) {
    if (!(linkError && ["EACCES", "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"].includes(linkError.code))) throw linkError;
    // COPYFILE_EXCL preserves no-replace semantics for competing writers.
    await copyFile(source, target, 1);
    const publishedHandle = await open(target, "r");
    try { await publishedHandle.sync(); }
    finally { await publishedHandle.close(); }
  }
}
`
  txt = ensureFsPromisesImport(txt, ['copyFile', 'open'])
  write(file, txt)
  checkPatchedJavaScript(file)
  return 'patched'
}, { mandatory: versionAtLeast(targetVersion, '0.2.0-rc.1') })

// Workspace create-if-absent publication has the same hard-link limitation.
eachPackage('@deepseek-ai/dsh-fs-local', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: /storage hard-link fallback'
  if (txt.includes(marker)) return 'already'
  // In 0.3 the guarded publication lives in dsh-util-file-operations.
  // Use its documented local-only linkFile hook; do not patch the shared
  // remote/sandbox implementation, and never reinterpret a sandbox denial.
  if (versionAtLeast(targetVersion, '0.3.0-alpha.0')) {
    const anchor = /replaceFile:\s*replaceFileWin32\s*,\s*\.\.\.hooks\b/g
    const matches = [...txt.matchAll(anchor)]
    if (matches.length !== 1 || !txt.includes('fileOperation')) {
      throw new Error('fs-local shared publication hook changed: ' + file)
    }
    const helper = fs.readFileSync(new URL('./android-local-exclusive-link.mjs', import.meta.url), 'utf8')
      .replace(/^export async function /gm, 'async function ')
    txt = helper + '\n' + txt.replace(anchor,
      'replaceFile: replaceFileWin32, ...(process.platform === "android" ? { linkFile: androidLocalExclusiveLink } : {}), ...hooks')
    txt += '\n// ' + marker + ' (localFileOperation linkFile hook)\n'
    write(file, txt)
    checkPatchedJavaScript(file)
    return 'patched'
  }
  // The 0.2.2 npm bundle uses displayPath (not createIfAbsent.displayPath)
  // when reporting writeFileAtomic failures; accept either known shape.
  const re = /([ \t]+)await throwGuardedCreateFailure\(error, absolutePath, (createIfAbsent\.displayPath|displayPath), inspectPublicationTarget\);/
  const m = re.exec(txt)
  if (!m) {
    if (androidStableStorageMandatory) throw new Error(`fs-local no-replace publication anchor changed: ${file}`)
    warn(`fs-local create anchor changed: ${file}`)
    return 'anchor-missing'
  }
  const i = m[1]
  const displayArg = m[2]
  // Only unsupported hard-link errno values permit the fallback. An I/O
  // failure, permission failure on the target or concurrent EEXIST must still
  // pass through the upstream guarded error classifier. Crucially rename()
  // is NOT an exclusive create primitive; it can overwrite a concurrent file.
  const block = `${i}if (!["EACCES", "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"].includes(error?.code)) {\n${i}  await throwGuardedCreateFailure(error, absolutePath, ${displayArg}, inspectPublicationTarget);\n${i}}\n${i}let existing;\n${i}try {\n${i}  existing = await inspectPublicationTarget(absolutePath);\n${i}} catch (metadataError) {\n${i}  if (!isENOENT(metadataError) && !isENOTDIR(metadataError)) throw metadataError;\n${i}}\n${i}if (existing !== void 0) {\n${i}  await throwGuardedCreateFailure(error, absolutePath, ${displayArg}, inspectPublicationTarget);\n${i}}\n${i}// ${marker}: COPYFILE_EXCL is no-replace even across races.\n${i}try {\n${i}  await copyFile(tempPath, absolutePath, 1);\n${i}} catch (copyError) {\n${i}  await throwGuardedCreateFailure(copyError, absolutePath, ${displayArg}, inspectPublicationTarget);\n${i}}\n${i}const androidPublishedHandle = await open(absolutePath, "r");\n${i}try { await androidPublishedHandle.sync(); }\n${i}finally { await androidPublishedHandle.close(); }`
  txt = txt.replace(re, block)
  txt = ensureFsPromisesImport(txt, ['copyFile', 'open'])
  const importMatch = txt.match(/import\s*\{([^}]*)\}\s*from\s*["']node:fs\/promises["']/)
  const importedNames = (importMatch?.[1] || '').split(',').map(part => part.trim())
  if (!importedNames.includes('copyFile') || !importedNames.includes('open')) {
    throw new Error('fs-local copyFile/open named imports missing after patch: ' + file)
  }
  write(file, txt)
  checkPatchedJavaScript(file)
  return 'patched'
}, { mandatory: androidStableStorageMandatory })

// @vscode/ripgrep has no android-arm64 platform package.  Patch the resolver
// itself so every consumer (including fs-search and third-party plugins) can
// use the APK-bundled native rg through DSH_RG_PATH.  This is the most stable
// compatibility seam because fs-search's published bundle layout can change.
eachPackage('@vscode/ripgrep', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: DSH_RG_PATH override'
  if (txt.includes(marker)) return 'already'
  if (!txt.includes('platformPkg') || !txt.includes('rgPath')) {
    warn(`@vscode/ripgrep resolver shape changed: ${file}`)
    return 'anchor-missing'
  }

  // Current @vscode/ripgrep publishes `let resolved; try { resolved = ... }`.
  // Initialize that variable from our known-good Android rg path and skip the
  // unsupported platform-package lookup entirely when it is present.
  const resolvedDecl = /let\s+resolved\s*;/
  const tryAfterResolved = /let\s+resolved\s*;([\s\S]*?)\btry\s*\{/
  if (resolvedDecl.test(txt) && tryAfterResolved.test(txt)) {
    txt = txt.replace(resolvedDecl, `let resolved = process.env.DSH_RG_PATH || undefined; // ${marker}`)
    txt = txt.replace(/(DSH_RG_PATH override[^\n]*\n?)([\s\S]*?)\btry\s*\{/, (all, mark, middle) => `${mark}${middle}if (!resolved) try {`)
    write(file, txt)
    return 'patched'
  }

  // Fallback for older builds that assign/export rgPath directly.
  const directExport = /export\s+const\s+rgPath\s*=\s*([^;]+);/
  if (directExport.test(txt)) {
    txt = txt.replace(directExport, (_m, expr) => `export const rgPath = process.env.DSH_RG_PATH || (${expr}); // ${marker}`)
    write(file, txt)
    return 'patched'
  }

  warn(`@vscode/ripgrep resolver anchor changed: ${file}`)
  return 'anchor-missing'
}, { requiredIfPresent: androidStableStorageMandatory })

function ripgrepResolverOverrideReady() {
  const packages = byName.get('@vscode/ripgrep') ?? []
  if (!packages.length) return false
  return packages.every(dir => read(path.join(dir, 'lib/index.js')).includes('DSH Android compat: DSH_RG_PATH override'))
}

// File-search uses @vscode/ripgrep, which does not publish Android binaries.
// Published DSH builds have used both bundled lib/index.js and split
// lib/search-core.js layouts, and bundlers may change quote style.  Patch the
// actual dynamic-import site instead of pinning one output filename/string.
function walkJavaScriptFiles(dir) {
  const out = []
  const stack = [dir]
  while (stack.length) {
    const current = stack.pop()
    let entries
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.git') stack.push(full)
      } else if (entry.isFile() && /\.(?:c|m)?js$/i.test(entry.name)) {
        out.push(full)
      }
    }
  }
  return out
}

function patchFsSearchPackage(indexFile) {
  const pkgDir = path.resolve(path.dirname(indexFile), '..')
  const libDir = path.join(pkgDir, 'lib')
  const files = walkJavaScriptFiles(libDir)
  if (!files.length) {
    warn(`fs-search has no JavaScript output under ${libDir}`)
    return 'anchor-missing'
  }

  let sawAlready = false
  let patched = 0
  const directReturnImport = /return\s*\(\s*await\s+import\(\s*(["'])@vscode\/ripgrep\1\s*\)\s*\)\.rgPath\s*;/g
  // 0.1.5-rc.2's published bundle uses an intermediate variable:
  //   let rgPath = (await import("@vscode/ripgrep")).rgPath;
  //   ...
  //   return rgPath;
  // Short-circuit the import itself so Android never asks @vscode/ripgrep for
  // the nonexistent @vscode/ripgrep-android-arm64 package.
  const assignedImport = /((?:let|const|var)\s+[A-Za-z_$][\w$]*\s*=\s*)\(\s*await\s+import\(\s*(["'])@vscode\/ripgrep\2\s*\)\s*\)\.rgPath\s*;/g

  for (const candidate of files) {
    let txt = read(candidate)
    if (!txt || !txt.includes('@vscode/ripgrep')) continue
    if (txt.includes('DSH Android compat: external rg path')) {
      sawAlready = true
      continue
    }
    let next = txt.replace(assignedImport, (_match, prefix, quote) =>
      `${prefix}process.env.DSH_RG_PATH || (await import(${quote}@vscode/ripgrep${quote})).rgPath; // DSH Android compat: external rg path`)
    next = next.replace(directReturnImport, (match) =>
      `return process.env.DSH_RG_PATH || ${match.slice('return '.length).replace(/;$/, '')}; // DSH Android compat: external rg path`)
    if (next !== txt) {
      write(candidate, next)
      patched++
    }
  }

  if (patched > 0) return 'patched'
  if (sawAlready) return 'already'
  // If the lower-level @vscode/ripgrep resolver already honors DSH_RG_PATH,
  // this package is safe even when its bundler rewrites the import site beyond
  // recognition.  Treat that verified resolver seam as upstream-safe instead
  // of rejecting a healthy runtime.
  if (ripgrepResolverOverrideReady()) return 'upstream-safe'
  warn(`fs-search ripgrep dynamic-import anchor changed under: ${libDir}`)
  return 'anchor-missing'
}

eachPackage('@deepseek-ai/dsh-tool-fs-search', 'lib/index.js', patchFsSearchPackage, {
  requiredIfPresent: androidStableStorageMandatory,
})

// Preserve community plugins built against the pre-0.1.2 dsh-settings helpers.
eachPackage('@deepseek-ai/dsh-settings', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: legacy settings exports'
  if (txt.includes(marker)) return 'already'
  const anchor = 'export { SettingsConflictError, SettingsProvider, SettingsProvider as default, redactSecrets };'
  if (!txt.includes(anchor)) {
    // Newer upstream may have restored/changed these exports. Never mutate a
    // different export shape blindly; plugin manager can still report its own error.
    warn(`settings compatibility export shape changed: ${file}`)
    return 'anchor-missing'
  }
  const shim = `\n//#region ${marker}\nfunction settingsNamespace(value) {\n\tif (!NAMESPACE_PATTERN.test(value)) throw new TypeError(\`settings namespace "\${value}" must match \${String(NAMESPACE_PATTERN)}\`);\n\treturn value;\n}\nfunction installSettingsSection(ctx, ns, schema, entry, hooks) {\n\tctx.inject(["settings"], (sctx) => { sctx.settings.installSection(ctx, ns, schema, entry, hooks); });\n}\n//#endregion\n`
  const replacement = 'export { SettingsConflictError, SettingsProvider, SettingsProvider as default, deepEqualJson, installSettingsSection, redactSecrets, settingsNamespace };'
  write(file, txt.replace(anchor, shim + replacement))
  return 'patched'
})

// Attachment hard-link paths vary across DSH releases; apply conservative
// targeted rewrites only when exact shapes are found.  Sharp is handled by a
// WASM fallback at build time, so no startup-time native binding is required.
eachPackage('@deepseek-ai/dsh-attachment-local', 'lib/index.js', (file) => {
  let txt = read(file)
  let changed = false
  if (!txt.includes('DSH Android compat: attachment directory fsync')) {
    const anchor = 'const handle = await open(path, constants.O_RDONLY);'
    if (txt.includes(anchor)) {
      txt = txt.replace(anchor, `// DSH Android compat: attachment directory fsync may be rejected by Android mounts.\n\tlet handle;\n\ttry { handle = await open(path, constants.O_RDONLY); } catch (error) {\n\t\tif (error instanceof Error && 'code' in error && ['EPERM','EACCES','ENOTSUP'].includes(error.code)) return;\n\t\tthrow error;\n\t}`)
      changed = true
    }
  }
  // If current upstream still publishes the staged object via hard link, make
  // EPERM/EACCES recoverable without weakening EEXIST integrity checks.
  if (!versionAtLeast(targetVersion, '0.2.0-rc.1') &&
      !txt.includes('DSH Android compat: attachment staged rename')) {
    const re = /await link\(staged\.path, target\);/
    if (re.test(txt)) {
      txt = txt.replace(re, `try {\n\t\t\tawait link(staged.path, target);\n\t\t} catch (androidLinkError) {\n\t\t\tif (!(androidLinkError instanceof Error && 'code' in androidLinkError && (androidLinkError.code === 'EPERM' || androidLinkError.code === 'EACCES'))) throw androidLinkError;\n\t\t\t// DSH Android compat: attachment staged rename.\n\t\t\tawait rename(staged.path, target);\n\t\t}`)
      txt = ensureFsPromisesImport(txt, ['rename'])
      // rename consumes staged.path; tolerate only the resulting ENOENT in the
      // cleanup that follows the original hard-link publication path.
      txt = txt.replace('await unlink(staged.path);', `await unlink(staged.path).catch((cleanupError) => {\n\t\t\tif (!(cleanupError instanceof Error && 'code' in cleanupError && cleanupError.code === 'ENOENT')) throw cleanupError;\n\t\t});`)
      changed = true
    }
  }
  // Immutable aliases cannot rename the content-addressed source.  On Android
  // copy it exclusively instead, preserving the original object.
  if (!versionAtLeast(targetVersion, '0.2.0-rc.1') &&
      txt.includes('async function publishImmutableAlias(') &&
      !txt.includes('DSH Android compat: publishImmutableAlias')) {
    const anchor = `\t\t\t/* v8 ignore next -- Private same-filesystem directories make EEXIST the only recoverable link race. */\n\t\t\tif (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;\n\t\t\tif (await digestFile(target) !== sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");`
    if (txt.includes(anchor)) {
      const repl = `\t\t\t// DSH Android compat: publishImmutableAlias; hard links may be forbidden.\n\t\t\tif (error instanceof Error && "code" in error && (error.code === "EPERM" || error.code === "EACCES")) {\n\t\t\t\ttry { await copyFile(source, target, constants.COPYFILE_EXCL); } catch (copyError) {\n\t\t\t\t\tif (!(copyError instanceof Error && "code" in copyError && copyError.code === "EEXIST")) throw copyError;\n\t\t\t\t}\n\t\t\t} else if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;\n\t\t\tif (await digestFile(target) !== sha256) throw new AttachmentError("Stored attachment failed integrity verification.", "ATTACHMENT_CORRUPT");`
      txt = txt.replace(anchor, repl)
      txt = ensureFsPromisesImport(txt, ['copyFile'])
      changed = true
    } else warn(`attachment immutable-alias anchor changed: ${file}`)
  }
  if (androidStableStorageMandatory && !changed && !txt.includes('DSH Android compat:')) {
    throw new Error(`attachment Android storage compatibility patch missing: ${file}`)
  }
  if (changed) { write(file, txt); return 'patched' }
  return txt.includes('DSH Android compat:') ? 'already' : 'no-op'
}, { requiredIfPresent: androidStableStorageMandatory })

// The npm bundle may render 100_000 as 1e5 (and 5_000_000 as 5e6).
// Previous non-matching regexes silently retained the provider's destructive
// limit even though the APK was signed and installed successfully.
eachPackage('@deepseek-ai/dsh-web-fetch-http', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: verified web_fetch provider defaults'
  const fix = (key, value, accepted) => {
    const re = new RegExp('(\\b' + key + '\\s*:\\s*z\\.number\\(\\)\\.default\\(\\s*)(\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+\\-]?\\d+)?)(\\s*\\))', 'g')
    const all = [...txt.matchAll(re)]
    if (all.length !== 1) throw new Error('web_fetch provider default anchor missing or ambiguous: ' + key + ' at ' + file)
    const current = all[0][2].replaceAll('_', '').toLowerCase()
    if (!accepted.includes(current) && current !== value) throw new Error('unexpected web_fetch ' + key + ' default: ' + current)
    txt = txt.replace(re, (_full, prefix, _old, suffix) => prefix + value + suffix)
  }
  fix('maxResponseBytes', '16777216', ['5000000', '5e6', '5e+6'])
  fix('maxBodyChars', '400000', ['100000', '1e5', '1e+5', '1000000'])
  if (!txt.includes(marker)) txt += '\n// ' + marker + '\n'
  write(file, txt)
  checkPatchedJavaScript(file)
  return 'patched'
}, {requiredIfPresent: true})
eachPackage('@deepseek-ai/dsh-tool-web', 'lib/index.js', (file) => {
  let txt = read(file)
  const marker = 'DSH Android compat: verified web_fetch renderer default'
  const re = /(\b(?:const|let|var)\s+DEFAULT_FETCH_MAX_OUTPUT_CHARS\s*=\s*)(\d[\d_]*(?:\.\d+)?(?:[eE][+\-]?\d+)?)/g
  const all = [...txt.matchAll(re)]
  if (all.length !== 1) throw new Error('tool-web renderer default anchor missing: ' + file)
  const current = all[0][2].replaceAll('_', '').toLowerCase()
  if (!['200000', '2e5', '2e+5', '400000', '1000000'].includes(current)) throw new Error('unexpected tool-web render ceiling ' + current)
  txt = txt.replace(re, (_full, prefix) => prefix + '400000')
  if (!txt.includes(marker)) txt += '\n// ' + marker + '\n'
  write(file, txt)
  checkPatchedJavaScript(file)
  return 'patched'
}, {requiredIfPresent: true})

console.log(JSON.stringify({ prefix, targetVersion, patches: report }, null, 2))
