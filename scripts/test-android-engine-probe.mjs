import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync('app/src/main/java/com/dshmobile/shell/EngineProbe.kt', 'utf8')

// Boot polling and the watchdog must never accept a cached or redirected response.
assert.match(source, /conn\.instanceFollowRedirects = false/)
assert.match(source, /conn\.useCaches = false/)
assert.match(source, /finally\s*\{\s*conn\.disconnect\(\)/, 'disconnect even on a responseCode failure')
assert.match(source, /stream\.use\s*\{/, 'close partial responses on timeout')

// A peer trickling one byte at a time can defeat an idle socket timeout.
assert.match(source, /timeoutMs\.coerceAtLeast\(1\)/)
assert.match(source, /conn\.connectTimeout = timeout/)
assert.match(source, /conn\.readTimeout = timeout/)
assert.doesNotMatch(source, /currentTimeMillis/)
assert.match(source, /System\.nanoTime\(\) - start >= timeout \* 1_000_000L/)
assert.match(source, /input\.read\([^\n]+\)\s*checkDeadline\(\)/)
assert.match(source, /put\("latencyMs", \(System\.nanoTime\(\) - start\)/)

// A bare 401 or a generic HTML page on port 3080 cannot prove DSH identity.
assert.match(source, /AUTH_CHALLENGE = "dsh web authentication required;"/)
assert.match(source, /code == 401 -> conn\.errorStream/)
assert.match(source, /code == 200 && [^\n]+"text\/html"[^\n]+-> conn\.inputStream\s*else -> return false/)
assert.match(source, /MAX_PROBE_BODY = 16 \* 1024/)
assert.match(source, /ByteArray\(if \(code == 401\) AUTH_CHALLENGE\.length else MAX_PROBE_BODY\)/)
assert.match(source, /if \(code == 401\) return body == AUTH_CHALLENGE/)
for (const marker of ['DeepSeek Harness', 'dsh-client', '@deepseek-ai']) {
  assert.ok(source.includes('body.contains("' + marker + '", ignoreCase = true)'))
}
assert.match(source, /put\("running", running\)\.put\("verifiedDsh", running\)/)
console.log('[DSH] Engine probe contract: bounded reads, cleanup and uncached DSH identity OK')
