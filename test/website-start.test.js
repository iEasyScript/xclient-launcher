'use strict';

const fs = require('fs');
const path = require('path');
const { createWebsiteStart, startableItems, GAP_MS } = require('../src/main/website-start');
const { createPresetStore } = require('../src/main/presets');
const { makeTempDir, cleanupTempDirs, makeLog, jsonResponse, makeFetch, networkError, readJsonFile } = require('./helpers');

afterAll(cleanupTempDirs);

const TOKEN = 'px_secret_token';

function setup(answer = () => jsonResponse(200, { starts: [], pollSeconds: 15 }), over = {}) {
    const dir = makeTempDir();
    const log = makeLog();
    const presets = createPresetStore({ file: path.join(dir, 'presets.json'), log });
    const mining = presets.save({ name: 'Mining' }).preset;
    const fishing = presets.save({ name: 'Fishing' }).preset;
    presets.assign('1111', mining.id);
    presets.assign('2222', mining.id);
    presets.assign('3333', fishing.id);
    const characters = {
        1111: { accountId: '1111', displayName: 'Real Name One', sessionId: 'sess-one' },
        2222: { accountId: '2222', displayName: 'Real Name Two', sessionId: 'sess-two' },
        3333: { accountId: '3333', displayName: 'Real Name Three', sessionId: '' }
    };
    const fetch = makeFetch(answer);
    const launches = [];
    const sleeps = [];
    const open = [];
    const timers = [];
    const changes = [];
    let clock = 1000000;
    const deps = {
        file: path.join(dir, 'website-start.json'),
        siteUrl: 'https://site.test',
        fetch,
        readToken: () => TOKEN,
        presets,
        accounts: { findById: (id) => characters[id] || null },
        nicknames: { getNicknames: () => ({ 2222: 'Alt' }) },
        settings: { read: () => ({ client_ram: '2g', proxyip: ' 1.2.3.4:80 ' }) },
        client: {
            resolve: async () => ({ ok: true, version: '2.50.0' }),
            listInstalled: () => ['projectx-2.50.0.jar'],
            download: jest.fn(async () => ({ ok: true }))
        },
        launcher: { launchJagex: async (options) => { launches.push(options); return { ok: true }; } },
        running: { list: () => open },
        log,
        onChange: (view) => changes.push(view),
        computerName: () => 'DESKTOP-1',
        now: () => clock,
        sleep: async (ms) => { sleeps.push(ms); clock += ms; },
        // Timers never fire by themselves here; the tests call poll().
        setTimer: (_fn, ms) => { timers.push(ms); return {}; },
        clearTimer: () => {},
        ...over
    };
    return { service: createWebsiteStart(deps), deps, fetch, launches, sleeps, open, timers, changes, log };
}

const bodyOf = (call) => JSON.parse(call.options.body);
const itemNamed = (call, name) => bodyOf(call).presets.find((item) => item.name === name).id;

