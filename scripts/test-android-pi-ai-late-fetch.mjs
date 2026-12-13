#!/usr/bin/env node
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = await mkdtemp(path.join(tmpdir(), 'dsh-pi-ai-fetch-late-binding-'))
const prefix = path.join(root, 'usr')
const pkg = path.join(prefix, 'lib/node_modules/@deepseek-ai/dsh-llm-pi-ai')
const lib = path.join(pkg, 'lib')
const target = path.join(lib, 'index.js')
const patcher = path.resolve('scripts/android-runtime-patch.mjs')

try {
  await mkdir(lib, { recursive: true })
  await writeFile(path.join(pkg, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-llm-pi-ai',
    version: '0.2.2-rc.5',
    type: 'module',
  }))
  await writeFile(target, [
    'export function profileOptions(profile, reasoning, apiKey) {',
    '  return {',
    '    ...apiKey === undefined ? {} : { apiKey },',
    '    maxRetries: 0,',
    '  }',
    '}',
    'export function mapStopReason(message, contextWindow) { return { kind: "stop" } }',
    'async function discoverModels() {',
    '  let response',
    '  response = await fetch(url, { method: "GET" })',
    '  throw new Error(`could not reach ${url}`)',
    '}',
    '',
  ].join('\n'))

  const runPatch = () => spawnSync(process.execPath, [patcher, prefix], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DSH_TARGET_VERSION: '0.2.2-rc.5',
      DSH_COMPAT_ONLY_PACKAGES: '@deepseek-ai/dsh-llm-pi-ai',
    },
  })

  const first = runPatch()
  assert.equal(first.status, 0, first.stderr || first.stdout)
  let source = await readFile(target, 'utf8')
  assert.match(source, /fetch:\s*\(\.\.\.args\)\s*=>\s*globalThis\.fetch\(\.\.\.args\)/)
  assert.equal((source.match(/DSH Android compat: late-bound pi-ai fetch/g) ?? []).length, 1)

  const second = runPatch()
  assert.equal(second.status, 0, second.stderr || second.stdout)
  source = await readFile(target, 'utf8')
  assert.equal((source.match(/DSH Android compat: late-bound pi-ai fetch/g) ?? []).length, 1)

  const mod = await import(pathToFileURL(target).href + '?test=' + Date.now())
  const options = mod.profileOptions({}, undefined, undefined)
  let observed
  globalThis.fetch = async (...args) => {
    observed = args
    return new Response('ok')
  }
  const response = await options.fetch('https://proxy.example/bili/model', { method: 'POST' })
  assert.equal(await response.text(), 'ok')
  assert.equal(observed[0], 'https://proxy.example/bili/model')
  assert.equal(observed[1].method, 'POST')

  console.log('[DSH] Android pi-ai late-bound fetch patch: lazy dispatch, syntax, and idempotence OK')
} finally {
  await rm(root, { recursive: true, force: true })
}
