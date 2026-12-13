#!/usr/bin/env node
// Run against an installed graph, or fetch just the three pinned public packages.
// All transformations and deliberate failure cases use disposable copies.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { spawnSync } from 'node:child_process'
import {
  patchSubagentBaseDelegation,
  patchSubagentForkPreset,
  patchSubagentModelSettings,
} from './android-subagent-ui-presets-patch.mjs'

const names = ['dsh-base', 'dsh-web-app', 'dsh-client-ui-settings-subagent']
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-ui-'))
const plain = value => JSON.parse(JSON.stringify(value))
const androidEnabled = "!!js process.env.DSH_ANDROID_STANDALONE === '1'"

function run(command, args) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 60_000,
    env: { ...process.env, npm_config_fetch_retries: '0', npm_config_fetch_timeout: '30000' },
  })
  if (result.error || result.status !== 0) {
    throw new Error(`${command} failed: ${result.error?.message ?? result.stderr ?? result.stdout}`)
  }
  return result.stdout
}

function packages() {
  if (process.argv[2]) return path.resolve(process.argv[2])
  const packDir = path.join(temporary, 'downloads')
  const nodeModules = path.join(temporary, 'upstream', 'node_modules')
  fs.mkdirSync(packDir, { recursive: true })
  const packed = JSON.parse(run('npm', [
    'pack', '--ignore-scripts', '--json', '--pack-destination', packDir,
    ...names.map(name => `@deepseek-ai/${name}@0.2.2-rc.5`),
  ]))
  const expected = new Set(names.map(name => `@deepseek-ai/${name}`))
  assert.ok(Array.isArray(packed) && packed.length === expected.size, 'npm must return the three requested packages')
  for (const entry of packed) {
    assert.ok(expected.delete(entry.name), `unexpected or duplicate npm package: ${entry.name}`)
    assert.equal(typeof entry.filename, 'string', 'npm archive filename must be a string')
    assert.ok(entry.filename.endsWith('.tgz') && entry.filename === path.basename(entry.filename),
      'npm archive filename must be a tarball basename')
    const destination = path.join(nodeModules, entry.name)
    fs.mkdirSync(destination, { recursive: true })
    run('tar', ['-xzf', path.join(packDir, entry.filename), '-C', destination, '--strip-components=1'])
  }
  return nodeModules
}

function toolConfigs(source) {
  const lines = source.split('\n')
  const configs = new Map()
  for (let i = 0; i < lines.length; i++) {
    const row = /^( *)- id: (tool-subagent(?:-fork)?)$/.exec(lines[i])
    if (!row) continue
    assert.ok(!configs.has(row[2]), `duplicate ${row[2]}`)
    const indent = row[1].length
    const config = {}
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue
      const spaces = lines[j].search(/\S/)
      if (spaces <= indent) break
      if (spaces !== indent + 4) continue
      const field = /^\s*([A-Za-z]+): (.+)$/.exec(lines[j])
      if (field) config[field[1]] = field[2] === 'true' ? true : field[2]
    }
    configs.set(row[2], config)
  }
  return configs
}

function assertDelegation(source, label) {
  const configs = toolConfigs(source)
  for (const flag of [undefined, '0', '1']) {
    const evaluate = config => Object.fromEntries(Object.entries(config).map(([key, value]) => [
      key, typeof value === 'string' && value.startsWith('!!js ')
        ? vm.runInNewContext(value.slice(5), { process: { env: { DSH_ANDROID_STANDALONE: flag } } }) : value,
    ]))
    const enabled = flag === '1'
    assert.deepEqual(evaluate(configs.get('tool-subagent')), {
      provider: 'spawn', toolName: 'subagent', modelSelection: label === 'base' ? enabled : true,
      modelDiscovery: label === 'base' ? enabled : true,
    }, `${label}: spawn selection and discovery, Android=${flag}`)
    assert.deepEqual(evaluate(configs.get('tool-subagent-fork')), {
      provider: 'fork', toolName: 'subagent_fork', modelSelection: enabled,
    }, `${label}: fork route capability, Android=${flag}`)
  }
  assert.equal([...source.matchAll(/modelDiscovery:/g)].length, 1, `${label}: single discovery owner`)
}

function checkIdempotence(file, patch) {
  assert.equal(patch(file), 'patched')
  const once = fs.readFileSync(file, 'utf8')
  assert.equal(patch(file), 'already')
  assert.equal(fs.readFileSync(file, 'utf8'), once)
  return once
}

function rejectsWithoutWriting(file, source, patch, error) {
  fs.writeFileSync(file, source)
  assert.throws(() => patch(file), error)
  assert.equal(fs.readFileSync(file, 'utf8'), source, 'failed transformation must leave its input intact')
}