describe('starting clients from the website', () => {
    test('is off until it is turned on, and asks the site nothing while off', async () => {
        const t = setup();
        t.service.begin();
        await t.service.poll();
        expect(t.service.view()).toEqual({ enabled: false, state: 'off', message: '' });
        expect(t.fetch.calls).toHaveLength(0);
        expect(t.timers).toHaveLength(0);
    });

    test('remembers the choice and keeps its device id', () => {
        const t = setup();
        t.service.setEnabled(true);
        const saved = readJsonFile(t.deps.file);
        expect(saved).toEqual({ v: 1, enabled: true, deviceId: expect.stringMatching(/^[a-f0-9]{32}$/) });
        const again = createWebsiteStart(t.deps);
        expect(again.view().enabled).toBe(true);
        again.setEnabled(false);
        expect(readJsonFile(t.deps.file)).toEqual({ ...saved, enabled: false });
    });

    test('sends names only: no account id, character name, session or token in the body', async () => {
        const t = setup();
        t.service.setEnabled(true);
        await t.service.poll();
        const [call] = t.fetch.calls;
        expect(call.url).toBe('https://site.test/api/v1/launcher/remote');
        expect(call.options.headers.Authorization).toBe('Bearer ' + TOKEN);
        const body = bodyOf(call);
        // The third account has no saved sign-in, so it could not be started.
        expect(body.presets.map((item) => item.name)).toEqual(['Mining', 'Mining (Alt)']);
        expect(body.presets.every((item) => /^[a-f0-9]{24}$/.test(item.id))).toBe(true);
        expect(body.name).toBe('DESKTOP-1');
        for (const secret of ['1111', '2222', 'Real Name', 'sess-', TOKEN]) {
            expect(call.options.body).not.toContain(secret);
        }
        expect(t.service.view().state).toBe('on');
        expect(t.timers.at(-1)).toBe(15000);
    });

    test('starts what the site asks for, as the Launch button would, and says it did', async () => {
        let starts = [];
        const t = setup(() => jsonResponse(200, { starts, pollSeconds: 15 }));
        t.service.setEnabled(true);
        await t.service.poll();
        starts = [{ id: 'start00001', presetId: itemNamed(t.fetch.calls[0], 'Mining (Alt)') }];
        await t.service.poll();
        // Handed over again (an answer was lost): still only started once.
        await t.service.poll();
        await t.service.idle();
        expect(t.launches).toEqual([{ accountId: '2222', version: '2.50.0', ram: '2g', proxy: '1.2.3.4:80', label: 'Alt' }]);
        starts = [];
        await t.service.poll();
        expect(bodyOf(t.fetch.calls.at(-1)).acks).toEqual([{ id: 'start00001', ok: true }]);
        await t.service.poll();
        expect(bodyOf(t.fetch.calls.at(-1)).acks).toEqual([]);
    });

    test('two starts are kept apart, and an account already open is not started twice', async () => {
        let starts = [];
        const t = setup(() => jsonResponse(200, { starts }));
        t.service.setEnabled(true);
        await t.service.poll();
        const first = t.fetch.calls[0];
        starts = [
            { id: 'start00001', presetId: itemNamed(first, 'Mining') },
            { id: 'start00002', presetId: itemNamed(first, 'Mining (Alt)') }
        ];
        await t.service.poll();
        await t.service.idle();
        expect(t.launches.map((item) => item.accountId)).toEqual(['1111', '2222']);
        expect(t.sleeps).toEqual([GAP_MS]);

        t.open.push({ accountId: '1111' });
        starts = [{ id: 'start00003', presetId: itemNamed(first, 'Mining') }];
        await t.service.poll();
        await t.service.idle();
        expect(t.launches).toHaveLength(2);
        starts = [];
        await t.service.poll();
        expect(bodyOf(t.fetch.calls.at(-1)).acks.at(-1)).toEqual({ id: 'start00003', ok: false, message: 'That account already has a client open.' });
    });

    test('switched off while the client is still downloading, nothing is opened', async () => {
        let starts = [];
        const t = setup(() => jsonResponse(200, { starts }));
        t.deps.client.listInstalled = () => [];
        t.deps.client.download = async () => { t.service.setEnabled(false); return { ok: true }; };
        t.service.setEnabled(true);
        await t.service.poll();
        starts = [{ id: 'start00001', presetId: itemNamed(t.fetch.calls[0], 'Mining') }];
        await t.service.poll();
        await t.service.idle();
        expect(t.launches).toHaveLength(0);
    });

    test('an unknown preset or a malformed start runs nothing', async () => {
        const t = setup(() => jsonResponse(200, { starts: [null, { id: '../x', presetId: 'a' }, { id: 'start00009', presetId: 'nope' }] }));
        t.service.setEnabled(true);
        await t.service.poll();
        await t.service.idle();
        expect(t.launches).toHaveLength(0);
    });

    test('downloads the client first when it is missing', async () => {
        let starts = [];
        const t = setup(() => jsonResponse(200, { starts }));
        t.deps.client.listInstalled = () => [];
        t.service.setEnabled(true);
        await t.service.poll();
        starts = [{ id: 'start00001', presetId: itemNamed(t.fetch.calls[0], 'Mining') }];
        await t.service.poll();
        await t.service.idle();
        expect(t.deps.client.download).toHaveBeenCalledWith('2.50.0', expect.any(Function));
        expect(t.launches).toHaveLength(1);
    });

    test('an answer kept back by a failed check is sent with the next one', async () => {
        let mode = 'ok';
        let starts = [];
        const t = setup(() => {
            if (mode === 'down') {
                throw networkError();
            }
            return jsonResponse(200, { starts });
        });
        t.service.setEnabled(true);
        await t.service.poll();
        starts = [{ id: 'start00001', presetId: itemNamed(t.fetch.calls[0], 'Mining') }];
        await t.service.poll();
        await t.service.idle();
        mode = 'down';
        starts = [];
        await t.service.poll();
        expect(t.service.view().state).toBe('offline');
        mode = 'ok';
        await t.service.poll();
        expect(bodyOf(t.fetch.calls.at(-1)).acks).toEqual([{ id: 'start00001', ok: true }]);
        expect(t.log.all()).not.toContain(TOKEN);
    });

    test('without the membership it says so and checks rarely', async () => {
        const t = setup(() => jsonResponse(403, { error: 'members_only', message: 'Part of Rune and Dragon membership.' }));
        t.service.setEnabled(true);
        await t.service.poll();
        expect(t.service.view()).toEqual({ enabled: true, state: 'members-only', message: 'Part of Rune and Dragon membership.' });
        expect(t.timers.at(-1)).toBe(300000);
    });

    test('turning it off takes this launcher off the site', async () => {
        const t = setup();
        t.service.setEnabled(true);
        await t.service.poll();
        t.service.setEnabled(false);
        const { deviceId } = JSON.parse(fs.readFileSync(t.deps.file, 'utf8'));
        const last = t.fetch.calls.at(-1);
        expect(last.options.method).toBe('DELETE');
        expect(last.url).toBe('https://site.test/api/v1/launcher/remote?deviceId=' + deviceId);
        expect(t.service.view()).toEqual({ enabled: false, state: 'off', message: '' });
    });

    test('accounts sharing a preset without nicknames are numbered, and long names are cut', () => {
        const store = {
            presets: [{ id: 'presetid', name: 'P'.repeat(40) }],
            assignments: { 1: 'presetid', 2: 'presetid', 3: 'presetid' }
        };
        const accounts = { findById: (accountId) => ({ accountId, sessionId: 's' }) };
        const names = startableItems({ store, accounts, nicknames: { 3: 'N'.repeat(40) }, deviceId: 'd' }).map((item) => item.name);
        expect(names).toContain('P'.repeat(40));
        expect(names).toContain('P'.repeat(40) + ' (account 2)');
        expect(names.every((name) => name.length <= 60)).toBe(true);
    });
});
