'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// The clients this launcher opened and that are still running, for the "Running now" panel.
// A client opened by an earlier run of the launcher is not known here.

// A status older than this is from a client that has hung or stopped writing; it is not shown.
const STATUS_STALE_MS = 3 * 60 * 1000;
const STATUS_MAX_BYTES = 8 * 1024;
const LEFTOVER_MS = 24 * 60 * 60 * 1000;

function text(value, max) {
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

// What the client's Script Queue wrote in its status file, or null when there is nothing current.
function readStatus(file, readFile, nowMs) {
    if (!file) {
        return null;
    }
    let parsed;
    try {
        const raw = readFile(file);
        if (raw.length > STATUS_MAX_BYTES) {
            return null;
        }
        parsed = JSON.parse(raw.toString('utf8'));
    } catch (_) {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || !Number.isFinite(parsed.updatedAt)) {
        return null;
    }
    if (parsed.running === true && nowMs - parsed.updatedAt > STATUS_STALE_MS) {
        return null;
    }
    return {
        running: parsed.running === true,
        plan: text(parsed.plan, 60),
        status: text(parsed.status, 200),
        nextJob: parsed.running === true ? text(parsed.nextJob, 80) : null
    };
}

// Status files left by clients that were still open when an earlier launcher closed.
function sweepStatusDir(dir, nowMs = Date.now()) {
    let names;
    try {
        names = fs.readdirSync(dir);
    } catch (_) {
        return;
    }
    for (const name of names) {
        if (!/^client-[a-f0-9]+\.json(\.tmp)?$/.test(name)) {
            continue;
        }
        const file = path.join(dir, name);
        try {
            if (nowMs - fs.statSync(file).mtimeMs > LEFTOVER_MS) {
                fs.unlinkSync(file);
            }
        } catch (_) {
            // in use or already gone
        }
    }
}

function createRunningRegistry({ log, onChange = () => {}, now = () => Date.now(), readFile = fs.readFileSync, removeFile = fs.unlinkSync }) {
    const clients = new Map();

    function view(entry) {
        return {
            id: entry.id,
            label: entry.label,
            accountId: entry.accountId,
            presetName: entry.presetName,
            scriptName: entry.scriptName,
            startedAt: entry.startedAt,
            queue: readStatus(entry.statusFile, readFile, now())
        };
    }

    function forget(entry) {
        if (!clients.delete(entry.id)) {
            return;
        }
        for (const file of entry.statusFile ? [entry.statusFile, entry.statusFile + '.tmp'] : []) {
            try {
                removeFile(file);
            } catch (_) {
                // never written, or already gone
            }
        }
        changed();
    }

    function changed() {
        try {
            onChange(list());
        } catch (err) {
            log.warn('Could not report running clients: ' + err.message);
        }
    }

    function list() {
        return Array.from(clients.values()).map(view).sort((a, b) => a.startedAt - b.startedAt);
    }

    return {
        list,
        add(child, details) {
            const id = crypto.randomBytes(6).toString('hex');
            const entry = {
                id,
                child,
                label: details.label || 'Client',
                accountId: details.accountId || null,
                presetName: details.presetName || null,
                scriptName: details.scriptName || null,
                statusFile: details.statusFile || null,
                startedAt: now()
            };
            clients.set(id, entry);
            child.once('exit', () => forget(entry));
            child.once('error', () => forget(entry));
            changed();
            return id;
        },
        close(id) {
            const entry = clients.get(id);
            if (!entry) {
                return { ok: false, error: 'That client has already closed.' };
            }
            try {
                entry.child.kill();
                return { ok: true };
            } catch (err) {
                log.warn('Could not close a client: ' + err.message);
                return { ok: false, error: 'The client could not be closed: ' + err.message };
            }
        }
    };
}

module.exports = { createRunningRegistry, readStatus, sweepStatusDir };
