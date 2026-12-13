import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const patch = readFileSync(resolve(root, 'cordis.patch.yml'), 'utf8')
const readme = readFileSync(resolve(root, 'README.md'), 'utf8')

assert.equal(manifest.name, 'dsh-claude-webapi-bridge')
assert.equal(manifest.engines.dsh, '0.2.2-rc.5')
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
assert.equal(manifest.peerDependencies['@deepseek-ai/dsh-llm-pi-ai'], '0.2.2-rc.5')
assert.equal(manifest.dsh.client, undefined)

for (const field of [
  '- id: llm-pi-ai',
  'claude-webapi:',
  'apiKeyEnv: CLAUDE_WEBAPI_GATEWAY_KEY',
  'api: openai-completions',
  'baseURL: http://127.0.0.1:8081/v1',
  'maxRetries: 0',
  'claude-sonnet-4-6',
  'claude-opus-4-6',
  'claude-haiku-4-5',
]) assert.ok(patch.includes(field), 'missing provider configuration: ' + field)

assert.equal((patch.match(/- id: claude-/g) ?? []).length, 3)
assert.doesNotMatch(patch, /sessionKey|cf_clearance|__cf_bm|sk-ant-sid/i)
assert.match(readme, /Gateway 自己签发的 API Key/)
assert.match(readme, /不提供绕过登录、访问控制或账户配额/)

console.log('[dsh-claude-webapi-bridge] static package checks passed')
