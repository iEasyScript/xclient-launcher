'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parseRam } = require('../shared/ram');
const { writeFileAtomic } = require('./fsutil');
const { redactProxy } = require('./redact');
const { readNonJagexProfile } = require('./profiles');
const { findJava, probeJava, MIN_MAJOR } = require('./java-finder');

const JAVA_CHECK_TIMEOUT_MS = 15000;
const CREDENTIALS_MODE = 0o600;
const FALLBACK_HEAP = { xms: '512m', xmx: '600m', heapMb: 600 };
const MAC_OPENS = ['--add-opens=java.desktop/sun.awt=ALL-UNNAMED', '--add-opens=java.desktop/com.apple.eawt=ALL-UNNAMED'];

function isHwidDiagnostic(line) {
    return /hwid|projectx\.hwid|device id|random\.dat/i.test(line);
}

function clientLogLevel(line) {
    if (/\b(?:SEVERE|ERROR)\b|\b(?:failed|fallback)\b/i.test(line)) {
        return 'error';
    }
    if (/\b(?:WARNING|WARN)\b/i.test(line)) {
        return 'warn';
    }
    return 'info';
}

function pipeClientOutput(stream, debug, log) {
    if (!stream) {
        return;
    }
    stream.setEncoding('utf8');
    let pending = '';
    function writeLines(text, final = false) {
        const parts = (pending + text).split(/\r?\n/);
        const complete = final ? parts : parts.slice(0, -1);
        pending = final ? '' : parts[parts.length - 1];
        for (const line of complete) {
            if (line && (debug || isHwidDiagnostic(line))) {
                log[clientLogLevel(line)]('[client] ' + line);
            }
        }
    }
    stream.on('data', (text) => writeLines(text));
    stream.on('end', () => writeLines('', true));
}

function isDebug(env) {
    return env.DEBUG !== undefined && env.DEBUG !== '';
}

// The --ram launcher argument, as "--ram 2g" or "--ram=2g".
function ramFromArgv(argv) {
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--ram') {
            return typeof argv[i + 1] === 'string' && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
        }
        if (typeof arg === 'string' && arg.startsWith('--ram=')) {
            return arg.slice('--ram='.length) || null;
        }
    }
    return null;
}

// Built from the parsed number so "1.0g" and "01g" both become "1g". The JVM accepts only whole
// numbers, so a decimal such as 1.5g is passed as 1536m.
function heapValue(parsed) {
    return Number.isInteger(parsed.number) ? parsed.number + parsed.unit : Math.floor(parsed.mb) + 'm';
}

function resolveHeap(preference, cliRam, log) {
    const preferred = parseRam(preference);
    if (preferred) {
        const value = heapValue(preferred);
        return { xms: value, xmx: value, heapMb: Math.floor(preferred.mb), source: 'preference' };
    }
    if (preference !== undefined && preference !== null && preference !== '') {
        log.warn('Ignoring an invalid memory preference');
    }
    const fromCli = parseRam(cliRam);
    if (fromCli) {
        const value = heapValue(fromCli);
        return { xms: value, xmx: value, heapMb: Math.floor(fromCli.mb), source: 'command line' };
    }
    return { ...FALLBACK_HEAP, source: 'default' };
}

function softMaxHeapMb(heapMb) {
    return typeof heapMb === 'number' && heapMb > 0 ? Math.min(500, Math.floor(heapMb)) : 500;
}

// Turns the proxy field into the URI form the client accepts.
function buildProxyUri(text) {
    const value = typeof text === 'string' ? text.trim() : '';
    if (!value) {
        return null;
    }
    if (value.includes('://')) {
        return value;
    }
    const parts = value.split(':');
    if (parts.length === 2) {
        return 'socks5://' + parts[0] + ':' + parts[1];
    }
    if (parts.length >= 4) {
        const user = encodeURIComponent(parts[2]);
        const password = encodeURIComponent(parts.slice(3).join(':'));
        return 'socks5://' + user + ':' + password + '@' + parts[0] + ':' + parts[1];
    }
    return 'socks5://' + value;
}

