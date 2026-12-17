// Keep the upstream registry-selection, authentication, cancellation and
// transaction contracts; only adjust the Android read-only metadata budget.
const marker = 'DSH Android compat: bounded pnpm registry metadata queries'

export function androidRegistryViewPolicy(options, standalone = process.env.DSH_ANDROID_STANDALONE === '1') {
  const original = {flags: ['--config.fetch-retries=0'], env: options?.env}
  if (!standalone) return original
  const budget = Number(options?.timeoutMs)
  if (!Number.isFinite(budget) || budget < 1000) return original
  // Reserve time for startup, DNS and execa cleanup. At the 30s default
  // two 11s fetches + 1s backoff fit inside the hard execa deadline.
  const retries = budget >= 16000 ? 1 : 0
  const reserve = budget >= 6000 ? 6000 : 2000
  const fetchMs = Math.min(11000, Math.max(1000, Math.floor((budget - reserve - 1000 * retries) / (retries + 1))))
  // pnpm 11's --config.fetch-timeout option can pass a STRING straight
  // to AbortSignal.timeout(). Use typed pnpm_config_* env parsing instead.
  // This is local to each view subprocess, never a persistent npmrc edit.
  return {
    flags: [],
    env: {
      ...options.env,
      pnpm_config_fetch_retries: String(retries),
      pnpm_config_fetch_timeout: String(fetchMs),
      pnpm_config_fetch_retry_mintimeout: '1000',
      pnpm_config_fetch_retry_maxtimeout: '1000',
    }
  }
}

function replaceOnce(source, anchor, replacement, label) {
  const matches = [...source.matchAll(new RegExp(anchor.source, 'g'))]
  if (matches.length !== 1) throw new Error('Android registry ' + label + ' anchor changed (' + matches.length + ')')
  return source.replace(anchor, replacement)
}

export function patchPluginRegistryNetwork(source) {
  if (source.includes(marker)) return source
  let next = replaceOnce(source,
    /\binspectTimeoutMs:\s*[^\n]*?\.default\(\s*(?:20000|2e4)\s*\)/,
    match => match.replace(/\.default\([^)]*\)$/, '.default(process.env.DSH_ANDROID_STANDALONE === "1" ? 30000 : 20000)'),
    'inspection timeout')
  next = replaceOnce(next,
    /\bversionLookupConcurrency:\s*[^\n]*?\.default\(\s*4\s*\)/,
    match => match.replace(/\.default\([^)]*\)$/, '.default(process.env.DSH_ANDROID_STANDALONE === "1" ? 2 : 4)'),
    'version concurrency')
  // Target only the pnpm view operation. Do not change mutation commands,
  // git transport, trusted source selection, or install/rollback semantics.
  const header = /(?:export\s+)?async\s+function\s+viewProfilePackage\s*\(\s*dir\s*,\s*spec\s*,\s*options\s*\)\s*\{/
  const matches = [...next.matchAll(new RegExp(header.source, 'g'))]
  if (matches.length !== 1) throw new Error('Android registry view function anchor changed (' + matches.length + ')')
  const start = matches[0].index
  const end = next.indexOf('\n}', start)
  if (end < 0) throw new Error('Android registry view function end not found')
  const body = replaceOnce(next.slice(start, end), /["']--config\.fetch-retries=0["']/,
    '...androidRegistryPolicy.flags', 'view retry flags').replace(header, match =>
      match + '\n  const androidRegistryPolicy = androidRegistryViewPolicy(options);\n  options = { ...options, env: androidRegistryPolicy.env };')
  next = next.slice(0, start) + body + next.slice(end)
  return '// ' + marker + '\n' + androidRegistryViewPolicy.toString() + '\n' + next
}
