import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

// Usage: node scripts/test-bili-native-roundtrip.mjs /path/to/billion-context/package /path/to/dsh-providers-hub
// Uses the real published native.apply and proxy, with a simulated DSH context.
// It never contacts a model provider and never POSTs synthetic runtime-info.
const packagePath = process.argv[2] ?? process.env.BILI_TEST_PACKAGE_ROOT;
if (!packagePath) throw new Error('Pass the extracted billion-context@0.1.219 package directory as the first argument or BILI_TEST_PACKAGE_ROOT.');
const packageRoot = resolve(packagePath);
const hubPath = process.argv[3] ?? process.env.BILI_TEST_HUB_ROOT;
if (!hubPath) throw new Error('Pass an installed dsh-providers-hub package directory as the second argument or BILI_TEST_HUB_ROOT.');
const hubRoot = resolve(hubPath);
const bridgeUrl = new URL('../app/src/main/assets/bili-today-bridge.mjs', import.meta.url).href;
const moduleHooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === bridgeUrl && specifier.startsWith('./')) {
      return nextResolve(pathToFileURL(join(hubRoot, 'lib', specifier.slice(2))).href, context);
    }
    return nextResolve(specifier, context);
  },
});
const bridge = await import(bridgeUrl);
const artifactRoot = process.env.BILI_TEST_ARTIFACT_ROOT ? resolve(process.env.BILI_TEST_ARTIFACT_ROOT) : tmpdir();
await mkdir(artifactRoot, { recursive: true });
const testRoot = await mkdtemp(join(artifactRoot, 'bili-native-roundtrip-'));
const rawFetch = globalThis.fetch;
const sid = 'offline-real-native-bridge-session';
const model = 'offline-today-model';
const summary = 'OFFLINE_VERIFIED_FOLD: User supplied a long test record; assistant acknowledged it. The exact originals remain available through decompression.';
const compressArgs = { content: `m00001–m00002\n${summary}` };
const upstreamRequests = [];
let proxy;
let proxyOutput = '';
const disposers = [];
const events = new Map();
const nativeTools = [];
let abortUpstreamReady;
let abortUpstreamClosed;
const abortReady = new Promise((resolve) => { abortUpstreamReady = resolve; });
const abortClosed = new Promise((resolve) => { abortUpstreamClosed = resolve; });
const headers = { 'content-type': 'application/json', accept: 'text/event-stream', authorization: 'Bearer offline-gateway-test-key' };
const hostMessages = [
  { id: 'offline-user-1', role: 'user', content: [{ type: 'text', text: 'OFFLINE_ORIGINAL_FIRST ' + 'First historical test record. '.repeat(180) }] },
  { id: 'offline-assistant-1', role: 'assistant', content: [{ type: 'text', text: 'OFFLINE_ORIGINAL_SECOND ' + 'Second historical test record. '.repeat(180) }] },
  { id: 'offline-user-2', role: 'user', content: [{ type: 'text', text: 'Keep the following recent question in full.' }] },
  { id: 'offline-assistant-2', role: 'assistant', content: [{ type: 'text', text: 'I will keep this recent response in full.' }] },
  { id: 'offline-user-3', role: 'user', content: [{ type: 'text', text: 'Continue the offline integration check.' }] },
];
const upstream = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, headers.authorization);
    assert.ok(Array.isArray(body.messages));
    assert.ok(!('x_bili_env' in body));
    upstreamRequests.push({ body, headers: req.headers });
    if (JSON.stringify(body.messages).includes('OFFLINE_ABORT_REQUEST')) {
      res.once('close', abortUpstreamClosed);
      abortUpstreamReady();
      return;
    }
    if (JSON.stringify(body.messages).includes('OFFLINE_CONCURRENT_A')) await new Promise((resolve) => setTimeout(resolve, 80));
    const first = upstreamRequests.length === 1;
    const call = { index: 0, id: 'offline-compress-call', type: 'function', function: { name: 'compress', arguments: JSON.stringify(compressArgs) } };
    const delta = first ? { role: 'assistant', tool_calls: [call] } : { role: 'assistant', content: 'Offline bridge response.' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: `offline-${upstreamRequests.length}`, object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: `offline-${upstreamRequests.length}`, object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: String(error) } }));
  }
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
const reserve = http.createServer();
await new Promise((resolve) => reserve.listen(0, '127.0.0.1', resolve));
const port = reserve.address().port;
await new Promise((resolve) => reserve.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const configPath = join(testRoot, 'billion-context.json');
const config = {
  host: '127.0.0.1', port, upstream: upstreamOrigin, autoUpdate: false,
  passthrough: false, modelContextLimit: 131072,
  compress: { injectTool: true, injectNudge: true, preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100 },
  persist: { enabled: true, zstd: false, debounceMs: 20, maxDelayMs: 50 },
  providers: { [upstreamOrigin]: { models: { [`today/${model}`]: { context: 131072, output: 8192 } } } },
  diagnostics: { dumpReq: false, dumpBody: false },
};
await writeFile(configPath, JSON.stringify(config));
const isolated = {
  XDG_CONFIG_HOME: join(testRoot, 'config'), XDG_STATE_HOME: join(testRoot, 'state'),
  XDG_DATA_HOME: join(testRoot, 'data'), XDG_CACHE_HOME: join(testRoot, 'cache'),
  DSH_HOME: join(testRoot, 'dsh'), BILI_CONFIG_FILE: configPath,
  ACP_AUTO_UPDATE: '0', BILLION_CONTEXT_PROXY: origin,
};
for (const value of Object.values(isolated).filter((v) => v.startsWith(testRoot) && !v.endsWith('.json'))) await mkdir(value, { recursive: true });
for (const [key, value] of Object.entries(isolated)) process.env[key] = value;
for (const key of ['NODE_TEST_CONTEXT', 'BILI_PROVIDER_REWRITES', 'BILI_NATIVE_DSH', 'BILLION_CONTEXT_PLUGIN', 'BILI_NO_INJECT_TOOL']) delete process.env[key];
const preload = join(testRoot, 'local-only.mjs');
await writeFile(preload, `const original = globalThis.fetch;\nglobalThis.fetch = async (input, init) => { const url = new URL(typeof input === 'string' ? input : input.url ?? input.href); if (!['127.0.0.1','localhost','[::1]'].includes(url.hostname)) throw new Error('offline test blocks external fetch'); return original(input, init); };\n`);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function startProxy() {
  proxy = spawn(process.execPath, ['--import', preload, join(packageRoot, 'dist/index.js'), '--config', configPath, '--no-auto-update'], { cwd: testRoot, env: { ...process.env, BILLION_CONTEXT_PROXY: undefined }, stdio: ['ignore', 'pipe', 'pipe'] });
  proxy.stdout.on('data', (chunk) => { proxyOutput += chunk; });
  proxy.stderr.on('data', (chunk) => { proxyOutput += chunk; });
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    if (proxy.exitCode !== null) throw new Error(`proxy exited ${proxy.exitCode}: ${proxyOutput.slice(-10000)}`);
    try {
      const health = await rawFetch(`${origin}/__bili/health`, { signal: AbortSignal.timeout(1000) });
      if (health.ok) return await health.json();
    } catch {}
    await wait(100);
  }
  throw new Error(`proxy readiness timeout: ${proxyOutput.slice(-10000)}`);
}
async function stopProxy() {
  if (!proxy || proxy.exitCode !== null) return;
  const finished = once(proxy, 'exit');
  proxy.kill('SIGTERM');
  await Promise.race([finished, wait(5000)]);
  if (proxy.exitCode === null) { proxy.kill('SIGKILL'); await finished; }
}
async function status(conversationId = sid) {
  const response = await rawFetch(`${origin}/__bili/plugin/status?conversationId=${encodeURIComponent(conversationId)}`);
  return { status: response.status, body: await response.json() };
}
async function send(messages, conversationId = sid, signal = AbortSignal.timeout(15000)) {
  const options = { provider: 'today', model, sessionId: conversationId, messages, maxTokens: 8192, signal,
    tools: [...nativeTools, { name: 'read_file', description: 'Read a local test file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
  };
  assert.equal(bridge.shouldBridgeToday(options), true);
  const base = async function* () {
    const response = await globalThis.fetch(`${upstreamOrigin}/v1/chat/completions`, {
      method: 'POST', headers,
      body: JSON.stringify(bridge.todayBridgeBody(options, 'today')),
      signal,
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-bili-session'), conversationId);
    yield* bridge.consumeTodayBridgeResponse(response, options, 15000);
  };
  const chain = (events.get('llm/stream') ?? []).reduceRight((next, listener) => () => listener(options, next), () => base());
  const result = [];
  for await (const part of chain()) result.push(part);
  return JSON.stringify(result);
}
try {
  const health = await startProxy();
  assert.equal(health.version, '0.1.219');
  assert.equal((await status()).status, 404);
  const native = await import(pathToFileURL(join(packageRoot, 'dist/agent/dsh-native.js')).href);
  const ctx = {
    inject: (deps, cb) => { if (deps.includes('llm')) cb({}); },
    on: (name, listener) => { const list = events.get(name) ?? []; list.push(listener); events.set(name, list); },
    effect: (thunk) => { const off = thunk(); if (typeof off === 'function') disposers.push(off); },
    emit: () => undefined,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    tools: { register: (tool) => { nativeTools.push(tool); return () => {}; }, get: (name) => nativeTools.find((tool) => tool.name === name) },
    commands: { register: () => () => {} },
    agents: { currentInitiator: () => ({ session: { id: sid, requestHeader: () => ({ config: { provider: 'today', model } }) } }) },
  };
  await native.apply(ctx);
  assert.equal(globalThis[Symbol.for('billion-context.native-fetch-intercept')], true);
  assert.ok(globalThis[Symbol.for('billion-context.native-intercept-state')]);
  assert.ok(nativeTools.some((tool) => tool.name === 'compress'));
  const firstResponse = await send(hostMessages);
  assert.ok(firstResponse.includes('offline-compress-call'));
  const firstStatus = await status();
  assert.equal(firstStatus.status, 200);
  assert.equal(firstStatus.body.sessionId, sid);
  const tool = nativeTools.find((entry) => entry.name === 'compress');
  const fold = await tool.execute(compressArgs, { agent: { session: { id: sid } }, callId: 'offline-compress-call' });
  const foldText = JSON.stringify(fold);
  assert.ok(foldText.includes('Compressed') || foldText.includes('compressed'), foldText);
  assert.ok(!foldText.includes('FAILED'), foldText);
  const foldedStatus = await status();
  const continued = [...hostMessages,
    { id: 'offline-assistant-fold', role: 'assistant', content: [{ type: 'tool-call', id: 'offline-compress-call', name: 'compress', arguments: JSON.stringify(compressArgs) }] },
    { id: 'offline-fold-result', role: 'tool', toolCallId: 'offline-compress-call', content: [{ type: 'text', text: foldText }] },
  ];
  await send(continued);
  assert.equal(upstreamRequests.length, 2);
  const forwarded = JSON.stringify(upstreamRequests[1].body.messages);
  assert.ok(forwarded.includes('OFFLINE_VERIFIED_FOLD'), forwarded.slice(0, 1500));
  assert.ok(!forwarded.includes('OFFLINE_ORIGINAL_SECOND'));
  assert.ok(forwarded.includes('OFFLINE_ORIGINAL_FIRST'), 'Bili preserves the initial user instruction by design');
  const secondStatus = await status();
  await stopProxy();
  const restartedHealth = await startProxy();
  assert.notEqual(restartedHealth.instanceId, health.instanceId);
  const persistedStatus = await status();
  assert.equal(persistedStatus.status, 200);
  assert.equal(persistedStatus.body.sessionId, sid);
  await send(continued);
  assert.equal(upstreamRequests.length, 3);
  const restored = JSON.stringify(upstreamRequests[2].body.messages);
  assert.ok(restored.includes('OFFLINE_VERIFIED_FOLD'));
  assert.ok(!restored.includes('OFFLINE_ORIGINAL_SECOND'));
  assert.ok(restored.includes('OFFLINE_ORIGINAL_FIRST'));
  const concurrentA = 'offline-bridge-concurrent-a';
  const concurrentB = 'offline-bridge-concurrent-b';
  const messagesFor = (conversationId, marker) => hostMessages.map((message) => ({ ...message, id: `${message.id}-${conversationId}`, content: message.content.map((block) => ({ ...block, text: `${block.text} ${marker}` })) }));
  await Promise.all([
    send(messagesFor(concurrentA, 'OFFLINE_CONCURRENT_A'), concurrentA),
    send(messagesFor(concurrentB, 'OFFLINE_CONCURRENT_B'), concurrentB),
  ]);
  for (const conversationId of [concurrentA, concurrentB]) {
    const result = await status(conversationId);
    assert.equal(result.status, 200);
    assert.equal(result.body.sessionId, conversationId);
    assert.equal(result.body.requests, 1);
    assert.equal(result.body.blocks.length, 0);
  }
  assert.equal((await status()).body.requests, 3, 'concurrent calls must not enter the first session');
  const controller = new AbortController();
  const pendingAbort = send(messagesFor('offline-bridge-abort', 'OFFLINE_ABORT_REQUEST'), 'offline-bridge-abort', controller.signal);
  const expectedAbort = assert.rejects(pendingAbort);
  await Promise.race([abortReady, wait(4000).then(() => { throw new Error('cancel check did not reach the upstream'); })]);
  controller.abort(new Error('offline test cancellation'));
  await expectedAbort;
  await Promise.race([abortClosed, wait(4000).then(() => { throw new Error('cancel did not close the proxy upstream connection'); })]);
  const report = {
    ok: true, version: health.version, testRoot,
    checks: { unknownBeforeRequest: true, nativeHookInstalledByActualApply: true, simulatedDshContext: true, actualBridgeSerializerAndSseParser: true, nativeToolRegistration: nativeTools.map((tool) => tool.name), realRequestCreatedSession: true, realNativeCompressToolApplied: true, foldedBodyReachedUpstream: true, initialUserInstructionPreserved: true, reloadPreservedIdentity: true, reloadPreservedFold: true, concurrentSessionIsolation: true, cancellationClosedUpstream: true, providerAuthorizationPreserved: true, noRuntimeInfoOrFakeSessionPost: true },
    upstreamRequests: upstreamRequests.length,
    before: firstStatus.body, folded: foldedStatus.body, second: secondStatus.body, persisted: persistedStatus.body,
    fold,
  };
  await writeFile(join(testRoot, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: report.ok, version: report.version, testRoot, checks: report.checks, upstreamRequests: report.upstreamRequests, fold }, null, 2));
} catch (error) {
  await writeFile(join(testRoot, 'failure.log'), String(error.stack ?? error) + '\n' + proxyOutput);
  console.error(JSON.stringify({ ok: false, testRoot, error: String(error.stack ?? error), proxyOutput: proxyOutput.slice(-10000) }));
  process.exitCode = 1;
} finally {
  for (const dispose of disposers.reverse()) { try { dispose(); } catch {} }
  await stopProxy();
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  await writeFile(join(testRoot, 'proxy-output.log'), proxyOutput);
  await writeFile(join(testRoot, 'upstream-requests.json'), JSON.stringify(upstreamRequests, null, 2));
  moduleHooks.deregister();
}
