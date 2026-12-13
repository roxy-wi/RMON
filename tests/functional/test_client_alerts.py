import pytest

from app.modules.client_telemetry.models import ClientAlertRule, ClientIncident, ClientNotification, ClientProject
from app.modules.db.db_model import Telegram
from test_client_management import setup

pytestmark = pytest.mark.functional


@pytest.fixture
def body(setup):
    channel = Telegram.create(token='test-only-secret', channel_name='Test channel', group_id=1)
    yield dict(check_id=setup['check'], name='Slow catalog', config={
        'environment': 'production', 'metric': 'duration_ms', 'threshold': 200,
        'channels': [{'kind': 'telegram', 'id': channel.id}]})
    Telegram.delete().where(Telegram.id == channel.id).execute()


def test_rule_creation_updates_and_stale_revision(client, setup, body):
    url = setup['base'] + '/alerts'
    created = client.post(url, json=body, headers=setup['headers'])
    assert created.status_code == 201, created.get_json()
    rule = created.get_json()
    assert rule['config']['min_samples'] == 100
    assert rule['config']['window_minutes'] == 5
    update = dict(body, revision=rule['revision'], enabled=False)
    assert client.put(url + '/' + str(rule['id']), json=update, headers=setup['headers']).status_code == 200
    assert client.put(url + '/' + str(rule['id']), json=update, headers=setup['headers']).status_code == 409


@pytest.mark.parametrize('changes', [
    {'metric': 'missing'}, {'threshold': '10'}, {'threshold': True},
    {'window_minutes': 2}, {'min_samples': 0}, {'delay_minutes': 0},
    {'filters': {'event_id': 'abc'}}, {'filters': {'environment': 'staging'}},
    {'filters': {'platform': True}}, {'statistic': 'error_rate', 'threshold': 101, 'outcome': 'all'},
    {'channels': [{'kind': 'telegram', 'id': 2147483647}]},
])
def test_invalid_rules_are_rejected(client, setup, body, changes):
    body['config'].update(changes)
    response = client.post(setup['base'] + '/alerts', json=body, headers=setup['headers'])
    assert response.status_code == 422, response.get_json()


def test_channels_return_no_secrets_and_enforce_group(client, setup, body):
    other = Telegram.create(token='foreign-secret', channel_name='Foreign', group_id=999)
    try:
        response = client.get(setup['base'] + '/alert-channels', headers=setup['headers'])
        assert response.status_code == 200
        assert 'secret' not in response.get_data(as_text=True)
        assert 'Foreign' not in response.get_data(as_text=True)
        body['config']['channels'][0]['id'] = other.id
        assert client.post(setup['base'] + '/alerts', json=body, headers=setup['headers']).status_code == 422
    finally:
        other.delete_instance()


def test_read_only_user_cannot_create_rule(client, setup, body, auth_headers):
    assert client.post(setup['base'] + '/alerts', json=body, headers=auth_headers(3, 1)).status_code == 403
    assert client.get(setup['base'] + '/alerts', headers=auth_headers(3, 1)).status_code == 200


def test_active_incident_preserves_configuration_and_allows_pause(client, setup, body):
    rule = client.post(setup['base'] + '/alerts', json=body, headers=setup['headers']).get_json()
    ClientAlertRule.update(active_incident_id=100).where(ClientAlertRule.id == rule['id']).execute()
    body['revision'] = rule['revision']
    body['config']['threshold'] = 500
    url = setup['base'] + '/alerts/' + str(rule['id'])
    assert client.put(url, json=body, headers=setup['headers']).status_code == 409
    body['config']['threshold'] = 200
    body['enabled'] = False
    Telegram.delete().where(Telegram.id == body['config']['channels'][0]['id']).execute()
    assert client.put(url, json=body, headers=setup['headers']).status_code == 200


def test_history_and_retry_are_scoped_and_retry_only_failed_deliveries(client, setup, body):
    created = client.post(setup['base'] + '/alerts', json=body, headers=setup['headers']).get_json()
    incident = ClientIncident.create(rule=created['id'], opened_us=100, snapshot={'name': 'Test'})
    notification = ClientNotification.create(incident=incident.id, channel='telegram', channel_id=1,
        level='warning', message='Test', created_us=100, status='failed', attempts=10)
    response = client.get(setup['base'] + '/incidents', headers=setup['headers'])
    assert response.get_json()['items'][0]['deliveries'][0]['status'] == 'failed'
    assert client.post(setup['base'] + f'/incidents/{incident.id}/retry', headers=setup['headers']).status_code == 204
    assert ClientNotification.get_by_id(notification.id).status == 'pending'
    assert ClientNotification.get_by_id(notification.id).attempts == 0
    other = ClientProject.create(group=1, name='Other', created_us=100)
    try:
        url = f"/api/v1.0/client/projects/{other.id}/incidents/{incident.id}/retry"
        assert client.post(url, headers=setup['headers']).status_code == 404
    finally:
        other.delete_instance()
