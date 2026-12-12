'use strict';

const crypto = require('crypto');
const os = require('os');
const { readJson, writeJson, isPlainObject } = require('./fsutil');
const { request } = require('./http');

// "Start clients from the website": off until the player turns it on. While it is on and the
// launcher is open, the site is told which presets can be started here, and is asked whether to
// start one. A preset is started exactly as the Launch button would, for the account it is
// assigned to. The site gets this computer's name and the presets' names (with the player's own
// nickname for the account), under ids that mean nothing outside this launcher: never an account
// id, a character name or a login.

const DEFAULT_POLL_SECONDS = 15;
// After an answer that will not change soon (no membership, signed out) or a failure.
const SLOW_POLL_MS = 5 * 60 * 1000;
const RETRY_MS = 60 * 1000;
// Two clients must not open at once: each reads the saved Jagex login as it starts.
const GAP_MS = 25 * 1000;
const MAX_ITEMS = 50;
const MAX_NAME = 60;
const MAX_SEEN = 200;
const DEVICE_ID = /^[a-f0-9]{32}$/;
const START_ID = /^[a-z0-9]{10,40}$/;

// Cut without leaving half of a surrogate pair at the end.
function cut(text, max) {
    return text.length <= max ? text : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '').trim();
}

// Stable for this launcher, and no use to anybody else.
function startId(deviceId, accountId, presetId) {
    return crypto.createHmac('sha256', deviceId).update(accountId + ':' + presetId).digest('hex').slice(0, 24);
}

