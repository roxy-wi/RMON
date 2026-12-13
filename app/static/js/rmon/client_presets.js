/* Ready-made definitions and collectors; custom checks keep their own contract. */
window.RmonClientPresets = (() => {
    'use strict';
    const contract = window.RmonClientContract;
    const list = [
        {id: 'page_load', code: 'page.load', formats: ['browser']},
        {id: 'http_reachability', code: 'http.reachability', formats: ['browser', 'dotnet', 'android']},
        {id: 'javascript_errors', code: 'javascript.errors', formats: ['browser']},
        {id: 'operation', code: 'operation.duration', formats: ['browser', 'dotnet', 'android']}
    ];
    function create(id, t) {
        const preset = list.find(item => item.id === id);
        const label = suffix => t('preset_' + id + '_' + suffix);
        const metric = (name, unit = 'ms', type = 'number') => ({label: label('metric_' + name), type, unit, minimum: 0, required: false});
        const definition = {has_outcome: id !== 'page_load' && id !== 'javascript_errors',
            duration: {...metric('duration_ms'), required: true}, metrics: {}, context: {}, primary_metric: 'duration_ms'};
        if (id === 'page_load') {
            for (const name of ['ttfb_ms', 'server_wait_ms', 'dns_ms', 'tcp_ms', 'tls_ms', 'download_ms', 'dom_ready_ms', 'fcp_ms']) definition.metrics[name] = metric(name);
            definition.metrics.transfer_bytes = metric('transfer_bytes', 'bytes', 'integer');
        }
        if (id === 'http_reachability') definition.metrics.http_status = {...metric('http_status', 'code', 'integer'), maximum: 599};
        if (id === 'page_load' || id === 'http_reachability') {
            definition.context.device = {label: label('context_device'), type: 'enum', values: ['desktop', 'tablet', 'mobile'], filterable: true};
        }
        if (id === 'javascript_errors') {
            definition.duration = null; definition.primary_metric = 'errors';
            definition.metrics.errors = {...metric('errors', 'count', 'integer'), minimum: 1, required: true};
            definition.context.error_type = {label: label('context_error_type'), type: 'enum', values: ['error', 'unhandledrejection'], required: true, filterable: true};
        }
        return {code: preset.code, name: label('name'), description: label('description'), definition};
    }
    function compatible(id, definition) {
        const expected = create(id, key => key).definition;
        const metric = value => value ? [value.type || 'number', value.unit, value.minimum ?? null, value.maximum ?? null, Boolean(value.required)] : null;
        const context = value => value && [value.type || 'string', Boolean(value.required), value.values || []];
        const same = (actual, wanted, fields) => Object.keys(actual).length === Object.keys(wanted).length &&
            Object.keys(wanted).every(name => JSON.stringify(fields(actual[name])) === JSON.stringify(fields(wanted[name])));
        return definition.has_outcome === expected.has_outcome &&
            JSON.stringify(metric(definition.duration)) === JSON.stringify(metric(expected.duration)) &&
            same(definition.metrics, expected.metrics, metric) && same(definition.context, expected.context, context);
    }
    function event(check, version, environment, platform) {
        return {check, definition_version: version, metrics: {}, context: {environment, platform}};
    }
    function browser(id, url, key, observation, target) {
        const literal = contract.literal;
        const device = id === 'page_load' || id === 'http_reachability' ? `
    const agent = navigator.userAgent || '';
    event.context.device = /iPad|Tablet/i.test(agent) || (/Macintosh/i.test(agent) && navigator.maxTouchPoints > 1)
      ? 'tablet' : /Mobi|Android/i.test(agent) ? 'mobile' : 'desktop';` : '';
        let measurement;
        if (id === 'page_load') measurement = `
  function measure() {
    const nav = performance.getEntriesByType('navigation')[0];
    if (!nav || nav.loadEventEnd <= 0) return;
    const event = observation();
    event.duration_ms = nav.loadEventEnd - nav.startTime;
    const add = (name, value) => { if (Number.isFinite(value) && value >= 0) event.metrics[name] = value; };
    add('ttfb_ms', nav.responseStart - nav.startTime);
    if (nav.requestStart > 0) add('server_wait_ms', nav.responseStart - nav.requestStart);
    add('dns_ms', nav.domainLookupEnd - nav.domainLookupStart);
    add('tcp_ms', (nav.secureConnectionStart > 0 ? nav.secureConnectionStart : nav.connectEnd) - nav.connectStart);
    add('tls_ms', nav.secureConnectionStart > 0 ? nav.connectEnd - nav.secureConnectionStart : 0);
    add('download_ms', nav.responseEnd - nav.responseStart);
    add('dom_ready_ms', nav.domContentLoadedEventEnd - nav.startTime);
    const fcp = performance.getEntriesByType('paint').find(entry => entry.name === 'first-contentful-paint');
    if (fcp) add('fcp_ms', fcp.startTime);
    if (Number.isSafeInteger(nav.transferSize) && nav.transferSize >= 0) event.metrics.transfer_bytes = nav.transferSize;
    send(event);
  }`;
        if (id === 'http_reachability') measurement = `
  async function measure() {
    const event = observation(), start = performance.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(${target ? literal(target) : "new URL('/', location.origin).href"}, {
        method: 'HEAD', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal
      });
      event.metrics.http_status = response.status;
      event.status = response.ok ? 'ok' : 'error';
      if (!response.ok) event.error = {code: 'http_' + response.status};
    } catch (error) {
      event.status = 'error';
      event.error = {code: error.name === 'AbortError' ? 'timeout' : 'network_error'};
    } finally { clearTimeout(timeout); }
    event.duration_ms = performance.now() - start;
    send(event);
  }`;
        if (id === 'javascript_errors') measurement = `
  let sent = 0;
  function record(type) {
    if (sent >= 10) return; // Bound traffic even if a page repeatedly fails.
    sent++;
    const event = observation();
    event.metrics.errors = 1;
    event.context.error_type = type;
    send(event); // Messages, stack traces and rejected values are not collected.
  }
  window.addEventListener('error', () => record('error'));
  window.addEventListener('unhandledrejection', () => record('unhandledrejection'));`;
        if (id === 'operation') measurement = `
  window.rmonOperations ||= Object.create(null);
  window.rmonOperations[${literal(observation.check)}] = async function (operation) {
    const event = observation(), start = performance.now();
    try {
      const result = await operation();
      event.status = 'ok';
      return result;
    } catch (error) {
      event.status = 'error';
      event.error = {code: 'operation_failed'};
      throw error; // Keep the application's original result and error behavior.
    } finally {
      event.duration_ms = performance.now() - start;
      send(event);
    }
  };
  // At the operation's call site:
  // const result = await window.rmonOperations[${literal(observation.check)}](() => yourOperation());`;
        const afterLoad = id === 'page_load' || id === 'http_reachability' ? `
  function start() {
    // loadEventEnd is populated after all load handlers have returned.
    if (document.readyState === 'complete') setTimeout(measure, 0);
    else window.addEventListener('load', () => setTimeout(measure, 0), {once: true});
  }
  if (document.prerendering) document.addEventListener('prerenderingchange', start, {once: true});
  else start();` : '';
        return `<script>
(() => {
  'use strict';
  // Install each check once per document, even if this snippet is included twice.
  window.rmonInstalledChecks ||= new Set();
  const identity = ${literal(JSON.stringify([url, observation.check]))};
  if (window.rmonInstalledChecks.has(identity)) return;
  window.rmonInstalledChecks.add(identity);
  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }
  function observation() {
    const event = ${literal(observation)};
    event.event_id = uuid();
    event.observed_at = new Date().toISOString();
    const page = location.origin + location.pathname;
    if (page.length <= 2048) event.page_url = page;${device}
    return event;
  }
${contract.browserSender(url, key)}
  function send(event) {
    sendObservation(event).then(result => {
      if (!result.accepted) console.warn('RMON: measurement delivery failed.');
    }).catch(error => console.warn('RMON: measurement delivery failed:', error.name));
  }
${measurement}${afterLoad}
})();
</script>`;
    }
    function snippet(id, format, url, key, observation, target = '') {
        if (format === 'browser') return browser(id, url, key, observation, target);
        return contract.snippet(format, url, key, observation, {preset: id, target});
    }
    return {list, create, compatible, event, snippet};
})();
