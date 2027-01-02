#!/usr/bin/env node
// Verify the *published* 0.3 Host settings, without calls to LLMs or spawning
// children. The 0.2.2 session-policy patch must not replace this live service.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

assert.ok(process.argv[2], 'usage: test-android-subagent-030-policy.mjs <node_modules>')
const root = resolve(process.argv[2], '@deepseek-ai/dsh-tool-subagent')
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
assert.equal(manifest.version, '0.3.0-rc.4')
const entry = manifest.exports['./model-selection-settings'].default
assert.equal(entry, './lib/model-selection-settings.js')
const { default: Settings } = await import(pathToFileURL(resolve(root, entry)).href)
let enabled = false
let allowed = null
let fallback
let reads = 0
const service = {
  config: {
    enabled: { get: () => enabled },
    allowedModels: { get: () => { reads++; return allowed } },
    defaultModel: { get: () => fallback },
  },
}
const allowedRoutes = () => Settings.prototype.allowedRoutes.call(service)
const defaultRoute = () => Settings.prototype.defaultRoute.call(service)
const routeA = { provider: 'fixture', model: 'a' }
const routeB = { provider: 'fixture', model: 'b' }
assert.equal(allowedRoutes(), undefined)
assert.equal(reads, 0, 'disabled settings do not read invalid route lists')
assert.equal(defaultRoute(), undefined)
enabled = true
assert.throws(allowedRoutes, /array of routes/)
allowed = []
assert.throws(allowedRoutes, /at least one allowed model/)
allowed = [routeA, routeA]
assert.throws(allowedRoutes, /repeats route/)
allowed = [{ provider: '', model: 'a' }]
assert.throws(allowedRoutes, /non-empty provider and model ids/)
allowed = [routeA]
const actual = allowedRoutes()
assert.deepEqual(actual, [routeA])
actual[0].model = 'mutated-copy'
assert.deepEqual(allowedRoutes(), [routeA], 'snapshot cannot modify host setting')
allowed = [routeB]
assert.deepEqual(allowedRoutes(), [routeB], 'next read observes preference edit')
fallback = routeA
assert.deepEqual(defaultRoute(), routeA)
enabled = false
assert.equal(allowedRoutes(), undefined)
assert.deepEqual(defaultRoute(), routeA, 'default route is independent of opt-in')

const tool = readFileSync(resolve(root, manifest.main), 'utf8')
assert.match(tool, /subagentModelSelection/)
assert.match(tool, /allowedRoutes\s*\(/)
assert.match(tool, /MODEL_ROUTE_NOT_ALLOWED/)
assert.doesNotMatch(tool, /DSH_ANDROID_SUBAGENT_MODEL_ROUTING/)
console.log('[DSH] Published 0.3 Host model selection: live settings and authorization preserved')