// What can be started: each account that has a preset. Accounts with the same preset and no
// nickname are told apart by a number.
function startableItems({ store, accounts, nicknames, deviceId }) {
    const items = [];
    const unnamed = new Map();
    for (const [accountId, presetId] of Object.entries(store.assignments)) {
        const preset = store.presets.find((item) => item.id === presetId);
        const character = accounts.findById(accountId);
        if (!preset || !character || !character.sessionId) {
            continue;
        }
        let who = nicknames[accountId] || '';
        if (!who) {
            const count = (unnamed.get(presetId) || 0) + 1;
            unnamed.set(presetId, count);
            who = count > 1 ? 'account ' + count : '';
        }
        items.push({
            id: startId(deviceId, accountId, presetId),
            name: cut(preset.name + (who ? ' (' + who + ')' : ''), MAX_NAME),
            accountId,
            label: nicknames[accountId] || undefined
        });
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    return items.slice(0, MAX_ITEMS);
}

function createWebsiteStart(deps) {
    const {
        file,
        siteUrl,
        fetch,
        readToken,
        presets,
        accounts,
        nicknames,
        settings,
        client,
        launcher,
        running,
        log,
        onChange = () => {},
        computerName = () => os.hostname(),
        now = () => Date.now(),
        sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        setTimer = setTimeout,
        clearTimer = clearTimeout
    } = deps;

    let saved = load();
    let timer = null;
    let polling = false;
    let state = 'off';
    let message = '';
    let acks = [];
    let lastLaunchAt = 0;
    // Starts already taken on, so one handed over twice is never run twice.
    const seen = [];
    let queue = Promise.resolve();

    function load() {
        const result = readJson(file);
        const value = result.status === 'ok' && isPlainObject(result.value) ? result.value : {};
        return {
            enabled: value.enabled === true,
            deviceId: typeof value.deviceId === 'string' && DEVICE_ID.test(value.deviceId) ? value.deviceId : crypto.randomBytes(16).toString('hex')
        };
    }

    function view() {
        return { enabled: saved.enabled, state, message };
    }

    function setState(next, text = '') {
        if (next === state && text === message) {
            return;
        }
        state = next;
        message = text;
        try {
            onChange(view());
        } catch (err) {
            log.warn('Could not report the website start state: ' + err.message);
        }
    }

    function plan(ms) {
        clearTimer(timer);
        timer = null;
        if (saved.enabled) {
            timer = setTimer(() => {
                poll().catch((err) => log.warn('Checking for website starts failed: ' + err.message));
            }, ms);
            if (timer && typeof timer.unref === 'function') {
                timer.unref();
            }
        }
    }

    function items() {
        let names = {};
        try {
            names = nicknames.getNicknames();
        } catch (_) {
            // the preset names alone will do
        }
        return startableItems({ store: presets.list(), accounts, nicknames: names, deviceId: saved.deviceId });
    }

    async function poll() {
        if (!saved.enabled || polling) {
            return;
        }
        const token = readToken();
        if (!token) {
            setState('signed-out', 'Sign in to Project X to use this.');
            plan(RETRY_MS);
            return;
        }
        polling = true;
        let next = RETRY_MS;
        try {
            const sending = acks.slice(0, 20);
            const response = await request(fetch, siteUrl + '/api/v1/launcher/remote', {
                method: 'POST',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify({
                    deviceId: saved.deviceId,
                    name: cut(String(computerName() || '').trim() || 'My computer', MAX_NAME),
                    presets: items().map((item) => ({ id: item.id, name: item.name })),
                    acks: sending
                })
            });
            const body = response.body;
            if (response.status === 200 && body && Array.isArray(body.starts)) {
                acks = acks.filter((ack) => !sending.includes(ack));
                const seconds = Number.isFinite(body.pollSeconds) ? Math.min(300, Math.max(10, body.pollSeconds)) : DEFAULT_POLL_SECONDS;
                next = seconds * 1000;
                setState('on');
                if (saved.enabled) {
                    take(body.starts);
                }
            } else if (response.status === 403) {
                setState('members-only', body && typeof body.message === 'string' ? body.message.slice(0, 200) : 'Starting clients from the website is a membership perk.');
                next = SLOW_POLL_MS;
            } else if (response.status === 401) {
                setState('signed-out', 'Sign in to Project X to use this.');
                next = SLOW_POLL_MS;
            } else {
                throw new Error('HTTP ' + response.status);
            }
        } catch (err) {
            log.info('Could not check for website starts: ' + err.message);
            setState('offline', 'The website could not be reached. Trying again shortly.');
        } finally {
            polling = false;
            plan(next);
        }
    }

    function take(starts) {
        for (const start of starts.slice(0, 5)) {
            if (!start || typeof start.id !== 'string' || !START_ID.test(start.id) || seen.includes(start.id)) {
                continue;
            }
            seen.push(start.id);
            if (seen.length > MAX_SEEN) {
                seen.shift();
            }
            queue = queue.then(() => run(start)).catch((err) => log.warn('A website start failed: ' + err.message));
        }
    }

    async function run(start) {
        const result = await startOne(start.presetId);
        log.info('Website start: ' + (result.ok ? 'done' : 'failed, ' + result.error));
        acks.push({ id: start.id, ok: result.ok, ...(result.ok ? {} : { message: cut(result.error, 200) }) });
        // Tell the site now rather than at the next check.
        plan(0);
    }

    async function startOne(id) {
        if (!saved.enabled) {
            return { ok: false, error: 'Starting from the website was turned off.' };
        }
        const item = items().find((entry) => entry.id === id);
        if (!item) {
            return { ok: false, error: 'That preset is no longer set for an account here.' };
        }
        if (running.list().some((entry) => entry.accountId === item.accountId)) {
            return { ok: false, error: 'That account already has a client open.' };
        }
        try {
            const version = await readyVersion();
            const wait = lastLaunchAt + GAP_MS - now();
            if (wait > 0) {
                await sleep(wait);
            }
            // Getting here can take a while (a download, the gap), so ask again.
            if (!saved.enabled) {
                return { ok: false, error: 'Starting from the website was turned off.' };
            }
            const options = settings.read();
            lastLaunchAt = now();
            const result = await launcher.launchJagex({
                accountId: item.accountId,
                version,
                ram: options.client_ram,
                proxy: typeof options.proxyip === 'string' ? options.proxyip.trim().slice(0, 512) : '',
                label: item.label
            });
            return result.ok ? { ok: true } : { ok: false, error: result.error || 'The client could not be started.' };
        } catch (err) {
            return { ok: false, error: err.message || 'The client could not be started.' };
        }
    }

    // The current client version, downloaded if it is missing.
    async function readyVersion() {
        const current = await client.resolve();
        if (!current.ok) {
            throw new Error(current.error || 'The client version could not be found.');
        }
        if (!client.listInstalled().includes('projectx-' + current.version + '.jar')) {
            const result = await client.download(current.version, () => {});
            if (!result.ok) {
                throw new Error('The client could not be downloaded: ' + result.error);
            }
        }
        return current.version;
    }

    // Takes this launcher off the Control Panel; it would drop off by itself after a minute.
    async function forget() {
        const token = readToken();
        if (!token) {
            return;
        }
        try {
            await request(fetch, siteUrl + '/api/v1/launcher/remote?deviceId=' + saved.deviceId, {
                method: 'DELETE',
                headers: { Authorization: 'Bearer ' + token }
            }, { read: 'none' });
        } catch (err) {
            log.info('Could not take this launcher off the Control Panel: ' + err.message);
        }
    }

    return {
        view,
        poll,
        forget,
        idle: () => queue,
        begin() {
            if (saved.enabled) {
                setState('connecting');
                plan(0);
            }
        },
        setEnabled(enabled) {
            if (enabled === saved.enabled) {
                return view();
            }
            const next = { ...saved, enabled };
            writeJson(file, { v: 1, ...next });
            saved = next;
            log.info('Starting clients from the website: ' + (enabled ? 'on' : 'off'));
            if (enabled) {
                setState('connecting');
                plan(0);
            } else {
                plan(0);
                setState('off');
                forget();
            }
            return view();
        }
    };
}

module.exports = { GAP_MS, startId, startableItems, createWebsiteStart };
