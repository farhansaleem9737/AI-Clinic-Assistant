"""Patients' own requested times and the doctor's custom-time policy (D135)

Revision ID: b8e4d2f6a913
Revises: a3f7c9e1d264
Create Date: 2026-12-03

Additive and safe on a live database:
- doctor_scheduling_policies.custom_time_requests ('auto_accept' | 'approval' |
  'disabled'), NOT NULL with server default 'approval': every saved policy gets
  the safe default (a typed-in time waits for the doctor), nothing else changes;
- appointments.booking_mode also allows 'manual' (a time the patient typed).
No appointment, schedule or saved length is modified.

Rollback: `alembic downgrade a3f7c9e1d264`. It refuses while appointments with
booking_mode 'manual' exist (the restored check would reject them).
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "b8e4d2f6a913"
down_revision: Union[str, Sequence[str], None] = "a3f7c9e1d264"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "doctor_scheduling_policies",
        sa.Column("custom_time_requests", sa.String(length=16), server_default=sa.text("'approval'"), nullable=False),
    )
    op.create_check_constraint(
        op.f("ck_doctor_scheduling_policies_custom_time_requests_known"),
        "doctor_scheduling_policies",
        "custom_time_requests IN ('auto_accept', 'approval', 'disabled')",
    )
    op.drop_constraint(op.f("ck_appointments_booking_mode_known"), "appointments", type_="check")
    op.create_check_constraint(
        op.f("ck_appointments_booking_mode_known"), "appointments", "booking_mode IN ('auto', 'custom', 'manual', 'override')"
    )


def downgrade() -> None:
    manual = op.get_bind().scalar(sa.text("SELECT count(*) FROM appointments WHERE booking_mode = 'manual'"))
    if manual:
        raise RuntimeError(
            f"{manual} appointment(s) were booked at a patient's own requested time (booking_mode 'manual'); "
            "the previous schema cannot hold them. Downgrade refused."
        )
    op.drop_constraint(op.f("ck_appointments_booking_mode_known"), "appointments", type_="check")
    op.create_check_constraint(
        op.f("ck_appointments_booking_mode_known"), "appointments", "booking_mode IN ('auto', 'custom', 'override')"
    )
    op.drop_constraint(
        op.f("ck_doctor_scheduling_policies_custom_time_requests_known"), "doctor_scheduling_policies", type_="check"
    )
    op.drop_column("doctor_scheduling_policies", "custom_time_requests")
