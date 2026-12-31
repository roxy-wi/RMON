/* Ready-made definitions and collectors; custom checks keep their own contract. */
window.RmonClientPresets = (() => {
    'use strict';
    const contract = window.RmonClientContract;
    const list = [
        {id: 'page_load', code: 'page.load', formats: ['browser']},
        {id: 'web_vitals', code: 'web.vitals', formats: []},
        {id: 'http_reachability', code: 'http.reachability', formats: ['browser', 'dotnet', 'android']},
        {id: 'javascript_errors', code: 'javascript.errors', formats: ['browser']},
        {id: 'operation', code: 'operation.duration', formats: ['browser', 'dotnet', 'android']}
    ];
    function create(id, t) {
        const preset = list.find(item => item.id === id);
        const label = suffix => t('preset_' + id + '_' + suffix);
        const metric = (name, unit = 'ms', type = 'number') => ({label: label('metric_' + name), type, unit, minimum: 0, required: false});
        const definition = {has_outcome: ['http_reachability', 'operation'].includes(id),
            duration: {...metric('duration_ms'), required: true}, metrics: {}, context: {}, primary_metric: 'duration_ms'};
        if (id === 'page_load') {
            for (const name of ['ttfb_ms', 'server_wait_ms', 'dns_ms', 'tcp_ms', 'tls_ms', 'download_ms', 'dom_ready_ms', 'fcp_ms']) definition.metrics[name] = metric(name);
            definition.metrics.transfer_bytes = metric('transfer_bytes', 'bytes', 'integer');
        }
        if (id === 'web_vitals') {
            definition.duration = null;
            definition.primary_metric = 'lcp_ms';
            definition.metrics = {lcp_ms: metric('lcp_ms'), inp_ms: metric('inp_ms'), cls: metric('cls', 'score')};
        }
        if (id === 'http_reachability') definition.metrics.http_status = {...metric('http_status', 'code', 'integer'), maximum: 599};
        if (['page_load', 'web_vitals', 'http_reachability'].includes(id)) {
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
    function snippet(id, format, url, key, observation, target = '') {
        if (format !== 'browser') return contract.snippet(format, url, key, observation, {preset: id, target});
        const {install, deliver} = window.RmonSDK;
        const config = {preset: id, endpoint: url, key, check: observation.check, version: observation.definition_version,
            ...observation.context, target};
        return `<script>
(() => {
    ${deliver}
    ${install}
    install(${contract.literal(config)});
})();
</script>`;
    }
    return {list, create, compatible, event, snippet};
})();
