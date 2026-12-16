#!/usr/bin/env node
/**
 * Exercise the transformed published tool, including its real execute path.
 *
 * Usage: node scripts/test-android-subagent-model-routing.mjs [package-dir|lib/index.js|node_modules]
 * Without a path, npm packs the pinned package into a disposable fixture. No
 * package install, provider credentials, or model inference is required. The
 * tool module runs unchanged apart from import/export linking; its services
 * are injected at their normal boundaries, so policy/preflight logic is real.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import vm from 'node:vm'
import { testSpecialists } from './test-android-subagent-specialists.mjs'
import { SPECIALISTS_MARKER } from './android-subagent-specialists-patch.mjs'
import { patchSubagentModelRouting, SUBAGENT_MODEL_ROUTING_MARKER } from './android-subagent-model-routing-patch.mjs'

const PINNED_PACKAGE = '@deepseek-ai/dsh-tool-subagent@0.2.2-rc.5'
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-model-routing-'))

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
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

function sourceIndex(input) {
  if (input === undefined) {
    const [packed] = JSON.parse(run('npm', ['pack', PINNED_PACKAGE, '--ignore-scripts', '--json', '--pack-destination', fixtureRoot], fixtureRoot))
    assert.equal(path.basename(packed.filename), packed.filename)
    run('tar', ['-xzf', path.join(fixtureRoot, packed.filename), '-C', fixtureRoot], fixtureRoot)
    return path.join(fixtureRoot, 'package', 'lib', 'index.js')
  }
  const base = path.resolve(input)
  const candidates = [
    base,
    path.join(base, 'lib', 'index.js'),
    path.join(base, '@deepseek-ai', 'dsh-tool-subagent', 'lib', 'index.js'),
    path.join(base, 'node_modules', '@deepseek-ai', 'dsh-tool-subagent', 'lib', 'index.js'),
    path.join(base, 'lib', 'node_modules', '@deepseek-ai', 'dsh-tool-subagent', 'lib', 'index.js'),
  ]
  const found = candidates.find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile())
  if (found === undefined) throw new Error(`cannot find published tool-subagent lib/index.js under ${base}`)
  return found
}

function loadProductionModule(source, androidFlag) {
  const imports = [...source.matchAll(/^import .+ from "([^"]+)";$/gm)].map(match => match[1])
  assert.deepEqual(imports, [
    '@deepseek-ai/schemastery', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-subagent', '@deepseek-ai/dsh-llm', 'zod',
  ], 'review changed published import dependencies before adapting this harness')
  assert.equal(source.split('export { Config, apply, inject, name };').length - 1, 1)
  const body = source.replace(/^import .+;\n/gm, '').replace('export { Config, apply, inject, name };', '')
  // Schema declaration builders are link-time dependencies. Runtime validation
  // under test lives in the production functions and injected LLM adapter.
  const schema = new Proxy(() => schema, { get: () => schema, apply: () => schema })
  const context = vm.createContext({
    z: schema,
    z$1: schema,
    defineTool: definition => definition,
    ReasoningEffortId: value => value,
    assertSubagentMaxDepth: value => assert.equal(value, undefined),
    delegationDepthOf: () => 0,
    parentAgentOptionsForDelegation: parent => ({ ...parent.options }),
    process: { env: { DSH_ANDROID_STANDALONE: androidFlag } },
  })
  vm.runInContext(`${body}\nglobalThis.testModule = { apply, subagentModelSelectionProjectionDefinition };`, context, {
    filename: 'published-tool-subagent-index.js',
    timeout: 5_000,
  })
  return context.testModule
}

const FLASH = 'deepseek-v4.1-flash'
const PRO = 'deepseek-v4-pro'
const CUSTOM = 'custom-chat'
const CODEX = 'gpt-5.6-luna'
const EXACT = 'tenant/research:model-v2'
const parentRoute = { provider: 'aggregate', model: FLASH, reasoningEffort: 'high' }
const reasoning = {
  efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
  defaultEffort: 'low',
}
const plain = value => JSON.parse(JSON.stringify(value))

async function harness(source, options = {}) {
  const module = loadProductionModule(source, Object.hasOwn(options, 'androidFlag') ? options.androidFlag : '1')
  const providers = [
    { id: 'aggregate', name: 'Aggregate' },
    { id: 'custom', name: 'Custom Provider' },
    { id: 'openai-codex', name: 'ChatGPT subscription' },
    { id: 'empty', name: 'Empty Provider' },
  ]
  const advertised = {
    aggregate: [{ id: FLASH, name: 'Flash', reasoning }, { id: PRO, name: 'Pro', reasoning }],
    custom: [{ id: CUSTOM, name: 'Custom Chat', reasoning }],
    'openai-codex': [{ id: CODEX, name: 'GPT-5.6 Luna', reasoning }],
    empty: [],
  }
  const calls = { providerLists: 0, modelLists: [], modelResolutions: [], preflights: [] }
  const starts = []
  const registered = new Map()
  const session = {
    id: 'existing-session-with-history',
    firstLiveSeq: 25,
    routePolicy: Object.hasOwn(options, 'policy') ? options.policy : null,
  }
  const parent = { session, options: options.parentOptions ?? { ...parentRoute } }
  const controller = options.controller ?? new AbortController()
  const backend = {
    name: options.backend ?? 'spawn',
    inheritsParentContext: options.backend === 'fork',
    capabilities: { agentOptions: true, agentPreset: true, depthLimit: true },
    prepareContinuable() {},
  }
  let liveBackend = backend
  const lookup = (provider, model) => {
    if (!Object.hasOwn(advertised, provider)) throw new Error(`LLM provider "${provider}" is not registered`)
    const found = advertised[provider].find(candidate => candidate.id === model)
      ?? (provider === 'custom' && model === EXACT ? { id: EXACT, name: 'Exact custom model', reasoning } : undefined)
    if (found === undefined) throw new Error(`unknown model "${model}" for ${provider}`)
    return found
  }
  const llm = {
    listProviders() {
      calls.providerLists++
      return providers
    },
    async listModels(provider) {
      calls.modelLists.push(provider)
      if (options.listError) throw options.listError
      options.afterList?.()
      return advertised[provider]
    },
    async resolveModelInfo(provider, model, signal) {
      calls.modelResolutions.push({ provider, model, signal })
      signal.throwIfAborted()
      if (options.modelError) throw options.modelError
      return lookup(provider, model)
    },
    async resolveCallConfig(config, signal) {
      calls.preflights.push({ ...config })
      signal.throwIfAborted()
      if (options.preflightError) throw options.preflightError
      const model = lookup(config.provider, config.model)
      if (config.reasoningEffort !== undefined && !model.reasoning.efforts.some(effort => effort.id === config.reasoningEffort)) {
        throw new Error(`unsupported reasoning effort "${config.reasoningEffort}"`)
      }
      options.afterPreflight?.({ replaceBackend: () => { liveBackend = { ...backend } } })
      return { ...config, reasoningEffort: config.reasoningEffort ?? model.reasoning.defaultEffort }
    },
  }
  const ctx = {
    get: service => service === 'llm' && !options.noLlm ? llm : undefined,
    on() {},
    effect: effect => effect(),
    logger: { info() {} },
    sessionProjections: { register: async () => ({ stateOf: target => target.routePolicy }) },
    tools: {
      register(definition) {
        assert.equal(registered.has(definition.name), false, `duplicate tool ${definition.name}`)
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
      get: name => registered.get(name),
    },
    subagents: {
      getProvider: name => name === backend.name ? liveBackend : undefined,
      resolveMaxDepth: () => options.maxDepth,
      async startActivation(spec) {
        starts.push(spec)
        if (options.startActivation) return options.startActivation(spec)
        return { name: `child-${starts.length}` }
      },
    },
    systemPrompt: { section() {}, context() {}, getSectionOrder: () => 0, getContextOrder: () => 0 },
  }
  await module.apply(ctx, {
    provider: backend.name,
    toolName: backend.name === 'fork' ? 'subagent_fork' : 'subagent',
    modelSelection: options.modelSelection !== false,
    modelDiscovery: true,
    ...options.agentOptions === undefined ? {} : { agentOptions: options.agentOptions },
  })
  const exec = { agent: parent, signal: controller.signal }
  const discovery = registered.get('list_subagent_models')
  const delegation = registered.get(backend.name === 'fork' ? 'subagent_fork' : 'subagent')
  return {
    calls, starts, session, registered, delegation, controller, module,
    list: request => discovery.execute(request, exec),
    delegate: request => delegation.execute({ description: 'Check selected model', prompt: 'Reply with the result.', ...request }, exec),
  }
}

async function runBehaviorTests(source) {
  let cases = 0
  async function test(name, fn) {
    await fn()
    cases++
    console.log(`PASS ${name}`)
  }

  await test('existing no-policy Android Session discovers every registered provider and advertised model', async () => {
    const h = await harness(source)
    assert.equal(await h.list({}), 'aggregate — Aggregate\ncustom — Custom Provider\nopenai-codex — ChatGPT subscription\nempty — Empty Provider')
    assert.deepEqual(h.calls.modelLists, [], 'provider discovery must not fetch every catalog')
    assert.match(await h.list({ provider: 'aggregate' }), new RegExp(`aggregate/${FLASH}.*\\naggregate/${PRO}`))
    assert.match(await h.list({ provider: 'custom' }), new RegExp(`custom/${CUSTOM}`))
    assert.match(await h.list({ provider: 'openai-codex' }), new RegExp(`openai-codex/${CODEX}`))
    assert.equal(await h.list({ provider: 'empty' }), '(no advertised models for empty)')
    assert.equal(h.session.routePolicy, null, 'discovery must not rewrite existing Session policy')
    assert.equal(h.session.firstLiveSeq, 25)
  })

  await test('exact adapter-resolvable model IDs need not appear in the advertised catalog', async () => {
    const h = await harness(source)
    const result = await h.list({ provider: 'custom', model: EXACT })
    assert.match(result, /custom\/tenant\/research:model-v2/)
    assert.match(result, /low \(default\) — Low/)
    assert.match(result, /high — High/)
    assert.deepEqual(h.calls.modelLists, [])
    assert.equal(h.calls.modelResolutions[0].model, EXACT)
    await h.delegate({ provider: 'custom', model: EXACT })
    assert.deepEqual(h.calls.preflights, [{ provider: 'custom', model: EXACT }])
    assert.equal(h.starts[0].agentOptions.model, EXACT)
  })

  await test('spawn and fork preserve explicit cross-provider and same-provider model choices through preflight', async () => {
    for (const backend of ['spawn', 'fork']) {
      const h = await harness(source, { backend })
      assert.ok(h.delegation.parameters.provider)
      assert.ok(h.delegation.parameters.model)
      await h.delegate({ provider: 'aggregate', model: PRO })
      await h.delegate({ provider: 'custom', model: CUSTOM, reasoning_effort: 'low' })
      assert.deepEqual(h.calls.preflights, [
        { provider: 'aggregate', model: PRO },
        { provider: 'custom', model: CUSTOM, reasoningEffort: 'low' },
      ])
      assert.deepEqual(h.starts.map(start => plain(start.agentOptions)), h.calls.preflights)
      assert.ok(h.starts.every(start => start.provider === backend))
      assert.ok(h.starts.every(start => Object.hasOwn(start.agentOptions, 'reasoningEffort')))
    }
  })

  await test('non-Android explicit allowlists stay authoritative for discovery and execution, including empty policy', async () => {
    const policy = [{ provider: 'aggregate', model: PRO }, { provider: 'custom', model: EXACT }]
    const h = await harness(source, { policy, androidFlag: '0' })
    assert.equal(await h.list({}), 'aggregate — Aggregate\ncustom — Custom Provider')
    assert.equal(await h.list({ provider: 'aggregate' }), `aggregate/${PRO} — Pro`)
    assert.equal(await h.list({ provider: 'custom' }), '(no advertised models for custom)')
    assert.match(await h.list({ provider: 'custom', model: EXACT }), /Exact custom model/)
    await h.delegate({ provider: 'custom', model: EXACT })
    const preflightCount = h.calls.preflights.length
    await assert.rejects(h.list({ provider: 'empty' }), /not allowed for this Session/)
    await assert.rejects(h.list({ provider: 'aggregate', model: FLASH }), /not allowed for this Session/)
    await assert.rejects(h.delegate({ provider: 'aggregate', model: FLASH }), /not allowed for this Session/)
    assert.equal(h.calls.preflights.length, preflightCount, 'denied routes must not reach the adapter')
    assert.deepEqual(h.session.routePolicy, policy)
    const empty = await harness(source, { policy: [], androidFlag: '0' })
    assert.equal(await empty.list({}), '(no LLM providers)')
    await assert.rejects(empty.list({ provider: 'aggregate' }), /not allowed for this Session/)
    await assert.rejects(empty.delegate({ provider: 'aggregate', model: FLASH }), /not allowed for this Session/)
    assert.equal(empty.starts.length, 0)
    assert.equal(empty.calls.preflights.length, 0)
    assert.throws(() => empty.module.subagentModelSelectionProjectionDefinition.apply(null, {
      type: 'subagent/model-selection-policy', data: { allowedModels: [] },
    }), /requires at least one route/)
  })

  await test('Android ignores stale Session allowlists and exposes every registered provider, including Codex subscription', async () => {
    const stalePolicy = [{ provider: 'aggregate', model: FLASH }]
    const h = await harness(source, { policy: stalePolicy })
    assert.equal(await h.list({}), 'aggregate — Aggregate\ncustom — Custom Provider\nopenai-codex — ChatGPT subscription\nempty — Empty Provider')
    assert.match(await h.list({ provider: 'openai-codex' }), new RegExp(`openai-codex/${CODEX}`))
    await h.delegate({ provider: 'openai-codex', model: CODEX, reasoning_effort: 'high' })
    assert.deepEqual(h.calls.preflights, [{ provider: 'openai-codex', model: CODEX, reasoningEffort: 'high' }])
    assert.equal(h.starts[0].agentOptions.provider, 'openai-codex')
    assert.equal(h.starts[0].agentOptions.model, CODEX)
    assert.deepEqual(h.session.routePolicy, stalePolicy, 'old Session history is not rewritten')
    const unknown = await harness(source, { policy: [] })
    await assert.rejects(unknown.delegate({ provider: 'openai-codex', model: 'not-a-real-model' }), /unknown model/)
    assert.equal(unknown.starts.length, 0, 'live adapter preflight still rejects unsupported model IDs')
  })

  await test('non-Android environments preserve upstream parent-only discovery and authorization', async () => {
    for (const androidFlag of [undefined, '0', 'true']) {
      const h = await harness(source, { androidFlag })
      assert.equal(await h.list({}), 'aggregate — Aggregate')
      assert.equal(await h.list({ provider: 'aggregate' }), `aggregate/${FLASH} — Flash`)
      assert.deepEqual(h.calls.modelLists, [])
      await assert.rejects(h.list({ provider: 'custom' }), /not allowed for this Session/)
      await assert.rejects(h.delegate({ provider: 'aggregate', model: PRO }), /limited to the parent route/)
      await h.delegate({ provider: 'aggregate', model: FLASH })
      assert.equal(h.starts.length, 1)
    }
  })

  await test('unknown providers, unsupported models, provider errors, and bad effort cannot start a child', async () => {
    const h = await harness(source)
    await assert.rejects(h.list({ provider: 'missing' }), /not registered; available providers: aggregate, custom, openai-codex, empty/)
    await assert.rejects(h.list({ provider: 'custom', model: 'missing' }), /unknown model/)
    await assert.rejects(h.delegate({ provider: 'missing', model: CUSTOM }), /not registered/)
    await assert.rejects(h.delegate({ provider: 'custom', model: 'missing' }), /unknown model/)
    await assert.rejects(h.delegate({ provider: 'custom', model: CUSTOM, reasoning_effort: 'unsupported' }), /unsupported reasoning effort/)
    assert.equal(h.starts.length, 0)
    const credentialError = new Error('configured provider credentials rejected')
    const auth = await harness(source, { preflightError: credentialError })
    await assert.rejects(auth.delegate({ provider: 'custom', model: CUSTOM }), error => error === credentialError)
    assert.equal(auth.starts.length, 0)
    const catalogError = new Error('model catalog unavailable')
    const catalog = await harness(source, { listError: catalogError, modelError: catalogError })
    await assert.rejects(catalog.list({ provider: 'custom' }), error => error === catalogError)
    await assert.rejects(catalog.list({ provider: 'custom', model: EXACT }), error => error === catalogError)
  })

  await test('cancellation and backend replacement are still checked before child creation', async () => {
    const controller = new AbortController()
    const aborted = await harness(source, { controller })
    controller.abort(new Error('test canceled'))
    await assert.rejects(aborted.delegate({ provider: 'custom', model: CUSTOM }), /test canceled/)
    await assert.rejects(aborted.list({ provider: 'custom', model: EXACT }), /test canceled/)
    assert.equal(aborted.starts.length, 0)
    const during = new AbortController()
    const preflight = await harness(source, { controller: during, afterPreflight: () => during.abort(new Error('canceled during preflight')) })
    await assert.rejects(preflight.delegate({ provider: 'custom', model: CUSTOM }), /canceled during preflight/)
    assert.equal(preflight.starts.length, 0)
    const listing = new AbortController()
    const catalog = await harness(source, { controller: listing, afterList: () => listing.abort(new Error('canceled catalog')) })
    await assert.rejects(catalog.list({ provider: 'custom' }), /canceled catalog/)
    const replaced = await harness(source, { afterPreflight: runtime => runtime.replaceBackend() })
    await assert.rejects(replaced.delegate({ provider: 'custom', model: CUSTOM }), /changed while resolving/)
    assert.equal(replaced.starts.length, 0)
  })

  await test('explicit selection clears inherited effort; omitted route and configured defaults keep upstream behavior', async () => {
    const h = await harness(source, { agentOptions: { reasoningEffort: 'high', maxTokens: 1234 } })
    await h.delegate({ provider: 'aggregate', model: FLASH })
    assert.deepEqual(h.calls.preflights, [{ provider: 'aggregate', model: FLASH }])
    assert.equal(h.starts[0].agentOptions.reasoningEffort, undefined)
    assert.ok(Object.hasOwn(h.starts[0].agentOptions, 'reasoningEffort'))
    assert.equal(h.starts[0].agentOptions.maxTokens, 1234)
    const inherited = await harness(source)
    await inherited.delegate({})
    assert.equal(Object.hasOwn(inherited.starts[0], 'agentOptions'), false)
    assert.deepEqual(inherited.calls.preflights, [])
    const configured = await harness(source, { agentOptions: { provider: 'custom', model: CUSTOM } })
    await configured.delegate({})
    assert.deepEqual(configured.calls.preflights, [{ provider: 'custom', model: CUSTOM }])
    assert.equal(configured.starts[0].agentOptions.model, CUSTOM)
  })

  await test('tool selection flag, required pairs, empty fields, and unavailable services remain enforced', async () => {
    const disabled = await harness(source, { modelSelection: false })
    assert.equal(disabled.delegation.parameters.model, undefined)
    await assert.rejects(disabled.delegate({ provider: 'custom', model: CUSTOM }), /selection is disabled/)
    const h = await harness(source)
    for (const request of [{ provider: 'custom' }, { model: CUSTOM }, { reasoning_effort: 'low' }]) {
      await assert.rejects(h.delegate(request), /must be supplied together|requires both/)
    }
    for (const request of [{ provider: '', model: CUSTOM }, { provider: 'custom', model: '' }, { provider: 'custom', model: CUSTOM, reasoning_effort: '' }]) {
      await assert.rejects(h.delegate(request), /must be non-empty/)
    }
    await assert.rejects(h.list({ model: CUSTOM }), /requires `provider`/)
    await assert.rejects(h.list({ provider: '' }), /must be non-empty/)
    await assert.rejects(h.list({ provider: 'custom', model: '' }), /must be non-empty/)
    const noService = await harness(source, { noLlm: true })
    await assert.rejects(noService.list({}), /service is unavailable/)
    await assert.rejects(noService.delegate({ provider: 'custom', model: CUSTOM }), /service is unavailable/)
    assert.equal(noService.starts.length, 0)
    const noParentRoute = await harness(source, { parentOptions: {} })
    assert.match(await noParentRoute.list({}), /custom/)
    await noParentRoute.delegate({ provider: 'custom', model: CUSTOM })
    assert.equal(noParentRoute.starts[0].agentOptions.model, CUSTOM)
  })
  await testSpecialists(test, options => harness(source, options))
  return cases
}

try {
  const input = sourceIndex(process.argv[2])
  const original = fs.readFileSync(input, 'utf8')
  const patchedFile = path.join(fixtureRoot, 'patched-index.mjs')
  fs.writeFileSync(patchedFile, original)
  assert.equal(patchSubagentModelRouting(patchedFile), original.includes(SUBAGENT_MODEL_ROUTING_MARKER) && original.includes(SPECIALISTS_MARKER) ? 'already' : 'patched')
  const patched = fs.readFileSync(patchedFile, 'utf8')
  assert.equal(patchSubagentModelRouting(patchedFile), 'already')
  assert.equal(fs.readFileSync(patchedFile, 'utf8'), patched)
  for (const [name, invalid, pattern] of [
    ['changed anchor', original.replace('const selectionEnabled = policy !== void 0;', 'const selectionEnabled = Boolean(policy);'), /anchor missing|partial patch/],
    ['duplicate anchors', `${original}\n${original}`, /anchor ambiguous|partial patch/],
    ['invalid syntax', `${original}\nconst = ;`, /syntax check failed/],
    ['partial parallel patch', patched.replace('siblings.length > 2', 'siblings.length > 3'), /partial patch/],
    ['partial patch', patched.replace('policy?.routes.filter', 'policy.routes.filter'), /partial patch/],
  ]) {
    const brokenFile = path.join(fixtureRoot, `${name.replaceAll(' ', '-')}.mjs`)
    fs.writeFileSync(brokenFile, invalid)
    assert.throws(() => patchSubagentModelRouting(brokenFile), pattern)
    assert.equal(fs.readFileSync(brokenFile, 'utf8'), invalid, `${name} must fail before writing`)
  }
  console.log('PASS published-bundle anchors, idempotence, syntax validation, and fail-before-write behavior')
  const cases = await runBehaviorTests(patched)
  console.log(`Android subagent model routing: ${cases + 1} production-bundle checks PASS (${input})`)
} finally {
  fs.rmSync(fixtureRoot, { recursive: true, force: true })
}
