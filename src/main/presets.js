'use strict';

const crypto = require('crypto');
const { readJson, writeJson, isPlainObject } = require('./fsutil');
const { isValidAccountId } = require('./nicknames');
const { isValidProfileName } = require('./profiles');
const { parseRam } = require('../shared/ram');
const { isVpnId } = require('./vpn-store');

// Launch presets: what a client does by itself once it opens for an account. Stored in the
// launcher's own folder; the client is handed one preset at launch (see toClientPreset).

const MAX_PRESETS = 50;
const MAX_NAME = 40;
const PRESET_ID = /^[a-z0-9]{8,24}$/;
const INTERNAL_NAME = /^[A-Za-z0-9_-]{1,80}$/;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);

const WORLD_MODES = ['keep', 'world', 'members', 'free'];
const DELAYS = ['random', 'none'];
const BREAKS = ['keep', 'off', 'normal', 'short'];
const WHEN_STOPPED = ['logout-close', 'logout', 'stay'];
const STOP_AFTER = [0, 60, 120, 180, 240, 360, 480];
// direct: no connection of its own (the launcher-wide proxy setting applies, if there is one);
// proxy: the preset's own SOCKS proxy; vpn: a WireGuard config run by the bundled helper.
const CONNECTIONS = ['direct', 'proxy', 'vpn'];
// script: start one script; schedule: run a rotation of scripts, with timed jobs cutting in.
const MODES = ['script', 'schedule'];

// Schedules. A step's or job's run time of 0 means "until the script stops by itself".
const MAX_STEPS = 10;
const MAX_JOBS = 5;
const STEP_MINUTES = [0, 15, 30, 45, 60, 90, 120, 180, 240, 360, 480];
const JOB_EVERY = [30, 60, 120, 180, 240, 360, 480, 720, 1440];
const JOB_MINUTES = [0, 10, 15, 20, 30, 45, 60, 90, 120];
// When a job first runs: -1 is one full interval after the schedule starts, 0 straight away.
const JOB_FIRST = [-1, 0, 15, 30, 60, 120, 240];
const JOB_WAIT = [5, 10, 15, 30, 60];

// Play/break minute ranges handed to the client for each break choice.
const BREAK_RANGES = {
    normal: { playMinutes: { min: 45, max: 90 }, breakMinutes: { min: 5, max: 15 } },
    short: { playMinutes: { min: 20, max: 40 }, breakMinutes: { min: 2, max: 8 } }
};

const DEFAULT_PRESET = Object.freeze({
    name: 'New preset',
    script: null,
    scriptName: '',
    startAfterLogin: true,
    delay: 'random',
    autoLogin: true,
    world: { mode: 'keep', number: 302 },
    profile: 'default',
    ram: '',
    proxy: '',
    connection: 'direct',
    vpn: null,
    breaks: 'keep',
    stopAfterMinutes: 0,
    whenStopped: 'logout-close',
    mode: 'script',
    schedule: { steps: [], jobs: [], loop: true }
});

const INVISIBLE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2066-\u2069]/g;

function cleanName(value) {
    const text = typeof value === 'string' ? value.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim() : '';
    return Array.from(text).slice(0, MAX_NAME).join('').trim() || DEFAULT_PRESET.name;
}

function pick(value, allowed, fallback) {
    return allowed.includes(value) ? value : fallback;
}

function isWorldNumber(value) {
    return Number.isInteger(value) && value >= 301 && value <= 650;
}

// What a preset keeps about its WireGuard config: an id and what the UI shows. The config itself,
// with its private key, lives in the VPN store and is never part of a preset.
function normaliseVpn(value) {
    if (!isPlainObject(value) || !isVpnId(value.id)) {
        return null;
    }
    const text = (item, max) => (typeof item === 'string' ? item.replace(INVISIBLE, '').trim().slice(0, max) : '');
    return {
        id: value.id,
        name: text(value.name, 60) || 'WireGuard',
        endpoint: text(value.endpoint, 300),
        encrypted: value.encrypted === true
    };
}

// Presets saved before the connection choice existed have none: a proxy means Proxy, otherwise
// Direct. A choice without what it needs falls back to Direct.
function normaliseConnection(source, proxy, vpn) {
    const chosen = CONNECTIONS.includes(source.connection) ? source.connection : proxy ? 'proxy' : 'direct';
    if ((chosen === 'proxy' && !proxy) || (chosen === 'vpn' && !vpn)) {
        return 'direct';
    }
    return chosen;
}

function cleanText(value, max) {
    const text = typeof value === 'string' ? value.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim() : '';
    return Array.from(text).slice(0, max).join('').trim();
}

// The script part shared by steps and jobs; null when it names no valid script.
function scheduledScript(source) {
    if (!isPlainObject(source) || typeof source.script !== 'string' || !INTERNAL_NAME.test(source.script)) {
        return null;
    }
    return {
        script: source.script,
        scriptName: cleanText(source.scriptName, 80)
    };
}