// Execute the real published browser bundle with tiny service and rendering
// boundaries. Its dictionaries, field view, state controller, and save path run.
function loadSettings(source) {
  let moduleExports, dictionaries, card, face
  const writes = []
  let snapshot = {
    status: 'ready', writable: true, revision: '1',
    value: { enabled: false, allowedModels: [{ provider: 'aggregate', model: 'parent-model' }] },
  }
  const subscribers = new Set()
  const scope = {
    getSnapshot: () => snapshot,
    subscribe(callback) { subscribers.add(callback); return () => subscribers.delete(callback) },
    async mutate(operations, revision) {
      assert.equal(revision, snapshot.revision)
      writes.push(plain(operations))
      const value = { ...snapshot.value }
      for (const operation of operations) {
        assert.equal(operation.op, 'set')
        value[operation.path[0]] = plain(operation.value)
      }
      snapshot = { ...snapshot, value, revision: String(Number(snapshot.revision) + 1) }
      for (const notify of subscribers) notify()
      return { ok: true }
    },
  }
  const store = initial => {
    let value = initial
    return { getSnapshot: () => value, set: next => { value = next }, subscribe: () => () => {} }
  }
  const jsx = (type, props) => typeof type === 'function' ? type(props) : { type, props }
  const modules = {
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    react: { useId: () => 'subagent-settings-test' },
    '@deepseek-ai/dsh-client-store': { createSnapshotStore: store },
    '@deepseek-ai/dsh-client-ui-primitives': {
      settingsNumberField: field => ({ field }),
      SettingsForm: props => ({ type: 'form', props }),
      Switch: props => ({ type: 'switch', props }),
      SettingsFormModel: class {
        shell() { return { available: false, writable: true, dirty: false, saving: false, invalid: false } }
        field() { return {} }
        bind(project) { return store(project()) }
        actions() { return {} }
        dispose() {}
      },
    },
  }
  const window = { __ModuleLoader__: { load(entry) {
    assert.equal(entry.id, '@deepseek-ai/dsh-client-ui-settings-subagent')
    moduleExports = entry.factory(id => {
      assert.ok(Object.hasOwn(modules, id), `unexpected browser dependency: ${id}`)
      return modules[id]
    })
  } } }
  new vm.Script(source).runInNewContext({ window })
  moduleExports.apply({
    locale: {
      bind: () => key => dictionaries.en[key],
      register(namespace, all) { assert.equal(namespace, 'settings.subagent'); dictionaries = all },
    },
    effect: callback => callback(),
    configForms: {
      get: () => scope,
      whileServed: (_names, callback) => callback(),
    },
    remote: {
      $on() {},
      session: { async modelCatalog() { return { ok: true, value: { failures: [], groups: [
        { id: 'aggregate', name: 'Aggregate', models: [{ id: 'parent-model', name: 'Parent' }] },
        { id: 'other-provider', name: 'Other', models: [{ id: 'another-model', name: 'Other model' }] },
      ] } } } },
    },
    on() {},
    slots: {
      inject: (_slot, callback) => callback(),
      register(config, component) { face = config.inject(); card = component },
    },
  })
  return {
    dictionaries, face, writes,
    saved: () => plain(snapshot.value),
    state: () => face.hooks.subagentModelSelectionCard.getSnapshot(),
    render(locale) {
      return card({
        ...face, t: key => dictionaries[locale][key],
        useSubagentLimitsCard: project => project(face.hooks.subagentLimitsCard.getSnapshot()),
        useSubagentModelSelectionCard: project => project(face.hooks.subagentModelSelectionCard.getSnapshot()),
      })
    },
  }
}

function textContent(tree) {
  if (typeof tree === 'string') return tree
  if (Array.isArray(tree)) return tree.map(textContent).join(' ')
  return tree?.props ? textContent(tree.props.children) : ''
}

