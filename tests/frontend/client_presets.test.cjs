const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM} = require('jsdom');
const token = 'rmon_pub_' + 'A'.repeat(43);
const root = path.resolve(__dirname, '../..');
const clone = value => JSON.parse(JSON.stringify(value));
async function until(condition) {
    for (let i = 0; i < 60 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(condition());
}
function collector(t) {
    const dom = new JSDOM('', {url: 'https://shop.test/catalog?private=1#fragment', runScripts: 'outside-only'});
    t.after(() => dom.window.close());
    const w = dom.window, calls = [], warnings = [];
    for (const file of ['sdk-v1', 'client_contract', 'client_presets']) w.eval(fs.readFileSync(path.join(root, 'app/static/js/rmon/' + file + '.js'), 'utf8'));
    w.console.warn = (...args) => warnings.push(args);
    w.fetch = async (url, options) => { calls.push({url, ...options}); return new Response('{}', {status: options.method === 'HEAD' ? 200 : 202}); };
    const nativeTimeout = w.setTimeout.bind(w);
    w.setTimeout = (fn, delay) => nativeTimeout(fn, delay === 5000 ? delay : 0);
    const preset = w.RmonClientPresets;
    function source(id, target = '', format = 'browser') {
        const item = preset.list.find(item => item.id === id);
        return preset.snippet(id, format, 'https://collector.test/events', token, preset.event(item.code, 2, 'production', format === 'browser' ? 'browser' : format), target);
    }
    const run = id => w.eval(source(id).slice('<script>'.length, -'</script>'.length));
    return {w, calls, warnings, preset, source, run, events: () => calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body).events[0])};
}

