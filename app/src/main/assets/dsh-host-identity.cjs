'use strict';

// Loaded before the runtime's other Node preloads or DSH plugins. The record
// binds Android's Process handle to this launch without hidden Process APIs.
const identityFile = process.env.DSH_ANDROID_HOST_IDENTITY_FILE;
const expectedParent = process.env.DSH_ANDROID_HOST_PARENT_PID;

// NODE_OPTIONS is inherited by Node children and workers; the one-shot record
// must never be overwritten by them.
delete process.env.DSH_ANDROID_HOST_IDENTITY_FILE;
delete process.env.DSH_ANDROID_HOST_PARENT_PID;

if (identityFile) {
  if (!/^\d+$/.test(expectedParent || '') || Number(expectedParent) !== process.ppid) {
    throw new Error('DSH Host identity: unexpected parent process');
  }
  const fs = require('node:fs');
  const stat = fs.readFileSync('/proc/self/stat', 'utf8');
  if (!stat.startsWith(`${process.pid} (`)) {
    throw new Error('DSH Host identity: invalid process stat');
  }
  // The parent allocated a unique path in its private files directory. Fail
  // closed on a stale record instead of silently binding it to another launch.
  fs.writeFileSync(identityFile, stat, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
}

// The identity marker is consumed above. Child processes inheriting NODE_OPTIONS
// and isolated safe-mode sessions keep Node's unmodified network implementation.
if (identityFile && process.env.DSH_ANDROID_SAFE_MODE !== '1' &&
    process.env.DSH_ANDROID_MODEL_GUARD !== '0' && typeof globalThis.fetch === 'function') {
  globalThis.fetch = modelFetch(globalThis.fetch)
}

function modelFetch(original, { headersMs = 90000, idleMs = 180000, listingIdleMs = 45000, retryMs = 350 } = {}) {
  const transient = new Set(['ECONNRESET','EAI_AGAIN','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET'])
  const timeout = stage => new DOMException('DSH model ' + stage + ' timeout', 'TimeoutError')
  return async function fetch(input, init) {
    let url
    try { url = new URL(input?.url ?? input) } catch { return original(input, init) }
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase()
    const listing = method === 'GET' && /\/models\/?$/.test(url.pathname)
    const generation = method === 'POST' && /\/(chat\/completions|messages|responses)\/?$/.test(url.pathname)
    if (url.protocol !== 'https:' || (!listing && !generation)) return original(input, init)
    // Leave non-streamed long-running inference on the SDK's own deadline.
    // Inspect only a bounded prefix/suffix without consuming Request bodies.
    if (generation) {
      const accept = new Headers(init?.headers ?? input?.headers).get('accept') || ''
      const body = typeof init?.body === 'string' ? init.body : ''
      const streams = /"stream"\s*:\s*true\s*[,}]/
      if (!/text\/event-stream/i.test(accept) && !streams.test(body.slice(0,2048)) &&
          !streams.test(body.slice(-2048))) return original(input,init)
    }
    const outer = init?.signal !== undefined ? init.signal : input?.signal
    const control = new AbortController()
    const signal = outer ? AbortSignal.any([outer,control.signal]) : control.signal
    const timer = setTimeout(() => control.abort(timeout('headers')),headersMs)
    timer.unref?.()
    let response
    try {
      signal.throwIfAborted()
      const options = { ...init, signal }
      try {
        response = await original(input, options)
      } catch (error) {
        // One bounded retry for a transport error *before* a model list
        // response. Never retry HTTP responses, TLS errors or inference POSTs.
        if (!listing || signal.aborted || !transient.has(error?.cause?.code ?? error?.code)) throw error
        await require('node:timers/promises').setTimeout(retryMs + Math.floor(Math.random()*retryMs), undefined, { signal })
        signal.throwIfAborted()
        response = await original(input, options)
      }
    } finally { clearTimeout(timer) }
    if (!response.ok || !response.body) return response
    const contentType = response.headers.get('content-type') || ''
    // Some gateways flush a 200 response then leave the model catalog
    // stalled. A body failure must never re-enter the dispatch retry loop.
    const catalog = listing && /^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(contentType)
    const events = generation && /^text\/event-stream(?:\s*;|$)/i.test(contentType)
    if (!catalog && !events) return response
    const readTimeout = catalog ? listingIdleMs : idleMs

    // Time only outstanding reads. Pausing the consumer (e.g. background
    // WebView or slower downstream processing) is not a network stall.
    const reader = response.body.getReader()
    let pending
    const body = new ReadableStream({
      async pull(out) {
        pending = setTimeout(() => control.abort(timeout(catalog ? 'catalog idle' : 'stream idle')),readTimeout)
        pending.unref?.()
        try {
          const chunk = await reader.read()
          signal.throwIfAborted()
          if (chunk.done) out.close()
          else out.enqueue(chunk.value)
        } catch (error) {
          out.error(signal.aborted ? signal.reason : error)
        } finally { clearTimeout(pending) }
      },
      cancel(reason) {
        clearTimeout(pending)
        return reader.cancel(reason)
      },
    }, { highWaterMark: 0 })
    const wrapped = new Response(body, response)
    for (const key of ['url','redirected','type']) {
      Object.defineProperty(wrapped, key, { value: response[key], enumerable: true })
    }
    return wrapped
  }
}
module.exports = { modelFetch }