try {
  const nodeModules = packages()
  const cases = path.join(temporary, 'cases')
  for (const name of names) {
    fs.cpSync(path.join(nodeModules, '@deepseek-ai', name), path.join(cases, name), {
      recursive: true, dereference: true,
    })
  }

  const base = path.join(cases, 'dsh-base', 'cordis.patch.yml')
  const baseBefore = fs.readFileSync(base, 'utf8')
  const baseAfter = checkIdempotence(base, patchSubagentBaseDelegation)
  assertDelegation(baseAfter, 'base')
  assert.ok(!baseAfter.includes('Fork omits model-selection arguments'))
  assert.ok(baseAfter.includes('fork inherits the parent route by default'))
  const partialBase = baseAfter.replace(`        toolName: subagent_fork\n        modelSelection: ${androidEnabled}\n`,
    '        toolName: subagent_fork\n')
  rejectsWithoutWriting(base, partialBase, patchSubagentBaseDelegation, /partial/)
  fs.writeFileSync(base, baseBefore)

  for (const preset of ['standard', 'ptc', 'cordis']) {
    const file = path.join(cases, 'dsh-web-app', 'presets', `${preset}.patch.yml`)
    const before = fs.readFileSync(file, 'utf8')
    const after = checkIdempotence(file, patchSubagentForkPreset)
    assertDelegation(after, preset)
    assert.equal(after.replace(`                  toolName: subagent_fork\n                  modelSelection: ${androidEnabled}\n`,
      '                  toolName: subagent_fork\n'), before, `${preset}: only fork capability changes`)
    const duplicate = before + before.slice(before.indexOf('              - id: tool-subagent-fork'),
      before.indexOf('              - id: tool-workflow'))
    rejectsWithoutWriting(file, duplicate, patchSubagentForkPreset, /anchor.*ambiguous/)
    rejectsWithoutWriting(file, before.replace('modelDiscovery: true', 'modelDiscovery: false'),
      patchSubagentForkPreset, /discovery owner/)
  }

  const client = path.join(cases, 'dsh-client-ui-settings-subagent', 'lib', 'client.js')
  const before = fs.readFileSync(client, 'utf8')
  const original = loadSettings(before)
  const after = checkIdempotence(client, patchSubagentModelSettings)
  const patched = loadSettings(after)
  assert.deepEqual(Object.keys(patched.dictionaries).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  const changedKeys = ['subagentModelSelectionChoose', 'subagentModelSelectionOff', 'subagentModelSelectionToggle']
  for (const [locale, dictionary] of Object.entries(patched.dictionaries)) {
    const actual = Object.keys(dictionary).filter(key => dictionary[key] !== original.dictionaries[locale][key]).sort()
    assert.deepEqual(actual, changedKeys, `${locale}: only the three model-policy labels change`)
    for (const key of changedKeys) assert.match(dictionary[key], /Android/, `${locale}.${key}: Android scope is explicit`)
  }
  assert.match(patched.dictionaries.zh.subagentModelSelectionOff, /所有会话.*任意已配置模型/)
  assert.match(patched.dictionaries.zh.subagentModelSelectionChoose, /下方列表不会限制 Android 的模型选择/)
  assert.match(patched.dictionaries.en.subagentModelSelectionOff, /Android always allows every configured model for all sessions/i)
  assert.deepEqual(patched.saved(), original.saved(), 'copy changes do not silently change policy preferences')

  patched.face.toggleEnabled()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(patched.state().enabled, true)
  assert.equal(patched.state().candidates.length, 2, 'the upstream catalog still spans configured providers')
  assert.match(textContent(patched.render('zh')), /Android 始终允许所有会话/)
  patched.face.save()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(patched.saved(), { enabled: true, allowedModels: [{ provider: 'aggregate', model: 'parent-model' }] })
  patched.face.toggleEnabled()
  patched.face.save()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(patched.saved(), { enabled: false, allowedModels: [{ provider: 'aggregate', model: 'parent-model' }] },
    'turning restrictions off retains saved route choices')
  patched.face.toggleEnabled()
  patched.face.toggleModel('aggregate\0parent-model')
  assert.equal(patched.state().invalid, true, 'an enabled empty allowlist is still invalid')
  const writesBefore = patched.writes.length
  patched.face.save()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(patched.writes.length, writesBefore, 'invalid restrictions cannot be saved')

  rejectsWithoutWriting(client, before.replace('Allow agents to choose models for Subagents', 'Unexpected upstream label'),
    patchSubagentModelSettings, /unexpected upstream copy/)
  rejectsWithoutWriting(client, before + '\nconst en = {};\n', patchSubagentModelSettings, /declaration.*ambiguous/)
  rejectsWithoutWriting(client, before + '\n(', patchSubagentModelSettings, /Unexpected/)
  const manifestFile = path.join(cases, 'dsh-client-ui-settings-subagent', 'package.json')
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, version: '0.2.2-rc.6' }))
  rejectsWithoutWriting(client, before, patchSubagentModelSettings, /unsupported.*package/)
  console.log('Android subagent UI/presets: real-package routes, single discovery, 8 locales, rendering, saved policy, idempotence, fail-closed checks PASS')
} finally {
  fs.rmSync(temporary, { recursive: true, force: true })
}
