// The Android host may report linker64 as process.execPath. Select the bundled
// Node binary so the existing subprocess adapter can apply android-exec.sh.
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const MARKER = 'DSH_ANDROID_CODEX_SUBAGENT_NODE_LAUNCH_V1'
const ORIGINAL = /^function codexAppServerArgv\(\)\s*\{\s*return\s*\[\s*process\.execPath\s*,\s*CODEX_PACKAGE_BIN\s*,\s*(?:"app-server"|'app-server')\s*,\s*(?:"--stdio"|'--stdio')\s*,?\s*\]\s*;?\s*\}/gm
const DECLARATION = /^function codexAppServerArgv\(/gm
const REPLACEMENT = `function codexAppServerArgv() {
  // ${MARKER}
  const args = [CODEX_PACKAGE_BIN, "app-server", "--stdio"];
  if (process.env.DSH_ANDROID_STANDALONE !== "1") return [process.execPath, ...args];
  const prefix = process.env.TERMUX__PREFIX || process.env.PREFIX;
  if (!prefix || !prefix.startsWith("/") || prefix.split("/").includes("..") || prefix.includes("\\0")) {
    throw new Error("Android Codex app-server launch: embedded Node prefix unavailable");
  }
  return [prefix.replace(/\\/+$/, "") + "/bin/node", ...args];
}`

function validateSyntax(source) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: source,
    encoding: 'utf8',
    timeout: 6000,
    maxBuffer: 2 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    throw new Error('Android Codex app-server patch: JavaScript syntax validation failed: ' +
      String(result.error?.message || result.stderr || result.status).slice(0, 500))
  }
}

/** Patch the published subagent-codex bundle; reject upstream drift untouched. */
export function patchCodexSubagentLaunch(indexFile) {
  const source = readFileSync(indexFile, 'utf8')
  if ([...source.matchAll(DECLARATION)].length !== 1) {
    throw new Error('Android Codex app-server patch: required unique codexAppServerArgv declaration not found')
  }
  if (source.includes(MARKER)) {
    if (source.split(MARKER).length !== 2 || !source.includes(REPLACEMENT)) {
      throw new Error('Android Codex app-server patch: existing launch patch has changed')
    }
    validateSyntax(source)
    return 'already'
  }
  const matches = [...source.matchAll(ORIGINAL)]
  if (matches.length !== 1) {
    throw new Error('Android Codex app-server patch: required unique upstream launch seam not found')
  }
  const match = matches[0]
  const modified = source.slice(0, match.index) + REPLACEMENT + source.slice(match.index + match[0].length)
  validateSyntax(modified)
  writeFileSync(indexFile, modified)
  return 'patched'
}