function normaliseSchedule(raw) {
    const source = isPlainObject(raw) ? raw : {};
    const steps = [];
    for (const item of Array.isArray(source.steps) ? source.steps : []) {
        const base = scheduledScript(item);
        if (base && steps.length < MAX_STEPS) {
            steps.push({ ...base, minutes: STEP_MINUTES.includes(item.minutes) ? item.minutes : 60 });
        }
    }
    const jobs = [];
    for (const item of Array.isArray(source.jobs) ? source.jobs : []) {
        const base = scheduledScript(item);
        if (base && jobs.length < MAX_JOBS) {
            jobs.push({
                ...base,
                everyMinutes: JOB_EVERY.includes(item.everyMinutes) ? item.everyMinutes : 240,
                minutes: JOB_MINUTES.includes(item.minutes) ? item.minutes : 30,
                firstAfterMinutes: JOB_FIRST.includes(item.firstAfterMinutes) ? item.firstAfterMinutes : -1,
                maxWaitMinutes: JOB_WAIT.includes(item.maxWaitMinutes) ? item.maxWaitMinutes : 10
            });
        }
    }
    return { steps, jobs, loop: typeof source.loop === 'boolean' ? source.loop : true };
}

// One step in the client's Script Queue form. The client finds the script by its internal name.
function toQueueStep(item) {
    return {
        script: item.script,
        pluginName: item.scriptName || item.script,
        conditions: item.minutes > 0 ? [{ type: 'MINUTES', minutes: item.minutes }] : [],
        onFailure: 'SKIP'
    };
}

// The schedule as the client's Script Queue plan; null when it has no steps.
function toClientSchedule(schedule) {
    const s = normaliseSchedule(schedule);
    if (s.steps.length === 0) {
        return null;
    }
    return {
        loop: s.loop,
        steps: s.steps.map(toQueueStep),
        timedJobs: s.jobs.map((job) => ({
            step: toQueueStep(job),
            everyMinutes: job.everyMinutes,
            firstAfterMinutes: job.firstAfterMinutes,
            maxWaitMinutes: job.maxWaitMinutes,
            enabled: true
        }))
    };
}

function newPresetId() {
    return crypto.randomBytes(8).toString('hex');
}

function isPresetId(value) {
    return typeof value === 'string' && PRESET_ID.test(value) && !FORBIDDEN_IDS.has(value);
}

// Turns anything into a valid preset, keeping what is valid and defaulting the rest.
function normalisePreset(raw, id) {
    const source = isPlainObject(raw) ? raw : {};
    const world = isPlainObject(source.world) ? source.world : {};
    const script = typeof source.script === 'string' && INTERNAL_NAME.test(source.script) ? source.script : null;
    const ram = typeof source.ram === 'string' && source.ram !== '' && parseRam(source.ram) ? source.ram : '';
    const proxyText = typeof source.proxy === 'string' ? source.proxy.trim().slice(0, 512) : '';
    const vpn = normaliseVpn(source.vpn);
    const connection = normaliseConnection(source, proxyText, vpn);
    return {
        id: isPresetId(id) ? id : isPresetId(source.id) ? source.id : newPresetId(),
        name: cleanName(source.name),
        script,
        scriptName: script && typeof source.scriptName === 'string' ? source.scriptName.replace(INVISIBLE, '').slice(0, 80) : '',
        startAfterLogin: typeof source.startAfterLogin === 'boolean' ? source.startAfterLogin : DEFAULT_PRESET.startAfterLogin,
        delay: pick(source.delay, DELAYS, DEFAULT_PRESET.delay),
        autoLogin: typeof source.autoLogin === 'boolean' ? source.autoLogin : DEFAULT_PRESET.autoLogin,
        world: {
            mode: pick(world.mode, WORLD_MODES, 'keep'),
            number: isWorldNumber(world.number) ? world.number : DEFAULT_PRESET.world.number
        },
        profile: source.profile === 'default' || isValidProfileName(source.profile) ? source.profile : 'default',
        ram,
        proxy: connection === 'proxy' ? proxyText : '',
        connection,
        vpn: connection === 'vpn' ? vpn : null,
        breaks: pick(source.breaks, BREAKS, DEFAULT_PRESET.breaks),
        stopAfterMinutes: STOP_AFTER.includes(source.stopAfterMinutes) ? source.stopAfterMinutes : 0,
        whenStopped: pick(source.whenStopped, WHEN_STOPPED, DEFAULT_PRESET.whenStopped),
        mode: pick(source.mode, MODES, 'script'),
        schedule: normaliseSchedule(source.schedule)
    };
}

function normaliseStore(raw) {
    const source = isPlainObject(raw) ? raw : {};
    const presets = [];
    const seen = new Set();
    for (const item of Array.isArray(source.presets) ? source.presets : []) {
        if (presets.length >= MAX_PRESETS) {
            break;
        }
        const preset = normalisePreset(item);
        if (!seen.has(preset.id)) {
            seen.add(preset.id);
            presets.push(preset);
        }
    }
    const assignments = {};
    if (isPlainObject(source.assignments)) {
        for (const [accountId, presetId] of Object.entries(source.assignments)) {
            if (isValidAccountId(accountId) && seen.has(presetId)) {
                assignments[accountId] = presetId;
            }
        }
    }
    return { v: 1, presets, assignments };
}

