#!/usr/bin/env node
// Repair the installed profile, never user configuration, accounts or sessions.
import { existsSync, readFileSync, writeFileSync, readdirSync, realpathSync,
    lstatSync, renameSync, unlinkSync, chmodSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const VERSION = '2.51.261211';
const MARKER = '// dsh-mobile: billion-context Today bridge v1';
const LEDGER_MARKER = '// dsh-mobile: billion-context Today ledger v1';
const GATEWAY_MARKER = '// dsh-mobile: billion-context Today gateway errors v1';
const BRIDGE_NAME = 'dsh-mobile-bili-today-bridge.mjs';
const BRIDGE_SOURCE = join(dirname(fileURLToPath(import.meta.url)), 'bili-today-bridge.mjs');
const SHA = text => createHash('sha256').update(text).digest('hex');
const inside = (base, path) => {
    const rel = relative(base, path);
    return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !rel.startsWith('/'));
};

function replaceOnce(source, anchor, replacement) {
    if (source.split(anchor).length !== 2) throw new Error('published source anchor is not unique');
    return source.replace(anchor, replacement);
}

export function patchedTodaySource(source) {
    if (source.includes(MARKER)) {
        if (!source.includes("await import('./" + BRIDGE_NAME + "')")
            || !source.includes('s === 404 || s === 413 || s === 422')) {
            throw new Error('incomplete existing Today bridge');
        }
        return source;
    }
    const anchor = '        const modelEntry = resolveTodayModelEntry(options.model);';
    const insertion = `        ${MARKER}\n`
        + `        const biliBridge = await import('./${BRIDGE_NAME}');\n`
        + `        if (biliBridge.shouldBridgeToday(options)) {\n`
        + `            yield* biliBridge.streamTodayThroughBili(options, this.product);\n`
        + `            return;\n`
        + `        }\n` + anchor;
    let next = replaceOnce(source, anchor, insertion);
    next = replaceOnce(next, 's === 400 || s === 404 || s === 422',
        's === 400 || s === 404 || s === 413 || s === 422');
    return next;
}

export function patchedLedgerSource(source) {
    if (source.includes(LEDGER_MARKER)) {
        if (!source.includes('dshMobileShouldBridgeToday(options)')
            || !source.includes(`import { shouldBridgeToday as dshMobileShouldBridgeToday } from './${BRIDGE_NAME}';`)) {
            throw new Error('incomplete ledger repair');
        }
        return source;
    }
    const anchor = '    const accountingStream = (options, open, accountContext = createTokenLedgerAccountContext()) => {';
    return `${LEDGER_MARKER}\nimport { shouldBridgeToday as dshMobileShouldBridgeToday } from './${BRIDGE_NAME}';\n`
        + replaceOnce(source, anchor, anchor + '\n'
            + "        if ((provider === 'today' || provider === 'todayintl') && dshMobileShouldBridgeToday(options)) return open();");
}

export function patchedGatewaySource(source) {
    const imported = `import { prepareBiliGatewayStream } from '../${BRIDGE_NAME}';`;
    if (source.includes(GATEWAY_MARKER)) {
        if (!source.includes(imported) || !source.includes('await prepareBiliGatewayStream(request,')) {
            throw new Error('incomplete gateway error repair');
        }
        return source;
    }
    const anchor = '            const generate = await toGenerateOptions(body, signal, reasoningEffort, maxTokens, {\n'
        + '                bridge: options.attachments,\n'
        + '                limits: options.imageLimits,\n'
        + '            });\n'
        + '            const stream = options.llm.stream(markGatewayChannel(generate));';
    return `${GATEWAY_MARKER}\n${imported}\n` + replaceOnce(source, anchor,
        anchor.replace('const stream = options.llm.stream(markGatewayChannel(generate));',
            'const stream = await prepareBiliGatewayStream(request, options.llm.stream(markGatewayChannel(generate)));'));
}

function syntaxCheck(path) {
    const linker = /\/linker64$/.test(process.execPath);
    const node = linker ? join(process.env.PREFIX || dirname(dirname(process.argv[0])), 'bin/node') : process.execPath;
    const args = linker ? [node, '--check', path] : ['--check', path];
    const result = spawnSync(process.execPath, args, {
        encoding: 'utf8', timeout: 6_000, env: { ...process.env, NODE_OPTIONS: '' },
    });
    if (result.error || result.status !== 0) {
        throw new Error('syntax check failed: ' + String(result.error?.message || result.stderr).slice(0, 400));
    }
}

