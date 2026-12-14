#!/usr/bin/env node
// No npm dependencies or network are needed. To also validate the unmodified
// npm 2.51.261211 release, set DSH_BILI_TODAY_RELEASE_DIR to its package root.
// The published package is copied to a temporary HOME and is never edited.
import assert from 'node:assert/strict';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
    readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync,
    unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { repairHome, repairPackage } from '../app/src/main/assets/bili-today-android-compat.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const helper = join(repo, 'app/src/main/assets/bili-today-android-compat.mjs');
const embeddedBridge = readFileSync(join(repo, 'app/src/main/assets/bili-today-bridge.mjs'), 'utf8');
const version = '2.51.261211';
const bridgeName = 'dsh-mobile-bili-today-bridge.mjs';
const dependencies = ['openai-compat.js', 'llm-error-compat.js',
    'openai-gateway/channel.js', 'openai-gateway/runtime.js'];
const sha = value => createHash('sha256').update(value).digest('hex');
const scratch = mkdtempSync(join(tmpdir(), 'dsh-bili-today-profile-'));
let completed = 0;

// A runnable adapter fixture permits behavioral assertions on the insertion:
// native calls keep their messages, bridged calls transfer the original data,
// and 413 becomes an invalid request while other failures retain their class.
const sourceFixture = `export function classifyTodayError(error) {
    const s = error.status;
    if (s === 400 || s === 404 || s === 422)
        return { kind: 'invalid_request', status: s };
    if (s >= 500)
        return { kind: 'server', status: s };
    return { kind: 'transport', status: s };
}
function resolveTodayModelEntry(model) { return { id: model }; }
export class TodayAdapter {
    product = { id: 'today' };
    async *stream(options) {
        const modelEntry = resolveTodayModelEntry(options.model);
        yield { path: 'native', model: modelEntry.id, messages: options.messages };
    }
}
`;
const bridgeFixture = `export function shouldBridgeToday(options) { return options.bridge === true; }
export async function* streamTodayThroughBili(options, product) {
    yield { path: 'bridge', provider: product.id, messages: options.messages };
}
export async function prepareBiliGatewayStream(request, stream) {
    request.prepared = true;
    return stream;
}
`;
const ledgerFixture = `export const ledgerRecords = [];
const createTokenLedgerAccountContext = () => ({});
const channelOfOptions = options => options.gateway ? 'gateway' : 'direct';
const recordThroughStream = (open, meta) => { ledgerRecords.push(meta); return open(); };
export function wrapAdapterWithTokenLedger(providers, adapter) {
    const provider = providers[0] ?? '';
    const accountingStream = (options, open, accountContext = createTokenLedgerAccountContext()) => {
        const channel = channelOfOptions(options);
        const model = String(options?.model ?? '').slice(0, 160);
        return recordThroughStream(open, { channel, provider, model, startedAt: Date.now() }, accountContext);
    };
    return { stream: options => accountingStream(options, () => adapter.stream(options)) };
}
`;
const gatewayFixture = `const toGenerateOptions = async body => body;
const markGatewayChannel = generate => ({ ...generate, gateway: true });
export async function handleFixture(request, options) {
    const body = request.body;
    const signal = request.signal;
    const reasoningEffort = undefined;
    const maxTokens = undefined;
    {
            const generate = await toGenerateOptions(body, signal, reasoningEffort, maxTokens, {
                bridge: options.attachments,
                limits: options.imageLimits,
            });
            const stream = options.llm.stream(markGatewayChannel(generate));
            return { stream, preparedBeforeHeaders: request.prepared === true };
    }
}
`;

function homeFor(name) {
    const home = join(scratch, name);
    mkdirSync(home, { recursive: true });
    return home;
}

function packageFor(home, profile = 'web') {
    return join(home, '.dsh/profiles', profile, 'node_modules/dsh-providers-hub');
}

