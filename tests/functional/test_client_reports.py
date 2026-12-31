"""Reports read persisted results without a collector or aggregation runtime."""
import json
from datetime import datetime, timezone
from decimal import Decimal
from unittest.mock import Mock, call

import pytest
from peewee import OperationalError, PostgresqlDatabase, SqliteDatabase
from psycopg2.errors import QueryCanceled

from test_client_management import setup
from app.modules.client_telemetry import distributions, reports, service
from app.modules.client_telemetry.models import ClientDefinition, ClientDirtyInterval, ClientRollup, ClientSegment, ClientSegmentDimension
from app.modules.client_telemetry.segments import fingerprint
from app.modules.db.db_model import ReconnectMySQLDatabase

pytestmark = pytest.mark.functional


@pytest.fixture
def mysql_snapshot(monkeypatch):
    database = ReconnectMySQLDatabase('unused')
    driver = Mock(server_version='8.4.0')
    connect = Mock(return_value=driver)
    # Keep Peewee's real transaction and reconnect logic; replace only the driver.
    monkeypatch.setattr(database, '_connect', connect)
    monkeypatch.setattr(reports, 'conn', database)
    yield database, driver, connect
    database.close()


def test_mysql_report_snapshot_keeps_repeatable_read(mysql_snapshot):
    database, driver, connect = mysql_snapshot
    with reports.snapshot():
        assert database.in_transaction()
    assert driver.cursor.return_value.execute.call_args_list == [
        call('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'), call('BEGIN'),
        call('SET SESSION max_execution_time = %s', [10000]), call('COMMIT'),
    ]
    assert not database.in_transaction()
    connect.assert_called_once_with()


@pytest.mark.parametrize('failed_statement', [0, 1], ids=['isolation', 'begin'])
def test_mysql_report_snapshot_reapplies_isolation_after_reconnect(mysql_snapshot, failed_statement):
    database, first_driver, connect = mysql_snapshot
    second_driver = Mock(server_version='8.4.0')
    connect.side_effect = [first_driver, second_driver]
    first_driver.cursor.return_value.execute.side_effect = [None] * failed_statement + [
        OperationalError(2013, 'Lost connection to MySQL server'),
    ]
    with reports.snapshot():
        assert database.in_transaction()
    first_driver.close.assert_called_once_with()
    assert connect.call_count == 2
    assert second_driver.cursor.return_value.execute.call_args_list == [
        call('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'), call('BEGIN'),
        call('SET SESSION max_execution_time = %s', [10000]), call('COMMIT'),
    ]


def test_mysql_report_snapshot_does_not_retry_inside_transaction(mysql_snapshot):
    database, driver, connect = mysql_snapshot
    driver.cursor.return_value.execute.side_effect = [None, None, None,
        OperationalError(2013, 'Lost connection to MySQL server'), None]
    with pytest.raises(OperationalError, match='Lost connection'):
        with reports.snapshot():
            database.execute_sql('SELECT 1')
    assert driver.cursor.return_value.execute.call_args_list == [
        call('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'), call('BEGIN'),
        call('SET SESSION max_execution_time = %s', [10000]),
        call('SELECT 1', ()), call('ROLLBACK'),
    ]
    connect.assert_called_once_with()
    assert not database.in_transaction()


def test_mysql_report_snapshot_propagates_other_errors(mysql_snapshot):
    database, driver, connect = mysql_snapshot
    driver.cursor.return_value.execute.side_effect = OperationalError(1231, 'Invalid isolation level')
    with pytest.raises(OperationalError, match='Invalid isolation level'):
        with reports.snapshot():
            pytest.fail('Snapshot must not start after a database error')
    connect.assert_called_once_with()
    assert not database.in_transaction()


def test_mysql_default_transaction_still_works(mysql_snapshot):
    database, driver, connect = mysql_snapshot
    with database.atomic():
        assert database.in_transaction()
    assert driver.cursor.return_value.execute.call_args_list == [call('BEGIN'), call('COMMIT')]
    connect.assert_called_once_with()


@pytest.mark.parametrize('version,statement,limit', [
    ('8.4.0', 'max_execution_time', 10000), ('10.11.6-MariaDB', 'max_statement_time', 10),
])
def test_mysql_timeout_is_scoped_to_the_report_connection(mysql_snapshot, version, statement, limit):
    database, driver, _ = mysql_snapshot
    driver.server_version = version
    with pytest.raises(service.TelemetryError) as error:
        with reports.snapshot():
            raise OperationalError(3024, 'Query execution was interrupted')
    assert error.value.code == 'report_too_large'
    assert call('SET SESSION ' + statement + ' = %s', [limit]) in driver.cursor.return_value.execute.call_args_list
    driver.close.assert_called_once_with()
    assert database.is_closed()


