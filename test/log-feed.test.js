'use strict';

const { createLogFeed } = require('../src/main/log-feed');

describe('launcher log feed', () => {
    test('keeps the latest entries and gives new subscribers live events', () => {
        const feed = createLogFeed({ limit: 2 });
        const listener = jest.fn();
        const unsubscribe = feed.subscribe(listener);

        feed.add({ timestamp: new Date('2026-12-28T19:00:00Z'), level: 'info', message: 'first' });
        feed.add({ level: 'warn', message: 'second' });
        feed.add({ level: 'error', message: 'third' });

        expect(feed.list().map((entry) => entry.message)).toEqual(['second', 'third']);
        expect(listener).toHaveBeenCalledTimes(3);
        expect(listener.mock.calls[0][0]).toMatchObject({ level: 'info', message: 'first' });
        unsubscribe();
        feed.add({ level: 'info', message: 'fourth' });
        expect(listener).toHaveBeenCalledTimes(3);
    });

    test('caps long messages before returning them to the renderer', () => {
        const feed = createLogFeed();
        feed.add({ level: 'info', message: 'x'.repeat(5000) });
        expect(feed.list()[0].message).toHaveLength(4000);
    });
});
