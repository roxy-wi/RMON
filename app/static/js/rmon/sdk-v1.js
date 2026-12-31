/* RMON browser SDK v1. The same function powers standalone snippets. */
(function () {
    'use strict';

    async function deliver(endpoint, key, event) {
        const body = JSON.stringify({schema_version: 1, project_key: key, events: [event]});
        for (let attempt = 0; attempt < 4; attempt++) {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 5000);
            let wait = 1000 * 2 ** attempt;
            try {
                const response = await fetch(endpoint, {
                    method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
                    // Avoid a CORS preflight while the visitor is leaving the page.
                    headers: {'Content-Type': document.hidden ? 'text/plain' : 'application/json'},
                    keepalive: true, body, signal: controller.signal
                });
                if (response.status === 200 || response.status === 202) return {accepted: true};
                if (response.status !== 429 && response.status < 500) return {accepted: false, status: response.status};
                const seconds = Number(response.headers.get('Retry-After'));
                if (Number.isFinite(seconds)) wait = Math.max(wait, Math.min(30000, seconds * 1000));
            } catch (error) {
                if (!(error instanceof TypeError) && error.name !== 'AbortError') throw error;
            } finally {
                clearTimeout(timeout);
            }
            if (attempt < 3) await new Promise(resolve => setTimeout(resolve, wait + Math.random() * 500));
        }
        return {accepted: false, reason: 'retry_limit'};
    }

    function install(config) {
        const {key, check, endpoint, preset = 'custom', environment = 'production', platform = 'browser', target} = config;
        const version = Number(config.version ?? 1);
        const validURL = value => {
            try {
                const url = new URL(value);
                return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
            } catch {
                return false;
            }
        };
        if (!environment || environment.length > 128 || !platform || platform.length > 128 ||
            !/^rmon_pub_[A-Za-z0-9_-]{43}$/.test(key) || !/^[a-z][a-z0-9_.]{0,63}$/.test(check || '') ||
            !Number.isInteger(version) || version < 1 || version > 2147483647 ||
            !validURL(endpoint) || (target && !validURL(target)) ||
            !['page_load', 'web_vitals', 'http_reachability', 'javascript_errors', 'operation', 'custom'].includes(preset)) {
            console.warn('RMON: invalid check configuration.');
            return;
        }

        const identity = JSON.stringify([endpoint, check]);
        window.rmonInstalledChecks ||= new Set();
        if (window.rmonInstalledChecks.has(identity)) return;
        window.rmonInstalledChecks.add(identity);

        function uuid() {
            if (crypto.randomUUID) return crypto.randomUUID();
            const bytes = crypto.getRandomValues(new Uint8Array(16));
            bytes[6] = (bytes[6] & 15) | 64;
            bytes[8] = (bytes[8] & 63) | 128;
            const hex = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
            return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
        }

        async function send(data, page = location.origin + location.pathname) {
            try {
                const {metrics = {}, context = {}, duration_ms, status, error, sampling_probability} = data;
                const event = {
                    event_id: uuid(), observed_at: new Date().toISOString(), check, definition_version: version,
                    metrics, context: {...context, environment, platform}, duration_ms, status, error, sampling_probability
                };
                if (page.length <= 2048 && /^https?:$/.test(location.protocol)) event.page_url = page;
                const result = await deliver(endpoint, key, event);
                if (!result.accepted) console.warn('RMON: measurement delivery failed.');
                return result;
            } catch (error) {
                console.warn('RMON: measurement delivery failed.', error?.name);
                return {accepted: false, reason: 'delivery_failed'};
            }
        }

        if (preset === 'custom') {
            window.rmonChecks ||= Object.create(null);
            window.rmonChecks[check] = data => send(data);
            return;
        }
        if (preset === 'operation') {
            window.rmonOperations ||= Object.create(null);
            window.rmonOperations[check] = async function (operation) {
                const start = performance.now();
                try {
                    const result = await operation();
                    send({duration_ms: performance.now() - start, status: 'ok'});
                    return result;
                } catch (error) {
                    send({duration_ms: performance.now() - start, status: 'error', error: {code: 'operation_failed'}});
                    throw error;
                }
            };
            return;
        }
        if (preset === 'javascript_errors') {
            let sent = 0;
            function record(event) {
                if (sent >= 10) return;
                sent++;
                send({metrics: {errors: 1}, context: {error_type: event.type}});
            }
            window.addEventListener('error', record);
            window.addEventListener('unhandledrejection', record);
            return;
        }

        const agent = navigator.userAgent || '';
        const device = /iPad|Tablet/i.test(agent) || (/Macintosh/i.test(agent) && navigator.maxTouchPoints > 1)
            ? 'tablet' : /Mobi|Android/i.test(agent) ? 'mobile' : 'desktop';
        if (preset === 'web_vitals') {
            if (!window.PerformanceObserver) return;
            const page = location.origin + location.pathname;
            import('./web-vitals-6.2.3.js').then(({onLCP, onINP, onCLS}) => {
                let metrics = {};
                const sent = new Set();
                function record(name, value) {
                    if (!sent.has(name) && Number.isFinite(value) && value >= 0) metrics[name] = value;
                }
                onLCP(metric => record('lcp_ms', metric.value));
                // A pending interaction may finish in the visibilitychange handler itself.
                onINP(metric => record('inp_ms', metric.value), {reportAllChanges: true});
                onCLS(metric => record('cls', metric.value));
                // The library finalizes metrics in the capture phase. Each metric
                // contributes at most one sample per visit, even across tab switches.
                document.addEventListener('visibilitychange', () => {
                    if (!document.hidden || !Object.keys(metrics).length) return;
                    for (const name of Object.keys(metrics)) sent.add(name);
                    send({metrics, context: {device}}, page);
                    metrics = {};
                });
                window.addEventListener('pageshow', event => {
                    if (event.persisted) {
                        sent.clear();
                        metrics = {};
                    }
                });
            }).catch(() => {
                window.rmonInstalledChecks.delete(identity);
                console.warn('RMON: Web Vitals unavailable.');
            });
            return;
        }
        function pageLoad() {
            const nav = performance.getEntriesByType?.('navigation')[0];
            if (!nav || !(nav.loadEventEnd > 0)) return;
            const metrics = {};
            function add(name, value) {
                if (Number.isFinite(value) && value >= 0) metrics[name] = value;
            }
            add('ttfb_ms', nav.responseStart - nav.startTime);
            if (nav.requestStart > 0) add('server_wait_ms', nav.responseStart - nav.requestStart);
            add('dns_ms', nav.domainLookupEnd - nav.domainLookupStart);
            add('tcp_ms', (nav.secureConnectionStart > 0 ? nav.secureConnectionStart : nav.connectEnd) - nav.connectStart);
            add('tls_ms', nav.secureConnectionStart > 0 ? nav.connectEnd - nav.secureConnectionStart : 0);
            add('download_ms', nav.responseEnd - nav.responseStart);
            add('dom_ready_ms', nav.domContentLoadedEventEnd - nav.startTime);
            const fcp = performance.getEntriesByType('paint').find(entry => entry.name === 'first-contentful-paint');
            if (fcp) add('fcp_ms', fcp.startTime);
            if (Number.isSafeInteger(nav.transferSize)) add('transfer_bytes', nav.transferSize);
            send({duration_ms: nav.loadEventEnd - nav.startTime, metrics, context: {device}});
        }
        async function httpResponse() {
            const start = performance.now();
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 5000);
            const event = {context: {device}};
            try {
                const response = await fetch(target || new URL('/', location.origin).href, {
                    method: 'HEAD', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal
                });
                event.metrics = {http_status: response.status};
                event.status = response.ok ? 'ok' : 'error';
                if (!response.ok) event.error = {code: 'http_' + response.status};
            } catch (error) {
                event.status = 'error';
                event.error = {code: error.name === 'AbortError' ? 'timeout' : 'network_error'};
            } finally {
                clearTimeout(timeout);
            }
            event.duration_ms = performance.now() - start;
            send(event);
        }
        function start() {
            // loadEventEnd becomes available once all load handlers have returned.
            const measure = preset === 'page_load' ? pageLoad : httpResponse;
            if (document.readyState === 'complete') setTimeout(measure, 0);
            else window.addEventListener('load', () => setTimeout(measure, 0), {once: true});
        }
        if (document.prerendering) document.addEventListener('prerenderingchange', start, {once: true});
        else start();
    }

    const script = document.currentScript;
    if (script?.hasAttribute('data-check')) install(script.dataset);
    else window.RmonSDK = {install, deliver};
})();