function buildLaunchArgs({ platform, heap, jarPath, normal, proxyUri, profile, hwidAgentPath = null }) {
    const args = [];
    if (platform === 'darwin') {
        args.push(...MAC_OPENS);
    }
    args.push('-Xms' + heap.xms, '-Xmx' + heap.xmx);
    args.push(
        '-XX:SoftMaxHeapSize=' + softMaxHeapMb(heap.heapMb) + 'm',
        '-XX:+UseZGC',
        '-XX:+ZUncommit',
        '-XX:ZUncommitDelay=30',
        '-XX:+UseStringDedup',
        '-Xss512k',
        '-XX:+IgnoreUnrecognizedVMOptions'
    );
    if (hwidAgentPath) {
        args.push('-Dprojectx.hwid.spoof=true', '-javaagent:' + hwidAgentPath);
    }
    args.push('-jar', jarPath);
    if (normal) {
        args.push('-clean-jagex-launcher');
    }
    if (proxyUri) {
        args.push('-proxy=' + proxyUri);
    }
    if (profile) {
        args.push('-profile=' + profile);
    }
    return args;
}

// The game expects this name for a character that has never chosen one.
const UNNAMED_CHARACTER = 'Not set';

function characterName(character) {
    return typeof character.displayName === 'string' && character.displayName.trim() ? character.displayName : UNNAMED_CHARACTER;
}

// Inherited variables pass through unchanged unless this launch sets its own value. A launch
// without a preset clears any inherited one, so a client never acts on a stale preset. The status
// file is where the client's Script Queue reports what it is doing, for "Running now".
function buildEnv(baseEnv, token, character, clientPreset, statusFile = null) {
    const env = { ...baseEnv };
    delete env.PROJECTX_LAUNCH_PRESET;
    delete env.PROJECTX_STATUS_FILE;
    if (clientPreset) {
        env.PROJECTX_LAUNCH_PRESET = JSON.stringify(clientPreset);
    }
    if (statusFile) {
        env.PROJECTX_STATUS_FILE = statusFile;
    }
    if (token) {
        env.PROJECTX_ACCOUNT_TOKEN = token;
    }
    if (character && character.accountId && character.sessionId) {
        env.JX_CHARACTER_ID = String(character.accountId);
        env.JX_SESSION_ID = String(character.sessionId);
        env.JX_DISPLAY_NAME = characterName(character);
    }
    return env;
}

function oneLine(value) {
    return value === undefined || value === null ? '' : String(value).replace(/[\r\n]/g, '');
}

function credentialsText(character, date = new Date()) {
    return [
        '#Do not share this file with anyone',
        '#' + date.toString(),
        'JX_CHARACTER_ID=' + oneLine(character.accountId),
        'JX_SESSION_ID=' + oneLine(character.sessionId),
        'JX_REFRESH_TOKEN=',
        'JX_DISPLAY_NAME=' + oneLine(characterName(character)),
        'JX_ACCESS_TOKEN='
    ].join('\n') + '\n';
}

function javaDownloadUrl(platform, arch) {
    const os = { win32: 'windows', darwin: 'mac', linux: 'linux' }[platform];
    if (!os) {
        return 'https://adoptium.net/temurin/';
    }
    const cpu = arch === 'arm64' ? 'aarch64' : 'x64';
    return 'https://adoptium.net/temurin/releases/?os=' + os + '&arch=' + cpu + '&package=jdk&version=17&mode=filter';
}

// Whether "java" on PATH runs. The launch itself uses findJava, which also looks elsewhere.
async function checkJava(spawnFn, timeoutMs = JAVA_CHECK_TIMEOUT_MS) {
    return (await probeJava(spawnFn, 'java', timeoutMs)).ok;
}

