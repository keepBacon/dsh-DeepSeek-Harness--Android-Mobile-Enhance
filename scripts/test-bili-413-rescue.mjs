import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

// Usage: node scripts/test-bili-413-rescue.mjs /path/to/billion-context/package /path/to/dsh-providers-hub [--deep-overflow]
// Uses real billion-context@0.1.219 native.apply and proxy with a simulated DSH context.
// The upstream is a local deterministic OpenAI fixture, not a real model or Today.
// 170 KB and 100 KB are MOCK byte walls, not measured Today limits. The optional
// deep-overflow case confirms the existing one-shot fold limit, not recovery.
// No synthetic runtime-info is posted. Original history remains in the real store.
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
const testRoot = await mkdtemp(join(artifactRoot, 'bili-413-rescue-'));
const rawFetch = globalThis.fetch;
const sid = 'offline-real-native-413-session';
const model = 'offline-today-model';
const upstreamRequests = [];
let proxy;
let proxyOutput = '';
const disposers = [];
const events = new Map();
const nativeTools = [];
const headers = { 'x-dsh-bili-bridge': '1', 'content-type': 'application/json', accept: 'text/event-stream', authorization: 'Bearer offline-gateway-test-key' };
const deepOverflow = process.argv.slice(4).includes('--deep-overflow');
const BYTE_WALL = deepOverflow ? 100000 : 170000;
const rescueSummary = 'OFFLINE_OVERFLOW_REAL_SUMMARY: This synthetic conversation records a sequence of numbered inventory checks. Each item was inspected, its measured state recorded, and its completed result acknowledged. Preserve the original numbered records for later retrieval. No unresolved task or configuration change was introduced in this historical segment. The latest live user instruction remains outside this summary and controls the next answer.';
const hostMessages = [
  { id: 'original-first', role: 'user', content: [{ type: 'text', text: 'Preserve the complete original inventory records in storage; continue the latest instruction after recovery.' }] },
  ...Array.from({ length: 40 }, (_, i) => ({
    id: 'historical-' + i, role: i % 2 ? 'user' : 'assistant',
    content: [{ type: 'text', text: 'OFFLINE_RAW_RECORD_' + i + ': ' + ('Inventory item ' + i + ' was inspected, its measured state recorded, and its completed result acknowledged. ').repeat(40) }],
  })),
  { id: 'latest-question', role: 'user', content: [{ type: 'text', text: 'OFFLINE_LATEST_REQUEST: Continue only after the exact old records are safely retained.' }] },
];
const upstream = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const body = JSON.parse(raw.toString('utf8'));
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, headers.authorization);
    assert.ok(Array.isArray(body.messages));
    const wireText = JSON.stringify(body.messages);
    const isSummary = wireText.includes('TASK: The conversation segment below') || wireText.includes('Output ONLY the summary text');
    const entry = { kind: isSummary ? 'summary' : 'main', bytes: raw.length, body, headers: req.headers };
    upstreamRequests.push(entry);
    if (raw.length > BYTE_WALL) {
      entry.status = 413;
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Payload too large', type: 'invalid_request_error', code: 'request_too_large' } }));
      return;
    }
    entry.status = 200;
    const content = isSummary ? rescueSummary : 'OFFLINE_RECOVERED: Latest request answered after automatic overflow folding.';
    const usage = { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: Math.ceil(content.length / 4) };
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
    if (body.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'offline-summary-' + upstreamRequests.length, object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ id: 'offline-' + upstreamRequests.length, object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ id: 'offline-' + upstreamRequests.length, object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }) + '\n\n');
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
  ACP_AUTO_UPDATE: '0', BILLION_CONTEXT_PROXY: origin, BILI_PREFLIGHT_EMERGENCY_DIGEST: '0',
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
async function send(messages, conversationId = sid, signal = AbortSignal.timeout(45000)) {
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
    if (response.status !== 200) {
      const error = new Error('upstream HTTP ' + response.status + ': ' + await response.text());
      error.status = response.status;
      throw error;
    }
    assert.equal(response.headers.get('x-bili-session'), conversationId);
    yield* bridge.consumeTodayBridgeResponse(response, options, 45000);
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
  const startedAt = Date.now();
  const statusStages = [];
  let firstResponse;
  if (deepOverflow) {
    await assert.rejects(send(hostMessages), (error) => error.status === 413);
    statusStages.push(await status());
    const summaryCount = upstreamRequests.filter((entry) => entry.kind === 'summary').length;
    assert.ok(summaryCount > 0, 'first 413 must invoke real preflight summarization');
    assert.ok(statusStages[0].body.blocks.length > 0, 'first rescue must commit actual folds');
    await assert.rejects(send(hostMessages), (error) => error.status === 413);
    statusStages.push(await status());
    assert.equal(upstreamRequests.filter((entry) => entry.kind === 'summary').length, summaryCount, 'existing one-shot protection prevents a second automatic fold attempt');
    assert.deepEqual(statusStages[1].body.blocks, statusStages[0].body.blocks);
  } else {
    firstResponse = await send(hostMessages);
    statusStages.push(await status());
    assert.ok(firstResponse.includes('OFFLINE_RECOVERED'), firstResponse);
  }
  const after = statusStages.at(-1);
  const mains = upstreamRequests.filter((entry) => entry.kind === 'main');
  const summaries = upstreamRequests.filter((entry) => entry.kind === 'summary');
  assert.equal(mains[0]?.status, 413, 'first genuine upstream attempt must hit the byte wall before any fold');
  assert.equal(upstreamRequests[0]?.kind, 'main', 'exercise rejected-first-request rescue, not proactive preflight');
  assert.ok(summaries.length > 0, '413 must cause real summary requests');
  assert.equal(mains.at(-1)?.status, deepOverflow ? 413 : 200);
  assert.equal(after.status, 200);
  assert.equal(after.body.sessionId, sid);
  assert.equal(after.body.pluginAgent, 'dsh');
  assert.ok(after.body.blocks.length > 0, JSON.stringify(after.body));
  const finalBody = JSON.stringify(mains.at(-1).body.messages);
  assert.ok(finalBody.includes('OFFLINE_OVERFLOW_REAL_SUMMARY'));
  assert.ok(finalBody.includes('OFFLINE_LATEST_REQUEST'));
  const removedIndex = Array.from({ length: 40 }, (_, i) => i).find((i) => !finalBody.includes('OFFLINE_RAW_RECORD_' + i + ':'));
  assert.notEqual(removedIndex, undefined, 'outbound must really replace historical original content');
  const snapshotResponse = await rawFetch(origin + '/__bili/plugin/snapshot?conversationId=' + encodeURIComponent(sid));
  assert.equal(snapshotResponse.status, 200);
  const snapshot = await snapshotResponse.json();
  assert.equal(snapshot.sessionId, sid);
  assert.equal(snapshot.messages.length, hostMessages.length);
  for (const original of hostMessages) {
    assert.ok(snapshot.messages.some((message) => message.text === original.content[0].text), 'snapshot must retain each complete original message: ' + original.id);
  }
  await writeFile(join(testRoot, 'snapshot.json'), JSON.stringify(snapshot, null, 2));
  const report = {
    ok: true, scenario: deepOverflow ? 'existing deep-overflow boundary confirmed' : 'same-request 413 rescue',
    version: health.version, testRoot, mockByteWall: BYTE_WALL, actualTodayLimitMeasured: false, elapsedMs: Date.now() - startedAt,
    checks: {
      actualNativeApply: true, simulatedDshContext: true, actualProxy: true, actualBridgeSerializer: true,
      deterministicLocalSummaryFixture: true, firstAttemptRejected413: true, requestTooLargeWithoutInventedTokenWindow: true,
      automaticPreflightSummaryRequests: true, noExplicitCompressToolExecution: true, sameRequestRecovered: !deepOverflow,
      deepOverflowOneShotBoundaryConfirmed: deepOverflow, realBlocksCreated: true, foldedBodyActuallyForwarded: true,
      allOriginalMessagesRetained: true, latestInstructionPreserved: true, cpuDigestEnabled: false,
    },
    requests: upstreamRequests.map(({ kind, bytes, status }) => ({ kind, bytes, status })),
    status: after.body, removedIndex,
  };
  await writeFile(join(testRoot, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, status: { sessionId: after.body.sessionId, blocks: after.body.blocks } }, null, 2));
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
