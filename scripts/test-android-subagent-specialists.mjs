#!/usr/bin/env node
// Run directly, or as part of the existing production-bundle CI test.
// Optional argument: extracted @deepseek-ai/dsh-tool-subagent@0.2.2-rc.5.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'

const plain = value => JSON.parse(JSON.stringify(value))
const task = (specialty, name = specialty) => ({
  specialty, name, description: 'Analyze ' + name, prompt: 'Work on the assigned sample.',
})

export async function testSpecialists(test, harness) {
  await test('parallel specialists start together through the published spawn and fork tools', async () => {
    for (const backend of ['spawn', 'fork']) {
      const gate = Promise.withResolvers()
      let inFlight = 0
      const h = await harness({
        backend, maxDepth: 2,
        async startActivation(spec) {
          if (++inFlight === 3) gate.resolve()
          await gate.promise
          return { name: spec.name }
        },
      })
      const params = h.delegation.parameters
      assert.equal(params.parallel.items.additionalProperties, false)
      assert.equal(params.parallel.items.properties.specialty.required, true)
      assert.equal(params.parallel.items.properties.parallel, undefined)
      assert.equal(params.parallel.items.properties.model.type, 'string')
      assert.equal(params.parallel.items.properties.prompt.required, true)
      const request = {
        ...task('apk'), provider: 'custom', model: 'custom-chat', cwd: 'a',
        parallel: [
          { ...task('performance'), provider: 'aggregate', model: 'deepseek-v4-pro', reasoning_effort: 'low', cwd: 'b' },
          task('review'),
        ],
      }
      const snapshot = structuredClone(request)
      const timeout = setTimeout(() => gate.reject(new Error('expected simultaneous launches')), 1000)
      let result
      try {
        result = await h.delegate(request)
      } finally {
        clearTimeout(timeout)
      }
      assert.deepEqual(request, snapshot)
      assert.equal(inFlight, 3)
      assert.equal(result.name, 'apk')
      assert.deepEqual(plain(result.batch), ['apk', 'performance', 'review'].map(specialty => ({ specialty, name: specialty, status: 'started' })))
      const output = h.delegation.output.render(request, result)[0].text
      assert.match(output, /started subagent apk.*started subagent performance.*started subagent review/s)
      assert.deepEqual(plain(h.delegation.output.presentationMeta(request, result)), { kind: 'activation', name: 'apk' })
      assert.deepEqual(h.starts.map(item => item.cwd), ['a', 'b', undefined])
      assert.equal(h.starts[0].agentOptions.model, 'custom-chat')
      assert.equal(h.starts[1].agentOptions.reasoningEffort, 'low')
      assert.equal(h.starts[2].agentOptions, undefined, 'parent route remains authoritative when a sibling omits its own route')
      for (const item of h.starts) {
        assert.equal(item.maxDepth, 2)
        assert.equal(item.signal, h.controller.signal)
        assert.equal(item.provider, backend)
        assert.equal(item.parent.session, h.session)
        assert.equal(item.delivery, 'parent')
        assert.equal(item.label, '[' + item.name + '] Analyze ' + item.name)
        assert.match(item.prompt[0].text, /Work read-only.*Work on the assigned sample\.$/s)
      }
    }
  })

  await test('all role profiles leave generic activation, replay and non-Android parameters intact', async () => {
    const h = await harness()
    const roles = plain(h.delegation.parameters.specialty.enum)
    assert.deepEqual(roles, ['apk', 'performance', 'android', 'mcp', 'code', 'test', 'review', 'data'])
    const initial = await h.delegate({})
    assert.deepEqual(plain(initial), { kind: 'activation', name: 'child-1' })
    assert.equal(h.starts[0].prompt[0].text, 'Reply with the result.')
    assert.equal(h.delegation.output.render({}, initial)[0].text, 'started subagent child-1')
    for (const role of roles) {
      const value = await h.delegate(task(role))
      assert.equal(value.batch, undefined)
      assert.match(h.starts.at(-1).prompt[0].text, role === 'code' ? /file scope/ : /Work read-only/)
    }
    const desktop = await harness({ androidFlag: '0' })
    assert.equal(desktop.delegation.parameters.specialty, undefined)
    assert.equal(desktop.delegation.parameters.parallel, undefined)
    assert.equal(desktop.delegation.output.schema.properties.batch, undefined)
    await desktop.delegate({})
    assert.equal(desktop.starts[0].prompt[0].text, 'Reply with the result.')
  })

  await test('invalid groups fail before any activation, including adapter rejection and cancellation', async () => {
    const h = await harness()
    for (const parallel of [
      null, [], [task('apk'), task('test'), task('data')], [{ ...task('apk'), parallel: [task('data')] }],
      [task('apk'), task('apk')], [task('apk', 'lead')], [task('__proto__', 'evil')],
      [{ description: 'missing role', prompt: 'read' }], [{ ...task('test'), prompt: ' ' }],
      [{ ...task('review'), model: 'missing-provider' }],
      [{ ...task('data'), provider: 'custom', model: 'missing' }],
      [{ ...task('data'), provider: 'custom', model: 'custom-chat', reasoning_effort: 'unsupported' }],
    ]) await assert.rejects(h.delegate({ parallel }))
    assert.equal(h.starts.length, 0)
    const disabled = await harness({ modelSelection: false })
    assert.equal(disabled.delegation.parameters.parallel.items.properties.model, undefined)
    const explicit = { ...task('test'), provider: 'custom', model: 'custom-chat' }
    await assert.rejects(disabled.delegate({ parallel: [explicit] }))
    assert.equal(disabled.starts.length, 0)
    const controller = new AbortController()
    const canceled = await harness({ controller, afterPreflight: () => controller.abort(new Error('test cancellation')) })
    await assert.rejects(canceled.delegate({ parallel: [explicit] }), /test cancellation/)
    assert.equal(canceled.starts.length, 0)
    const changed = await harness({ afterPreflight: runtime => runtime.replaceBackend() })
    await assert.rejects(changed.delegate({ parallel: [explicit] }), /changed while resolving/)
    assert.equal(changed.starts.length, 0)
  })

  await test('partial capacity failure reports the real started names, never retries or includes error bodies', async () => {
    const h = await harness({
      async startActivation(spec) {
        if (spec.name !== 'data') throw Object.assign(new Error('private details'), { code: 'ACTIVATION_LIMIT_REACHED' })
        return { name: spec.name }
      },
    })
    const result = await h.delegate({ ...task('test'), parallel: [task('data'), task('review')] })
    assert.equal(h.starts.length, 3)
    assert.equal(result.name, 'data')
    assert.equal(result.batch[0].error, 'ACTIVATION_LIMIT_REACHED')
    assert.equal(result.batch[2].status, 'failed')
    assert.doesNotMatch(JSON.stringify(result), /private details/)
    assert.match(h.delegation.output.render({}, result)[0].text, /Do not replay/)
    const over = await harness({ startActivation() { throw new Error('capacity exceeded') } })
    await assert.rejects(over.delegate({ parallel: [task('test')] }), /capacity exceeded/)
    assert.equal(over.starts.length, 2)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = fileURLToPath(new URL('./test-android-subagent-model-routing.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [file, ...process.argv.slice(2)], { stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}
