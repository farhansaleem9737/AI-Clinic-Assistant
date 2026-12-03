"""List patient accounts whose saved date of birth cannot be right (D136). Read-only.

    cd backend
    python -m app.cli.dob_review

A patient who manages their own account (registered themselves, or signed up
with Google) must be at least PATIENT_ACCOUNT_MIN_AGE_YEARS old. Before D136
any past or same-day date was accepted, so some accounts may hold, for
example, the day they signed up. This prints those accounts (MRN, date of
birth, sign-up date) so the clinic can contact them. It changes nothing: the
patients correct the date themselves on their Personal Information page,
which points it out to them, and they are never blocked from signing in or
from their records.

Patient records registered by staff (children, infants) are not listed: they
have no minimum age.
"""

import asyncio
import json

from sqlalchemy import func, or_, select

from app.core import clock
from app.core.config import settings
from app.db.database import AsyncSessionLocal, engine
from app.models.patient import Patient
from app.schemas.common import _years_before


# Self-managed: a login whose record nobody else registered (sign-up leaves
# registered_by empty; completing one's own profile records oneself). Staff
# registrations always name the staff member.
SELF_MANAGED = Patient.user_id.is_not(None) & or_(
    Patient.registered_by_user_id.is_(None), Patient.registered_by_user_id == Patient.user_id
)


async def _run() -> None:
    try:
        async with AsyncSessionLocal() as db:
            from zoneinfo import ZoneInfo

            today = clock.utcnow().astimezone(ZoneInfo(settings.clinic_timezone)).date()
            youngest = _years_before(today, settings.patient_account_min_age_years)
            rows = (
                await db.execute(
                    select(Patient.mrn, Patient.date_of_birth, Patient.created_at)
                    .where(
                        Patient.user_id.is_not(None),
                        SELF_MANAGED,
                        Patient.date_of_birth > youngest,
                    )
                    .order_by(Patient.created_at)
                )
            ).all()
            same_day = sum(1 for _, dob, created in rows if dob == created.astimezone(ZoneInfo(settings.clinic_timezone)).date())
            total = await db.scalar(select(func.count()).select_from(Patient).where(SELF_MANAGED))
        print(
            json.dumps(
                {
                    "self_managed_accounts": total,
                    "needs_review": len(rows),
                    "date_of_birth_is_sign_up_day": same_day,
                    "accounts": [
                        {"mrn": mrn, "date_of_birth": dob.isoformat(), "signed_up": created.date().isoformat()}
                        for mrn, dob, created in rows
                    ],
                },
                indent=2,
            )
        )
    finally:
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(_run())
