"""Manage rules; the client-role server evaluates them and delivers notifications."""
import json
from typing import Annotated, Literal

from pydantic import Field, model_validator

from app.modules.client_telemetry import reports, service
from app.modules.client_telemetry.contract import MINUTE_US
from app.modules.client_telemetry.models import ClientAlertRule, ClientCheck, ClientDefinition
from app.modules.client_telemetry.schemas import Contract, Definition, Label, Number, STANDARD_CONTEXT
from app.modules.db.channel import models as CHANNELS
from app.modules.db.db_model import conn
from app.modules.subscription.access import ALERTING_CHANNELS, require_feature


class Destination(Contract):
    kind: Literal['telegram', 'slack', 'pd', 'mm', 'email', 'incidentrelay']
    id: Annotated[int, Field(gt=0, le=2147483647)]


class AlertConfig(Contract):
    environment: Annotated[str, Field(min_length=1, max_length=128)]
    metric: Annotated[str, Field(min_length=1, max_length=64)] = 'duration_ms'
    statistic: Literal['p50', 'p95', 'p99', 'mean', 'min', 'max', 'error_rate'] = 'p95'
    outcome: Literal['all', 'ok', 'error'] = 'ok'
    operator: Literal['gt', 'gte', 'lt', 'lte'] = 'gt'
    threshold: Number
    window_minutes: Literal[1, 5, 15, 60] = 5
    min_samples: Annotated[int, Field(ge=1, le=1000000)] = 100
    breach_windows: Annotated[int, Field(ge=1, le=12)] = 2
    recovery_windows: Annotated[int, Field(ge=1, le=12)] = 2
    delay_minutes: Annotated[int, Field(ge=1, le=60)] = 2
    filters: dict = Field(default_factory=dict, max_length=7)
    channels: list[Destination] = Field(min_length=1, max_length=12)

    @model_validator(mode='after')
    def distinct_channels(self):
        if len({(c.kind, c.id) for c in self.channels}) != len(self.channels):
            raise ValueError('Select each notification channel once')
        if self.statistic == 'error_rate' and (not 0 <= self.threshold <= 100 or self.outcome != 'all'):
            raise ValueError('Error rate uses all outcomes and a threshold from 0 to 100 percent')
        if self.statistic == 'error_rate':
            self.metric = 'error_rate'
        return self


class RuleInput(Contract):
    check_id: Annotated[int, Field(gt=0, le=2147483647)]
    name: Label
    enabled: bool = True
    config: AlertConfig
    revision: Annotated[int, Field(ge=1)] | None = None


def validate_config(check, config):
    definition = Definition.model_validate(ClientDefinition.get(
        (ClientDefinition.check == check.id) & (ClientDefinition.version == check.current_version)).definition)
    metrics = dict(definition.metrics)
    if definition.duration:
        metrics['duration_ms'] = definition.duration
    if config.statistic == 'error_rate':
        if not definition.has_outcome:
            raise service.TelemetryError(422, 'invalid_outcome', 'This check does not report operation outcomes')
    elif config.metric not in metrics:
        raise service.TelemetryError(422, 'unknown_metric', 'Select a metric defined for this check')
    if config.outcome != 'all' and not definition.has_outcome:
        raise service.TelemetryError(422, 'invalid_outcome', 'This check does not report operation outcomes')
    allowed = {name: str for name in STANDARD_CONTEXT if name != 'environment'}
    allowed['_page_url'] = str
    allowed.update({name: bool if value.type == 'boolean' else str
                    for name, value in definition.context.items() if value.filterable})
    reports._filters({'filters': json.dumps(config.filters)}, allowed)
    for channel in config.channels:
        model = CHANNELS[channel.kind]
        if not model.select().where((model.id == channel.id) & (model.group_id == check.project.group_id)).exists():
            raise service.TelemetryError(422, 'channel_not_found', 'Select a notification channel in this project group')


def rule_json(rule):
    return {name: getattr(rule, name) for name in (
        'id', 'check_id', 'name', 'enabled', 'config', 'revision', 'active_incident_id',
        'evaluation', 'evaluated_us', 'last_value', 'sample_count', 'last_window')}


def save_rule(project, body, actor, rule_id=None):
    require_feature(ALERTING_CHANNELS)
    with conn.atomic():
        service.lock_project(project.id)
        check = ClientCheck.get_or_none((ClientCheck.id == body.check_id) & (ClientCheck.project == project.id))
        if check is None:
            raise service.TelemetryError(404, 'check_not_found', 'Check was not found')
        now = service.database_us()
        config = body.config.model_dump()
        boundary = (now // MINUTE_US - body.config.delay_minutes) // body.config.window_minutes * body.config.window_minutes
        values = dict(name=body.name, enabled=body.enabled, config=config)
        if rule_id is None:
            validate_config(check, body.config)
            if ClientAlertRule.select().join(ClientCheck).where(ClientCheck.project == project.id).count() >= 100:
                raise service.TelemetryError(422, 'rule_limit', 'A project supports up to 100 notification rules')
            rule = ClientAlertRule.create(check=check.id, created_us=now, last_window=boundary, **values)
        else:
            rule = ClientAlertRule.get_or_none((ClientAlertRule.id == rule_id) & (ClientAlertRule.check == check.id))
            if rule is None:
                raise service.TelemetryError(404, 'rule_not_found', 'Notification rule was not found')
            changed = ClientAlertRule.update(revision=ClientAlertRule.revision + 1).where(
                (ClientAlertRule.id == rule.id) & (ClientAlertRule.revision == body.revision)).execute()
            if not changed:
                raise service.TelemetryError(409, 'rule_changed', 'The rule changed; reload it before saving')
            rule = ClientAlertRule.get_by_id(rule.id)
            if rule.active_incident_id and config != rule.config:
                raise service.TelemetryError(409, 'active_incident', 'Resolve the active incident before changing its rule; you can pause evaluation')
            # Pausing must still work after a channel or metric was removed.
            if body.enabled or config != rule.config:
                validate_config(check, body.config)
            if config != rule.config or rule.enabled != body.enabled:
                values.update(last_window=boundary, bad_windows=0, good_windows=0, evaluation='waiting')
            ClientAlertRule.update(**values).where(ClientAlertRule.id == rule.id).execute()
            rule = ClientAlertRule.get_by_id(rule.id)
        service.audit(actor, f'Saved client notification rule {rule.id} in project {project.id}')
    return rule
