'use strict';

const DEFAULT_TIMEOUT_MS = 15000;

function timeoutError() {
    return new Error('Request timed out');
}

// Performs a request and reads the whole body ('json', 'text' or 'none') under one timeout, so a
// server that sends headers and then stalls cannot hang the caller. Resolves
// { status, ok, headers, body }; for 'json' an unparsable body is null.
async function request(fetchImpl, url, options = {}, { timeoutMs = DEFAULT_TIMEOUT_MS, read = 'json' } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(timeoutError()), timeoutMs);
    try {
        const response = await fetchImpl(url, { ...options, signal: controller.signal });
        let body = null;
        if (read === 'json' || read === 'text') {
            const text = await response.text();
            if (read === 'text') {
                body = text;
            } else {
                try {
                    body = text ? JSON.parse(text) : null;
                } catch (_) {
                    body = null;
                }
            }
        } else if (response.body && typeof response.body.cancel === 'function') {
            response.body.cancel().catch(() => {});
        }
        return { status: response.status, ok: response.ok, headers: response.headers, body };
    } catch (err) {
        if (controller.signal.aborted) {
            throw controller.signal.reason instanceof Error ? controller.signal.reason : timeoutError();
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

// Adds our User-Agent to requests for which applies(url) is true and that do not set one already.
function withUserAgent(fetchImpl, userAgent, applies) {
    return (url, options = {}) => {
        if (!applies(String(url))) {
            return fetchImpl(url, options);
        }
        const headers = new Headers(options.headers || {});
        if (!headers.has('User-Agent')) {
            headers.set('User-Agent', userAgent);
        }
        return fetchImpl(url, { ...options, headers });
    };
}

// A failure of the proxy itself (the system proxy is down or gone), not of the site.
function isProxyError(err) {
    const text = err && (err.message || String(err));
    return typeof text === 'string' && /ERR_(PROXY|TUNNEL_CONNECTION_FAILED|MANDATORY_PROXY|PAC_)/.test(text);
}

// Inside Electron, requests go through Chromium's network stack so the system proxy settings
// apply; no cookies are kept and nothing is served from the HTTP cache. Plain Node (the tests)
// uses the global fetch. Our User-Agent goes on requests for which isOwnUrl(url) is true.
// directFetch (optional) goes out without any proxy: a request that fails on the system proxy
// itself is tried once that way, since a proxy left behind in Windows settings (browsers like
// Firefox ignore it) otherwise kept the launcher off the internet while the browser worked.
function createAppFetch({ net, userAgent, isOwnUrl, directFetch, log }) {
    const viaSystem = net && typeof net.fetch === 'function'
        ? (url, options = {}) => net.fetch(url, { cache: 'no-store', credentials: 'omit', ...options })
        : (url, options) => globalThis.fetch(url, options);
    const base = typeof directFetch !== 'function' ? viaSystem : async (url, options = {}) => {
        try {
            return await viaSystem(url, options);
        } catch (err) {
            if (!isProxyError(err) || (options.signal && options.signal.aborted)) {
                throw err;
            }
            if (log) {
                log.warn('The system proxy failed (' + errorMessage(err) + '); trying without it');
            }
            return directFetch(url, options);
        }
    };
    return withUserAgent(base, userAgent, isOwnUrl);
}

// What to tell a player when a request to the site failed before any answer, by the network
// error: DNS, a proxy, HTTPS interception (antivirus) or a block on this computer, a timeout.
// The code goes on the end so a support report shows it.
function networkHint(err, site = 'xclient.dev') {
    const text = errorMessage(err);
    const code = (text.match(/net::ERR_[A-Z_]+/) || text.match(/\b(E[A-Z]{3,}|UND_ERR_[A-Z_]+)\b/) || [''])[0];
    let hint;
    if (/NAME_NOT_RESOLVED|NAME_RESOLUTION|ENOTFOUND|EAI_AGAIN|DNS/.test(text)) {
        hint = 'Your computer could not look up ' + site + '. Your internet provider\'s DNS may be failing or blocking it: '
            + 'try again in a minute, or switch your DNS to 1.1.1.1 or 8.8.8.8.';
    } else if (isProxyError(err)) {
        hint = 'The proxy in your Windows internet settings is not working. Turn it off in Settings > Network & internet > Proxy, then try again.';
    } else if (/CERT|SSL|TLS|ERR_BAD_SSL|UNABLE_TO_VERIFY|SELF_SIGNED/.test(text)) {
        hint = 'A secure connection to ' + site + ' could not be made. Antivirus "HTTPS scanning" or a wrong clock on this computer '
            + 'usually causes this: check your date and time, or allow Project X Launcher in your antivirus.';
    } else if (/timed out|TIMED_OUT|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/i.test(text)) {
        hint = site + ' did not answer in time. A firewall or antivirus may be holding the launcher back: allow Project X Launcher, then try again.';
    } else if (/BLOCKED|ACCESS_DENIED|CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED|ECONNREFUSED|ECONNRESET|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED/.test(text)) {
        hint = 'Something on this computer stopped the launcher connecting (a firewall, antivirus or VPN). Allow Project X Launcher, then try again.';
    } else {
        hint = 'Could not reach the Project X site. Check your internet connection and try again.';
    }
    const lead = 'Could not reach the Project X site. ';
    const full = hint.startsWith(lead) ? hint : lead + hint;
    return code ? full + ' (' + code + ')' : full;
}

function errorMessage(err) {
    if (!err) {
        return 'Unknown error';
    }
    if (err.cause && err.cause.code) {
        return (err.message || 'Request failed') + ' (' + err.cause.code + ')';
    }
    return err.message || String(err);
}

module.exports = { DEFAULT_TIMEOUT_MS, request, withUserAgent, createAppFetch, errorMessage, isProxyError, networkHint };