function createPackage(root, { source = sourceFixture, packageVersion = version,
    name = 'dsh-providers-hub' } = {}) {
    mkdirSync(join(root, 'lib/openai-gateway'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name, version: packageVersion, type: 'module' }));
    writeFileSync(join(root, 'lib/today-adapter.js'), source, { mode: 0o640 });
    writeFileSync(join(root, 'lib/llm-register-compat.js'), ledgerFixture, { mode: 0o640 });
    writeFileSync(join(root, 'lib/openai-gateway/server.js'), gatewayFixture, { mode: 0o640 });
    for (const name of dependencies) writeFileSync(join(root, 'lib', name), 'export {};\n');
    return root;
}

function snapshot(root) {
    const result = {};
    function visit(path) {
        const info = lstatSync(path);
        const name = relative(root, path);
        if (info.isSymbolicLink()) result[name] = { link: readlinkSync(path) };
        else if (info.isDirectory()) {
            for (const entry of readdirSync(path).sort()) visit(join(path, entry));
        } else result[name] = { sha: sha(readFileSync(path)), mode: info.mode & 0o777 };
    }
    visit(root);
    return result;
}

function fileIdentity(path) {
    const stat = statSync(path);
    return { inode: stat.ino, mtimeMs: stat.mtimeMs, bytes: readFileSync(path, 'utf8') };
}

function assertNoWrites(root, action, expectedError) {
    const before = snapshot(root);
    if (expectedError) assert.throws(action, expectedError);
    else action();
    assert.deepEqual(snapshot(root), before, 'a refused repair must leave the package byte-for-byte unchanged');
}