def test_sqlite_report_interrupts_expensive_query_and_restores_connection(monkeypatch):
    database = SqliteDatabase(':memory:')
    monkeypatch.setattr(reports, 'conn', database)
    monkeypatch.setattr(reports, 'REPORT_SECONDS', .01)
    try:
        with pytest.raises(service.TelemetryError) as error:
            with reports.snapshot():
                database.execute_sql('WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100000000) SELECT sum(x) FROM n').fetchone()
        assert error.value.code == 'report_too_large'
        assert not database.in_transaction()
        assert database.execute_sql('SELECT 1').fetchone() == (1,)
    finally:
        database.close()


def test_report_handles_unwrapped_postgres_timeout(monkeypatch):
    database = SqliteDatabase(':memory:')
    monkeypatch.setattr(reports, 'conn', database)
    try:
        with pytest.raises(service.TelemetryError) as error:
            with reports.snapshot():
                # Peewee 3.17 can let the driver's QueryCanceled pass through.
                raise QueryCanceled('canceling statement due to statement timeout')
        assert error.value.code == 'report_too_large'
        assert not database.in_transaction()
        assert database.execute_sql('SELECT 1').fetchone() == (1,)
    finally:
        database.close()


def test_postgres_timeout_rolls_back_and_restores_session_limit(monkeypatch):
    if not isinstance(reports.conn, PostgresqlDatabase):
        pytest.skip('Requires the PostgreSQL test database')
    original = reports.conn.execute_sql('SHOW statement_timeout').fetchone()[0]
    monkeypatch.setattr(reports, 'REPORT_SECONDS', .01)
    with pytest.raises(service.TelemetryError) as error:
        with reports.snapshot():
            reports.conn.execute_sql('SELECT pg_sleep(0.1)')
    assert error.value.code == 'report_too_large'
    assert reports.conn.execute_sql('SHOW statement_timeout').fetchone()[0] == original


@pytest.fixture
def published(setup, monkeypatch):
    now = int(datetime(2026, 9, 27, 12, 0, 30, tzinfo=timezone.utc).timestamp()) * 1000000
    monkeypatch.setattr(service, 'database_us', lambda: now)
    definition = ClientDefinition.get(ClientDefinition.check == setup['check'])
    minute = now // 60000000 - 2
    for platform, values in [('android', [10, 20]), ('windows', [999])]:
        dimensions = {'environment': 'production', 'platform': platform}
        segment = ClientSegment.create(definition=definition.id, minute=minute,
                                       signature=fingerprint(dimensions), dimensions=dimensions)
        for name, value in dimensions.items():
            ClientSegmentDimension.create(segment=segment.id, name=name, value_hash=fingerprint(value))
        state = distributions.empty_state()
        for value in values:
            distributions.add_event(state, {'duration_ms': value, 'status': 'error' if value == 999 else 'ok',
                                            'metrics': {'items': 48}})
        ClientRollup.create(segment=segment.id, generation=1, algorithm=distributions.ALGORITHM, state=state)
    interval = ClientDirtyInterval.create(definition=definition.id, minute=minute, generation=1,
                                          processed_generation=1, pending=False, updated_us=now)
    return interval


def report(client, setup, **params):
    return client.get(setup['base'] + f'/checks/{setup["check"]}/report', query_string=params, headers=setup['headers'])


def test_report_reads_published_histograms_and_groups(client, setup, published):
    response = report(client, setup, group_by='platform')
    assert response.status_code == 200
    result = response.get_json()
    assert result['state'] == 'ready' and result['aggregation']['complete']
    assert result['summary']['observations'] == 3
    assert result['summary']['error_rate'] == pytest.approx(1 / 3)
    assert result['summary']['metric']['mean'] == 15
    assert result['summary']['metric']['p95'] == pytest.approx(20, rel=.023)
    assert {item['value'] for item in result['groups']} == {'android', 'windows'}
    assert report(client, setup, outcome='error').get_json()['summary']['metric']['mean'] == 999
    assert report(client, setup, metric='items').get_json()['summary']['metric']['count'] == 3
    assert report(client, setup, filters=json.dumps({'platform': 'android'})).get_json()['summary']['observations'] == 2