test('page load sends measured navigation values once and omits unavailable paint timing', async t => {
    const c = collector(t);
    c.w.crypto.randomUUID = undefined; // HTTP pages still have getRandomValues.
    c.w.performance.getEntriesByType = type => type === 'paint' ? [] : [{startTime: 0, loadEventEnd: 900,
        responseStart: 300, requestStart: 80, domainLookupStart: 10, domainLookupEnd: 20,
        connectStart: 20, secureConnectionStart: 40, connectEnd: 70, responseEnd: 400,
        domContentLoadedEventEnd: 700, transferSize: 12345}];
    c.run('page_load'); c.run('page_load');
    await until(() => c.events().length);
    assert.equal(c.events().length, 1);
    const event = c.events()[0];
    assert.equal(event.duration_ms, 900);
    assert.deepEqual(event.metrics, {ttfb_ms: 300, server_wait_ms: 220, dns_ms: 10, tcp_ms: 20, tls_ms: 30, download_ms: 100, dom_ready_ms: 700, transfer_bytes: 12345});
    assert.equal(event.status, undefined);
    assert.equal(event.page_url, 'https://shop.test/catalog');
    assert.match(event.event_id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    assert.equal(event.definition_version, 2);
});

test('page load waits for activation and completed load handlers', async t => {
    const c = collector(t);
    Object.defineProperty(c.w.document, 'prerendering', {value: true, configurable: true});
    c.w.performance.getEntriesByType = () => [];
    c.run('page_load');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(c.events().length, 0);
    c.w.performance.getEntriesByType = type => type === 'navigation' ? [{startTime: 0, loadEventEnd: 123}] : [];
    c.w.document.dispatchEvent(new c.w.Event('prerenderingchange'));
    await until(() => c.events().length);
    assert.equal(c.events()[0].duration_ms, 123);
});

for (const status of [200, 503, 'network', 'timeout']) {
    test('HTTP collector measures ' + status + ' and retries delivery without repeating the probe', async t => {
        const c = collector(t); let probes = 0, posts = 0, time = 10;
        c.w.performance.now = () => (time += 25);
        c.w.fetch = async (url, options) => {
            c.calls.push({url, ...options});
            if (options.method === 'HEAD') {
                probes++;
                if (status === 'network') throw new c.w.TypeError('Private network failure');
                if (status === 'timeout') throw new c.w.DOMException('Private timeout', 'AbortError');
                return new Response(null, {status});
            }
            return new Response('{}', {status: ++posts === 1 ? 503 : 202});
        };
        c.run('http_reachability');
        await until(() => posts === 2);
        assert.equal(probes, 1);
        assert.equal(c.calls[0].url, 'https://shop.test/');
        assert.equal(c.calls[1].body, c.calls[2].body);
        const event = c.events()[0];
        assert.equal(event.duration_ms, 25);
        assert.equal(event.status, status === 200 ? 'ok' : 'error');
        assert.deepEqual(event.metrics, typeof status === 'number' ? {http_status: status} : {});
        assert.equal(event.error?.code, status === 200 ? undefined : status === 503 ? 'http_503' : status === 'timeout' ? 'timeout' : 'network_error');
        assert.equal(c.warnings.length, 0);
    });
}

test('JavaScript error collector caps events, avoids private details and keeps default error behavior', async t => {
    const c = collector(t); c.run('javascript_errors'); c.run('javascript_errors');
    const error = new c.w.ErrorEvent('error', {message: 'PRIVATE', error: new Error('secret'), cancelable: true});
    c.w.dispatchEvent(error);
    for (let i = 0; i < 15; i++) c.w.dispatchEvent(new c.w.Event('unhandledrejection'));
    await until(() => c.events().length === 10);
    assert.equal(error.defaultPrevented, false);
    assert.equal(new Set(c.events().map(event => event.event_id)).size, 10);
    assert.equal(c.events()[0].context.error_type, 'error');
    assert.equal(c.events()[1].context.error_type, 'unhandledrejection');
    assert.ok(c.events().every(event => event.metrics.errors === 1 && !event.error && !event.status));
    assert.ok(!JSON.stringify(c.events()).includes('PRIVATE'));
});

test('operation collector preserves return values and original exceptions with concurrent measurements', async t => {
    const c = collector(t); c.run('operation');
    const run = c.w.rmonOperations['operation.duration'], error = new Error('original');
    const value = {result: 42};
    assert.equal(await run(async () => value), value);
    await assert.rejects(run(() => { throw error; }), caught => caught === error);
    await Promise.all([run(async () => 1), run(async () => 2)]);
    assert.equal(c.events().length, 4);
    assert.equal(c.events()[0].status, 'ok'); assert.equal(c.events()[1].status, 'error');
    assert.ok(c.events().every(event => event.duration_ms >= 0));
    assert.equal(new Set(c.events().map(event => event.event_id)).size, 4);
});

test('Web Vitals sends the latest available values once per visit, including a late interaction', async t => {
    const c = collector(t), w = c.w;
    const observers = {};
    w.PerformanceObserver = class {};
    w.vitals = {
        onLCP(fn) { observers.lcp = fn; },
        onINP(fn, options) { if (options.reportAllChanges) observers.inp = fn; },
        onCLS(fn) { observers.cls = fn; }
    };
    const sdk = fs.readFileSync(path.join(root, 'app/static/js/rmon/sdk-v1.js'), 'utf8');
    w.eval(sdk.replace("import('./web-vitals-6.2.3.js')", 'Promise.resolve(window.vitals)'));
    const config = {preset: 'web_vitals', key: token, endpoint: 'https://receiver.test/events', check: 'web.vitals'};
    w.RmonSDK.install(config);
    w.RmonSDK.install(config);
    await until(() => observers.cls);
    const hide = () => w.document.dispatchEvent(new w.Event('visibilitychange'));
    hide();
    assert.equal(c.calls.length, 0);
    observers.lcp({value: 1000, entries: ['private']});
    observers.cls({value: 0});
    w.history.pushState({}, '', '/other?private');
    hide();
    observers.cls({value: .25});
    observers.inp({value: 90});
    observers.inp({value: 120});
    hide();
    hide();
    assert.deepEqual(c.events().map(e => e.metrics), [{lcp_ms: 1000, cls: 0}, {inp_ms: 120}]);
    assert.ok(c.events().every(e => e.page_url === 'https://shop.test/catalog' && e.context.device === 'desktop'));
    assert.ok(c.calls.every(call => call.keepalive && call.headers['Content-Type'] === 'text/plain'));
    w.dispatchEvent(new w.PageTransitionEvent('pageshow', {persisted: true}));
    observers.lcp({value: 200});
    hide();
    assert.deepEqual(c.events()[2].metrics, {lcp_ms: 200});
});

test('template compatibility tolerates labels but rejects modified required fields and bounds', t => {
    const c = collector(t);
    for (const item of c.preset.list) {
        const definition = clone(c.preset.create(item.id, key => key).definition);
        c.w.RmonClientContract.validate(definition);
        assert.ok(c.preset.compatible(item.id, definition));
        const metric = definition.duration || definition.metrics[definition.primary_metric];
        metric.label = 'Custom label'; assert.ok(c.preset.compatible(item.id, definition));
        metric.maximum = 50; assert.equal(c.preset.compatible(item.id, definition), false);
    }
});

test('inline script escapes closing tags, including user-supplied target URLs', t => {
    const c = collector(t), source = c.source('http_reachability', 'https://shop.test/</script><script>alert(1)</script>');
    assert.equal((source.match(/<\/script>/g) || []).length, 1);
    assert.ok(source.includes('\\u003c/script>'));
    assert.doesNotThrow(() => c.w.Function(source.slice(8, -9)));
});

for (const id of ['http_reachability', 'operation']) {
    test('native templates start with empty metrics and accept actual measurements: ' + id, t => {
        const c = collector(t);
        for (const format of ['dotnet', 'android']) {
            const source = c.source(id, 'https://shop.test/health', format);
            const literal = source.match(/(?:JsonNode\.Parse|new JSONObject)\((".*")\)/)[1];
            const event = JSON.parse(JSON.parse(literal)).events[0];
            assert.deepEqual(event.metrics, {}); assert.equal(event.duration_ms, undefined);
            assert.ok(source.includes(id === 'operation' ? 'double durationMs' : 'https://shop.test/health'));
        }
    });
    test('generated .NET collector compiles and sends actual measurements: ' + id, {skip: process.platform !== 'win32'}, async t => {
        const {createServer} = require('node:http');
        const {execFile} = require('node:child_process');
        const {promisify} = require('node:util');
        const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'rmon-preset-dotnet-'));
        t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
        const bodies = []; let probes = 0;
        const server = createServer((request, response) => {
            if (request.method === 'HEAD') { probes++; response.writeHead(503); response.end(); return; }
            let body = ''; request.setEncoding('utf8');
            request.on('data', chunk => { body += chunk; });
            request.on('end', () => { bodies.push(body); response.writeHead(bodies.length === 1 ? 429 : 202, {'Retry-After': '0'}); response.end('{}'); });
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => new Promise(resolve => server.close(resolve)));
        const c = collector(t), url = `http://127.0.0.1:${server.address().port}`;
        const source = path.join(directory, 'RmonTelemetry.cs'), runner = path.join(directory, 'run.ps1');
        fs.writeFileSync(source, c.preset.snippet(id, 'dotnet', url + '/events', token,
            c.preset.event(c.preset.list.find(item => item.id === id).code, 1, 'production', 'windows'), url + '/probe'));
        fs.writeFileSync(runner, `param($source)
$ErrorActionPreference = 'Stop'
Add-Type -Path $source -ReferencedAssemblies (Get-ChildItem (Join-Path $PSHOME 'ref') -Filter '*.dll').FullName
if (-not [RmonTelemetry]::SendObservationAsync(${id === 'operation' ? '42.5, $false, ' : ''}[System.Threading.CancellationToken]::None).GetAwaiter().GetResult()) { throw 'Sending failed' }
`);
        await promisify(execFile)('pwsh', ['-NoProfile', '-File', runner, source], {timeout: 20000});
        assert.equal(bodies.length, 2); assert.equal(bodies[0], bodies[1]);
        const event = JSON.parse(bodies[0]).events[0];
        assert.equal(event.status, 'error');
        assert.equal(event.error.code, id === 'operation' ? 'operation_failed' : 'http_503');
        assert.equal(probes, id === 'operation' ? 0 : 1);
        if (id === 'operation') assert.equal(event.duration_ms, 42.5);
        else { assert.equal(event.metrics.http_status, 503); assert.ok(event.duration_ms > 0); }
        assert.ok(Date.now() - Date.parse(event.observed_at) < 20000);
    });
}
