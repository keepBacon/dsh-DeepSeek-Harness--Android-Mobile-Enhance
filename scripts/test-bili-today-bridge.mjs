#!/usr/bin/env node
// Run against an installed, dependency-complete copy of the exact published Hub.
// HUB_FIXTURE_ROOT must point to the package root, not its lib directory.
// All Today HTTP calls use synthetic fixtures. Only the authenticated loopback
// gateway uses a real socket. These tests do not assert that Bili compressed data.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repairPackage } from '../app/src/main/assets/bili-today-android-compat.mjs';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = resolve(process.env.HUB_FIXTURE_ROOT
    ?? join(repository, '../review/today-runtime/node_modules/dsh-providers-hub'));
const metadata = JSON.parse(await readFile(join(fixture, 'package.json'), 'utf8'));
assert.equal(metadata.name, 'dsh-providers-hub');
assert.equal(metadata.version, '2.51.261211');
const source = await readFile(join(fixture, 'lib/today-adapter.js'), 'utf8');
const temporary = await mkdtemp(join(dirname(fixture), 'bili-today-test-'));
const nativeFetch = globalThis.fetch;
const hookSymbol = Symbol.for('billion-context.native-fetch-intercept');
const stateSymbol = Symbol.for('billion-context.native-intercept-state');
const previousHook = Object.getOwnPropertyDescriptor(globalThis, hookSymbol);
const previousState = Object.getOwnPropertyDescriptor(globalThis, stateSymbol);
let gatewayRuntime;
const results = [];

