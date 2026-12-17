// Android retry smoothing for existing bounded requests only. Never changes
// eligibility, number of requests, identity, model, auth or provider hints.
const marker = 'DSH_ANDROID_TRANSIENT_BACKOFF_V1'

export function androidTransientDelay(delayMs, policy, failure, retry, standalone=process.env.DSH_ANDROID_STANDALONE==='1') {
  if (!standalone || policy?.mode !== 'normal' ||
    !['SERVER','TRANSPORT','TIMEOUT'].includes(failure?.code) ||
    (Number.isFinite(failure.providerRetryAfterMs) && failure.providerRetryAfterMs > 0) ||
    !Number.isFinite(delayMs) || !Number.isFinite(policy.maxDelayMs) ||
    !Number.isInteger(retry) || retry < 1) return delayMs
  // On flaky mobile connections and server overload, avoid bursts of
  // requests at sub-second spacing. Preserve the provider's configured cap.
  const floor = Math.min(10000, 1500 * 2 ** Math.min(retry - 1, 4))
  return Math.min(policy.maxDelayMs, Math.max(delayMs, floor))
}

export function patchAndroidLlmRetryBackoff(source) {
  if (source.includes(marker)) return source
  const anchor = /return\s+backoff\(\s*agent\s*,\s*turn\s*,\s*step\s*,\s*failure\s*,\s*provider\s*,\s*policy\s*,\s*policyKey\s*,\s*retry\s*,\s*retryId\s*,\s*delayMs\s*,\s*signal\s*\)\s*;?/g
  const found = [...source.matchAll(anchor)]
  if (found.length !== 1) throw Error('Android model retry anchor changed: '+found.length)
  return '// '+marker+'\n'+androidTransientDelay.toString()+'\n'+source.replace(anchor,
    match => 'delayMs = androidTransientDelay(delayMs, policy, failure, retry);\n    '+match)
}
