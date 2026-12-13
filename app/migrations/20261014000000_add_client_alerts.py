from app.modules.client_telemetry.models import ClientAlertRule, ClientIncident, ClientNotification
from app.modules.db.db_model import connect


def upgrade():
    connect().create_tables([ClientAlertRule, ClientIncident, ClientNotification], safe=True)


def downgrade():
    raise RuntimeError('Client incident history is retained. Restore a database backup to reverse this migration.')