function createLauncher(deps) {
    const {
        paths,
        settings = null,
        ensureHwidAgent = null,
        log,
        spawn,
        dialog,
        openExternal,
        readToken,
        accounts,
        presets = null,
        toClientPreset = null,
        startsWhat = null,
        running = null,
        statusDir = null,
        vpn = null,
        env = process.env,
        argv = process.argv,
        platform = process.platform,
        arch = process.arch,
        now = () => new Date()
    } = deps;

    const debug = isDebug(env);

    async function promptForJava(olderMajor) {
        const tooOld = typeof olderMajor === 'number';
        try {
            const { response } = await dialog.showMessageBox({
                type: 'error',
                title: tooOld ? 'Newer Java Needed' : 'Java Not Found',
                message: tooOld
                    ? 'Java ' + olderMajor + ' is installed, but Project X needs Java ' + MIN_MAJOR + ' or newer.'
                    : 'A Java Development Kit (JDK) is required to run Project X.',
                detail: tooOld
                    ? 'Would you like to download Java ' + MIN_MAJOR + ' now? It can be installed alongside the one you have.'
                    : 'Java ' + MIN_MAJOR + ' or newer is needed. If you have just installed it, close the launcher and open it again, or restart your PC. Would you like to download it now?',
                buttons: ['Yes, Download JDK', 'Cancel'],
                defaultId: 0,
                cancelId: 1
            });
            if (response === 0) {
                await openExternal(javaDownloadUrl(platform, arch));
            }
        } catch (err) {
            log.warn('Could not show the Java prompt: ' + err.message);
        }
    }

    function spawnClient(executable, args, childEnv, captureHwidOutput = false) {
        const child = spawn(executable, args, {
            detached: true,
            stdio: debug || captureHwidOutput ? ['ignore', 'pipe', 'pipe'] : 'ignore',
            windowsHide: !debug,
            env: childEnv
        });
        child.on('error', (err) => {
            log.error('Error running jar: ' + err.message);
            try {
                dialog.showErrorBox('Error running jar!', err.message);
            } catch (_) {
                // no UI available
            }
        });
        child.on('exit', (code) => log.info('Client exited with code ' + code));
        if (debug || captureHwidOutput) {
            pipeClientOutput(child.stdout, debug, log);
            pipeClientOutput(child.stderr, debug, log);
        }
        child.unref();
        return child;
    }

    async function start({ version, ram, proxy, normal, character, profile, preset = null, label = null }) {
        const jarPath = paths.jarPath(version);
        if (!fs.existsSync(jarPath)) {
            return { ok: false, error: 'Client ' + version + ' is not installed.' };
        }
        const useVpn = Boolean(preset && preset.connection === 'vpn' && preset.vpn);
        if (useVpn && !vpn) {
            return { ok: false, error: 'VPN presets are not available in this copy of the launcher.' };
        }
        if (character) {
            try {
                writeFileAtomic(paths.credentialsFile, credentialsText(character, now()), { mode: CREDENTIALS_MODE });
            } catch (err) {
                log.error('Could not write credentials.properties: ' + err.message);
                return { ok: false, error: 'Could not write the Jagex login for the client: ' + err.message };
            }
        }
        const heap = resolveHeap(ram, ramFromArgv(argv), log);
        log.info('Client memory from ' + heap.source + ': ' + heap.xmx);

        const spoofHardwareIds = Boolean(settings && settings.read().spoof_hardware_ids === true);
        let hwidAgentPath = null;
        if (spoofHardwareIds) {
            if (typeof ensureHwidAgent !== 'function') {
                return { ok: false, error: 'Hardware ID spoofing is enabled, but the launcher cannot prepare the HWID agent.' };
            }
            const agent = await ensureHwidAgent(version);
            if (!agent || !agent.ok || !agent.path) {
                return { ok: false, error: 'Hardware ID spoofing is enabled, but the HWID agent could not be downloaded: '
                    + (agent && agent.error ? agent.error : 'agent unavailable') };
            }
            hwidAgentPath = agent.path;
            log.info('HWID agent enabled for client ' + version);
        }

        const java = await findJava({ spawn, platform, env, log });
        if (!java.found) {
            log.info('Java check: not found' + (java.olderMajor !== null ? ' (only Java ' + java.olderMajor + ')' : ''));
            await promptForJava(java.olderMajor === null ? undefined : java.olderMajor);
            return { ok: false, silent: true, error: 'Java was not found.' };
        }
        log.info('Java check: found' + (java.major !== null ? ' Java ' + java.major : '') + (java.source === 'PATH' ? ' on PATH' : ' at ' + java.command));
        const executable = platform === 'win32' ? java.windowed : java.command;

        // A VPN preset's client goes through its own helper's local SOCKS5 proxy, exactly as a
        // proxy preset would. Started only once Java is known to be there.
        let lease = null;
        let proxyUri = buildProxyUri(proxy);
        if (useVpn) {
            const acquired = await vpn.acquire(preset.vpn.id, preset.name);
            if (!acquired.ok) {
                return { ok: false, error: 'The VPN for "' + preset.name + '" could not start. ' + acquired.error };
            }
            lease = acquired.lease;
            proxyUri = lease.proxyUri;
        }
        const args = buildLaunchArgs({ platform, heap, jarPath, normal, proxyUri, profile, hwidAgentPath });

        const token = readToken();
        if (token) {
            log.info('Launching client signed in to Project X');
        }
        const printable = args.map((arg) => (arg.startsWith('-proxy=') ? '-proxy=' + redactProxy(proxyUri) : arg));
        log.info('Launching: ' + executable + ' ' + printable.join(' '));
        const clientPreset = preset && toClientPreset ? toClientPreset(preset) : null;
        const starts = preset && startsWhat ? startsWhat(preset) : preset ? preset.scriptName || preset.script : null;
        if (clientPreset) {
            log.info('Launch preset "' + clientPreset.name + '": ' + (clientPreset.startAfterLogin && starts ? 'starts ' + starts : 'nothing to start'));
        }
        const statusFile = statusDir && running ? path.join(statusDir, 'client-' + crypto.randomBytes(6).toString('hex') + '.json') : null;
        try {
            const child = spawnClient(executable, args, buildEnv(env, token, character, clientPreset, statusFile), Boolean(hwidAgentPath));
            if (lease) {
                lease.attach(child);
            }
            if (running) {
                running.add(child, {
                    label: label || (character ? characterName(character) : 'Normal account'),
                    accountId: character ? String(character.accountId) : null,
                    presetName: preset ? preset.name : null,
                    scriptName: starts || null,
                    statusFile
                });
            }
        } catch (err) {
            if (lease) {
                lease.release();
            }
            log.error('Error running jar: ' + err.message);
            dialog.showErrorBox('Error running jar!', err.message);
            return { ok: false, silent: true, error: err.message };
        }
        return { ok: true };
    }

    // An account's preset, if it has one; its memory, connection and settings profile take the
    // place of the launcher-wide ones wherever the preset sets them.
    function presetFor(accountId) {
        if (!presets) {
            return null;
        }
        try {
            return presets.forAccount(accountId);
        } catch (err) {
            log.warn('Could not read the launch preset: ' + err.message);
            return null;
        }
    }

    async function launchJagex({ accountId, version, ram, proxy, label }) {
        const character = accounts.findById(accountId);
        if (!character) {
            return { ok: false, error: 'That Jagex account could not be found. Pick an account and try again.' };
        }
        if (!character.sessionId) {
            return { ok: false, error: 'That Jagex account has no saved sign-in. Use "Add Accounts" to sign in again.' };
        }
        const preset = presetFor(accountId);
        const savedProfile = typeof character.profile === 'string' && character.profile ? character.profile : null;
        const presetProfile = preset && preset.profile && preset.profile !== 'default' ? preset.profile : null;
        return start({
            version,
            ram: preset && preset.ram ? preset.ram : ram,
            proxy: preset && preset.connection === 'proxy' && preset.proxy ? preset.proxy : proxy,
            normal: false,
            character,
            profile: presetProfile || savedProfile,
            preset,
            label
        });
    }

    async function launchNormal({ version, ram, proxy }) {
        const saved = readNonJagexProfile(paths.nonJagexProfileFile, log);
        const profile = saved && saved !== 'default' ? saved : null;
        return start({ version, ram, proxy, normal: true, character: null, profile });
    }

    return { launchJagex, launchNormal };
}

module.exports = {
    FALLBACK_HEAP,
    UNNAMED_CHARACTER,
    heapValue,
    MAC_OPENS,
    isDebug,
    ramFromArgv,
    resolveHeap,
    softMaxHeapMb,
    buildProxyUri,
    buildLaunchArgs,
    buildEnv,
    credentialsText,
    javaDownloadUrl,
    checkJava,
    createLauncher
};
