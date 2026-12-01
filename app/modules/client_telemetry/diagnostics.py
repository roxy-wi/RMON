"""Connection state and bounded error reports over retained observations."""
from app.modules.client_telemetry import reports, service
from app.modules.client_telemetry.contract import AGGREGATE_DAYS, MINUTE_US, RAW_DAYS
from app.modules.client_telemetry.models import ClientDefinition, ClientObservation
from app.modules.client_telemetry.schemas import Definition, STANDARD_CONTEXT


def connection(project, check):
    """Describe persisted delivery progress, without claiming live connectivity."""
    now = service.database_us()
    definitions = ClientDefinition.select(ClientDefinition.id).where(ClientDefinition.check == check.id)
    # The collector accepts observations up to five minutes ahead.
    quality = reports.quality(definitions, now // MINUTE_US - AGGREGATE_DAYS * 1440,
                              now // MINUTE_US + 6, now)
    return {'check_id': check.id, 'enabled': project.enabled, 'aggregation': quality}


def errors(check, args):
    """Group failed observations by code; messages remain event details."""
    budget = reports.Budget()
    now = service.database_us()
    requested_start, end, _ = reports.window(args, now)
    start = min(end, max(requested_start, now // MINUTE_US - RAW_DAYS * 1440))
    allowed = {name: str for name in STANDARD_CONTEXT}
    allowed['_page_url'] = str
    for row in ClientDefinition.select().where(ClientDefinition.check == check.id):
        for name, field in Definition.model_validate(row.definition).context.items():
            if field.filterable:
                allowed[name] = bool if field.type == 'boolean' else str
    filters = reports._filters(args, allowed)
    limit = reports._number(args, 'limit', 20, 50)
    code = args.get('code')
    if code is not None:
        try:
            if len(code) > 64 or '\x00' in code:
                raise ValueError()
            code.encode('utf-8')
        except (ValueError, UnicodeError):
            raise service.TelemetryError(422, 'invalid_query', 'Use an error code up to 64 characters') from None
    before = args.get('before_id', '9223372036854775807')
    if len(before) > 19 or not before.isascii() or not before.isdigit() or not 1 <= int(before) <= 9223372036854775807:
        raise service.TelemetryError(422, 'invalid_query', 'before_id must be a positive event ID')
    before = int(before)
    rows = (ClientObservation.select().where(
        (ClientObservation.check == check.id) & (ClientObservation.status == 'error')
        & (ClientObservation.observed_us >= start * MINUTE_US) & (ClientObservation.observed_us < end * MINUTE_US))
        .order_by(ClientObservation.id.desc()).limit(reports.MAX_ROWS + 1))
    groups, items, total, matched = {}, [], 0, 0
    for row in rows.iterator():
        budget.check(1)
        event = row.event
        context = {**event.get('context', {}), '_page_url': event.get('page_url')}
        if any(context.get(name) != value for name, value in filters.items()):
            continue
        error = event.get('error', {})
        error_code = error.get('code')
        if error_code not in groups:
            if len(groups) >= reports.MAX_GROUPS:
                raise service.TelemetryError(422, 'too_many_groups', 'Narrow the period or filters to compare fewer error codes')
            groups[error_code] = {'code': error_code, 'count': 0, 'first_seen_us': row.observed_us,
                                  'last_seen_us': row.observed_us}
        group = groups[error_code]
        group['count'] += 1
        group['first_seen_us'] = min(group['first_seen_us'], row.observed_us)
        group['last_seen_us'] = max(group['last_seen_us'], row.observed_us)
        total += 1
        if code is not None and code != (error_code or ''):
            continue
        matched += 1
        if row.id < before and len(items) <= limit:
            items.append({'id': row.id, 'received_us': row.received_us, 'event': event})
    budget.check()
    ranked = sorted(groups.values(), key=lambda group: (-group['count'], group['code'] or ''))
    return {'from': reports.iso_minute(start), 'to': reports.iso_minute(end),
            'retention_limited': start > requested_start, 'retention_days': RAW_DAYS,
            'total': total, 'matched': matched, 'groups': ranked, 'items': items[:limit],
            'next_before_id': items[limit - 1]['id'] if len(items) > limit else None}
