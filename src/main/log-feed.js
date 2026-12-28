'use strict';

const DEFAULT_LIMIT = 500;
const MAX_MESSAGE_LENGTH = 4000;

function createLogFeed({ limit = DEFAULT_LIMIT } = {}) {
    const entries = [];
    const listeners = new Set();

    function add(entry) {
        const item = Object.freeze({
            timestamp: entry.timestamp instanceof Date ? entry.timestamp.toISOString() : new Date().toISOString(),
            level: typeof entry.level === 'string' ? entry.level : 'info',
            message: String(entry.message || '').slice(0, MAX_MESSAGE_LENGTH)
        });
        entries.push(item);
        if (entries.length > limit) {
            entries.splice(0, entries.length - limit);
        }
        for (const listener of listeners) {
            try {
                listener(item);
            } catch (_) {
                // A renderer subscriber must never interfere with application logging.
            }
        }
        return item;
    }

    function list() {
        return entries.slice();
    }

    function subscribe(listener) {
        if (typeof listener !== 'function') {
            return () => {};
        }
        listeners.add(listener);
        return () => listeners.delete(listener);
    }

    return { add, list, subscribe };
}

module.exports = { createLogFeed, DEFAULT_LIMIT, MAX_MESSAGE_LENGTH };
