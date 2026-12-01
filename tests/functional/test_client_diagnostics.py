"""Delivery diagnostics and error reports respect scope, retention and budgets."""
import json
from datetime import datetime, timezone
from uuid import uuid4

import pytest

from test_client_management import setup
from app.modules.client_telemetry import reports, service
from app.modules.client_telemetry.models import ClientDefinition, ClientDirtyInterval, ClientObservation, ClientProject

pytestmark = pytest.mark.functional
NOW = 1790510430000000


@pytest.fixture
def observations(setup, monkeypatch):
    monkeypatch.setattr(service, 'database_us', lambda: NOW)
    definition = ClientDefinition.get(ClientDefinition.check == setup['check'])

    def create(code='timeout', *, at=None, status='error', context=None, page=None):
        at = NOW - 120000000 if at is None else at
        event = {'event_id': str(uuid4()), 'check': 'catalog.load', 'definition_version': 1,
                 'observed_at': datetime.fromtimestamp(at / 1000000, timezone.utc).isoformat(),
                 'status': status, 'metrics': {'items': 1},
                 'context': context or {'environment': 'production', 'platform': 'browser', 'region': 'EU'}}
        if code is not None and status == 'error':
            event['error'] = {'code': code, 'message': 'Failed <script>alert(1)</script>'}
        if page:
            event['page_url'] = page
        return ClientObservation.create(project=setup['project'], check=setup['check'], definition=definition.id,
                                        event_id=event['event_id'], observed_us=at, received_us=NOW,
                                        status=status, event=event)
    return create


def get(client, setup, suffix='errors', **query):
    return client.get(setup['base'] + f'/checks/{setup["check"]}/{suffix}',
                      query_string=query, headers=setup['headers'])


def test_error_groups_include_missing_codes_and_keep_details(client, setup, observations):
    observations('timeout', at=NOW - 180000000)
    last = observations('timeout', page='https://shop.test/cart')
    observations('TIMEOUT')
    observations(None)
    observations(status='ok')
    response = get(client, setup)
    assert response.status_code == 200
    data = response.get_json()
    assert data['total'] == data['matched'] == 4
    assert [(group['code'], group['count']) for group in data['groups']] == [('timeout', 2), (None, 1), ('TIMEOUT', 1)]
    assert data['groups'][0]['first_seen_us'] == NOW - 180000000
    assert data['groups'][0]['last_seen_us'] == NOW - 120000000
    assert next(item for item in data['items'] if item['id'] == last.id)['event']['page_url'] == 'https://shop.test/cart'
    assert response.headers['Cache-Control'] == 'no-store'


def test_error_filters_and_cursor_do_not_change_group_totals(client, setup, observations):
    older = observations('timeout', page='https://shop.test/cart')
    newer = observations('timeout', page='https://shop.test/cart')
    observations('failed', page='https://shop.test/cart')
    observations('timeout', context={'environment': 'staging', 'platform': 'browser'})
    observations('timeout', page='https://shop.test/other')
    query = {'filters': json.dumps({'environment': 'production', 'region': 'EU', '_page_url': 'https://shop.test/cart'}),
             'code': 'timeout', 'limit': '1'}
    first = get(client, setup, **query).get_json()
    assert first['total'] == 3 and first['matched'] == 2
    assert first['items'][0]['id'] == newer.id and first['next_before_id'] == newer.id
    second = get(client, setup, before_id=str(newer.id), **query).get_json()
    assert second['total'] == 3 and second['groups'] == first['groups']
    assert second['items'][0]['id'] == older.id and second['next_before_id'] is None
    assert get(client, setup, code='').get_json()['items'] == []


def test_error_retention_is_explicit_and_empty_history_is_not_a_failure(client, setup, observations):
    observations(at=NOW - 8 * 86400000000)
    observations()
    start = reports.iso_minute(NOW // 60000000 - 30 * 1440)
    data = get(client, setup, **{'from': start}).get_json()
    assert data['total'] == 1 and data['retention_limited'] is True
    assert data['retention_days'] == 7
    data = get(client, setup, **{'from': start, 'to': reports.iso_minute(NOW // 60000000 - 10 * 1440)}).get_json()
    assert data['total'] == 0 and data['from'] == data['to']


@pytest.mark.parametrize('query', [
    {'filters': '[]'}, {'filters': '{"event_id":"x"}'}, {'filters': '{"platform":false}'},
    {'code': 'x' * 65}, {'code': '\x00'}, {'before_id': '0'}, {'before_id': '1.0'},
    {'before_id': '9223372036854775808'}, {'limit': '51'}, {'from': 'bad'},
])
def test_error_report_rejects_invalid_filters(client, setup, query):
    assert get(client, setup, **query).status_code == 422


def test_error_report_limits_work_instead_of_returning_partial_counts(client, setup, observations, monkeypatch):
    observations(); observations('another')
    monkeypatch.setattr(reports, 'MAX_ROWS', 1)
    response = get(client, setup)
    assert response.status_code == 422 and response.get_json()['error'] == 'report_too_large'
    monkeypatch.setattr(reports, 'MAX_ROWS', 100)
    monkeypatch.setattr(reports, 'MAX_GROUPS', 1)
    assert get(client, setup).get_json()['error'] == 'too_many_groups'


def test_delivery_status_includes_current_pending_and_failed_data(client, setup, observations):
    definition = ClientDefinition.get(ClientDefinition.check == setup['check'])
    data = get(client, setup, 'diagnostics').get_json()
    assert data['enabled'] and data['aggregation']['last_received_us'] is None
    ClientDirtyInterval.create(definition=definition.id, minute=NOW // 60000000,
                               last_received_us=NOW, last_error='aggregation_failed')
    data = get(client, setup, 'diagnostics').get_json()
    assert data['aggregation']['last_received_us'] == NOW
    assert data['aggregation']['pending_intervals'] == data['aggregation']['failed_intervals'] == 1
    assert type(data['aggregation']['pending_intervals']) is int
    client.patch(setup['base'], json={'enabled': False}, headers=setup['headers'])
    assert get(client, setup, 'diagnostics').get_json()['enabled'] is False


@pytest.mark.parametrize('suffix', ['errors', 'diagnostics'])
def test_diagnostics_require_login_and_enforce_project_scope(client, setup, auth_headers, suffix):
    path = setup['base'] + f'/checks/{setup["check"]}/{suffix}'
    assert client.get(path).status_code == 401
    assert client.get(path, headers=auth_headers(3, 1)).status_code == 200
    other = client.post('/api/v1.0/client/projects', json={'name': 'Other'}, headers=setup['headers']).get_json()
    try:
        wrong = f'/api/v1.0/client/projects/{other["id"]}/checks/{setup["check"]}/{suffix}'
        assert client.get(wrong, headers=setup['headers']).status_code == 404
    finally:
        ClientProject.delete().where(ClientProject.id == other['id']).execute()
    assert get(client, setup, suffix, filters='{}').status_code == 200
