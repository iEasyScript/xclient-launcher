'use strict';

(function () {
    const PX = window.PX;

    PX.createLogs = function createLogs({ api }) {
        const output = PX.$('logs-output');
        const openFile = PX.$('logs-open-file');
        const entries = [];
        const limit = 500;
        let started = false;

        function render() {
            const follow = output.scrollHeight - output.scrollTop - output.clientHeight < 48;
            const fragment = document.createDocumentFragment();
            for (const entry of entries) {
                const row = document.createElement('div');
                row.className = 'log-line log-' + (['error', 'warn', 'info', 'debug'].includes(entry.level) ? entry.level : 'info');

                const stamp = document.createElement('time');
                const date = new Date(entry.timestamp);
                stamp.textContent = Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString();
                row.appendChild(stamp);

                const level = document.createElement('span');
                level.className = 'log-level';
                level.textContent = String(entry.level || 'info').toUpperCase();
                row.appendChild(level);

                const message = document.createElement('span');
                message.className = 'log-message';
                message.textContent = entry.message;
                row.appendChild(message);
                fragment.appendChild(row);
            }
            output.replaceChildren(fragment);
            if (follow) {
                output.scrollTop = output.scrollHeight;
            }
        }

        function append(entry) {
            if (!entry || typeof entry.message !== 'string') {
                return;
            }
            entries.push(entry);
            if (entries.length > limit) {
                entries.splice(0, entries.length - limit);
            }
            render();
        }

        async function start() {
            if (started) {
                return;
            }
            started = true;
            api.onLogEntry(append);
            try {
                const result = await api.getLogs();
                if (result && result.ok && Array.isArray(result.entries)) {
                    entries.splice(0, entries.length, ...result.entries.slice(-limit));
                    render();
                }
            } catch (err) {
                append({ timestamp: new Date().toISOString(), level: 'error', message: 'Could not load launcher logs: ' + err.message });
            }
        }

        openFile.addEventListener('click', () => {
            api.openLocation('launcherLogs').catch((err) => PX.log('warn', 'Could not open the launcher log file: ' + err.message));
        });

        start();
        return { refresh: start };
    };
})();