const collect = async iterable => {
    const result = [];
    for await (const item of iterable) result.push(item);
    return result;
};
const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json' },
});
const sseResponse = values => new Response(values.map(value =>
    `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
});
const deadline = async (promise, label, milliseconds = 3000) => {
    let timer;
    try {
        return await Promise.race([promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), milliseconds);
        })]);
    } finally { clearTimeout(timer); }
};
const getPort = async () => {
    const server = createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    return port;
};
const test = async (name, run) => {
    const detail = await run();
    results.push({ name, passed: true, ...(detail === undefined ? {} : { detail }) });
};

try {
    await cp(join(fixture, 'lib'), join(temporary, 'lib'), { recursive: true });
    await cp(join(fixture, 'package.json'), join(temporary, 'package.json'));
    assert.equal(repairPackage(temporary).status, 'patched');
    const load = file => import(pathToFileURL(join(temporary, 'lib', file)));
    const bridge = await load('dsh-mobile-bili-today-bridge.mjs');
    const { TodayAdapter } = await load('today-adapter.js');
    const { clearTodayRuntimeCaches } = await load('today.js');
    const { TODAY } = await load('today-product.js');
    const { serializeMessages } = await load('openai-compat.js');
    const { toGenerateOptions } = await load('openai-gateway/messages.js');
    const { markGatewayChannel, channelOfOptions } = await load('openai-gateway/channel.js');
    const { toOpenAiSse } = await load('openai-gateway/stream.js');
    const { createOpenAiGateway } = await load('openai-gateway/server.js');
    const { wrapAdapterWithTokenLedger } = await load('llm-register-compat.js');
    const ledger = await load('token-ledger.js');
    gatewayRuntime = await load('openai-gateway/runtime.js');

    const options = {
        provider: 'today', model: 'deepseek-v4.1-flash', sessionId: 'fixture-session',
        system: 'Fixture system instruction',
        messages: [
            { role: 'user', content: [{ type: 'text', text: 'Fixture task' }] },
            { role: 'assistant', content: [{ type: 'tool-call', id: 'fixture-call-7', name: 'read_fixture', arguments: '{"path":"sample.txt"}' }] },
            { role: 'user', content: [{ type: 'tool-result', toolCallId: 'fixture-call-7', content: [{ type: 'text', text: 'Fixture tool output' }] }] },
            { role: 'user', content: [{ type: 'text', text: 'Continue the fixture' }] },
        ],
        tools: [{ name: 'read_fixture', description: 'Read synthetic data', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
        temperature: 0.4, maxTokens: 1024, stop: ['fixture-stop'],
    };

    await test('bridge eligibility and gateway recursion guard', () => {
        delete globalThis[hookSymbol]; delete globalThis[stateSymbol];
        assert.equal(bridge.shouldBridgeToday(options), false);
        globalThis[hookSymbol] = true;
        globalThis[stateSymbol] = {}; // Presence fixture only, never compression evidence.
        assert.equal(bridge.shouldBridgeToday(options), true);
        assert.equal(bridge.shouldBridgeToday({ ...options, sessionId: undefined }), false);
        assert.equal(bridge.shouldBridgeToday(markGatewayChannel({ ...options })), false);
    });

    await test('structured history, system, tool IDs and parameters survive gateway conversion', async () => {
        const body = bridge.todayBridgeBody(options, 'today');
        assert.equal(body.model, 'today/deepseek-v4.1-flash');
        assert.equal(body.messages[0].role, 'system');
        assert.equal(body.messages[0].content, options.system);
        const call = body.messages.find(message => message.tool_calls)?.tool_calls[0];
        const result = body.messages.find(message => message.role === 'tool');
        assert.equal(call.id, 'fixture-call-7');
        assert.equal(result.tool_call_id, call.id);
        assert.equal(call.function.arguments, '{"path":"sample.txt"}');
        const signal = new AbortController().signal;
        const generated = await toGenerateOptions(body, signal);
        assert.equal(generated.signal, signal);
        assert.deepEqual(serializeMessages(generated.messages), body.messages);
        assert.deepEqual(generated.tools, options.tools);
        assert.equal(generated.temperature, options.temperature);
        assert.equal(generated.maxTokens, options.maxTokens);
        assert.deepEqual(generated.stop, options.stop);
    });

    await test('real Hub SSE writer and parser preserve text, tool identity and usage', async () => {
        const chunks = [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text: 'Fixture response' },
            { type: 'block-end', index: 0, block: { type: 'text', text: 'Fixture response' } },
            { type: 'block-start', index: 1, blockType: 'tool-call' },
            { type: 'tool-call-delta', index: 1, id: 'fixture-call-8', name: 'read_fixture', argumentsDelta: '{"path":' },
            { type: 'tool-call-delta', index: 1, id: 'fixture-call-8', argumentsDelta: '"next.txt"}' },
            { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'fixture-call-8', name: 'read_fixture', arguments: '{"path":"next.txt"}' } },
            { type: 'usage', usage: { inputTokens: 17, outputTokens: 9 } },
            { type: 'finish', reason: { kind: 'tool-calls' } },
        ];
        const encoded = (await collect(toOpenAiSse((async function* () { yield* chunks; })(), 'fixture-request', 'today/deepseek-v4.1-flash'))).join('');
        const parsed = await collect(bridge.consumeTodayBridgeResponse(new Response(encoded, {
            headers: { 'content-type': 'text/event-stream' },
        }), {}, 3000));
        const tool = parsed.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')?.block;
        assert.equal(tool?.id, 'fixture-call-8');
        assert.equal(tool?.name, 'read_fixture');
        assert.equal(tool?.arguments, '{"path":"next.txt"}');
        assert.equal(parsed.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'Fixture response');
        assert.equal(parsed.find(chunk => chunk.type === 'usage').usage.inputTokens, 17);
        assert.equal(parsed.find(chunk => chunk.type === 'usage').usage.outputTokens, 9);
        assert.equal(parsed.at(-1).reason.kind, 'tool-calls');
    });

    await test('HTTP and SSE 413 retain BAD_REQUEST and status', async () => {
        for (const response of [
            jsonResponse({ error: { message: 'Payload too large', code: 'SERVER' } }, 413),
            sseResponse([{ choices: [], error: { message: 'Payload too large', code: 'BAD_REQUEST', status: 413 } }, '[DONE]']),
        ]) {
            await assert.rejects(collect(bridge.consumeTodayBridgeResponse(response, {}, 3000)), error => {
                assert.equal(error.code, 'BAD_REQUEST');
                assert.equal(error.failure.status, 413);
                return true;
            });
        }
    });

    await test('gateway pre-read is opt-in and preserves every successful chunk', async () => {
        const first = { type: 'text-delta', index: 0, text: 'first' };
        const second = { type: 'finish', reason: { kind: 'stop' } };
        let pulls = 0;
        const source = {
            [Symbol.asyncIterator]() { return this; },
            async next() { return pulls++ === 0 ? { done: false, value: first }
                : pulls === 2 ? { done: false, value: second } : { done: true }; },
        };
        assert.equal(await bridge.prepareBiliGatewayStream({ headers: {} }, source), source);
        assert.equal(pulls, 0);
        const prepared = await bridge.prepareBiliGatewayStream({ headers: { 'x-dsh-bili-bridge': '1' } }, source);
        assert.equal(pulls, 1);
        const output = await collect(prepared);
        assert.equal(output.length, 2);
        assert.equal(output[0], first);
        assert.equal(output[1], second);
    });

    await test('gateway pre-read preserves first failures and closes original iterators', async () => {
        for (const kind of ['error', 'aborted']) {
            const failure = { code: kind === 'aborted' ? 'ABORTED' : 'AUTH', message: 'Exact fixture failure', status: kind === 'aborted' ? 499 : 403 };
            let closed = 0;
            const source = {
                [Symbol.asyncIterator]() { return this; },
                async next() { return { done: false, value: { type: 'finish', reason: { kind, failure } } }; },
                async return() { closed++; return { done: true }; },
            };
            await assert.rejects(bridge.prepareBiliGatewayStream({ headers: { 'x-dsh-bili-bridge': '1' } }, source), error => error === failure);
            assert.equal(closed, 1);
        }
        const failure = { code: 'BAD_REQUEST', message: 'HTTP 413 {"error":"Payload too large"}', status: 413, requestId: 'fixture-request' };
        let closed = 0;
        await assert.rejects(bridge.prepareBiliGatewayStream({ headers: { 'x-dsh-bili-bridge': '1' } }, {
            [Symbol.asyncIterator]() { return this; },
            async next() { return { done: false, value: { type: 'finish', reason: { kind: 'error', failure } } }; },
            async return() { closed++; throw new Error('secondary cleanup error'); },
        }), error => {
            assert.deepEqual(error, { ...failure, code: 'request_too_large' });
            return true;
        });
        assert.equal(closed, 1);
    });

    await test('return before or after the first replayed item closes the original iterator once', async () => {
        for (const consumeFirst of [false, true]) {
            let closed = 0;
            const source = {
                [Symbol.asyncIterator]() { return this; },
                async next() { return { done: false, value: { type: 'text-delta', text: 'fixture', index: 0 } }; },
                async return() { closed++; return { done: true }; },
            };
            const prepared = await bridge.prepareBiliGatewayStream({ headers: { 'x-dsh-bili-bridge': '1' } }, source);
            if (consumeFirst) await prepared.next();
            await prepared.return();
            await prepared.return();
            assert.equal(closed, 1);
        }
    });

    const upstream = { mode: 'normal', posts: [], polls: 0, innerCalls: 0, fetchCalls: 0, responses: [] };
    let pollStarted;
    let pollCancelled;
    const fakeSlots = [1, 2].map(n => ({ accountId: `fixture-account-${n}`, credential: { cookie_raw: `fixture-cookie-${n}`, realm: 'cn' } }));
    const fetchImpl = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === '/api/token') return jsonResponse({ token: 'fixture-jwt', expiresIn: 3600 });
        if (path === '/v1/pricing/status') return jsonResponse({ data: { status: { modelOptions: { selectedOptionId: 'model.deepseek-v4.1-flash' } } } });
        if (path === '/v1/messages') {
            upstream.posts.push(JSON.parse(init.body));
            if (upstream.mode === '413') return jsonResponse({ error: 'Payload too large' }, 413);
            return jsonResponse({ threadId: 'fixture-thread', messageId: 'fixture-user' }, 202);
        }
        if (path === '/v1/conversations/messages') {
            upstream.polls++;
            if (upstream.mode === 'abort') {
                pollStarted?.();
                return await new Promise((_, reject) => {
                    const cancel = () => { pollCancelled?.(); reject(init.signal.reason); };
                    if (init.signal.aborted) cancel();
                    else init.signal.addEventListener('abort', cancel, { once: true });
                });
            }
            return jsonResponse({ data: { items: [{ id: 'fixture-assistant', threadId: 'fixture-thread', role: 'assistant', state: 'completed', body: { parts: [{ messageType: 'text', content: { text: 'Fixture Today answer' } }] } }] } });
        }
        throw new Error(`Unexpected synthetic upstream endpoint ${path}`);
    };
    const adapter = new TodayAdapter({ product: TODAY, slots: async () => fakeSlots, fetchImpl });
    const wrapped = wrapAdapterWithTokenLedger(['today'], adapter);
    const llm = {
        listProviders: () => [{ id: 'today' }],
        listModels: async () => [{ provider: 'today', id: options.model, name: 'Fixture Today' }],
        resolveModelInfo: async () => ({ provider: 'today', id: options.model, name: 'Fixture Today', contextWindow: 131072, maxTokens: 8192 }),
        async *stream(generate) {
            upstream.innerCalls++;
            assert.equal(channelOfOptions(generate), 'gateway');
            // Explicitly preserve a session ID to exercise the channel guard, too.
            generate.sessionId = 'fixture-gateway-session';
            assert.equal(bridge.shouldBridgeToday(generate), false);
            try { yield* wrapped.stream(generate); }
            catch (error) {
                if (generate.signal.aborted) throw error;
                yield { type: 'finish', reason: { kind: 'error', failure: error.failure } };
            }
        },
    };
    const port = await getPort();
    const logger = { info() {}, warn() {}, error() {} };
    gatewayRuntime.registerGatewayFactory(() => createOpenAiGateway({
        llm, home: temporary, logger,
        env: { DSH_OPENAI_GATEWAY_HOST: '127.0.0.1', DSH_OPENAI_GATEWAY_PORT: String(port), DSH_OPENAI_GATEWAY_API_KEY: 'fixture-key-only' },
    }));
    gatewayRuntime.setGatewayDesiredEnabled(true);
    await gatewayRuntime.applyGatewayDesiredState();
    assert.equal(gatewayRuntime.isGatewayRunning(), true);
    globalThis.fetch = async (url, init) => {
        const parsed = new URL(String(url));
        assert.equal(parsed.hostname, '127.0.0.1');
        assert.equal(parsed.port, String(port));
        assert.equal(parsed.pathname, '/v1/chat/completions');
        assert.equal(init.headers.authorization, 'Bearer fixture-key-only');
        assert.equal(init.headers['x-dsh-bili-bridge'], '1');
        upstream.fetchCalls++;
        const response = await nativeFetch(url, init);
        upstream.responses.push({ status: response.status,
            ...(response.status === 413 ? { error: (await response.clone().json()).error } : {}) });
        return response;
    };
    const reset = mode => {
        clearTodayRuntimeCaches(); ledger.resetTokenLedgerForTests();
        Object.assign(upstream, { mode, posts: [], polls: 0, innerCalls: 0, fetchCalls: 0, responses: [] });
    };

    await test('authenticated real gateway delegates to original Today once without recursion', async () => {
        reset('normal');
        const chunks = await deadline(collect(wrapped.stream(options)), 'loopback completion');
        assert.equal(upstream.fetchCalls, 1);
        assert.equal(upstream.innerCalls, 1);
        assert.equal(upstream.posts.length, 1);
        assert.equal(upstream.posts[0].messageType, 'text');
        assert.equal(upstream.posts[0].channel, 'main');
        assert.match(upstream.posts[0].content, /Fixture system instruction/);
        assert.match(upstream.posts[0].content, /Fixture tool output/);
        assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'Fixture Today answer');
        assert.equal(chunks.at(-1).reason.kind, 'stop');
        const accounting = ledger.readTokenLedger().entries.map(entry => ({ channel: entry.channel, accountId: entry.accountId, inputTokens: entry.inputTokens, outputTokens: entry.outputTokens }));
        assert.equal(accounting.length, 1, 'the bridge transport must not create a second ledger entry');
        assert.equal(accounting[0].channel, 'gateway');
        assert.equal(accounting[0].accountId, 'fixture-account-1');
        return { upstreamRequests: 1, gatewayRequests: 1, accounting, compressionValidated: false };
    });

    await test('without Bili the original direct path and single account entry remain', async () => {
        reset('normal');
        delete globalThis[hookSymbol]; delete globalThis[stateSymbol];
        try {
            const chunks = await deadline(collect(wrapped.stream(options)), 'original direct completion');
            assert.equal(upstream.fetchCalls, 0);
            assert.equal(upstream.innerCalls, 0);
            assert.equal(upstream.posts.length, 1);
            assert.equal(chunks.at(-1).reason.kind, 'stop');
            const entries = ledger.readTokenLedger().entries;
            assert.equal(entries.length, 1);
            assert.equal(entries[0].channel, 'direct');
            assert.equal(entries[0].accountId, 'fixture-account-1');
        } finally {
            globalThis[hookSymbol] = true;
            globalThis[stateSymbol] = {};
        }
    });

    await test('patched real Today and gateway stop account retries after 413', async () => {
        reset('413');
        await assert.rejects(deadline(collect(wrapped.stream(options)), 'loopback 413'), error => {
            assert.equal(error.code, 'BAD_REQUEST');
            assert.equal(error.failure.status, 413);
            return true;
        });
        assert.equal(upstream.posts.length, 1);
        assert.equal(upstream.innerCalls, 1);
        assert.equal(upstream.fetchCalls, 1);
        assert.equal(upstream.responses[0].status, 413, 'Bili must observe a genuine HTTP rejection before SSE 200');
        assert.equal(upstream.responses[0].error.code, 'request_too_large');
        assert.match(upstream.responses[0].error.message, /Payload too large/);
        return { upstreamRequests: 1, gatewayResponse: upstream.responses[0] };
    });

    await test('ordinary authenticated gateway requests retain their existing SSE error contract', async () => {
        reset('413');
        const response = await nativeFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-key-only' },
            body: JSON.stringify(bridge.todayBridgeBody(options, 'today')),
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /text\/event-stream/);
        const body = await response.text();
        assert.match(body, /"code":"BAD_REQUEST"/);
        assert.match(body, /"status":413/);
        assert.equal(upstream.posts.length, 1);
    });

    await test('cancellation crosses loopback and stops original Today polling', async () => {
        reset('abort');
        const controller = new AbortController();
        const started = new Promise(resolve => { pollStarted = resolve; });
        const stopped = new Promise(resolve => { pollCancelled = resolve; });
        const pending = collect(wrapped.stream({ ...options, signal: controller.signal }));
        // Attach rejection handling immediately so deliberate cancellation cannot
        // cause an unhandled-rejection warning while the inner signal propagates.
        const rejected = assert.rejects(pending, error => error.name === 'AbortError');
        await deadline(started, 'Today polling starts');
        controller.abort(new DOMException('fixture cancellation', 'AbortError'));
        await deadline(rejected, 'outer cancellation');
        await deadline(stopped, 'inner cancellation');
        assert.equal(upstream.posts.length, 1);
        assert.equal(upstream.innerCalls, 1);
        assert.equal(upstream.fetchCalls, 1);
    });

    assert.equal(await readFile(join(fixture, 'lib/today-adapter.js'), 'utf8'), source, 'input fixture remains unchanged');
    console.log(JSON.stringify({
        package: `${metadata.name}@${metadata.version}`,
        sourceSha256: createHash('sha256').update(source).digest('hex'),
        node: process.version, passed: results.length, tests: results,
        realTodayRequests: 0, realLoopbackGateway: true,
        compressionValidated: false,
        limitations: 'Bili presence flags are fixtures for eligibility only. Compression must be validated separately with the real Bili agent; no remote model or billing endpoint is called.',
    }, null, 2));
} finally {
    globalThis.fetch = nativeFetch;
    if (previousHook) Object.defineProperty(globalThis, hookSymbol, previousHook);
    else delete globalThis[hookSymbol];
    if (previousState) Object.defineProperty(globalThis, stateSymbol, previousState);
    else delete globalThis[stateSymbol];
    await gatewayRuntime?.disposeGatewayRuntime();
    await rm(temporary, { recursive: true, force: true });
}
