#!/usr/bin/env node
/**
 * Real published manager -> AgentModel/projection -> loop prepareCall coverage.
 * Usage: node scripts/test-android-subagent-fork-model.mjs [node_modules]
 *    or: node scripts/test-android-subagent-fork-model.mjs <subagent-dir> <agent-dir> <agent-loop-dir>
 * No arguments packs the three pinned npm packages into disposable fixtures.
 * Session storage, composition, and the LLM boundary are injected; model
 * precedence, option merging, materialization, preStep, and prepareRequest are
 * executed from the published production JS, never reimplemented in mocks.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import vm from 'node:vm'
import { patchSubagentForkModel, SUBAGENT_FORK_MODEL_MARKER } from './android-subagent-fork-model-patch.mjs'

const VERSION = '0.2.2-rc.5'
const PACKAGES = ['dsh-subagent', 'dsh-agent', 'dsh-agent-loop']
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-fork-model-'))
const plain = value => JSON.parse(JSON.stringify(value))

function command(name, args) {
  const result = spawnSync(name, args, {
    cwd: scratch,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, npm_config_fetch_retries: '0', npm_config_fetch_timeout: '30000' },
  })
  if (result.error || result.status !== 0) throw new Error(`${name} failed: ${result.error?.message || result.stderr || result.stdout}`)
  return result.stdout
}

function sources(args) {
  if (args.length === 0) {
    const packed = JSON.parse(command('npm', ['pack', ...PACKAGES.map(name => `@deepseek-ai/${name}@${VERSION}`), '--ignore-scripts', '--json', '--pack-destination', scratch]))
    return PACKAGES.map(name => {
      const entry = packed.find(item => item.name === `@deepseek-ai/${name}`)
      assert.ok(entry)
      assert.equal(path.basename(entry.filename), entry.filename)
      const directory = path.join(scratch, name)
      fs.mkdirSync(directory)
      command('tar', ['-xzf', path.join(scratch, entry.filename), '-C', directory])
      return path.join(directory, 'package', 'lib', 'index.js')
    })
  }
  if (args.length !== 1 && args.length !== 3) throw new Error('provide node_modules or the three package directories: subagent, agent, agent-loop')
  return PACKAGES.map((name, index) => {
    const base = path.resolve(args.length === 1 ? args[0] : args[index])
    const candidates = args.length === 3
      ? [base, path.join(base, 'lib', 'index.js')]
      : [
        path.join(base, '@deepseek-ai', name, 'lib', 'index.js'),
        path.join(base, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js'),
        path.join(base, 'lib', 'node_modules', '@deepseek-ai', name, 'lib', 'index.js'),
      ]
    const found = candidates.find(file => fs.existsSync(file) && fs.statSync(file).isFile())
    if (found === undefined) throw new Error(`cannot find published @deepseek-ai/${name} under ${base}`)
    return found
  })
}

function between(source, start, end) {
  assert.equal(source.split(start).length - 1, 1, `unique production start: ${start}`)
  const offset = source.indexOf(start)
  const limit = source.indexOf(end, offset + start.length)
  assert.ok(limit > offset, `production end: ${end}`)
  return source.slice(offset, limit)
}

function production(subagentSource, agentSource, loopSource, androidFlag) {
  const schema = new Proxy(() => schema, { get: () => schema, apply: () => schema })
  const context = vm.createContext({
    z: schema,
    ReasoningEffortId: value => value,
    process: { env: { DSH_ANDROID_STANDALONE: androidFlag } },
    Promise, AbortController, structuredClone,
    SubagentRunId: value => value,
    randomUUID: () => 'test-run-id',
    applyChildComposition: async () => {},
    observeLocalFailure() {},
    attachStructuredRuntime: () => { throw new Error('unexpected structured-output path') },
    assembleContextFor: () => ({}),
    renderContextSections: () => [],
    deepFreeze: value => Object.freeze(value),
    LlmError: class LlmError extends Error {},
  })
  const model = between(agentSource, 'function toSelection(', '\nfunction routeLabel(')
  const childOptions = between(subagentSource, 'function parentAgentOptionsForDelegation(', '\n/**\n* Build the child session')
  const delegatedPolicy = between(subagentSource, 'function appendDelegatedPolicyOverrides(', '\n//#endregion')
  const materialize = between(subagentSource, '\tasync materializeTracked(', '\n\t/** Identity shared by one residency')
  const preStep = between(loopSource, '\tasync preStep(', '\n\t/** Whether the assembled tool schemas')
  const prepareRequest = between(loopSource, '\tasync prepareRequest(', '\n\t/** Log the resolved envelope')
  const requestProposal = between(loopSource, 'function requestProposal(', '\n/**')
  vm.runInContext([
    model, childOptions, delegatedPolicy, requestProposal,
    `globalThis.production = { AgentModel, modelSelectionProjectionDefinition, resolveChildAgentOptions,`,
    `materializeTracked: ({${materialize}\n}).materializeTracked,`,
    `preStep: ({${preStep}\n}).preStep,`,
    `prepareRequest: ({${prepareRequest}\n}).prepareRequest };`,
  ].join('\n'), context, { filename: 'published-fork-model-chain.js', timeout: 5_000 })
  return context.production
}

const OLD_ROUTE = { provider: 'aggregate', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
const NEW_ROUTE = { provider: 'custom', model: 'tenant/research:model-v2' }
const headerEvent = (config, extra = {}) => ({ type: 'request/header', data: { header: { config, ...extra } } })
const seedHistory = () => [headerEvent({ ...OLD_ROUTE }), { type: 'turn/end', data: { turn: 1 } }]

function projectedAgent(api, events, options) {
  const history = plain(events)
  let state = api.modelSelectionProjectionDefinition.init()
  for (const event of history) state = api.modelSelectionProjectionDefinition.apply(state, event)
  const session = {
    get seq() { return history.length },
    append(type, data) {
      const event = { type, data: plain(data), seq: history.length }
      history.push(event)
      state = api.modelSelectionProjectionDefinition.apply(state, event)
      return event
    },
    requestHeader: () => history.findLast(event => event.type === 'request/header')?.data.header,
  }
  const agent = {
    id: 'fork-child', options, session,
    ctx: { on() {} },
    inbox: { nextStep: [], nextTurn: [] },
  }
  agent.model = new api.AgentModel(() => state, session, options)
  return { agent, history, state: () => state }
}

async function materialize(api, options = {}) {
  const seed = Object.hasOwn(options, 'seed') ? options.seed : seedHistory()
  const parent = {
    options: { ...OLD_ROUTE, maxTokens: 4096 },
    session: { requestHeader: () => ({ config: options.parentRoute ?? OLD_ROUTE }) },
  }
  const resolved = options.resolved ?? api.resolveChildAgentOptions(parent, options.requested, 1)
  let built
  let creationKind
  const childCtx = { get: name => name === 'workingDirectory' ? { async set() {} } : undefined }
  const agents = {
    async create(spec) {
      creationKind = 'create'
      built = projectedAgent(api, spec.seed ?? [], spec.agentOptions)
      if (spec.seed !== undefined) built.agent.session.append('session/end-seed', {})
      await spec.setup(childCtx, built.agent)
      return { agent: built.agent }
    },
    async resume(spec) {
      creationKind = 'resume'
      built = projectedAgent(api, options.savedEvents, spec.agentOptions)
      await spec.setup(childCtx, built.agent)
      return { agent: built.agent }
    },
  }
  const manager = {
    ownerCtx: { agents }, resident: new Map(),
    host: { emitLifecycle() {} },
    assertAdmitting() {}, wake() {}, runInfo: () => ({}),
    rollbackUnpublished: async () => {},
  }
  const create = options.resume ? undefined : {
    parent, seed, cwd: '/workspace', meta: {}, inheritedEventCount: seed?.length ?? 0,
    descriptor: { mode: 'continuable', provider: 'fork', agentProvider: resolved.provider, agentModel: resolved.model },
    delegatedPolicies: { sandboxMode: 'workspace-write', approvalPolicy: 'never', permissionPreset: 'auto' },
  }
  const activation = await api.materializeTracked.call(manager, {
    kind: 'local', provider: 'fork', root: parent, ancestors: ['parent'], childId: 'fork-child',
    agentOptions: resolved, composition: {}, create,
    signal: new AbortController().signal,
  }, () => {})
  assert.equal(activation.handle.agent, built.agent)
  return { ...built, resolved, creationKind }
}

async function firstRequest(api, built, options = {}) {
  const configs = []
  const abort = new AbortController()
  const runtime = {
    ...built.agent,
    phase: { kind: 'running', abort },
    requestHeaderLogged: false,
    inbox: { claim: () => [{ role: 'user', content: 'Run the delegated task.' }] },
    runtimeContext: { project: () => undefined },
    dispatch: {
      async waterfall(event, _args, next) {
        const value = await next()
        return event === 'agent/request' && options.changeRequest ? options.changeRequest(value) : value
      },
    },
    loopCtx: {
      tools: { resolve: async () => ({ dispose() {} }) },
      systemPrompt: { assemble: async () => ({}) },
      llm: {
        async prepareCall(config, signal) {
          signal.throwIfAborted()
          configs.push(plain(config))
          return { config }
        },
      },
    },
  }
  const decision = await api.preStep.call(runtime, 'next-turn', { turn: 1, step: 1 })
  await api.prepareRequest.call(runtime, 1, 1, decision.selection, abort.signal)
  assert.equal(configs.length, 1)
  return configs[0]
}

try {
  const [subagentFile, agentFile, loopFile] = sources(process.argv.slice(2))
  const original = fs.readFileSync(subagentFile, 'utf8')
  const agentSource = fs.readFileSync(agentFile, 'utf8')
  const loopSource = fs.readFileSync(loopFile, 'utf8')
  const patchedFile = path.join(scratch, 'patched-subagent.mjs')
  fs.writeFileSync(patchedFile, original)
  assert.equal(patchSubagentForkModel(patchedFile), original.includes(SUBAGENT_FORK_MODEL_MARKER) ? 'already' : 'patched')
  const patched = fs.readFileSync(patchedFile, 'utf8')
  assert.equal(patchSubagentForkModel(patchedFile), 'already')
  assert.equal(fs.readFileSync(patchedFile, 'utf8'), patched)
  for (const [name, content, expected] of [
    ['anchor drift', original.replace('child.session.append("subagent/descriptor", create.descriptor);', 'child.session.append("different-event", create.descriptor);'), /anchor missing|partial patch/],
    ['duplicate anchor', `${original}\n${original}`, /anchor ambiguous|partial patch/],
    ['invalid syntax', `${original}\nconst = ;`, /syntax check failed/],
    ['partial patch', patched.replace('create.seed.length > 0', 'create.seed.length >= 0'), /partial patch/],
  ]) {
    const brokenFile = path.join(scratch, `${name.replaceAll(' ', '-')}.mjs`)
    fs.writeFileSync(brokenFile, content)
    assert.throws(() => patchSubagentForkModel(brokenFile), expected)
    assert.equal(fs.readFileSync(brokenFile, 'utf8'), content)
  }

  let count = 1
  console.log('PASS published manager patch anchors, idempotence, syntax, and fail-before-write checks')
  const android = production(patched, agentSource, loopSource, '1')
  async function test(name, fn) {
    await fn()
    count++
    console.log(`PASS ${name}`)
  }

  await test('negative control reproduces seeded parent route overriding child options at prepareCall', async () => {
    // Pristine input runs the unpatched manager; an already-patched input uses
    // its unchanged desktop branch as the same negative control.
    const baseline = production(original, agentSource, loopSource, original.includes(SUBAGENT_FORK_MODEL_MARKER) ? undefined : '1')
    const child = await materialize(baseline, { requested: NEW_ROUTE })
    assert.equal(child.resolved.model, NEW_ROUTE.model)
    assert.deepEqual(await firstRequest(baseline, child), { maxTokens: 4096, ...OLD_ROUTE })
  })

  await test('fresh Android fork selected route reaches the first real prepareCall and preserves seed and delegated policies', async () => {
    const seed = seedHistory()
    const snapshot = plain(seed)
    const child = await materialize(android, { seed, requested: NEW_ROUTE })
    assert.deepEqual(await firstRequest(android, child), { maxTokens: 4096, ...NEW_ROUTE })
    assert.deepEqual(seed, snapshot)
    assert.deepEqual(child.history.slice(0, seed.length), snapshot)
    const selections = child.history.filter(event => event.type === 'model/selection')
    assert.equal(selections.length, 1)
    assert.deepEqual(selections[0].data, NEW_ROUTE)
    assert.ok(child.history.findIndex(event => event.type === 'model/selection') > child.history.findIndex(event => event.type === 'subagent/descriptor'))
    assert.deepEqual(child.history.find(event => event.type === 'approval/policy').data, { policy: 'never', source: 'delegation' })
    assert.deepEqual(child.history.find(event => event.type === 'sandbox/mode').data, { mode: 'workspace-write', source: 'delegation' })
  })

  await test('same-provider choices and explicit effort or default effort override inherited history', async () => {
    for (const requested of [
      { provider: OLD_ROUTE.provider, model: 'deepseek-v4-pro', reasoningEffort: undefined },
      { provider: OLD_ROUTE.provider, model: OLD_ROUTE.model, reasoningEffort: undefined },
      { provider: OLD_ROUTE.provider, model: OLD_ROUTE.model, reasoningEffort: 'low' },
      { ...NEW_ROUTE, reasoningEffort: 'low' },
    ]) {
      const child = await materialize(android, { requested })
      assert.deepEqual(await firstRequest(android, child), { maxTokens: 4096, ...plain(requested) })
      assert.deepEqual(plain(child.agent.model.current()), plain(requested))
    }
  })

  await test('inherited pending model selection cannot silently override the requested child route', async () => {
    const seed = [...seedHistory(), { type: 'model/selection', data: { provider: 'another', model: 'pending-parent-model' } }]
    const child = await materialize(android, { seed, requested: NEW_ROUTE })
    assert.deepEqual(await firstRequest(android, child), { maxTokens: 4096, ...NEW_ROUTE })
    assert.deepEqual(plain(child.state().pending), NEW_ROUTE)
    assert.deepEqual(child.history.slice(0, seed.length), seed)
  })

  await test('omitted selection inherits the live parent route even when completed-turn seed is older', async () => {
    const currentParent = { provider: 'parent-live', model: 'new-parent-model', reasoningEffort: 'medium' }
    const child = await materialize(android, { parentRoute: currentParent })
    assert.deepEqual(await firstRequest(android, child), { maxTokens: 4096, ...currentParent })
    const unchanged = await materialize(android)
    assert.deepEqual(await firstRequest(android, unchanged), { maxTokens: 4096, ...OLD_ROUTE })
    assert.equal(unchanged.history.filter(event => event.type === 'model/selection').length, 0, 'identical recorded choices should not append duplicate selections')
  })

  await test('empty seeds and unseeded spawn keep ordinary options fallback without selection events', async () => {
    for (const seed of [undefined, []]) {
      const child = await materialize(android, { seed, requested: NEW_ROUTE })
      assert.deepEqual(await firstRequest(android, child), { maxTokens: 4096, ...NEW_ROUTE })
      assert.equal(child.history.filter(event => event.type === 'model/selection').length, 0)
    }
  })

  await test('non-Android runtimes preserve upstream seeded behavior', async () => {
    for (const flag of [undefined, '0', 'true']) {
      const api = production(patched, agentSource, loopSource, flag)
      const child = await materialize(api, { requested: NEW_ROUTE })
      assert.deepEqual(await firstRequest(api, child), { maxTokens: 4096, ...OLD_ROUTE })
      assert.equal(child.history.filter(event => event.type === 'model/selection').length, 0)
    }
  })

  await test('real projection retires the pending selection and preserves the chosen route after replay', async () => {
    const child = await materialize(android, { requested: NEW_ROUTE })
    child.agent.session.append('request/header', {
      header: { config: { ...NEW_ROUTE, reasoningEffort: 'adapter-default' }, adapterDefaults: { reasoningEffort: true } },
    })
    assert.equal(child.state().pending, null)
    assert.deepEqual(plain(child.state().lastUsed), NEW_ROUTE)
    const restored = await materialize(android, { resume: true, savedEvents: child.history, resolved: child.resolved })
    assert.equal(restored.creationKind, 'resume')
    assert.deepEqual(restored.history, child.history)
    assert.deepEqual(await firstRequest(android, restored), { maxTokens: 4096, ...NEW_ROUTE })
  })

  await test('cold resume respects later child model changes instead of overwriting them from the descriptor', async () => {
    for (const used of [false, true]) {
      const child = await materialize(android, { requested: NEW_ROUTE })
      const later = { provider: 'child-user-provider', model: 'later-child-model', reasoningEffort: 'low' }
      child.agent.model.select(later)
      if (used) child.agent.session.append('request/header', { header: { config: later } })
      const restored = await materialize(android, { resume: true, savedEvents: child.history, resolved: child.resolved })
      assert.deepEqual(restored.history, child.history, 'resume setup must not append a new model choice')
      assert.deepEqual(await firstRequest(android, restored), { maxTokens: 4096, ...later })
    }
  })

  await test('prepared-step route remains fixed through the real request middleware boundary', async () => {
    const child = await materialize(android, { requested: NEW_ROUTE })
    await assert.rejects(firstRequest(android, child, { changeRequest: config => ({ ...config, ...OLD_ROUTE }) }), /after step preparation fixed/)
  })
  console.log(`Android fork model selection: ${count} production-chain checks PASS`)
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