function prepareFile(path, text, mode) {
    const temp = path.replace(/\.(?:mjs|js)$/, '') + '.dsh-' + randomBytes(6).toString('hex') + '.mjs';
    writeFileSync(temp, text, { flag: 'wx', mode });
    try { chmodSync(temp, mode); syntaxCheck(temp); return temp; }
    catch (error) { unlinkSync(temp); throw error; }
}

export function repairPackage(root, bridgeSource = readFileSync(BRIDGE_SOURCE, 'utf8')) {
    root = realpathSync(root);
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    if (pkg.name !== 'dsh-providers-hub') throw new Error('wrong package');
    if (pkg.version !== VERSION) return { status: 'unsupported-version', version: pkg.version };
    const lib = join(root, 'lib');
    if (lstatSync(lib).isSymbolicLink() || !inside(root, realpathSync(lib))) {
        throw new Error('refusing a symlinked lib directory');
    }
    for (const name of ['openai-compat.js', 'llm-error-compat.js', 'llm-register-compat.js',
        'openai-gateway/channel.js', 'openai-gateway/runtime.js', 'openai-gateway/server.js']) {
        if (!existsSync(join(lib, name))) throw new Error('missing bridge dependency: ' + name);
    }
    const file = join(root, 'lib/today-adapter.js');
    const ledgerFile = join(root, 'lib/llm-register-compat.js');
    const gatewayFile = join(root, 'lib/openai-gateway/server.js');
    if (lstatSync(dirname(gatewayFile)).isSymbolicLink() || !inside(root, realpathSync(dirname(gatewayFile)))) {
        throw new Error('refusing a symlinked gateway directory');
    }
    const bridge = join(root, 'lib', BRIDGE_NAME);
    if (lstatSync(file).isSymbolicLink() || lstatSync(ledgerFile).isSymbolicLink()
        || lstatSync(gatewayFile).isSymbolicLink()
        || (existsSync(bridge) && lstatSync(bridge).isSymbolicLink())) {
        throw new Error('refusing a symlinked source file');
    }
    const original = readFileSync(file, 'utf8');
    const next = patchedTodaySource(original);
    const ledgerOriginal = readFileSync(ledgerFile, 'utf8');
    const ledgerNext = patchedLedgerSource(ledgerOriginal);
    const gatewayOriginal = readFileSync(gatewayFile, 'utf8');
    const gatewayNext = patchedGatewaySource(gatewayOriginal);
    const beforeSha = SHA(original);
    const previousBridge = existsSync(bridge) ? readFileSync(bridge, 'utf8') : undefined;
    if (next === original && ledgerNext === ledgerOriginal && gatewayNext === gatewayOriginal && previousBridge === bridgeSource) {
        return { status: 'already', version: VERSION };
    }
    const mode = lstatSync(file).mode & 0o777;
    const temps = [];
    try {
        // Every module must parse before any live file is changed.
        const bridgeTemp = prepareFile(bridge, bridgeSource, mode); temps.push(bridgeTemp);
        const sourceTemp = prepareFile(file, next, mode); temps.push(sourceTemp);
        const ledgerMode = lstatSync(ledgerFile).mode & 0o777;
        const ledgerTemp = prepareFile(ledgerFile, ledgerNext, ledgerMode); temps.push(ledgerTemp);
        const gatewayMode = lstatSync(gatewayFile).mode & 0o777;
        const gatewayTemp = prepareFile(gatewayFile, gatewayNext, gatewayMode); temps.push(gatewayTemp);
        if (SHA(readFileSync(file, 'utf8')) !== beforeSha
            || readFileSync(ledgerFile, 'utf8') !== ledgerOriginal
            || readFileSync(gatewayFile, 'utf8') !== gatewayOriginal
            || (existsSync(bridge) ? readFileSync(bridge, 'utf8') : undefined) !== previousBridge) {
            throw new Error('plugin changed during repair; retry on next start');
        }
        if (original !== next) {
            const backup = `${file}.dsh-before-bili-today-${beforeSha.slice(0, 16)}.bak`;
            if (!existsSync(backup)) writeFileSync(backup, original, { flag: 'wx', mode });
            if (SHA(readFileSync(backup, 'utf8')) !== beforeSha) throw new Error('backup verification failed');
        }
        if (ledgerOriginal !== ledgerNext) {
            const backup = `${ledgerFile}.dsh-before-bili-today-${SHA(ledgerOriginal).slice(0, 16)}.bak`;
            if (!existsSync(backup)) writeFileSync(backup, ledgerOriginal, { flag: 'wx', mode: ledgerMode });
            if (readFileSync(backup, 'utf8') !== ledgerOriginal) throw new Error('ledger backup verification failed');
        }
        if (gatewayOriginal !== gatewayNext) {
            const backup = `${gatewayFile}.dsh-before-bili-today-${SHA(gatewayOriginal).slice(0, 16)}.bak`;
            if (!existsSync(backup)) writeFileSync(backup, gatewayOriginal, { flag: 'wx', mode: gatewayMode });
            if (readFileSync(backup, 'utf8') !== gatewayOriginal) throw new Error('gateway backup verification failed');
        }
        if (previousBridge !== undefined && previousBridge !== bridgeSource) {
            const backup = `${bridge}.${SHA(previousBridge).slice(0, 16)}.bak`;
            if (!existsSync(backup)) writeFileSync(backup, previousBridge, { flag: 'wx', mode });
        }
        // Installing the bridge first makes interruption before the adapter rename harmless.
        renameSync(bridgeTemp, bridge);
        if (SHA(readFileSync(file, 'utf8')) !== beforeSha) {
            throw new Error('plugin changed before adapter rename; retry on next start');
        }
        renameSync(sourceTemp, file);
        if (readFileSync(ledgerFile, 'utf8') !== ledgerOriginal) {
            throw new Error('ledger changed before rename; retry on next start');
        }
        renameSync(ledgerTemp, ledgerFile);
        if (readFileSync(gatewayFile, 'utf8') !== gatewayOriginal) {
            throw new Error('gateway changed before rename; retry on next start');
        }
        renameSync(gatewayTemp, gatewayFile);
        return { status: 'patched', version: VERSION, beforeSha, afterSha: SHA(next) };
    } finally {
        for (const path of temps) { try { unlinkSync(path); } catch {} }
    }
}