// What the client receives in PROJECTX_LAUNCH_PRESET. Proxy, VPN, memory and the settings profile
// are applied by the launcher itself and are never part of it.
function toClientPreset(preset) {
    const p = normalisePreset(preset, preset && preset.id);
    const breaks = p.breaks === 'normal' || p.breaks === 'short'
        ? { mode: 'on', ...BREAK_RANGES[p.breaks] }
        : { mode: p.breaks };
    // A schedule takes the place of the single script; an empty one starts nothing.
    const schedule = p.mode === 'schedule' ? toClientSchedule(p.schedule) : null;
    const script = p.mode === 'schedule' ? null : p.script;
    const contract = {
        v: 1,
        name: p.name,
        script,
        startAfterLogin: Boolean(script || schedule) && p.startAfterLogin,
        startDelaySeconds: p.delay === 'random' ? { min: 10, max: 60 } : { min: 0, max: 0 },
        autoLogin: p.autoLogin,
        world: p.world.mode === 'world' ? { mode: 'world', number: p.world.number } : { mode: p.world.mode },
        breaks,
        stopAfterMinutes: p.stopAfterMinutes,
        whenStopped: p.whenStopped
    };
    if (schedule) {
        contract.schedule = schedule;
    }
    return contract;
}

// What a preset starts, for the log and the "Running now" panel.
function startsWhat(preset) {
    const p = normalisePreset(preset, preset && preset.id);
    if (p.mode === 'schedule') {
        return p.schedule.steps.length ? 'Schedule: ' + p.schedule.steps.map((step) => step.scriptName || step.script).join(', ') : null;
    }
    return p.script ? p.scriptName || p.script : null;
}

function createPresetStore({ file, log }) {
    function read() {
        const result = readJson(file);
        if (result.status === 'error') {
            log.warn('Could not read the launch presets: ' + result.error.message);
        }
        return normaliseStore(result.status === 'ok' ? result.value : null);
    }

    function write(store) {
        const clean = normaliseStore(store);
        // Owner only: a preset can hold a proxy's password.
        writeJson(file, clean, { mode: 0o600 });
        return clean;
    }

    return {
        list() {
            return read();
        },
        save(raw) {
            const store = read();
            const preset = normalisePreset(raw, raw && raw.id);
            const index = store.presets.findIndex((item) => item.id === preset.id);
            if (index >= 0) {
                store.presets[index] = preset;
            } else {
                if (store.presets.length >= MAX_PRESETS) {
                    throw new Error('You can keep up to ' + MAX_PRESETS + ' presets.');
                }
                store.presets.push(preset);
            }
            return { store: write(store), preset };
        },
        remove(presetId) {
            const store = read();
            store.presets = store.presets.filter((item) => item.id !== presetId);
            for (const [accountId, assigned] of Object.entries(store.assignments)) {
                if (assigned === presetId) {
                    delete store.assignments[accountId];
                }
            }
            return write(store);
        },
        assign(accountId, presetId) {
            const store = read();
            if (presetId === null) {
                delete store.assignments[accountId];
            } else if (store.presets.some((item) => item.id === presetId)) {
                store.assignments[accountId] = presetId;
            } else {
                throw new Error('That preset no longer exists.');
            }
            return write(store);
        },
        forAccount(accountId) {
            const store = read();
            const presetId = store.assignments[accountId];
            return presetId ? store.presets.find((item) => item.id === presetId) || null : null;
        },
        // Used when characters are deleted, so their assignments do not linger.
        // The VPN configs the presets refer to, so unused ones can be deleted.
        vpnIds() {
            return new Set(read().presets.filter((item) => item.vpn).map((item) => item.vpn.id));
        },
        unassign(accountIds) {
            const store = read();
            const targets = accountIds === 'all' ? Object.keys(store.assignments) : accountIds;
            if (!targets.some((id) => store.assignments[id])) {
                return store;
            }
            for (const id of targets) {
                delete store.assignments[id];
            }
            return write(store);
        }
    };
}

module.exports = {
    MAX_PRESETS,
    WORLD_MODES,
    DELAYS,
    BREAKS,
    WHEN_STOPPED,
    STOP_AFTER,
    CONNECTIONS,
    MODES,
    MAX_STEPS,
    MAX_JOBS,
    STEP_MINUTES,
    JOB_EVERY,
    JOB_MINUTES,
    JOB_FIRST,
    JOB_WAIT,
    DEFAULT_PRESET,
    normaliseSchedule,
    toClientSchedule,
    startsWhat,
    isPresetId,
    normalisePreset,
    normaliseStore,
    toClientPreset,
    createPresetStore
};