function cli(home, profile = 'web') {
    const result = spawnSync(process.execPath,
        [helper, '--repair-home', home, '--profile', profile],
        { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.error, undefined, String(result.error));
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
}

async function check(name, body) {
    await body();
    completed += 1;
    console.log('[OK] ' + name);
}

try {
    await check('behavioral handoff, 413 classification, verified backups, permissions and no-op repeat', async () => {
        const root = createPackage(packageFor(homeFor('behavior')));
        const file = join(root, 'lib/today-adapter.js');
        const ledgerFile = join(root, 'lib/llm-register-compat.js');
        const gatewayFile = join(root, 'lib/openai-gateway/server.js');
        const bridge = join(root, 'lib', bridgeName);
        const oldBridge = 'export const obsoleteBridge = true;\n';
        writeFileSync(bridge, oldBridge);
        const beforeModule = await import(pathToFileURL(file).href + '?before');
        assert.equal(beforeModule.classifyTodayError({ status: 413 }).kind, 'transport');
        const first = repairPackage(root, bridgeFixture);
        assert.equal(first.status, 'patched');
        assert.equal(first.beforeSha, sha(sourceFixture));
        assert.equal(first.afterSha, sha(readFileSync(file)));
        const backups = Object.keys(snapshot(root)).filter(name => name.endsWith('.bak'));
        assert.equal(backups.length, 4);
        const saved = backups.map(name => readFileSync(join(root, name), 'utf8'));
        assert.ok(saved.includes(sourceFixture), 'original adapter must be recoverable');
        assert.ok(saved.includes(ledgerFixture), 'original token accounting must be recoverable');
        assert.ok(saved.includes(gatewayFixture), 'original gateway handler must be recoverable');
        assert.ok(saved.includes(oldBridge), 'previous bridge must be recoverable');
        for (const path of [file, ledgerFile, gatewayFile, bridge]) assert.equal(statSync(path).mode & 0o777, 0o640);
        const afterModule = await import(pathToFileURL(file).href + '?after');
        assert.equal(afterModule.classifyTodayError({ status: 413 }).kind, 'invalid_request');
        for (const status of [400, 404, 422, 429, 500, 503]) {
            assert.deepEqual(afterModule.classifyTodayError({ status }), beforeModule.classifyTodayError({ status }));
        }
        const messages = [{ role: 'user', content: 'fixture text' },
            { role: 'assistant', content: [{ type: 'tool-call', id: 'fixture-call' }] }];
        const beforeMessages = structuredClone(messages);
        const adapter = new afterModule.TodayAdapter();
        const native = await adapter.stream({ model: 'fixture-model', messages }).next();
        assert.equal(native.value.path, 'native');
        assert.equal(native.value.messages, messages);
        const bridged = adapter.stream({ model: 'fixture-model', messages, bridge: true });
        const firstChunk = await bridged.next();
        assert.equal(firstChunk.value.path, 'bridge');
        assert.equal(firstChunk.value.provider, 'today');
        assert.equal(firstChunk.value.messages, messages);
        assert.equal((await bridged.next()).done, true, 'native transport must not run after bridged output');
        assert.deepEqual(messages, beforeMessages, 'repair handoff must not mutate message data');
        const ledger = await import(pathToFileURL(ledgerFile).href);
        for (const provider of ['today', 'todayintl']) {
            const wrapped = ledger.wrapAdapterWithTokenLedger([provider], adapter);
            for await (const _chunk of wrapped.stream({ model: 'fixture-model', messages, bridge: true })) {}
        }
        assert.equal(ledger.ledgerRecords.length, 0, 'Today outer bridge calls must leave accounting to the inner send');
        const direct = ledger.wrapAdapterWithTokenLedger(['today'], adapter);
        for await (const _chunk of direct.stream({ model: 'fixture-model', messages })) {}
        const unrelated = ledger.wrapAdapterWithTokenLedger(['other-provider'], adapter);
        for await (const _chunk of unrelated.stream({ model: 'fixture-model', messages, bridge: true })) {}
        assert.deepEqual(ledger.ledgerRecords.map(item => item.provider), ['today', 'other-provider'],
            'native Today and unrelated providers must retain token accounting');
        const gateway = await import(pathToFileURL(gatewayFile).href);
        const request = { body: { model: 'fixture-model', messages } };
        const gatewayStream = adapter.stream(request.body);
        const handled = await gateway.handleFixture(request, { llm: { stream(generate) {
            assert.equal(generate.gateway, true);
            assert.equal(generate.messages, messages);
            return gatewayStream;
        } } });
        assert.equal(handled.stream, gatewayStream, 'gateway preparation must preserve the selected model stream');
        assert.equal(handled.preparedBeforeHeaders, true, 'gateway must await preparation before committing response headers');
        const beforeRepeat = snapshot(root);
        const identities = [file, ledgerFile, gatewayFile, bridge].map(fileIdentity);
        assert.equal(repairPackage(root, bridgeFixture).status, 'already');
        assert.deepEqual(snapshot(root), beforeRepeat);
        assert.deepEqual([file, ledgerFile, gatewayFile, bridge].map(fileIdentity), identities, 'repeat must not replace identical modules');
    });

    await check('unsupported versions, wrong identity and changed source fail before any write', () => {
        for (const packageVersion of ['2.51.261210', '2.51.261212', '0.3.0-rc.2']) {
            const root = createPackage(packageFor(homeFor('version-' + packageVersion)), { packageVersion });
            assertNoWrites(root, () => {
                assert.equal(repairPackage(root, bridgeFixture).status, 'unsupported-version');
            });
        }
        const wrong = createPackage(packageFor(homeFor('identity')), { name: 'unrelated-package' });
        assertNoWrites(wrong, () => repairPackage(wrong, bridgeFixture), /wrong package/);
        const changed = [
            sourceFixture.replace('resolveTodayModelEntry(options.model)', 'resolveTodayModelEntry(options.model, true)'),
            sourceFixture.replace('s === 400 || s === 404 || s === 422', 's === 400 || s === 422'),
            sourceFixture + '\n/*\n        const modelEntry = resolveTodayModelEntry(options.model);\n*/\n',
            sourceFixture + '\n// dsh-mobile: billion-context Today bridge v1\n',
        ];
        changed.forEach((source, index) => {
            const root = createPackage(packageFor(homeFor('anchor-' + index)), { source });
            assertNoWrites(root, () => repairPackage(root, bridgeFixture), /anchor|incomplete/);
        });
        const ledgerDrift = createPackage(packageFor(homeFor('ledger-anchor')));
        writeFileSync(join(ledgerDrift, 'lib/llm-register-compat.js'), ledgerFixture.replace(
            'accountContext = createTokenLedgerAccountContext()', 'accountContext = {}'));
        assertNoWrites(ledgerDrift, () => repairPackage(ledgerDrift, bridgeFixture), /anchor/);
        const gatewayDrift = createPackage(packageFor(homeFor('gateway-anchor')));
        writeFileSync(join(gatewayDrift, 'lib/openai-gateway/server.js'), gatewayFixture.replace(
            'limits: options.imageLimits', 'limits: options.newImageLimits'));
        assertNoWrites(gatewayDrift, () => repairPackage(gatewayDrift, bridgeFixture), /anchor/);
    });

    await check('syntax failures, missing dependency and damaged backup preserve live files', () => {
        const badBridge = createPackage(packageFor(homeFor('bad-bridge')));
        assertNoWrites(badBridge, () => repairPackage(badBridge, 'export function ( {'), /syntax check failed/);
        const badSource = createPackage(packageFor(homeFor('bad-source')), { source: sourceFixture + '\n}' });
        assertNoWrites(badSource, () => repairPackage(badSource, bridgeFixture), /syntax check failed/);
        const badLedger = createPackage(packageFor(homeFor('bad-ledger')));
        writeFileSync(join(badLedger, 'lib/llm-register-compat.js'), ledgerFixture + '\n}');
        assertNoWrites(badLedger, () => repairPackage(badLedger, bridgeFixture), /syntax check failed/);
        const badGateway = createPackage(packageFor(homeFor('bad-gateway')));
        writeFileSync(join(badGateway, 'lib/openai-gateway/server.js'), gatewayFixture + '\n}');
        assertNoWrites(badGateway, () => repairPackage(badGateway, bridgeFixture), /syntax check failed/);
        const missing = createPackage(packageFor(homeFor('missing-dependency')));
        unlinkSync(join(missing, 'lib/openai-gateway/runtime.js'));
        assertNoWrites(missing, () => repairPackage(missing, bridgeFixture), /missing bridge dependency/);
        const damaged = createPackage(packageFor(homeFor('damaged-backup')));
        const backup = join(damaged, `lib/today-adapter.js.dsh-before-bili-today-${sha(sourceFixture).slice(0, 16)}.bak`);
        writeFileSync(backup, 'existing unrelated bytes');
        assertNoWrites(damaged, () => repairPackage(damaged, bridgeFixture), /backup verification failed/);
    });

    await check('Android CLI selects only the requested profile and retains config canaries', () => {
        const home = homeFor('cli');
        const selected = createPackage(packageFor(home));
        const recovery = createPackage(packageFor(home, 'recovery'));
        const config = join(home, '.dsh/profiles/web/cordis.patch.yml');
        writeFileSync(config, 'fixture-canary: keep-this-value\n');
        const recoveryBefore = snapshot(recovery);
        const first = cli(home);
        assert.equal(first.profile, 'web');
        assert.equal(first.errorCount, 0);
        assert.deepEqual(first.packages.map(item => item.status), ['patched']);
        assert.equal(readFileSync(join(selected, 'lib', bridgeName), 'utf8'), embeddedBridge);
        assert.equal(readFileSync(config, 'utf8'), 'fixture-canary: keep-this-value\n');
        assert.deepEqual(snapshot(recovery), recoveryBefore);
        assert.deepEqual(cli(home).packages.map(item => item.status), ['already']);
        assertNoWrites(home, () => repairHome(home, '../recovery'), /invalid profile/);
    });

    await check('package symlinks stay within HOME, aliases deduplicate, source and lib escapes are refused', () => {
        const home = homeFor('symlinks');
        const nodeModules = join(home, '.dsh/profiles/web/node_modules');
        mkdirSync(nodeModules, { recursive: true });
        const outside = createPackage(join(homeFor('outside-home'), 'hub'));
        const outsideBefore = snapshot(outside);
        symlinkSync(outside, join(nodeModules, 'outside-package'), 'dir');
        assert.deepEqual(repairHome(home).packages, []);
        assert.deepEqual(snapshot(outside), outsideBefore);
        const internal = createPackage(join(home, 'package-store/hub'));
        symlinkSync(internal, join(nodeModules, 'internal-package'), 'dir');
        symlinkSync(internal, join(nodeModules, 'internal-alias'), 'dir');
        const report = repairHome(home);
        assert.equal(report.errorCount, 0);
        assert.deepEqual(report.packages.map(item => item.status), ['patched']);
        assert.deepEqual(snapshot(outside), outsideBefore);

        const sourceRoot = createPackage(packageFor(homeFor('source-link')));
        const sourceLink = join(sourceRoot, 'lib/today-adapter.js');
        unlinkSync(sourceLink);
        symlinkSync(join(outside, 'lib/today-adapter.js'), sourceLink);
        assertNoWrites(sourceRoot, () => repairPackage(sourceRoot, bridgeFixture), /symlink/);
        assert.deepEqual(snapshot(outside), outsideBefore);

        const libRoot = createPackage(packageFor(homeFor('lib-link')));
        renameSync(join(libRoot, 'lib'), join(libRoot, 'saved-lib'));
        symlinkSync(join(outside, 'lib'), join(libRoot, 'lib'), 'dir');
        assertNoWrites(libRoot, () => repairPackage(libRoot, bridgeFixture), /symlink|outside/);
        assert.deepEqual(snapshot(outside), outsideBefore);

        const bridgeRoot = createPackage(packageFor(homeFor('bridge-link')));
        symlinkSync(join(outside, 'lib/today-adapter.js'), join(bridgeRoot, 'lib', bridgeName));
        assertNoWrites(bridgeRoot, () => repairPackage(bridgeRoot, bridgeFixture), /symlink/);
        assert.deepEqual(snapshot(outside), outsideBefore);

        const ledgerRoot = createPackage(packageFor(homeFor('ledger-link')));
        const ledgerLink = join(ledgerRoot, 'lib/llm-register-compat.js');
        unlinkSync(ledgerLink);
        symlinkSync(join(outside, 'lib/llm-register-compat.js'), ledgerLink);
        assertNoWrites(ledgerRoot, () => repairPackage(ledgerRoot, bridgeFixture), /symlink/);
        assert.deepEqual(snapshot(outside), outsideBefore);

        const gatewayRoot = createPackage(packageFor(homeFor('gateway-link')));
        const gatewayLink = join(gatewayRoot, 'lib/openai-gateway/server.js');
        unlinkSync(gatewayLink);
        symlinkSync(join(outside, 'lib/openai-gateway/server.js'), gatewayLink);
        assertNoWrites(gatewayRoot, () => repairPackage(gatewayRoot, bridgeFixture), /symlink/);
        assert.deepEqual(snapshot(outside), outsideBefore);

        const gatewayDirectoryRoot = createPackage(packageFor(homeFor('gateway-directory-link')));
        const gatewayDirectory = join(gatewayDirectoryRoot, 'lib/openai-gateway');
        renameSync(gatewayDirectory, join(gatewayDirectoryRoot, 'saved-gateway'));
        symlinkSync(join(outside, 'lib/openai-gateway'), gatewayDirectory, 'dir');
        assertNoWrites(gatewayDirectoryRoot, () => repairPackage(gatewayDirectoryRoot, bridgeFixture), /symlink/);
        assert.deepEqual(snapshot(outside), outsideBefore);
    });

    if (process.env.DSH_BILI_TODAY_RELEASE_DIR) {
        await check('exact npm release: full package copy, original classifier behavior and narrowly scoped writes', () => {
            const release = resolve(process.env.DSH_BILI_TODAY_RELEASE_DIR);
            const manifest = JSON.parse(readFileSync(join(release, 'package.json'), 'utf8'));
            assert.equal(manifest.name, 'dsh-providers-hub');
            assert.equal(manifest.version, version);
            const original = readFileSync(join(release, 'lib/today-adapter.js'), 'utf8');
            const originalLedger = readFileSync(join(release, 'lib/llm-register-compat.js'), 'utf8');
            const originalGateway = readFileSync(join(release, 'lib/openai-gateway/server.js'), 'utf8');
            assert.equal(sha(original), '2c68abe13e89c737bbe06613a3b97a6be2e86a13c11f640698ff5b102a92a4f6',
                'expected the unmodified published 2.51.261211 adapter');
            assert.equal(sha(originalLedger), '27c9ea5ce0db1126b505fb0088fda0f4e0aa84a263007aeb2c51f06b64e0ee6e',
                'expected the unmodified published 2.51.261211 token-accounting wrapper');
            assert.equal(sha(originalGateway), '76eb012bf528aeeddf35a314c1a197c577819112bbfde832237c915950c3aa64',
                'expected the unmodified published 2.51.261211 gateway handler');
            const home = homeFor('published');
            const root = packageFor(home);
            cpSync(release, root, { recursive: true, preserveTimestamps: true });
            const before = snapshot(root);
            const first = cli(home);
            assert.deepEqual(first.packages.map(item => item.status), ['patched']);
            const patched = readFileSync(join(root, 'lib/today-adapter.js'), 'utf8');
            function classifier(source) {
                const start = source.indexOf('function classifyTodayError(error) {');
                const end = source.indexOf('\n/** Today LLM', start);
                assert.ok(start >= 0 && end > start);
                class TodayUpstreamError extends Error {
                    constructor(status) { super('fixture upstream failure'); this.status = status; }
                }
                const classify = runInNewContext(source.slice(start, end) + '\nclassifyTodayError',
                    { TodayUpstreamError, Error }, { timeout: 1000 });
                return status => JSON.parse(JSON.stringify(classify(new TodayUpstreamError(status))));
            }
            const oldClassifier = classifier(original);
            const newClassifier = classifier(patched);
            assert.equal(oldClassifier(413).kind, 'transport');
            assert.deepEqual(newClassifier(413), { kind: 'invalid_request', status: 413 });
            for (const status of [400, 401, 402, 403, 404, 408, 422, 429, 500, 502, 504]) {
                assert.deepEqual(newClassifier(status), oldClassifier(status));
            }
            const after = snapshot(root);
            for (const [name, content] of Object.entries(before)) {
                if (!['lib/today-adapter.js', 'lib/llm-register-compat.js', 'lib/openai-gateway/server.js'].includes(name)) {
                    assert.deepEqual(after[name], content, name + ' changed unexpectedly');
                }
            }
            const additions = Object.keys(after).filter(name => !(name in before));
            assert.equal(additions.length, 4);
            assert.ok(additions.includes('lib/' + bridgeName));
            const backups = additions.filter(name => name.endsWith('.bak'));
            assert.equal(backups.length, 3);
            const saved = backups.map(name => readFileSync(join(root, name), 'utf8'));
            assert.ok(saved.includes(original));
            assert.ok(saved.includes(originalLedger));
            assert.ok(saved.includes(originalGateway));
            assert.equal(readFileSync(join(root, 'lib', bridgeName), 'utf8'), embeddedBridge);
            assert.deepEqual(cli(home).packages.map(item => item.status), ['already']);
            assert.deepEqual(snapshot(root), after);
            assert.equal(readFileSync(join(release, 'lib/today-adapter.js'), 'utf8'), original,
                'the supplied npm package must remain untouched');
            assert.equal(readFileSync(join(release, 'lib/llm-register-compat.js'), 'utf8'), originalLedger);
            assert.equal(readFileSync(join(release, 'lib/openai-gateway/server.js'), 'utf8'), originalGateway);
        });
    } else {
        console.log('[SKIP] exact npm package check: set DSH_BILI_TODAY_RELEASE_DIR to the unpacked 2.51.261211 package');
    }
    console.log(`[OK] ${completed} billion-context / Today profile compatibility groups passed`);
} finally {
    rmSync(scratch, { recursive: true, force: true });
}
