import { androidManual, androidGithub } from './plugin-discovery.mjs'
export { androidGithub }

export function androidVersionReader(fetchImpl = globalThis.fetch, now = Date.now) {
  const recent = new Map()
  const pending = new Map()
  const configs = new WeakMap()
  function config(host) {
    if (!configs.has(host)) {
      configs.set(host, Promise.resolve().then(() => host.registries()).finally(() => configs.delete(host)))
    }
    return configs.get(host)
  }
  async function get(url, signal, limit, accept = 'application/json') {
    const response = await fetchImpl(url, { signal, headers: { Accept: accept }, redirect: 'error', credentials: 'omit' })
    if (!response.ok || Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel()
      throw new Error(response.ok ? 'Metadata too large' : 'HTTP ' + response.status)
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let size = 0, text = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return text + decoder.decode()
        size += value.byteLength
        if (size > limit) throw new Error('Metadata too large')
        text += decoder.decode(value, {stream: true})
      }
    } finally { await reader.cancel().catch(() => {}) }
  }
  function metadata(registry, manifests, tags = {}, time = {}) {
    const versions = Object.keys(manifests)
    const listing = { registry, attempts: [], answer: { versions, 'dist-tags': tags, time } }
    return { listing, detail: version => ({ answer: manifests[version], attempts: [], registry }) }
  }
  async function github(origin, name, signal, valid) {
    const api = 'https://api.github.com/repos/' + origin.repo
    // A read-only comparison need not resolve a rollback commit. HEAD also
    // works when anonymous requests to the API are rate limited.
    if (!origin.sha && !origin.floating) {
      let raw
      try {
        raw = await get('https://raw.githubusercontent.com/' + origin.repo + '/HEAD/' + origin.file,
          AbortSignal.any([signal, AbortSignal.timeout(5000)]), 256 * 1024)
        JSON.parse(raw)
      } catch {
        signal.throwIfAborted()
        raw = await get(api + '/contents/' + origin.file, signal, 256 * 1024, 'application/vnd.github.raw+json')
      }
      return githubPackage(raw, name, valid, 'https://github.com/' + origin.repo + '/blob/HEAD/' + origin.file)
    }
    let sha
    try {
      const head = (await get(api + '/commits/HEAD', AbortSignal.any([signal, AbortSignal.timeout(4000)]),
        128 * 1024, 'application/vnd.github.sha')).trim()
      sha = head.startsWith('{') ? JSON.parse(head).sha : head
    } catch (error) {
      if (!origin.floating || signal.aborted) throw error
      // Public Git smart HTTP advertises HEAD independently of the REST quota.
      // Never install mutable HEAD if neither endpoint returns a full commit.
      const refs = await get('https://github.com/' + origin.repo + '.git/info/refs?service=git-upload-pack',
        AbortSignal.any([signal, AbortSignal.timeout(3500)]), 512 * 1024, 'application/x-git-upload-pack-advertisement')
      sha = /^001e# service=git-upload-pack\n0000[0-9a-f]{4}([a-f0-9]{40}) HEAD\x00/i.exec(refs)?.[1]
    }
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) throw new Error('Invalid GitHub commit')
    const registry = 'https://github.com/' + origin.repo + '/commit/' + sha
    if (origin.sha?.toLowerCase() === sha.toLowerCase()) return metadata(registry, {})
    let raw
    try {
      raw = await get('https://raw.githubusercontent.com/' + origin.repo + '/' + sha + '/' + origin.file,
        AbortSignal.any([signal, AbortSignal.timeout(4500)]), 256 * 1024)
    } catch {
      signal.throwIfAborted()
      raw = await get(api + '/contents/' + origin.file + '?ref=' + sha, signal, 256 * 1024, 'application/vnd.github.raw+json')
    }
    return githubPackage(raw, name, valid, registry)
  }
  function githubPackage(raw, name, valid, registry) {
    const pkg = JSON.parse(raw)
    if (pkg.name !== name || typeof pkg.version !== 'string' || !valid(pkg.version))
      throw new Error('GitHub package name or version mismatch')
    return metadata(registry, { [pkg.version]: pkg }, { GitHub: pkg.version })
  }
  async function npm(base, registry, name, signal) {
    const pack = JSON.parse(await get(base + name.replace('/', '%2f'), signal, 2 * 1024 * 1024))
    if (pack.name !== name || !pack.versions || Array.isArray(pack.versions)) throw new Error('Invalid package')
    const versions = Object.entries(pack.versions)
    if (!versions.length || versions.length > 1000) throw new Error('Unexpected version count')
    const manifests = Object.create(null)
    for (const [version, entry] of versions) {
      if (entry.name !== name || entry.version !== version) throw new Error('Invalid manifest')
      // DSH distinguishes absent fields from present non-object fields.
      const manifest = { name, version }
      for (const field of ['engines', 'peerDependencies', 'deprecated', 'dsh']) {
        if (Object.hasOwn(entry, field)) manifest[field] = entry[field]
      }
      manifests[version] = manifest
    }
    return metadata(registry, manifests, pack['dist-tags'], pack.time)
  }
  // Share the read, not the caller's cancellation, profile exemptions or update decision.
  async function read(name, target, registry, resolved, signal, valid) {
    const git = target.kind === 'git'
    const origin = git && (target.manual ? target.origin : androidGithub(target.source))
    if (git && !origin) return { status: 'refused', problem: 'not-updatable', reason: 'Unsupported Git origin', attempts: [] }
    const base = target.manual && !git ? 'https://registry.npmjs.org/' : registry ?? resolved
    if (!git && (!['https://registry.npmjs.org/', 'https://registry.npmmirror.com/'].includes(base)
      || (!target.manual && !/^[a-z0-9][a-z0-9._-]*$/.test(name)))) return
    const key = JSON.stringify([name, target.manual, target.installed, target.source, registry, base])
    signal?.throwIfAborted()
    const cached = recent.get(key)
    if (cached && now() < cached.until) return cached.value
    recent.delete(key)
    if (!pending.has(key)) {
      const deadline = AbortSignal.timeout(git ? 11000 : 4500)
      const work = git ? github(origin, name, deadline, valid) : npm(base, target.manual ? base : registry, name, deadline)
      pending.set(key, work.then(value => {
        // Never retain full registry documents or an unbounded number of manifests.
        const answer = value.listing.answer
        if (answer.versions.length <= 100 && JSON.stringify([answer, answer.versions.map(value.detail)]).length < 65536) {
          if (recent.size >= 32) recent.delete(recent.keys().next().value)
          recent.set(key, { value, until: now() + 20000 })
        }
        return value
      }, error => {
        if (git || target.manual) return { status: 'refused', problem: 'network', reason: (git ? 'GitHub: ' : 'npm: ') + error.message, attempts: [] }
        // Public metadata unavailable: defer to the unchanged pnpm registry plan.
      }).finally(() => pending.delete(key)))
    }
    const work = pending.get(key)
    if (!signal) return work
    let abort
    try {
      return await Promise.race([work, new Promise((_, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      })])
    } finally { signal.removeEventListener('abort', abort) }
  }
  return { read, config }
}