function discoverPackages(nodeModules, home) {
    const found = new Set(), visited = new Set();
    function visit(path) {
        if (!existsSync(path)) return;
        const real = realpathSync(path);
        if (!inside(home, real) || visited.has(real)) return;
        if (visited.size >= 30_000) throw new Error('profile package scan bound exceeded');
        visited.add(real);
        if (existsSync(join(real, 'package.json'))) {
            try {
                if (JSON.parse(readFileSync(join(real, 'package.json'), 'utf8')).name === 'dsh-providers-hub') {
                    found.add(real); return;
                }
            } catch { /* other packages are unrelated */ }
            visit(join(real, 'node_modules'));
            return;
        }
        for (const entry of readdirSync(real, { withFileTypes: true })) {
            if ((entry.isDirectory() || entry.isSymbolicLink()) && !['.cache', '.bin', '.git'].includes(entry.name)) {
                try { visit(join(real, entry.name)); } catch (error) {
                    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
                }
            }
        }
    }
    visit(nodeModules);
    return [...found];
}

export function repairHome(home, profile = 'web') {
    if (!/^[a-zA-Z0-9_-]+$/.test(profile)) throw new Error('invalid profile');
    const canonical = realpathSync(resolve(home));
    const packages = discoverPackages(join(canonical, '.dsh/profiles', profile, 'node_modules'), canonical);
    const bridgeSource = readFileSync(BRIDGE_SOURCE, 'utf8');
    const results = packages.map(root => {
        try { return { package: 'dsh-providers-hub', ...repairPackage(root, bridgeSource) }; }
        catch (error) { return { package: 'dsh-providers-hub', status: 'error', reason: String(error.message).slice(0, 500) }; }
    });
    return { profile, packages: results, errorCount: results.filter(result => result.status === 'error').length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const args = process.argv.slice(2);
        if (args[0] !== '--repair-home' || !args[1]
            || (args.length > 2 && (args[2] !== '--profile' || !args[3])) || args.length > 4) {
            throw new Error('usage: bili-today-android-compat.mjs --repair-home <HOME> [--profile web]');
        }
        const result = repairHome(args[1], args[3] ?? 'web');
        console.log(JSON.stringify(result));
        if (result.errorCount) process.exitCode = 1;
    } catch (error) { console.error('bili_today compatibility: ' + String(error.message)); process.exitCode = 1; }
}
