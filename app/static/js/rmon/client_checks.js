/* Client checks use the authenticated API; sending keys stay in this page only. */
window.RmonClientChecks = (() => {
    'use strict';
    function init() {
        const root = document.getElementById('client-checks');
        if (!root || root.dataset.initialized) return;
        root.dataset.initialized = 'true';
        const $ = id => root.querySelector('#cc-' + id);
        const all = selector => [...root.querySelectorAll(selector)];
        const strings = JSON.parse($('strings').textContent);
        const t = key => strings[key] || key;
        const presetLabels = JSON.parse($('preset-labels').textContent);
        function presetLabel(key, value, replacements = {}) {
            const format = text => Object.entries(replacements).reduce((text, [name, value]) => text.replaceAll('{' + name + '}', () => value), text);
            const aliases = [...(presetLabels[key] || []), ...(presetLabels[key.replace(/_(name|description)$/, '_legacy_$1')] || [])];
            if (!aliases.some(alias => format(alias) === value || key === 'preset_site_description' && format(alias) + '.' === value)) return value;
            return format(t(key));
        }
        function checkLabel(check, field, value) {
            const preset = window.RmonClientPresets.list.find(item => item.code === check?.code);
            return preset ? presetLabel('preset_' + preset.id + '_' + field, value) : value;
        }
        const checkName = check => checkLabel(check, 'name', check.name);
        const metricLabel = (check, name, value) => checkLabel(check, 'metric_' + name, value);
        const contextLabel = (check, name, value) => checkLabel(check, 'context_' + name, value);
        function displayLabel(input, original, translated) {
            input.value = translated;
            input.dataset.originalLabel = original;
            input.dataset.displayLabel = translated;
        }
        // Changing language must not rewrite a stored definition on save.
        const storedLabel = input => input.value === input.dataset.displayLabel ? input.dataset.originalLabel : input.value.trim();
        const contract = window.RmonClientContract;
        const presets = window.RmonClientPresets;
        $('endpoint').value = new URL('/api/v1/client/events', location.origin).href;
        const canEdit = root.dataset.canEdit === 'true';
        const api = root.dataset.api;
        const params = new URLSearchParams(location.search);
        const validId = value => /^\d{1,10}$/.test(value || '') && Number(value) > 0 && Number(value) <= 2147483647;
        const state = {projects: new Map(), projectsNext: null, project: null, checks: new Map(), checksLoaded: false,
            checksNext: null, check: validId(params.get('check')) ? Number(params.get('check')) : null,
            definitions: [], definitionCheck: null, fields: {}, metrics: {}, tab: 'overview', controller: null,
            pages: {}, chart: null, editing: null, issued: null};
        function resetPages() {
            for (const name of ['overview', 'keys', 'events', 'alerts', 'errors']) state.pages[name] = {cursor: null, previous: [], next: null};
        }
        resetPages();
        // This screen uses native, labelled controls, including dynamically added fields.
        if (window.jQuery) {
            for (const [selector, plugin] of [['select', 'selectmenu'], ['input[type=checkbox]', 'checkboxradio'], ['button', 'button']]) {
                window.jQuery(root).find(selector).each(function () {
                    if (window.jQuery(this)[plugin]?.('instance')) window.jQuery(this)[plugin]('destroy');
                });
            }
        }
        function el(tag, text, className) {
            const node = document.createElement(tag);
            if (text !== undefined && text !== null) node.textContent = String(text);
            if (className) node.className = className;
            return node;
        }
        function button(text, action, className) {
            const node = el('button', text, className); node.type = 'button'; node.addEventListener('click', action); return node;
        }
        function option(value, label) { const node = el('option', label); node.value = value; return node; }
        function options(select, values, value) {
            select.replaceChildren(...values.map(([key, label]) => option(key, label)));
            if (value !== undefined && [...select.options].some(item => item.value === String(value))) select.value = value;
        }
        // Keep the same decimal comma and space grouping in every UI language.
        const decimalFormat = new Intl.NumberFormat('fr-FR', {maximumFractionDigits: 3});
        const scientificFormat = new Intl.NumberFormat('fr-FR', {notation: 'scientific', maximumSignificantDigits: 4});
        const percentFormat = new Intl.NumberFormat('fr-FR', {style: 'percent', maximumFractionDigits: 2});
        const dateFormat = new Intl.DateTimeFormat('de-DE', {day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
        const number = value => value === null || value === undefined ? '—' :
            (value !== 0 && Math.abs(value) < .001 ? scientificFormat : decimalFormat).format(value);
        const percent = value => value === null || value === undefined ? '—' : percentFormat.format(value);
        const date = value => value === null || value === undefined ? '—' : dateFormat.format(new Date(typeof value === 'number' ? value / 1000 : value));
        const measurement = (value, unit) => value === null || value === undefined ? '—' : number(value) + (unit ? ' ' + unit : '');
        const countries = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(document.documentElement.lang || 'en', {type: 'region', fallback: 'code'}) : null;
        function country(value) {
            if (!value) return '—';
            if (typeof value !== 'string' || !/^[A-Za-z]{2}$/.test(value)) return value;
            const code = value.toUpperCase(), name = countries?.of(code);
            return name && name !== code ? name + ' (' + code + ')' : code;
        }
        function message(error, target = $('message')) {
            const code = error.code || error.message;
            const lines = [strings[code] || error.message || t('request_error')];
            for (const detail of error.details || []) lines.push(detail.field + ': ' + detail.message);
            target.textContent = lines.join('\n'); target.hidden = false;
        }
        function appError(code, text, details) { const error = new Error(text || t(code)); error.code = code; error.details = details; return error; }
        async function request(path, {method = 'GET', body, signal, headers = {}, base = api} = {}) {
            const controller = new AbortController();
            let timedOut = false;
            const onAbort = () => controller.abort();
            if (signal?.aborted) controller.abort();
            signal?.addEventListener('abort', onAbort, {once: true});
            const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 30000);
            const csrf = document.cookie.split('; ').find(cookie => cookie.startsWith('csrf_access_token='));
            const requestHeaders = {Accept: 'application/json', ...headers};
            if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
            if (csrf) requestHeaders['X-CSRF-TOKEN'] = decodeURIComponent(csrf.slice('csrf_access_token='.length));
            try {
                const response = await fetch(base + path, {method, credentials: 'same-origin', cache: 'no-store',
                    headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal});
                if (response.status === 204) return null;
                if (!(response.headers.get('Content-Type') || '').includes('application/json')) throw appError(response.redirected ? 'unauthorized' : 'request_error');
                const data = await response.json();
                if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                if (!response.ok) {
                    const code = response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' :
                        response.status >= 500 ? 'request_error' : data.error;
                    throw appError(code, data.message, data.details);
                }
                return data;
            } catch (error) {
                if (timedOut) throw appError('timeout');
                if (error.name === 'TypeError') throw appError('request_error');
                throw error;
            } finally {
                clearTimeout(timeout); signal?.removeEventListener('abort', onAbort);
            }
        }
        function urlState() {
            const url = new URL(location.href);
            for (const [name, value] of Object.entries({project: state.project?.id, check: state.check, view: state.tab})) {
                if (value) url.searchParams.set(name, value); else url.searchParams.delete(name);
            }
            history.replaceState(null, '', url);
        }
        function statusTarget(tab) { return $(tab === 'connect' ? 'keys-state' : tab + '-state'); }
        async function run(tab, task, {background = false} = {}) {
            state.controller?.abort();
            const controller = new AbortController(); state.controller = controller;
            $('message').hidden = true;
            const target = statusTarget(tab);
            if (!background) target.replaceChildren(el('span', t('loading')));
            const panel = $('panel-' + tab); panel.setAttribute('aria-busy', 'true');
            refreshStatus();
            const paginated = tab === 'connect' ? 'keys' : tab;
            if (state.pages[paginated]) {
                $(paginated + '-prev').disabled = true; $(paginated + '-next').disabled = true;
            }
            if (tab === 'report' && !background) $('report-data').hidden = true;
            if (tab === 'errors' && !background) $('errors-data').hidden = true;
            try {
                await task(controller.signal);
                if (state.controller === controller && !controller.signal.aborted) state.refreshedAt = Date.now();
            } catch (error) {
                if (controller.signal.aborted || error.name === 'AbortError') return;
                target.replaceChildren(); message(error, target);
                target.append(' ', button(t('retry'), refreshView));
                if (state.pages[paginated]) $(paginated + '-prev').disabled = !state.pages[paginated].previous.length;
            } finally {
                if (state.controller === controller || state.tab !== tab) panel.setAttribute('aria-busy', 'false');
                if (state.controller === controller) refreshStatus();
            }
        }
        async function action(task, target = $('message')) {
            try { await task(); } catch (error) { if (error.name !== 'AbortError') message(error, target); }
        }
        function projectPath(suffix = '') { return '/' + state.project.id + suffix; }
        function populateProjects() {
            options($('project'), [[ '', t('choose_project') ], ...[...state.projects.values()].map(row => [row.id, row.name])], state.project?.id || '');
            $('project').disabled = !state.projects.size;
            $('more-projects').hidden = !state.projectsNext;
        }
        function heading() {
            $('project-name').textContent = state.project.name;
            $('project-description').textContent = presetLabel('preset_site_description', state.project.description, {site: state.project.name});
            $('project-state').textContent = t(state.project.enabled ? 'active' : 'paused');
            $('project-state').classList.toggle('cc-paused', !state.project.enabled);
            if (canEdit) $('toggle-collection').textContent = t(state.project.enabled ? 'pause' : 'resume');
        }
        function clearValidation() {
            state.validationController?.abort(); state.validationController = null;
            $('validation-result').hidden = true;
        }
        function clearKey() {
            clearValidation();
            $('sending-key').value = '';
            $('key-once').hidden = true;
            state.issued = null;
            $('example').textContent = '';
            $('sdk-usage').hidden = true;
            $('sdk-call').textContent = '';
        }
        function activateProject(id, preserveCheck = false) {
            state.bootstrapController?.abort(); state.controller?.abort(); clearKey();
            state.project = state.projects.get(Number(id)) || null;
            state.checks.clear(); state.checksLoaded = false; state.checksNext = null;
            state.definitions = []; state.definitionCheck = null;
            if (!preserveCheck) state.check = null;
            resetPages(); $('filters').replaceChildren(); state.filtersDirty = false;
            $('errors-form').reset(); $('error-code').replaceChildren(option('', t('all'))); state.errorsDirty = false;
            $('errors-data').hidden = true; $('validation-payload').value = '';
            $('delivery-stats').replaceChildren(); $('delivery-state').textContent = '';
            state.refreshedAt = null; refreshStatus();
            for (const host of ['overview-cards', 'overview-rows', 'event-rows', 'key-list', 'stats', 'series-rows', 'group-rows', 'alert-rules', 'incidents']) $(host).replaceChildren();
            $('report-data').hidden = true;
            $('empty').hidden = Boolean(state.project); $('project-area').hidden = !state.project;
            populateProjects();
            if (!state.project) return;
            $('endpoint').value = state.project.receiver?.ingest_url || new URL('/api/v1/client/events', location.origin).href;
            loadReceiverChoices();
            heading(); urlState(); refreshView();
        }
        async function loadReceiverChoices() {
            const project = state.project;
            $('receiver').disabled = true;
            if (canEdit) $('save-receiver').disabled = true;
            try {
                const data = await request('/endpoints', {base: '/api/v1.0/receivers'});
                if (state.project !== project) return;
                const labels = JSON.parse($('receiver-strings').textContent);
                options($('receiver'), [['', labels.current_origin], ...data.items.filter(e => e.role === 'client').map(e => [e.id, e.name + ' — ' + e.url])], project.receiver?.endpoint_id || '');
                $('receiver').disabled = !canEdit;
                if (canEdit) $('save-receiver').disabled = false;
            } catch (error) { if (state.project === project) message(error); }
        }
        if (canEdit) $('save-receiver').addEventListener('click', () => action(async () => {
            const project = state.project;
            $('save-receiver').disabled = true;
            try {
                const receiver = await request('/' + project.id + '/receiver', {method: 'PUT', body: {endpoint_id: $('receiver').value ? Number($('receiver').value) : null}});
                project.receiver = receiver;
                if (state.project === project) {
                    clearValidation();
                    $('endpoint').value = receiver.ingest_url || new URL('/api/v1/client/events', location.origin).href;
                    updateExample();
                }
            } finally { if (state.project === project) $('save-receiver').disabled = false; }
        }));
        function populateChecks() {
            const values = [['', t('choose_check')], ...[...state.checks.values()].map(row => [row.id, checkName(row) + ' · ' + row.code])];
            all('.cc-check-select').forEach(select => options(select, values, state.check || ''));
            all('.cc-more-checks').forEach(node => { node.hidden = !state.checksNext; });
            if (canEdit) { $('edit-definition').disabled = !state.check; $('edit-metadata').disabled = !state.check; }
        }
        async function ensureChecks(signal) {
            if (state.checksLoaded) return;
            const page = await request(projectPath('/checks?limit=100'), {signal});
            const checks = new Map(page.items.map(check => [check.id, check]));
            let selected = state.check;
            if (selected && !checks.has(selected)) {
                const found = await request(projectPath('/checks?limit=1&after_id=' + (state.check - 1)), {signal});
                if (found.items[0]?.id === selected) checks.set(selected, found.items[0]);
                else selected = null;
            }
            state.checks = checks; state.check = selected; state.checksNext = page.next_after_id; state.checksLoaded = true;
            if (!state.check) state.check = state.checks.keys().next().value || null;
            populateChecks(); urlState();
        }
        async function loadMoreChecks() {
            const project = state.project.id, cursor = state.checksNext;
            if (!cursor) return;
            const data = await request('/' + project + '/checks?limit=100&after_id=' + cursor);
            if (state.project?.id !== project || state.checksNext !== cursor) return;
            data.items.forEach(row => state.checks.set(row.id, row)); state.checksNext = data.next_after_id;
            populateChecks();
            if ($('key-dialog')?.open) keyChoices(true);
        }
        function period() {
            const to = Math.floor(Date.now() / 60000) * 60000;
            const from = to - Number($('period').value) * 3600000;
            return {from: new Date(from).toISOString(), to: new Date(to).toISOString()};
        }
        function pageQuery(name, extra = {}) {
            const cursor = state.pages[name].cursor;
            const values = {...extra};
            if (cursor) values[['events', 'alerts', 'errors'].includes(name) ? 'before_id' : 'after_id'] = cursor;
            return new URLSearchParams(values).toString();
        }
        function pageButtons(name, next) {
            state.pages[name].next = next;
            $(name + '-prev').disabled = !state.pages[name].previous.length;
            $(name + '-next').disabled = !next;
        }
        function row(cells) {
            const tr = el('tr'); for (const cell of cells) { const td = el('td'); td.append(cell instanceof Node ? cell : String(cell)); tr.append(td); } return tr;
        }
        async function overview(signal) {
            const data = await request(projectPath('/overview?' + pageQuery('overview', {...period(), checks_limit: 20})), {signal});
            $('overview-cards').replaceChildren(...data.items.map(check => {
                const report = check.report, card = el('article', null, 'host-card cc-check-card');
                const head = el('header', null, 'host-head'), identity = el('div');
                const title = el('h3'); title.append(button(checkName(check), () => { chooseCheck(check.id); selectTab('report'); }, 'cc-link'));
                identity.append(title, el('p', check.code, 'host-subtitle'));
                head.append(identity);
                const values = el('footer', null, 'host-footer cc-check-values');
                values.append(el('span', t('observations') + ': ' + number(report.summary.observations)));
                if (report.summary.outcomes) values.append(el('span', t('error_rate') + ': ' + percent(report.summary.error_rate)));
                const metric = metricLabel(check, report.metric, report.metric_label) || (report.metric === 'duration_ms' ? t('duration') : report.metric) || '—';
                const measured = el('div', null, 'host-block cc-check-measurement');
                const percentile = report.web_vitals?.[report.metric] ? 'p75' : 'p95';
                measured.append(el('span', metric + ' · ≈ ' + percentile), el('strong', measurement(report.summary.metric[percentile], report.unit)));
                values.append(el('span', t(report.state), 'cc-check-state'));
                card.append(head, measured, values);
                return card;
            }));
            $('overview-rows').replaceChildren(...data.items.map(check => {
                state.checks.set(check.id, check);
                const report = check.report;
                const open = button(checkName(check), () => { chooseCheck(check.id); selectTab('report'); }, 'cc-link');
                const name = el('div'); name.append(open, el('div', check.code, 'cc-muted'));
                return row([name, number(report.summary.observations), percent(report.summary.error_rate), metricLabel(check, report.metric, report.metric_label) || (report.metric === 'duration_ms' ? t('duration') : report.metric) || '—',
                    measurement(report.summary.metric.p95, report.unit), t(report.state)]);
            }));
            $('overview-state').textContent = data.items.length ? '' : t('no_checks');
            populateChecks(); pageButtons('overview', data.next_after_id);
        }
        function chooseCheck(id) {
            const next = Number(id) || null;
            if (next === state.check) return;
            state.check = next; state.definitionCheck = null; state.definitions = [];
            clearValidation(); $('validation-payload').value = '';
            $('error-code').replaceChildren(option('', t('all')));
            state.pages.errors = {cursor: null, previous: [], next: null};
            $('filters').replaceChildren(); state.filtersDirty = false; populateChecks(); urlState();
        }
        async function ensureDefinitions(signal) {
            if (!state.check) return false;
            if (state.definitionCheck === state.check) return true;
            const previous = state.definitions.length ? {metric: $('report-metric').value, group: $('report-group').value,
                outcome: $('report-outcome').value} : null;
            const result = await request(projectPath('/checks/' + state.check + '/definitions'), {signal});
            state.definitions = result.items; state.definitionCheck = state.check;
            state.fields = Object.fromEntries(contract.standard.map(name => [name, {type: 'string', label: t(name)}]));
            state.fields._page_url = {type: 'string', label: t('page_url')};
            state.metrics = Object.create(null);
            for (const {definition} of result.items) {
                Object.assign(state.metrics, definition.metrics);
                if (definition.duration) state.metrics.duration_ms = definition.duration;
                for (const [name, field] of Object.entries(definition.context)) {
                    if (field.filterable) state.fields[name] = {...field, label: contextLabel(state.checks.get(state.check), name, field.label)};
                }
            }
            const latest = result.items[result.items.length - 1]?.definition;
            if (!latest) throw appError('request_error');
            options($('report-metric'), Object.entries(state.metrics).map(([key, field]) => [key, metricLabel(state.checks.get(state.check), key, field.label) + ' (' + field.unit + ')']),
                previous?.metric || latest.primary_metric || (latest.duration ? 'duration_ms' : Object.keys(latest.metrics)[0]));
            if (!$('report-metric').options.length) $('report-metric').append(option('', t('none')));
            const defaultGroup = presets.compatible('web_vitals', latest) && state.fields.device ? 'device' : 'platform';
            options($('report-group'), [['', t('none')], ...Object.entries(state.fields).map(([key, field]) => [key, field.label])], previous ? previous.group : defaultGroup);
            $('report-outcome').disabled = !latest.has_outcome;
            defaultOutcome();
            if (previous && previous.metric === $('report-metric').value && latest.has_outcome) $('report-outcome').value = previous.outcome;
            $('connect-version').textContent = t('version') + ': ' + result.items[result.items.length - 1].version;
            return true;
        }
        function defaultOutcome() {
            const latest = state.definitions.at(-1)?.definition;
            $('report-outcome').value = latest?.has_outcome && $('report-metric').value === 'duration_ms' ? 'ok' : 'all';
        }
        function addFilter() {
            if (!state.check || $('filters').children.length >= 8) return;
            state.filtersDirty = true;
            const container = el('div', null, 'cc-filter-row');
            const field = labelledSelect(t('context'), Object.entries(state.fields).map(([key, value]) => [key, value.label]));
            const valueHost = el('div');
            const missing = labelledCheck(t('missing'), false);
            function control() {
                const definition = state.fields[field.input.value];
                const value = definition.type === 'boolean' ? labelledSelect(t('value'), [['true', t('true')], ['false', t('false')]]) : labelledInput(t('value'), '', {maxLength: field.input.value === '_page_url' ? 2048 : 128});
                value.input.dataset.filterValue = 'true'; value.input.disabled = missing.input.checked;
                valueHost.replaceChildren(value.label);
            }
            field.input.dataset.filterField = 'true'; missing.input.dataset.filterMissing = 'true';
            field.input.addEventListener('change', control); missing.input.addEventListener('change', () => { valueHost.querySelector('input, select').disabled = missing.input.checked; });
            container.append(field.label, valueHost, missing.label, button(t('remove'), () => { container.remove(); state.filtersDirty = true; refreshStatus(); })); control(); $('filters').append(container);
            refreshStatus();
        }
        function filters() {
            const result = Object.create(null);
            for (const container of $('filters').children) {
                const name = container.querySelector('[data-filter-field]').value;
                const value = container.querySelector('[data-filter-value]').value;
                const missing = container.querySelector('[data-filter-missing]').checked;
                if (Object.hasOwn(result, name) || !missing && !value) throw appError('invalid_filters');
                result[name] = missing ? null : state.fields[name].type === 'boolean' ? value === 'true' : value;
            }
            return result;
        }
        function stat(label, value) { const item = el('div', null, 'host-card cc-stat'); item.append(el('span', label), el('strong', value)); return item; }
        function vitalCard(name, data, good, fair) {
            const card = stat(name + ' · ≈ p75', measurement(data.p75, name === 'CLS' ? '' : 'ms'));
            if (data.count) {
                const rating = data.p75 <= good ? 'good' : data.p75 <= fair ? 'fair' : 'poor';
                card.dataset.state = {good: 'ready', fair: 'running', poor: 'failed'}[rating];
                card.append(el('span', t('vitals_' + rating) + ' · ' + t('metric_count') + ': ' + number(data.count)));
            } else {
                card.append(el('span', t('no_data')));
            }
            return card;
        }
        function updateChartTheme() {
            const chart = state.chart;
            if (!chart) return;
            const dark = document.querySelector('link[href*="/css/dark.css"]');
            const colors = dark ? ['#55c7ef', '#cc9fea', '#edc96a'] : ['#31afe1', '#00243e', '#d08720'];
            const text = dark ? '#a8becd' : '#4a4a4a';
            chart.data.datasets.forEach((dataset, index) => {
                dataset.borderColor = colors[index];
                dataset.pointBackgroundColor = colors[index];
            });
            chart.options.plugins.legend.labels = {color: text};
            chart.options.scales.x.ticks.color = text;
            chart.options.scales.y.ticks.color = text;
            chart.options.scales.y.title.color = text;
            chart.options.scales.y.grid = {color: dark ? '#31546b' : '#dce6ed'};
            chart.update('none');
        }
        const themeObserver = new MutationObserver(updateChartTheme);
        themeObserver.observe(document.head, {childList: true, subtree: true, attributes: true, attributeFilter: ['href']});
        async function report(signal) {
            if (!await ensureDefinitions(signal)) { $('report-state').textContent = t('no_checks'); return; }
            const query = {...period(), filters: JSON.stringify(filters()), outcome: $('report-outcome').value};
            state.filtersDirty = false;
            if ($('report-metric').value) query.metric = $('report-metric').value;
            if ($('report-group').value) query.group_by = $('report-group').value;
            const data = await request(projectPath('/checks/' + state.check + '/report?' + new URLSearchParams(query)), {signal});
            $('report-state').textContent = t(data.state === 'no_data' ? 'no_data_hint' : data.state === 'processing' ? 'processing_hint' : 'minute_hint');
            const summary = data.summary, metric = summary.metric;
            const vitals = data.web_vitals;
            const percentile = vitals?.lcp_ms ? 'p75' : 'p95';
            if (vitals?.lcp_ms) {
                $('stats').replaceChildren(stat(t('observations'), number(summary.observations)),
                    vitalCard('LCP', vitals.lcp_ms, 2500, 4000), vitalCard('INP', vitals.inp_ms, 200, 500),
                    vitalCard('CLS', vitals.cls, .1, .25));
            } else {
                $('stats').replaceChildren(stat(t('observations'), number(summary.observations)), stat(t('error_rate'), percent(summary.error_rate)),
                    stat(t('metric_count'), number(metric.count)), stat('≈ p95', measurement(metric.p95, data.unit)),
                    stat(t('mean'), measurement(metric.mean, data.unit)), stat(t('minimum'), measurement(metric.min, data.unit)),
                    stat(t('maximum'), measurement(metric.max, data.unit)), stat(t('errors'), summary.outcomes ? number(summary.errors) : '—'));
            }
            $('series-percentile').textContent = $('group-percentile').textContent = '≈ ' + percentile;
            $('report-quality').textContent = t('last_received') + ': ' + date(data.aggregation.last_received_us) + ' · ' +
                t('last_processed') + ': ' + date(data.aggregation.last_processed_us) + ' · ' + t('lag') + ': ' + number(data.aggregation.lag_seconds);
            $('sampling').textContent = t('sampling') + ': ' + percent(summary.sampling.min_probability) + ' – ' + percent(summary.sampling.max_probability) + '. ' + t('sampling_hint');
            $('series-rows').replaceChildren(...data.series.map(point => row([date(point.at), number(point.observations), number(point.metric.count),
                measurement(point.metric.p50, data.unit), measurement(point.metric[percentile], data.unit), measurement(point.metric.p99, data.unit)])));
            $('groups').hidden = !data.group_by;
            $('group-rows').replaceChildren(...data.groups.map(group => row([
                group.value === null ? t('missing') : data.group_by === 'country' ? country(group.value) : typeof group.value === 'boolean' ? t(String(group.value)) : group.value,
                number(group.observations), percent(group.error_rate), number(group.metric.count), measurement(group.metric[percentile], data.unit)])));
            $('omitted').textContent = data.groups_truncated ? t('omitted') + ': ' + number(data.omitted_group_observations) : '';
            $('chart-title').textContent = metricLabel(state.checks.get(state.check), data.metric, data.metric_label || state.metrics[data.metric]?.label) || t('timeline');
            $('chart-empty').hidden = Boolean(metric.count);
            $('report-data').hidden = false;
            state.chart?.destroy(); state.chart = null;
            if (window.Chart) {
                state.chart = new Chart($('chart'), {type: 'line', data: {labels: data.series.map(point => date(point.at)),
                    datasets: ['p50', percentile, 'p99'].map(key => ({label: '≈ ' + key + (data.unit ? ' (' + data.unit + ')' : ''),
                        data: data.series.map(point => point.metric[key]),
                        // With gaps, a lone value has no line segment. Keep its marker visible even in long reports.
                        pointRadius: context => {
                            const values = context.dataset.data, i = context.dataIndex;
                            return values[i] == null ? 0 : values.length <= 120 || values[i - 1] == null || values[i + 1] == null ? 3 : 0;
                        }, pointHoverRadius: 5, pointHitRadius: 10, borderWidth: 2, spanGaps: true}))}, options: {responsive: true, maintainAspectRatio: false,
                    locale: 'fr-FR', animation: false, interaction: {mode: 'index', intersect: false},
                    plugins: {legend: {position: 'bottom'}, tooltip: {callbacks: {
                        label: context => context.dataset.label + ': ' + number(context.parsed.y)
                    }}},
                    onResize: (chart, size) => { chart.options.scales.x.ticks.maxTicksLimit = size.width < 480 ? 3 : 6; },
                    scales: {x: {grid: {display: false}, ticks: {maxTicksLimit: $('chart').parentElement.clientWidth < 480 ? 3 : 6, maxRotation: 0,
                        callback: (_, index) => {
                            const at = data.series[index]?.at;
                            return at ? new Date(at).toLocaleString('de-DE', {
                                ...(Number($('period').value) > 24 ? {month: '2-digit', day: '2-digit'} : {}),
                                hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}) : '';
                        }}}, y: {beginAtZero: false, ticks: {callback: value => number(value)}, title: {display: Boolean(data.unit), text: data.unit}}}}});
                updateChartTheme();
            }
        }
        function browserFormat() {
            return ['sdk', 'browser'].includes($('example-format').value);
        }
        function showSdkExample(config, definition) {
            $('example').textContent = contract.sdkTag(root.dataset.sdk, config);
            const code = contract.literal(config.check);
            if (config.preset === 'operation') {
                $('sdk-instructions').textContent = t('sdk_operation');
                $('sdk-call').textContent = `const measure = window.rmonOperations?.[${code}];\nconst result = await (measure ? measure(() => yourOperation()) : yourOperation());`;
            } else if (config.preset === 'custom') {
                const {metrics, context, duration_ms, status} = contract.example(definition, config.check, config.version);
                delete context.environment;
                delete context.platform;
                const data = {status, duration_ms, metrics, context};
                $('sdk-instructions').textContent = t('sdk_custom');
                $('sdk-call').textContent = `window.rmonChecks?.[${code}]?.(${contract.literal(data)});`;
            }
            $('sdk-usage').hidden = !$('sdk-call').textContent;
        }
        function updateExample() {
            const last = state.definitions.at(-1);
            const check = state.checks.get(state.check);
            const endpoint = $('endpoint').value.trim(), key = $('sending-key').value.trim(), environment = $('example-env').value.trim();
            const identity = state.project?.id + ':' + state.check + ':' + last?.version;
            if ($('collector').dataset.check !== identity) {
                const compatible = last ? presets.list.filter(item => presets.compatible(item.id, last.definition)) : [];
                options($('collector'), [['', t('custom_collector')], ...compatible.map(item => [item.id, t('preset_' + item.id + '_name')])], compatible[0]?.id || '');
                $('collector').dataset.check = identity;
                $('target').value = '';
                if (compatible.length) { $('example-format').value = 'sdk'; $('example-platform').value = 'browser'; }
            }
            const preset = presets.list.find(item => item.id === $('collector').value);
            for (const option of $('example-format').options) option.disabled = Boolean(preset && !['json', 'curl', 'sdk', ...preset.formats].includes(option.value));
            if ($('example-format').selectedOptions[0].disabled) $('example-format').value = 'sdk';
            const format = $('example-format').value, automatic = preset && !['json', 'curl'].includes(format);
            const platform = $('example-platform').value.trim();
            const needsTarget = automatic && preset.id === 'http_reachability';
            const target = $('target').value.trim();
            $('target-field').hidden = $('target-hint').hidden = !needsTarget;
            const validTarget = !needsTarget || (target ? contract.endpoint(target) : browserFormat());
            const ready = last && check && contract.endpoint(endpoint) && environment && platform && validTarget;
            const validKey = /^rmon_pub_[A-Za-z0-9_-]{43}$/.test(key);
            $('prepare-validation').disabled = !last || !check;
            $('validate').disabled = !last || !check || !contract.endpoint(endpoint) || !validKey ||
                !$('validation-payload').value.trim() || Boolean(state.validationController);
            const keyMatches = !state.issued || state.issued.project_key !== key ||
                state.issued.checks.includes(check?.code) && state.issued.environments.includes(environment) &&
                (browserFormat() ? state.issued.origins.length > 0 : format === 'json' || state.issued.allow_no_origin);
            $('copy-example').disabled = !ready || !validKey || !keyMatches;
            $('example-state').textContent = !validTarget ? t('target_required') : !ready ? t('sample_setup') :
                !validKey ? t('sample_key_required') : !keyMatches ? t('sample_key_scope') : '';
            $('example').textContent = '';
            $('sdk-usage').hidden = true;
            $('sdk-call').textContent = '';
            const sendingKey = validKey ? key : 'YOUR_SENDING_KEY';
            if (format === 'sdk') {
                $('example-hint').textContent = t('install_sdk') + (preset?.id === 'web_vitals' ? ' ' + t('preset_web_vitals_description') : '');
                if (!ready) return;
                const config = {key: sendingKey, check: check.code, version: last.version,
                    preset: preset?.id || 'custom', endpoint, environment, platform};
                if (needsTarget && target) config.target = target;
                showSdkExample(config, last.definition);
                return;
            }
            $('example-hint').textContent = automatic ? t('install_' + format) + ' ' +
                (preset.id === 'operation' ? t('operation_' + format) : t('preset_' + preset.id + '_description')) : t('preview_hint');
            if (!ready) return;
            if (automatic) {
                const event = presets.event(check.code, last.version, environment, platform);
                $('example').textContent = presets.snippet(preset.id, format, endpoint, sendingKey, event, target);
            } else {
                const example = contract.example(last.definition, check.code, last.version, environment, platform);
                $('example').textContent = contract.snippet(format, endpoint, sendingKey, example);
            }
        }
        async function keys(signal) {
            const data = await request(projectPath('/keys?' + pageQuery('keys', {limit: 20})), {signal});
            $('key-list').replaceChildren(...data.items.map(key => {
                const card = el('div', null, 'host-card cc-key-card'); const head = el('div', null, 'cc-section-head');
                head.append(el('strong', presetLabel('preset_site_key', key.name)), el('span', key.revoked ? t('revoked') : key.prefix + '…', 'cc-badge'));
                if (canEdit && !key.revoked) head.append(button(t('revoke'), () => revokeKey(key)));
                card.append(head, el('p', t('check') + ': ' + key.checks.join(', ')), el('p', t('environment') + ': ' + key.environments.join(', ')),
                    el('p', t('origins') + ': ' + (key.origins.join(', ') || '—')), el('p', t('allow_no_origin') + ': ' + t(String(key.allow_no_origin))),
                    el('p', t('last_received') + ': ' + date(key.last_used_us), 'cc-muted'));
                return card;
            }));
            $('keys-state').textContent = data.items.length ? '' : t('no_keys'); pageButtons('keys', data.next_after_id);
        }
        async function alerts(signal) {
            const project = state.project.id;
            const [rules, history] = await Promise.all([
                request('/' + project + '/alerts', {signal}),
                request('/' + project + '/incidents?' + pageQuery('alerts', {}), {signal})
            ]);
            if (state.project?.id !== project || signal.aborted) return;
            $('alerts-state').textContent = rules.items.length ? '' : t('alert_empty');
            $('alert-rules').replaceChildren(...rules.items.map(rule => {
                const card = el('article', null, 'host-card cc-card cc-key-card'), head = el('div', null, 'cc-section-head');
                head.append(el('strong', rule.name), el('span', t(!rule.enabled || !state.project.enabled ? 'paused' : 'alert_' + rule.evaluation), 'cc-badge'));
                if (canEdit) {
                    head.append(button(t('edit_alert'), () => action(() => openAlert(rule))));
                    const toggle = button(t(rule.enabled ? 'alert_pause' : 'alert_resume'), () => action(async () => {
                        toggle.disabled = true;
                        try {
                            await request('/' + project + '/alerts/' + rule.id, {method: 'PUT', body: {
                                check_id: rule.check_id, name: rule.name, config: rule.config,
                                enabled: !rule.enabled, revision: rule.revision
                            }});
                            refreshView();
                        } finally { toggle.disabled = false; }
                    }));
                    head.append(toggle);
                }
                const config = rule.config, comparison = {gt: '>', gte: '≥', lt: '<', lte: '≤'}[config.operator];
                const value = config.statistic === 'error_rate' ? t('error_rate') + ' (%)' : config.statistic + '(' + config.metric + ')';
                card.dataset.state = rule.active_incident_id ? 'failed' : rule.evaluation === 'ok' ? 'ready' : 'unknown';
                card.append(head, el('p', value + ' ' + comparison + ' ' + number(config.threshold) + ' · ' + config.environment));
                card.append(el('p', t('alert_window') + ': ' + number(config.window_minutes) + ' · ' + t('alert_samples') + ': ' + number(config.min_samples), 'cc-muted'));
                card.append(el('p', t('value') + ': ' + number(rule.last_value) + ' · ' + t('observations') + ': ' + number(rule.sample_count) + ' · ' + date(rule.evaluated_us || null), 'cc-muted'));
                return card;
            }));
            $('incidents').replaceChildren(...history.items.map(incident => {
                const card = el('article', null, 'host-card cc-card cc-key-card'), head = el('div', null, 'cc-section-head');
                head.append(el('strong', incident.snapshot.name), el('span', t(incident.closed_us ? 'alert_resolved' : 'alert_open'), 'cc-badge'));
                if (canEdit && incident.deliveries.some(item => item.status === 'failed')) {
                    const retry = button(t('alert_retry'), () => action(async () => {
                        retry.disabled = true;
                        try { await request('/' + project + '/incidents/' + incident.id + '/retry', {method: 'POST'}); refreshView(); }
                        finally { retry.disabled = false; }
                    })); head.append(retry);
                }
                card.dataset.state = incident.closed_us ? 'ready' : 'failed';
                card.append(head, el('p', incident.snapshot.check_name + ' · ' + incident.snapshot.config.environment),
                    el('p', date(incident.opened_us) + (incident.closed_us ? ' → ' + date(incident.closed_us) : ''), 'cc-muted'));
                for (const delivery of incident.deliveries) card.append(el('p',
                    delivery.channel + ' · ' + t(delivery.level === 'info' ? 'alert_resolved' : 'alert_trigger') + ': ' + t('alert_' + delivery.status), 'cc-muted'));
                return card;
            }));
            if (!history.items.length) $('incidents').append(el('p', t('incidents_empty'), 'cc-muted'));
            pageButtons('alerts', history.next_before_id);
        }
        let editingAlert = null;
        async function openAlert(rule) {
            const project = state.project.id;
            if (rule) chooseCheck(rule.check_id);
            if (!await ensureDefinitions()) throw appError('choose_check');
            const check = state.check;
            const channels = await request('/' + project + '/alert-channels');
            if (state.project?.id !== project || state.check !== check) return;
            const form = $('alert-form'); form.reset();
            editingAlert = {project, check, rule};
            $('alert-title').textContent = t(rule ? 'edit_alert' : 'new_alert');
            $('alert-check-name').textContent = state.checks.has(check) ? checkName(state.checks.get(check)) : String(check);
            options(form.elements.metric, Object.entries(state.metrics).map(([name, field]) => [name, metricLabel(state.checks.get(check), name, field.label) + ' (' + field.unit + ')']));
            if (!form.elements.metric.options.length) form.elements.metric.append(option('', t('none')));
            const config = rule?.config || {};
            for (const name of ['environment', 'metric', 'statistic', 'outcome', 'operator', 'threshold', 'window_minutes', 'min_samples', 'breach_windows', 'recovery_windows', 'delay_minutes']) {
                if (config[name] !== undefined) form.elements[name].value = config[name];
            }
            form.elements.name.value = rule?.name || '';
            form.elements.enabled.checked = rule?.enabled ?? true;
            const hasOutcome = state.definitions.at(-1).definition.has_outcome;
            form.elements.statistic.querySelector('[value="error_rate"]').disabled = !hasOutcome;
            if (!Object.keys(state.metrics).length) form.elements.statistic.value = 'error_rate';
            const updateOutcome = () => {
                const rate = form.elements.statistic.value === 'error_rate';
                form.elements.metric.disabled = rate;
                form.elements.outcome.disabled = rate || !hasOutcome;
                if (rate || !hasOutcome) form.elements.outcome.value = 'all';
                form.elements.threshold.min = rate ? '0' : '';
                form.elements.threshold.max = rate ? '100' : '';
            };
            form.elements.statistic.onchange = updateOutcome; updateOutcome();
            $('alert-filters').replaceChildren();
            for (const [name, field] of Object.entries(state.fields)) {
                if (name === 'environment') continue;
                const selected = Object.hasOwn(config.filters || {}, name);
                const mode = labelledSelect(field.label, [['any', t('all')], ['equals', t('value')], ['missing', t('missing')]],
                    selected ? config.filters[name] === null ? 'missing' : 'equals' : 'any');
                const input = field.type === 'boolean'
                    ? labelledSelect(t('value'), [['true', t('true')], ['false', t('false')]], String(config.filters?.[name] ?? true))
                    : labelledInput(t('value'), config.filters?.[name] || '', {maxLength: name === '_page_url' ? 2048 : 128});
                const container = el('div'); container.dataset.name = name; container.dataset.type = field.type;
                mode.input.dataset.mode = 'true'; input.input.dataset.value = 'true';
                const toggle = () => { input.label.hidden = mode.input.value !== 'equals'; };
                mode.input.addEventListener('change', toggle); toggle(); container.append(mode.label, input.label);
                $('alert-filters').append(container);
            }
            $('alert-channels').replaceChildren(...channels.items.map(channel => {
                const selected = config.channels?.some(item => item.kind === channel.kind && item.id === channel.id);
                const field = labelledCheck(channel.kind + ' · ' + channel.name, Boolean(selected));
                field.input.dataset.kind = channel.kind; field.input.value = channel.id; return field.label;
            }));
            if (!channels.items.length) $('alert-channels').append(el('p', t('alert_no_channels')));
            openDialog('alert');
        }
        async function connect(signal) {
            const hasCheck = await ensureDefinitions(signal); updateExample();
            $('delivery-stats').replaceChildren(); $('delivery-state').textContent = t(hasCheck ? 'loading' : 'no_checks');
            if (hasCheck) {
                let data;
                try { data = await request(projectPath('/checks/' + state.check + '/diagnostics'), {signal}); }
                catch (error) { if (!signal.aborted) $('delivery-state').textContent = t('request_error'); throw error; }
                const quality = data.aggregation;
                $('delivery-state').textContent = t(!data.enabled ? 'delivery_paused' : quality.failed_intervals ? 'delivery_failed' :
                    quality.pending_intervals ? 'delivery_processing' : quality.last_received_us ? 'delivery_received' : 'delivery_waiting');
                $('delivery-stats').replaceChildren(stat(t('last_received'), date(quality.last_received_us)),
                    stat(t('last_processed'), date(quality.last_processed_us)), stat(t('pending_intervals'), number(quality.pending_intervals)),
                    stat(t('failed_intervals'), number(quality.failed_intervals)));
            }
            await keys(signal);
        }
        async function validateConnection() {
            if ($('validate').disabled) return;
            clearValidation();
            const controller = new AbortController(); state.validationController = controller;
            let timedOut = false;
            const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 15000);
            const target = $('validation-result'); target.hidden = false; target.textContent = t('loading');
            updateExample();
            try {
                let event;
                try { event = JSON.parse($('validation-payload').value); }
                catch (_) { throw appError('validation_json'); }
                const response = await fetch($('endpoint').value.trim(), {
                    method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: controller.signal,
                    headers: {'Content-Type': 'text/plain;charset=UTF-8', Accept: 'application/json'},
                    body: JSON.stringify({schema_version: 1, project_key: $('sending-key').value.trim(), events: [event], validate_only: true})
                });
                if (!(response.headers.get('Content-Type') || '').includes('application/json')) throw appError('validation_response');
                const data = await response.json();
                if (state.validationController !== controller) return;
                if (!response.ok) {
                    const lines = ['HTTP ' + response.status + ' · ' + t('collector_' + data.error)];
                    if (!strings['collector_' + data.error]) lines[0] = 'HTTP ' + response.status + ' · ' + t('validation_rejected');
                    for (const detail of data.details || []) {
                        lines.push((detail.field || (detail.event !== undefined ? 'events.' + detail.event : '')) + ': ' + (detail.message || t('validation_rejected')));
                    }
                    if (data.details?.some(detail => detail.field === 'validate_only')) lines.push(t('validation_update'));
                    if (response.headers.get('Retry-After')) lines.push(t('retry_after') + ': ' + response.headers.get('Retry-After'));
                    target.textContent = lines.join('\n');
                } else {
                    target.textContent = t(data.validated === 1 && data.stored === false ? 'validation_ok' : 'validation_response');
                }
            } catch (error) {
                if (state.validationController !== controller) return;
                target.textContent = t(timedOut ? 'validation_timeout' : error.code || 'validation_network');
            } finally {
                clearTimeout(timeout);
                if (state.validationController === controller) { state.validationController = null; updateExample(); }
            }
        }
        async function errors(signal) {
            if (!state.check) { $('errors-state').textContent = t('no_checks'); return; }
            const filters = {};
            for (const [field, id] of [['environment', 'environment'], ['platform', 'platform'], ['app_version', 'app-version'], ['_page_url', 'page-url']]) {
                const value = $('errors-' + id).value.trim(); if (value) filters[field] = value;
            }
            const selected = $('error-code').value;
            const query = {...period(), filters: JSON.stringify(filters), limit: 20};
            if (selected) query.code = JSON.parse(selected) ?? '';
            const data = await request(projectPath('/checks/' + state.check + '/errors?' + pageQuery('errors', query)), {signal});
            $('errors-state').textContent = data.matched ? '' : t('no_errors');
            $('errors-summary').textContent = t('errors') + ': ' + number(data.total) +
                (selected ? ' · ' + t('matching_errors') + ': ' + number(data.matched) : '');
            $('errors-retention').hidden = !data.retention_limited;
            const codes = [['', t('all')], ...data.groups.map(group => [JSON.stringify(group.code), group.code || t('error_no_code')])];
            if (selected && !codes.some(([value]) => value === selected)) codes.push([selected, JSON.parse(selected) || t('error_no_code')]);
            options($('error-code'), codes, selected);
            $('error-groups').replaceChildren(...data.groups.map(group => row([
                button(group.code || t('error_no_code'), () => { $('error-code').value = JSON.stringify(group.code); changeErrorCode(); }, 'cc-link'),
                number(group.count), date(group.first_seen_us), date(group.last_seen_us)])));
            $('error-rows').replaceChildren(...data.items.map(record => {
                const event = record.event, error = el('div'), context = el('div');
                error.append(el('strong', event.error?.code || t('error_no_code')), el('p', event.error?.message || '—'));
                for (const field of ['environment', 'platform', 'app_version', 'country']) {
                    context.append(el('div', t(field) + ': ' + (field === 'country' ? country(event.context?.country) : event.context?.[field] || '—')));
                }
                const details = el('details'); details.append(el('summary', t('details')), el('pre', JSON.stringify(event, null, 2)));
                return row([date(event.observed_at), error, context, event.page_url || '—', details]);
            }));
            $('errors-data').hidden = false; pageButtons('errors', data.next_before_id);
        }
        function changeErrorCode() {
            state.pages.errors = {cursor: null, previous: [], next: null}; refreshView();
        }
        async function events(signal) {
            const data = await request(projectPath('/events?' + pageQuery('events', {limit: 20})), {signal});
            $('event-rows').replaceChildren(...data.items.map(record => {
                const details = el('details'); details.append(el('summary', t('details')), el('pre', JSON.stringify(record.event, null, 2)));
                return row([date(record.received_us), record.event.check, record.event.status ? t(record.event.status) : '—', measurement(record.event.duration_ms, 'ms'),
                    country(record.event.context?.country), record.event.page_url || '—', details]);
            }));
            $('events-state').textContent = data.items.length ? '' : t('no_events'); pageButtons('events', data.next_before_id);
        }
        function refreshView({background = false} = {}) {
            if (!state.project) return loadProjects();
            const tab = state.tab;
            return run(tab, async signal => {
                await ensureChecks(signal);
                await ({overview, report, connect, events, alerts, errors})[tab](signal);
            }, {background});
        }
        function selectTab(tab) {
            if (!['overview', 'report', 'connect', 'events', 'alerts', 'errors'].includes(tab)) tab = 'overview';
            if (tab !== 'connect') clearValidation();
            state.tab = tab;
            state.refreshedAt = null;
            all('[data-tab]').forEach(node => { const active = node.dataset.tab === tab; node.setAttribute('aria-selected', String(active)); node.tabIndex = active ? 0 : -1; $('panel-' + node.dataset.tab).hidden = !active; });
            urlState(); refreshView();
        }
        function labelledInput(text, value, attrs = {}) {
            const label = el('label', text), input = el('input'); input.type = 'text'; input.value = value;
            Object.assign(input, attrs); label.append(input); return {label, input};
        }
        function labelledSelect(text, values, selected) {
            const label = el('label', text), input = el('select'); options(input, values, selected); label.append(input); return {label, input};
        }
        function labelledCheck(text, checked) {
            const label = el('label', null, 'cc-check'), input = el('input'); input.type = 'checkbox'; input.checked = checked;
            label.append(input, document.createTextNode(text)); return {label, input};
        }
        function control(container, name, item) { item.input.dataset.field = name; container.append(item.label); return item.input; }
        const field = (row, name) => row.querySelector('[data-field="' + name + '"]');
        function addMetric(name = '', metric = {}) {
            if ($('metrics').children.length >= 20) return;
            const container = el('div', null, 'cc-field-row'), grid = el('div', null, 'cc-field-grid');
            control(grid, 'name', labelledInput(t('code'), name, {required: true, maxLength: 64, pattern: '[a-z][a-z0-9_.]{0,63}'}));
            const labelInput = control(grid, 'label', labelledInput(t('label'), '', {required: true, maxLength: 160}));
            displayLabel(labelInput, metric.label || '', metricLabel(state.editing?.check, name, metric.label || ''));
            control(grid, 'type', labelledSelect(t('type'), [['number', t('number')], ['integer', t('integer')]], metric.type || 'number'));
            control(grid, 'unit', labelledInput(t('unit'), metric.unit || '', {required: true, maxLength: 32}));
            control(grid, 'minimum', labelledInput(t('minimum'), metric.minimum ?? '', {type: 'number', step: 'any'}));
            control(grid, 'maximum', labelledInput(t('maximum'), metric.maximum ?? '', {type: 'number', step: 'any'}));
            control(grid, 'required', labelledCheck(t('required'), Boolean(metric.required)));
            container.append(grid, button(t('remove'), () => { container.remove(); editorChanged(); })); $('metrics').append(container);
            editorChanged();
        }
        function addContext(name = '', value = {}) {
            if ($('context').children.length >= 11) return;
            const container = el('div', null, 'cc-field-row'), grid = el('div', null, 'cc-field-grid');
            control(grid, 'name', labelledInput(t('code'), name, {required: true, maxLength: 64, pattern: '[a-z][a-z0-9_.]{0,63}'}));
            const labelInput = control(grid, 'label', labelledInput(t('label'), '', {required: true, maxLength: 160}));
            displayLabel(labelInput, value.label || '', contextLabel(state.editing?.check, name, value.label || ''));
            const type = control(grid, 'type', labelledSelect(t('type'), [['string', t('string')], ['enum', t('enum')], ['boolean', t('boolean')]], value.type || 'string'));
            control(grid, 'required', labelledCheck(t('required'), Boolean(value.required)));
            control(grid, 'filterable', labelledCheck(t('filterable'), Boolean(value.filterable)));
            const label = el('label', t('enum_hint')), textarea = el('textarea'); textarea.value = (value.values || []).join('\n'); textarea.rows = 3; textarea.maxLength = 6449;
            label.append(textarea); control(grid, 'values', {label, input: textarea});
            const sync = () => { label.hidden = type.value !== 'enum'; textarea.disabled = type.value !== 'enum'; };
            type.addEventListener('change', sync); sync();
            container.append(grid, button(t('remove'), () => { container.remove(); editorChanged(); })); $('context').append(container); editorChanged();
        }
        function definitionBody() {
            const result = {has_outcome: $('has-outcome').checked, duration: null, metrics: Object.create(null), context: Object.create(null), primary_metric: $('primary-metric').value || null};
            if ($('has-duration').checked) result.duration = {label: storedLabel($('duration-label')), type: 'number', unit: 'ms',
                required: $('duration-required').checked, minimum: contract.number($('duration-min').value), maximum: contract.number($('duration-max').value)};
            for (const container of $('metrics').children) {
                const name = field(container, 'name').value.trim();
                if (Object.hasOwn(result.metrics, name)) throw appError('invalid_definition');
                result.metrics[name] = {label: storedLabel(field(container, 'label')), type: field(container, 'type').value,
                    unit: field(container, 'unit').value.trim(), required: field(container, 'required').checked,
                    minimum: contract.number(field(container, 'minimum').value), maximum: contract.number(field(container, 'maximum').value)};
            }
            for (const container of $('context').children) {
                const name = field(container, 'name').value.trim();
                if (Object.hasOwn(result.context, name)) throw appError('invalid_definition');
                const type = field(container, 'type').value;
                result.context[name] = {label: storedLabel(field(container, 'label')), type, required: field(container, 'required').checked,
                    filterable: field(container, 'filterable').checked,
                    values: type === 'enum' ? field(container, 'values').value.split('\n').map(value => value.trim()).filter(Boolean) : []};
            }
            return contract.validate(result);
        }
        function editorChanged() {
            if (!canEdit) return;
            const selected = $('primary-metric').value;
            const values = [['', t('none')]];
            if ($('has-duration').checked) values.push(['duration_ms', $('duration-label').value || t('duration')]);
            for (const container of $('metrics').children) {
                const name = field(container, 'name').value.trim();
                if (name) values.push([name, field(container, 'label').value || name]);
            }
            options($('primary-metric'), values, selected);
            $('duration-fields').hidden = !$('has-duration').checked;
            $('duration-fields').querySelectorAll('input').forEach(node => { node.disabled = !$('has-duration').checked; });
            $('add-metric').disabled = $('metrics').children.length >= 20; $('add-context').disabled = $('context').children.length >= 11;
            try {
                const form = $('definition-form');
                $('definition-preview').textContent = JSON.stringify(contract.example(definitionBody(), form.elements.code.value || 'operation',
                    state.editing ? state.editing.version + 1 : 1), null, 2);
            } catch (_) { $('definition-preview').textContent = t('invalid_definition'); }
        }
        function openDialog(id) {
            const dialog = $(id + '-dialog'); dialog.querySelector('.cc-form-error').hidden = true; dialog.showModal();
            refreshStatus();
        }
        function fillEditor(check, version, definition, preset = '') {
            const form = $('definition-form'); form.reset();
            state.editing = check ? {id: check.id, version, check} : null;
            for (const name of ['name', 'code', 'description']) { form.elements[name].value = checkLabel(check, name, check?.[name] || ''); form.elements[name].disabled = Boolean(check); }
            $('definition-title').textContent = t(check ? 'edit_definition' : 'new_check'); $('version-hint').hidden = !check;
            $('template-field').hidden = Boolean(check); $('template').value = preset;
            $('definition-fields').open = !preset;
            $('template-hint').textContent = t(preset ? 'preset_' + preset + '_description' : 'template_hint');
            $('has-outcome').checked = definition.has_outcome; $('has-outcome').disabled = Boolean(check);
            $('has-duration').checked = Boolean(definition.duration);
            const durationLabel = definition.duration?.label || t('duration');
            displayLabel($('duration-label'), durationLabel, metricLabel(check, 'duration_ms', durationLabel));
            $('duration-min').value = definition.duration?.minimum ?? 0; $('duration-max').value = definition.duration?.maximum ?? '';
            $('duration-required').checked = Boolean(definition.duration?.required);
            $('metrics').replaceChildren(); $('context').replaceChildren();
            for (const [name, metric] of Object.entries(definition.metrics)) addMetric(name, metric);
            for (const [name, context] of Object.entries(definition.context)) addContext(name, context);
            editorChanged(); $('primary-metric').value = definition.primary_metric || ''; editorChanged();
            if (!$('definition-dialog').open) openDialog('definition');
        }
        function keyChoices(preserve) {
            const selected = preserve ? new Set([...$('key-checks').querySelectorAll('input:checked')].map(input => input.value)) : new Set([state.checks.get(state.check)?.code]);
            $('key-checks').replaceChildren(...[...state.checks.values()].map(check => {
                const value = labelledCheck(checkName(check) + ' · ' + check.code, selected.has(check.code)); value.input.value = check.code; return value.label;
            }));
        }
        function formAction(id, task) {
            const form = $(id + '-form'), dialog = $(id + '-dialog');
            form.addEventListener('submit', async event => {
                event.preventDefault(); if (dialog.dataset.busy === 'true' || !form.reportValidity()) return;
                const errorTarget = form.querySelector('.cc-form-error'); errorTarget.hidden = true;
                dialog.dataset.busy = 'true';
                const controls = [...form.querySelectorAll('input, select, textarea, button')].map(node => [node, node.disabled]);
                controls.forEach(([node]) => { node.disabled = true; });
                try { await task(form); dialog.close(); }
                catch (error) { message(error, errorTarget); errorTarget.scrollIntoView?.({block: 'nearest'}); }
                finally { dialog.dataset.busy = 'false'; controls.forEach(([node, disabled]) => { node.disabled = disabled; }); }
            });
            dialog.addEventListener('cancel', event => { if (dialog.dataset.busy === 'true') event.preventDefault(); });
        }
        async function revokeKey(key) {
            if (!confirm(t('revoke_confirm'))) return;
            const project = state.project.id;
            await action(async () => {
                await request('/' + project + '/keys/' + key.id, {method: 'DELETE'});
                if (state.project?.id !== project) return;
                clearValidation();
                if (state.issued?.id === key.id) clearKey();
                updateExample(); refreshView();
            });
        }
        if (canEdit) {
            let metadataCheck;
            $('edit-metadata').addEventListener('click', () => {
                const check = state.checks.get(state.check);
                metadataCheck = {...check, project: state.project.id};
                displayLabel($('metadata-form').elements.name, check.name, checkName(check));
                displayLabel($('metadata-form').elements.description, check.description || '', checkLabel(check, 'description', check.description || ''));
                openDialog('metadata');
            });
            formAction('metadata', async form => {
                const check = await request('/' + metadataCheck.project + '/checks/' + metadataCheck.id, {method: 'PATCH', body: {
                    name: storedLabel(form.elements.name), description: storedLabel(form.elements.description),
                    previous_name: metadataCheck.name, previous_description: metadataCheck.description || ''
                }});
                if (state.project?.id !== metadataCheck.project) return;
                state.checks.set(check.id, check); populateChecks(); refreshView();
            });
            $('new-alert').addEventListener('click', () => action(() => openAlert()));
            formAction('alert', async form => {
                if (state.project?.id !== editingAlert.project) throw appError('request_error');
                const config = {};
                for (const name of ['environment', 'metric', 'statistic', 'outcome', 'operator']) config[name] = form.elements[name].value;
                if (config.statistic === 'error_rate') config.metric = 'error_rate';
                for (const name of ['threshold', 'window_minutes', 'min_samples', 'breach_windows', 'recovery_windows', 'delay_minutes']) config[name] = Number(form.elements[name].value);
                config.filters = {};
                for (const node of $('alert-filters').children) {
                    const mode = node.querySelector('[data-mode]').value, value = node.querySelector('[data-value]').value;
                    if (mode === 'any') continue;
                    if (mode === 'equals' && !value) throw appError('invalid_filters');
                    config.filters[node.dataset.name] = mode === 'missing' ? null : node.dataset.type === 'boolean' ? value === 'true' : value;
                }
                config.channels = [...$('alert-channels').querySelectorAll('input:checked')].map(node => ({kind: node.dataset.kind, id: Number(node.value)}));
                if (!config.channels.length) throw appError('alert_select_channels');
                const rule = editingAlert.rule;
                const body = {check_id: editingAlert.check, name: form.elements.name.value.trim(), enabled: form.elements.enabled.checked, config};
                if (rule) body.revision = rule.revision;
                await request('/' + editingAlert.project + '/alerts' + (rule ? '/' + rule.id : ''), {method: rule ? 'PUT' : 'POST', body});
                refreshView();
            });
            $('new-project').addEventListener('click', () => { $('project-form').reset(); openDialog('project'); });
            formAction('project', async form => {
                const value = await request('', {method: 'POST', body: {name: form.elements.name.value.trim(), description: form.elements.description.value.trim()}});
                state.projects.set(value.id, value); activateProject(value.id);
            });
            function newCheck(preset = '') {
                const value = preset ? presets.create(preset, t) : {definition: {has_outcome: true, duration: {label: t('duration'), unit: 'ms', type: 'number', minimum: 0}, metrics: {}, context: {}, primary_metric: 'duration_ms'}};
                fillEditor(null, 0, value.definition, preset);
                for (const name of ['name', 'code', 'description']) $('definition-form').elements[name].value = value[name] || '';
                editorChanged();
            }
            options($('template'), [['', t('custom_template')], ...presets.list.map(item => [item.id, t('preset_' + item.id + '_name')])]);
            $('new-check').addEventListener('click', () => newCheck());
            $('template').addEventListener('change', () => newCheck($('template').value));
            $('edit-definition').addEventListener('click', () => action(async () => {
                // Fetch again when opening an editor; the save also checks this version.
                const project = state.project.id, check = state.check;
                const result = await request('/' + project + '/checks/' + check + '/definitions');
                if (state.project?.id !== project || state.check !== check) return;
                const latest = result.items.at(-1); fillEditor(state.checks.get(check), latest.version, latest.definition);
            }));
            $('add-metric').addEventListener('click', () => addMetric()); $('add-context').addEventListener('click', () => addContext());
            $('definition-form').addEventListener('input', editorChanged); $('definition-form').addEventListener('change', editorChanged);
            formAction('definition', async form => {
                const body = definitionBody(); let check;
                if (state.editing) {
                    const result = await request(projectPath('/checks/' + state.editing.id + '/definitions'), {method: 'POST', body, headers: {'If-Match': '"' + state.editing.version + '"'}});
                    check = state.checks.get(state.editing.id); check.current_version = result.version;
                } else {
                    check = await request(projectPath('/checks'), {method: 'POST', body: {name: form.elements.name.value.trim(), code: form.elements.code.value.trim(), description: form.elements.description.value.trim(), definition: body}});
                    state.checks.set(check.id, check);
                }
                state.definitionCheck = null; chooseCheck(check.id); populateChecks(); selectTab('connect');
            });
            $('new-key').addEventListener('click', () => {
                if (!state.checks.size) { message(appError('no_checks')); return; }
                const form = $('key-form'); form.reset();
                form.elements.name.value = state.checks.get(state.check)?.name || '';
                form.elements.environments.value = $('example-env').value.trim() || 'production';
                form.elements.allow_no_origin.checked = !browserFormat();
                keyChoices(false); openDialog('key');
            });
            formAction('key', async form => {
                const checks = [...$('key-checks').querySelectorAll('input:checked')].map(input => input.value);
                if (!checks.length || checks.length > 100) throw appError('validation_error');
                if (browserFormat() && !form.elements.origins.value.trim()) throw appError('browser_origin_required');
                const result = await request(projectPath('/keys'), {method: 'POST', body: {name: form.elements.name.value.trim(), checks,
                    environments: form.elements.environments.value.split(',').map(value => value.trim()).filter(Boolean),
                    origins: form.elements.origins.value.split('\n').map(value => value.trim()).filter(Boolean), allow_no_origin: form.elements.allow_no_origin.checked}});
                clearValidation(); state.issued = result; $('sending-key').value = result.project_key;
                $('example-env').value = result.environments[0]; $('key-once').hidden = false;
                const match = [...state.checks.values()].find(check => result.checks.includes(check.code));
                chooseCheck(match.id); state.pages.keys = {cursor: null, previous: [], next: null}; refreshView();
            });
            $('toggle-collection').addEventListener('click', () => {
                if (state.project.enabled && !confirm(t('pause_confirm'))) return;
                const project = state.project.id, enabled = !state.project.enabled;
                const button = $('toggle-collection'); button.disabled = true;
                action(async () => {
                    const result = await request('/' + project, {method: 'PATCH', body: {enabled}}); state.projects.set(result.id, result);
                    if (state.project?.id === project) { state.project = result; clearValidation(); heading(); refreshView(); }
                }).finally(() => { button.disabled = false; });
            });
            all('[data-close]').forEach(node => node.addEventListener('click', () => { const dialog = node.closest('dialog'); if (dialog.dataset.busy !== 'true') dialog.close(); }));
        }
        all('[data-tab]').forEach(node => {
            node.setAttribute('role', 'tab');
            node.addEventListener('click', () => selectTab(node.dataset.tab));
            node.addEventListener('keydown', event => {
                const tabs = all('[data-tab]'); let next;
                if (event.key === 'ArrowRight') next = (tabs.indexOf(node) + 1) % tabs.length;
                if (event.key === 'ArrowLeft') next = (tabs.indexOf(node) + tabs.length - 1) % tabs.length;
                if (event.key === 'Home') next = 0; if (event.key === 'End') next = tabs.length - 1;
                if (next !== undefined) { event.preventDefault(); tabs[next].focus(); selectTab(tabs[next].dataset.tab); }
            });
        });
        $('project').addEventListener('change', () => activateProject($('project').value));
        $('more-projects').addEventListener('click', () => action(async () => {
            if (!state.projectsNext) return;
            const cursor = state.projectsNext; const data = await request('?limit=100&after_id=' + cursor);
            if (state.projectsNext !== cursor) return;
            data.items.forEach(project => state.projects.set(project.id, project)); state.projectsNext = data.next_after_id; populateProjects();
        }));
        all('.cc-more-checks').forEach(node => node.addEventListener('click', () => action(loadMoreChecks,
            $('key-dialog')?.open ? $('key-form').querySelector('.cc-form-error') : $('message'))));
        all('.cc-check-select').forEach(node => node.addEventListener('change', () => { chooseCheck(node.value); refreshView(); }));
        $('period').addEventListener('change', () => { resetPages(); refreshView(); });
        $('refresh').addEventListener('click', () => { resetPages(); state.definitionCheck = null; refreshView(); });
        $('report-form').addEventListener('submit', event => { event.preventDefault(); refreshView(); });
        $('report-metric').addEventListener('change', () => { defaultOutcome(); refreshView(); });
        for (const name of ['report-group', 'report-outcome']) $(name).addEventListener('change', refreshView);
        $('add-filter').addEventListener('click', addFilter);
        for (const event of ['input', 'change']) $('filters').addEventListener(event, () => { state.filtersDirty = true; refreshStatus(); });
        $('errors-form').addEventListener('submit', event => { event.preventDefault(); state.errorsDirty = false; changeErrorCode(); });
        $('errors-form').addEventListener('input', () => { state.errorsDirty = true; refreshStatus(); });
        $('error-code').addEventListener('change', changeErrorCode);
        $('prepare-validation').addEventListener('click', () => {
            clearValidation();
            const last = state.definitions.at(-1), check = state.checks.get(state.check);
            $('validation-payload').value = JSON.stringify(contract.example(last.definition, check.code, last.version,
                $('example-env').value.trim(), $('example-platform').value.trim()), null, 2);
            updateExample();
        });
        $('validate').addEventListener('click', validateConnection);
        $('validation-payload').addEventListener('input', () => { clearValidation(); updateExample(); });
        for (const name of ['overview', 'keys', 'events', 'alerts', 'errors']) {
            $(name + '-next').addEventListener('click', () => { const page = state.pages[name]; if (!page.next) return; page.previous.push(page.cursor); page.cursor = page.next; refreshView(); });
            $(name + '-prev').addEventListener('click', () => { const page = state.pages[name]; if (!page.previous.length) return; page.cursor = page.previous.pop(); refreshView(); });
        }
        for (const id of ['endpoint', 'sending-key', 'example-env', 'example-platform', 'example-format', 'target']) $(id).addEventListener('input', () => { clearValidation(); updateExample(); });
        $('collector').addEventListener('change', updateExample);
        $('example-format').addEventListener('change', () => {
            const platform = {sdk: 'browser', browser: 'browser', dotnet: 'windows', android: 'android'}[$('example-format').value];
            if (platform && ['browser', 'windows', 'android'].includes($('example-platform').value)) $('example-platform').value = platform;
            updateExample();
        });
        $('copy-example').addEventListener('click', () => action(async () => {
            try { await navigator.clipboard.writeText($('example').textContent); $('example-state').textContent = t('copied'); }
            catch (_) { $('example-state').textContent = t('copy_failed'); const selection = getSelection(); const range = document.createRange(); range.selectNodeContents($('example')); selection.removeAllRanges(); selection.addRange(range); $('example').focus(); }
        }));
        function refreshStatus() {
            const target = $('refresh-status');
            target.hidden = !state.project;
            if (target.hidden) return;
            const parts = state.refreshedAt ? [t('last_refreshed') + ': ' + date(state.refreshedAt * 1000)] : [];
            if ($('auto-refresh').checked) {
                if (root.querySelector('dialog[open]')) parts.push(t('refresh_paused_dialog'));
                else if (state.tab === 'report' && state.filtersDirty) parts.push(t('refresh_paused_filters'));
                else if (state.tab === 'errors' && state.errorsDirty) parts.push(t('refresh_paused_filters'));
                else if (state.pages[state.tab === 'connect' ? 'keys' : state.tab]?.cursor) parts.push(t('refresh_paused_history'));
                else if (root.querySelector('[aria-busy="true"]')) parts.push(t('loading'));
            }
            target.textContent = parts.join(' · ');
        }
        function autoRefresh() {
            refreshStatus();
            if (!$('auto-refresh').checked || document.visibilityState !== 'visible' || !state.project ||
                !['overview', 'report', 'events', 'alerts', 'errors', 'connect'].includes(state.tab) || root.querySelector('[aria-busy="true"], dialog[open]') ||
                state.validationController || state.pages[state.tab === 'connect' ? 'keys' : state.tab]?.cursor ||
                state.tab === 'report' && state.filtersDirty || state.tab === 'errors' && state.errorsDirty) return;
            // Focus can stay on a selector after a choice. Only unfinished edits pause refresh.
            refreshView({background: true});
        }
        let refreshTimer;
        function startRefreshTimer() {
            if (refreshTimer !== undefined) clearInterval(refreshTimer);
            refreshTimer = setInterval(autoRefresh, 30000);
        }
        $('auto-refresh').addEventListener('change', () => { refreshStatus(); if ($('auto-refresh').checked) autoRefresh(); });
        all('dialog').forEach(dialog => dialog.addEventListener('close', refreshStatus));
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && (!state.refreshedAt || Date.now() - state.refreshedAt >= 30000)) autoRefresh();
        });
        window.addEventListener('pagehide', event => {
            clearInterval(refreshTimer); refreshTimer = undefined;
            state.bootstrapController?.abort(); state.controller?.abort(); clearKey();
            if (!event.persisted) { state.chart?.destroy(); state.chart = null; }
        });
        window.addEventListener('pageshow', event => {
            if (event.persisted) {
                startRefreshTimer();
                if (!state.project) loadProjects(); else autoRefresh();
            }
        });
        startRefreshTimer();
        async function loadProjects() {
            state.bootstrapController?.abort();
            const controller = new AbortController(); state.bootstrapController = controller;
            $('message').hidden = true;
            try {
            const data = await request('?limit=100', {signal: controller.signal}); data.items.forEach(project => state.projects.set(project.id, project)); state.projectsNext = data.next_after_id;
            let id = validId(params.get('project')) ? Number(params.get('project')) : data.items[0]?.id;
            if (id && !state.projects.has(id)) { const project = await request('/' + id, {signal: controller.signal}); state.projects.set(project.id, project); }
            state.tab = ['report', 'connect', 'events', 'alerts', 'errors'].includes(params.get('view')) ? params.get('view') : 'overview';
            activateProject(id, true);
            all('[data-tab]').forEach(node => { const active = node.dataset.tab === state.tab; node.setAttribute('aria-selected', String(active)); node.tabIndex = active ? 0 : -1; $('panel-' + node.dataset.tab).hidden = !active; });
            } catch (error) {
                if (controller.signal.aborted || error.name === 'AbortError') return;
                message(error); $('message').append(' ', button(t('retry'), loadProjects));
            }
        }
        loadProjects();
    }
    if (window.jQuery) window.jQuery(init);
    else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
    return {init};
})();