export function androidCanList(pkg) {
  return androidManual(pkg) || pkg?.update === 'registry' || (pkg?.update === 'git' && !!androidGithub(pkg.source))
}
export function androidUpdateSource(pkg, list) {
  if (!androidCanList(pkg) || androidManual(pkg) || pkg.version !== list.installed) return
  if (pkg.update === 'registry') {
    if (list.registry?.startsWith('https://github.com/') && /\/commit\/[a-f0-9]{40}$/i.test(list.registry)) return
    return { kind: 'registry', registry: list.registry }
  }
  const origin = androidGithub(pkg.source)
  const prefix = 'https://github.com/' + origin.repo + '/commit/'
  if (!list.registry?.startsWith(prefix)) return
  const sha = list.registry.slice(prefix.length)
  if (!/^[a-f0-9]{40}$/i.test(sha)) return
  if (origin.floating) return {kind:'git', spec:'github:' + origin.repo + '#' + sha}
  return { kind: 'git', spec: pkg.source.replace(/([#&])[a-f0-9]{40}(?=&|$)/i, '$1' + sha) }
}
export function androidChannel(installed, item) {
  if (!item.prerelease) return true
  const channel = v => /^\d+\.\d+\.\d+-([a-z0-9-]+)/i.exec(v)?.[1]
  return !!channel(installed) && channel(installed) === channel(item.version)
}
export function androidExpired(check) {
  return !check || (check.phase === 'done' && Date.now() - check.checkedAt >= (check.list.status === 'listed' ? 120000 : 5000))
}
export async function androidCheckAll(host, report) {
  const packages = host.getSnapshot().packages.filter(androidCanList)
  let next = 0
  async function worker() {
    while (!host.disposed && next < packages.length) {
      const pkg = packages[next++]
      report(next, packages.length)
      await host.checkVersions(pkg.name)
    }
  }
  await Promise.all([worker(), worker()])
}