def test_web_vitals_merge_samples_before_computing_p75(client, setup):
    definition = ClientDefinition.get(ClientDefinition.check == setup['check'])
    definition.definition = {
        'has_outcome': False, 'primary_metric': 'lcp_ms',
        'metrics': {name: {'label': name, 'unit': unit} for name, unit in reports.WEB_VITALS.items()},
        'context': {'device': {'label': 'Device', 'filterable': True}},
    }
    definition.save()
    minute = service.database_us() // 60000000 - 2
    for device, values in [('mobile', [100, 200, 300]), ('desktop', [5000])]:
        dimensions = {'device': device}
        segment = ClientSegment.create(definition=definition.id, minute=minute,
                                       signature=fingerprint(dimensions), dimensions=dimensions)
        ClientSegmentDimension.create(segment=segment.id, name='device', value_hash=fingerprint(device))
        state = distributions.empty_state()
        for value in values:
            metrics = {'lcp_ms': value, 'cls': 0}
            if device == 'desktop':
                metrics['inp_ms'] = 80
            distributions.add_event(state, {'metrics': metrics})
        ClientRollup.create(segment=segment.id, generation=1, algorithm=distributions.ALGORITHM, state=state)

    result = report(client, setup, group_by='device').get_json()
    vitals = result['web_vitals']
    assert vitals['lcp_ms'] == {'p75': pytest.approx(300, rel=.023), 'count': 4}
    assert vitals['cls'] == {'p75': 0, 'count': 4}
    assert vitals['inp_ms'] == {'p75': 80, 'count': 1}
    assert result['summary']['metric']['p75'] == vitals['lcp_ms']['p75']
    assert result['groups'][1]['metric']['p75'] == 5000
    assert [p['metric']['p75'] for p in result['series'] if p['observations']] == [vitals['lcp_ms']['p75']]
    mobile = report(client, setup, metric='inp_ms', filters=json.dumps({'device': 'mobile'})).get_json()
    assert mobile['web_vitals']['inp_ms'] == {'p75': None, 'count': 0}
    assert mobile['summary']['metric']['p75'] is None


@pytest.mark.parametrize('last_error', [None, 'aggregation_failed'])
def test_pending_recomputation_is_visible_without_losing_published_data(client, setup, published, last_error):
    ClientDirtyInterval.update(pending=True, generation=2, last_error=last_error).where(ClientDirtyInterval.id == published.id).execute()
    result = report(client, setup).get_json()
    assert result['state'] == 'processing'
    assert result['aggregation']['pending_intervals'] == 1
    assert result['aggregation']['failed_intervals'] == int(last_error is not None)
    assert type(result['aggregation']['pending_intervals']) is int
    assert type(result['aggregation']['failed_intervals']) is int
    assert result['summary']['observations'] == 3


@pytest.mark.parametrize('pending,failed', [
    (None, None), (Decimal(0), Decimal(0)), (Decimal(1), Decimal(0)), (Decimal(2), Decimal(1)),
], ids=['empty', 'complete', 'pending', 'failed'])
def test_mysql_decimal_aggregation_counts_remain_json_numbers(client, setup, published, monkeypatch, pending, failed):
    # Reproduce MySQL SUM results on every backend and exercise Flask's JSON encoding.
    query = Mock()
    query.where.return_value = query
    query.dicts.return_value = query
    query.get.return_value = {'pending': pending, 'failed': failed,
                             'oldest': published.minute if pending else None,
                             'last_received': None, 'last_processed': published.updated_us}
    monkeypatch.setattr(ClientDirtyInterval, 'select', Mock(return_value=query))
    response = report(client, setup)
    assert response.status_code == 200
    result = response.get_json()
    aggregation = result['aggregation']
    for field, expected in [('pending_intervals', int(pending or 0)), ('failed_intervals', int(failed or 0))]:
        assert type(aggregation[field]) is int
        assert aggregation[field] == expected
    assert aggregation['complete'] is (not pending)
    assert result['state'] == ('processing' if pending else 'ready')
    assert result['summary']['observations'] == 3


def test_report_requires_no_collection_process(client, setup):
    result = report(client, setup).get_json()
    assert result['state'] == 'no_data'
    assert result['summary']['metric']['p95'] is None
    assert result['summary']['error_rate'] is None
    assert client.post('/api/v1/client/events', json={}).status_code in (401, 404)


@pytest.mark.parametrize('params', [{'group_by': 'event_id'}, {'metric': 'unregistered'}, {'interval_minutes': '2'},
                                  {'filters': '[]'}, {'limit': '51'}, {'from': '2026-09-27T10:00:01Z'}])
def test_report_rejects_invalid_queries(client, setup, published, params):
    assert report(client, setup, **params).status_code == 422


def test_report_budget_returns_explicit_error(client, setup, published, monkeypatch):
    monkeypatch.setattr(reports, 'MAX_ROWS', 1)
    response = report(client, setup)
    assert response.status_code == 422
    assert response.get_json()['error'] == 'report_too_large'


def test_viewer_can_read_aggregates(client, setup, published, auth_headers):
    setup['headers'] = auth_headers(3, 1)
    assert report(client, setup).status_code == 200
    assert client.get(setup['base'] + '/overview', headers=setup['headers']).get_json()['items'][0]['report']['summary']['observations'] == 3
