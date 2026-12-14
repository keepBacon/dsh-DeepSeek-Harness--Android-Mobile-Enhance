// Installed beside dsh-providers-hub's published lib modules by the preboot helper.
// The private Today protocol stays behind the Hub's authenticated local gateway.
import { serializeMessages, consumeOpenAiSse } from './openai-compat.js';
import { LlmError } from './llm-error-compat.js';
import { channelOfOptions } from './openai-gateway/channel.js';

const FETCH_HOOK = Symbol.for('billion-context.native-fetch-intercept');
const INTERCEPT_STATE = Symbol.for('billion-context.native-intercept-state');

export function shouldBridgeToday(options) {
    const state = globalThis[INTERCEPT_STATE];
    return typeof options?.sessionId === 'string' && options.sessionId.length > 0
        && channelOfOptions(options) !== 'gateway'
        && globalThis[FETCH_HOOK] === true
        && state !== null && typeof state === 'object';
}

export function todayBridgeBody(options, provider) {
    const messages = serializeMessages(options.messages);
    if (typeof options.system === 'string' && options.system.length > 0) {
        messages.unshift({ role: 'system', content: options.system });
    }
    return {
        model: `${provider}/${options.model}`,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(options.tools?.length ? { tools: options.tools.map(tool => ({
            type: 'function', function: {
                name: tool.name, description: tool.description, parameters: tool.parameters,
            },
        })) } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
        ...(options.stop !== undefined ? { stop: options.stop } : {}),
        ...(options.reasoningEffort !== undefined ? { reasoning_effort: String(options.reasoningEffort) } : {}),
    };
}

function gatewayFirstFailure(error) {
    const failure = error?.failure ?? error;
    if (failure?.status !== 413) return error;
    // This is evidence of a rejected request body, not a claimed token window.
    // Preserve the upstream text while exposing a machine-readable HTTP error.
    return { ...failure, message: failure.message, code: 'request_too_large' };
}

/**
 * Only authenticated internal bridge requests opt into reading the first item
 * before the gateway commits HTTP 200. Ordinary gateway requests are unchanged.
 * @returns {Promise<AsyncIterable<object>>}
 */
export async function prepareBiliGatewayStream(request, stream) {
    if (request?.headers?.['x-dsh-bili-bridge'] !== '1') return stream;
    const iterator = stream[Symbol.asyncIterator]();
    let closed = false;
    const close = async () => {
        if (closed) return;
        closed = true;
        try { await iterator.return?.(); } catch { /* keep the original failure */ }
    };
    let first;
    try {
        first = await iterator.next();
        const reason = first.done ? undefined : first.value?.type === 'finish'
            ? first.value.reason : undefined;
        if (reason?.kind === 'error' || reason?.kind === 'aborted') {
            throw reason.failure;
        }
    } catch (error) {
        await close();
        throw gatewayFirstFailure(error);
    }
    let done = first.done;
    const continuation = (async function* () {
        try {
            if (done) return first.value;
            yield first.value;
            for (;;) {
                const next = await iterator.next();
                if (next.done) { done = true; return next.value; }
                yield next.value;
            }
        } finally {
            if (!done) await close();
        }
    })();
    // Pre-reading already opened the original iterator. A native generator's
    // finally does not run if return() precedes its first next(), so close that
    // narrow cancellation boundary explicitly, too.
    const returnContinuation = continuation.return.bind(continuation);
    continuation.return = async value => {
        try { return await returnContinuation(value); }
        finally { if (!done) await close(); }
    };
    return continuation;
}

function bridgeError(error, fallbackStatus) {
    const status = Number.isInteger(error?.status) ? error.status : fallbackStatus;
    const code = status === 413 ? 'BAD_REQUEST'
        : typeof error?.code === 'string' && error.code.length > 0 ? error.code
        : status === 401 || status === 403 ? 'AUTH'
        : status === 429 ? 'RATE_LIMIT'
        : status >= 400 && status < 500 ? 'BAD_REQUEST' : 'SERVER';
    return new LlmError(`today/bili: ${error?.message ?? 'local gateway request failed'}`, code,
        status !== undefined ? { status } : {});
}

export async function* consumeTodayBridgeResponse(response, options, timeoutMs) {
    if (!response.ok) {
        const text = await response.text();
        let error;
        try { error = JSON.parse(text).error; } catch { /* preserve the HTTP status below */ }
        throw bridgeError(typeof error === 'object' && error !== null
            ? error : { message: typeof error === 'string' ? error : text.slice(0, 2000) }, response.status);
    }
    if (!response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel();
        throw new LlmError('today/bili: 本机网关没有返回 SSE 模型响应', 'BAD_REQUEST');
    }
    // The shared parser normally maps every SSE error to SERVER. Preserve the
    // gateway's original failure so a 413 cannot become five retryable requests.
    let failure;
    try {
        yield* consumeOpenAiSse(response, { signal: options.signal }, {
            label: 'today/bili', firstTokenTimeoutMs: timeoutMs, chunkTimeoutMs: timeoutMs,
            ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
            dsmlToolMode: false,
            onFrame(data) {
                if (data.error !== undefined) failure = bridgeError(data.error);
            },
        });
    } catch (error) {
        if (options.signal?.aborted) throw error;
        throw failure ?? error;
    } finally {
        if (response.body && !response.body.locked) {
            await response.body.cancel().catch(() => {});
        }
    }
}

export async function* streamTodayThroughBili(options, product) {
    options.signal?.throwIfAborted();
    // Lazy import avoids a cycle through runtime -> server -> registered adapters.
    const gateway = await import('./openai-gateway/runtime.js');
    if (!gateway.isGatewayRunning() && gateway.gatewayDesiredEnabled()) {
        await gateway.applyGatewayDesiredState();
    }
    options.signal?.throwIfAborted();
    const address = gateway.gatewayAddress();
    const key = gateway.gatewayApiKey()?.value;
    if (!address || !key || !Number.isInteger(address.port) || address.port < 1) {
        throw new LlmError('today/bili: 本机 OpenAI 网关未运行。请在 Jet Hub 设置中启用网关后重试。', 'BAD_REQUEST');
    }
    const host = address.host === '0.0.0.0' ? '127.0.0.1'
        : address.host === '::' || address.host === '::1' ? '[::1]'
        : address.host === '127.0.0.1' || address.host === 'localhost' ? address.host : undefined;
    if (!host) {
        throw new LlmError('today/bili: 压缩桥接需要绑定本机回环地址的 OpenAI 网关。', 'BAD_REQUEST');
    }
    const timeoutMs = Math.max(300_000,
        Number.isFinite(product.fetchTimeoutMs) ? product.fetchTimeoutMs + 60_000 : 0);
    // Resolve fetch at request time inside the outer llm/stream scope. Bili owns
    // routing, host IDs, purpose and conversation headers; no synthetic session.
    const response = await globalThis.fetch(`http://${host}:${address.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream',
            authorization: `Bearer ${key}`, 'x-dsh-bili-bridge': '1' },
        body: JSON.stringify(todayBridgeBody(options, product.id)),
        signal: options.signal,
    });
    yield* consumeTodayBridgeResponse(response, options, timeoutMs);
}
