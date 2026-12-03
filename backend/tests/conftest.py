"""Test infrastructure.

Tests run against a real PostgreSQL database, never SQLite: the schema relies on
PostgreSQL types and constraints that SQLite does not have.

* The test database is dropped and rebuilt from the Alembic chain once per run,
  so every run also proves the migrations build a database from empty.
* Each test runs inside a transaction that is rolled back afterwards; services
  that call ``commit()`` only release a savepoint.
"""

import asyncio
import os
from collections.abc import AsyncIterator
from pathlib import Path

from dotenv import dotenv_values
from sqlalchemy.engine import make_url

BACKEND_DIR = Path(__file__).resolve().parents[1]

# Must happen before anything imports app.core.config, which reads settings once.
_env = dotenv_values(BACKEND_DIR / ".env")
_dev_url = make_url(os.environ.get("DATABASE_URL") or _env["DATABASE_URL"])
_test_url = make_url(
    os.environ.get("TEST_DATABASE_URL") or _env.get("TEST_DATABASE_URL") or _dev_url.set(database=f"{_dev_url.database}_test")
)
if _test_url.database == _dev_url.database:
    raise RuntimeError("Refusing to run tests against the development database")
os.environ["DATABASE_URL"] = _test_url.render_as_string(hide_password=False)
os.environ["CORS_ORIGINS"] = "http://localhost:5173"
os.environ["SQL_ECHO"] = "false"
os.environ["CLINIC_TIMEZONE"] = "Asia/Karachi"
# The approval policy under test is set per test, never taken from .env.
os.environ["DOCTOR_APPROVAL_REQUIREMENTS"] = ""
# Tests never reach the real bucket: storage stays unconfigured unless a test
# installs the in-memory fake (`storage` fixture). Empty counts as unset.
for _name in ("R2_ACCOUNT_ID", "R2_ENDPOINT_URL", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_NAME"):
    os.environ[_name]= ""

import asyncpg  # noqa: E402
import pytest  # noqa: E402
from alembic import command  # noqa: E402
from alembic.config import Config  # noqa: E402
from httpx import ASGITransport, AsyncClient  # noqa: E402
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine  # noqa: E402
from sqlalchemy.pool import NullPool  # noqa: E402

from app.core.permissions import RoleCode  # noqa: E402
from app.core.security import hash_password  # noqa: E402
from app.db.session import get_db  # noqa: E402
from app.main import app  # noqa: E402
from app.models.user import User  # noqa: E402
from app.services import rbac_service  # noqa: E402

TEST_PASSWORD = "Str0ng-test-password"


@pytest.fixture(autouse=True)
def _no_retry_pauses(monkeypatch):
    """Retried model steps (D137) do not sleep in tests."""
    from app.services.ai import agent_service

    monkeypatch.setattr(agent_service, "RETRY_PAUSE_SECONDS", (0, 0))

# bcrypt at production cost (12 rounds) is deliberately slow; tests only need
# correct hashing, not brute-force resistance. Production code is unaffected.
from app.core import security  # noqa: E402

security.pwd_context.update(bcrypt__rounds=4)
TEST_PASSWORD_HASH = hash_password(TEST_PASSWORD)


def alembic_config() -> Config:
    # No ini file on purpose: alembic.ini's logging section would reconfigure
    # (and disable) the application's loggers mid-run.
    cfg = Config()
    cfg.set_main_option("script_location", str(BACKEND_DIR / "alembic"))
    return cfg


async def _recreate_test_database() -> None:
    admin_dsn = _test_url.set(drivername="postgresql", database="postgres").render_as_string(hide_password=False)
    conn = await asyncpg.connect(admin_dsn)
    try:
        await conn.execute(f'DROP DATABASE IF EXISTS "{_test_url.database}" WITH (FORCE)')
        await conn.execute(f'CREATE DATABASE "{_test_url.database}"')
    finally:
        await conn.close()


@pytest.fixture(scope="session", autouse=True)
def test_database() -> None:
    asyncio.run(_recreate_test_database())
    command.upgrade(alembic_config(), "head")


@pytest.fixture(autouse=True)
def isolated_side_channels(tmp_path, monkeypatch):
    """Per test: a fresh rate-limit window, the AI assistant off (D100), and
    development email written to a temporary outbox instead of backend/var/outbox."""
    from app.core.config import EmailBackend, settings
    from app.core.rate_limit import limiter

    limiter.reset()
    # The assistant starts off and at its code defaults in every test, whatever
    # backend/.env says: tests use mocked providers and never spend real quota.
    # (tests/test_ai_live.py opts back in to the real provider.)
    for name, field in type(settings).model_fields.items():
        if name.startswith(("ai_", "gemini_", "anthropic_")):
            monkeypatch.setattr(settings, name, field.default)
    monkeypatch.setattr(settings, "email_backend", EmailBackend.outbox)
    monkeypatch.setattr(settings, "email_outbox_dir", tmp_path / "outbox")
    # Notification emails stay queued until a test runs the outbox itself (D109):
    # no sending in the background against the test transaction.
    monkeypatch.setattr(settings, "email_send_after_commit", False)
    # Registration tests send no verification code unless they test it
    # (tests/test_email_verification.py turns it back on).
    monkeypatch.setattr(settings, "email_verification_required", False)
    yield tmp_path / "outbox"
    limiter.reset()


@pytest.fixture
async def db_session() -> AsyncIterator[AsyncSession]:
    engine = create_async_engine(os.environ["DATABASE_URL"], poolclass=NullPool)
    async with engine.connect() as conn:
        outer = await conn.begin()
        session = AsyncSession(bind=conn, expire_on_commit=False, join_transaction_mode="create_savepoint")
        try:
            yield session
        finally:
            await session.close()
            await outer.rollback()
    await engine.dispose()


@pytest.fixture
async def client(db_session: AsyncSession) -> AsyncIterator[AsyncClient]:
    async def override_get_db() -> AsyncIterator[AsyncSession]:
        # Mirror production: a failed request rolls back its uncommitted work
        # (here: back to the last savepoint, so fixture data survives).
        try:
            yield db_session
        except Exception:
            await db_session.rollback()
            raise

    app.dependency_overrides[get_db] = override_get_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.clear()

@pytest.fixture
def storage(client):
    """In-memory R2 for this test, installed for both storage dependencies.
    The `client` fixture clears every override afterwards."""
    from app.core.storage import get_storage, get_optional_storage
    from tests.fakes import FakeStorage

    fake= FakeStorage()
    app.dependency_overrides[get_storage] = lambda: fake
    app.dependency_overrides[get_optional_storage] = lambda: fake
    return fake

@pytest.fixture
def make_user(db_session: AsyncSession):
    async def _make_user(
        role: RoleCode | str | None = RoleCode.patient,
        email: str | None = None,
        is_active: bool = True,
        name: str | None = None,
    ) -> User:
        label = str(role) if role else "norole"
        user = User(
            name=name or f"Test {label}",
            email=email or f"{label}-{os.urandom(4).hex()}@example.com",
            password_hash=TEST_PASSWORD_HASH,
            is_active=is_active,
        )
        db_session.add(user)
        await db_session.flush()
        if role is not None:
            await rbac_service.grant_roles(db_session, user.id, [role])
        # Inside the test transaction this only releases a savepoint.
        await db_session.commit()
        # Detached, so its attributes stay readable even after a request fails
        # and rolls the session back. To modify the row, load it with db_session.get().
        db_session.expunge(user)
        return user

    return _make_user


async def login(client: AsyncClient, email: str, password: str = TEST_PASSWORD) -> dict[str, str]:
    response = await client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


@pytest.fixture
def auth_headers(client: AsyncClient, make_user):
    """Create a user with the given role, log in through the API, return headers."""

    async def _auth_headers(role: RoleCode = RoleCode.patient, **kwargs) -> dict[str, str]:
        user = await make_user(role, **kwargs)
        return await login(client, user.email)

    return _auth_headers


@pytest.fixture
def make_role(db_session: AsyncSession):
    """Create a custom role holding exactly the given permissions."""
    from sqlalchemy import select

    from app.models.rbac import Permission, Role, RolePermission

    async def _make_role(code: str, permissions: list[str]) -> Role:
        role = Role(code=code, name=code.title())
        db_session.add(role)
        await db_session.flush()
        for perm in await db_session.scalars(select(Permission).where(Permission.code.in_(permissions))):
            db_session.add(RolePermission(role_id=role.id, permission_id=perm.id))
        await db_session.commit()
        db_session.expunge(role)
        return role

    return _make_role


@pytest.fixture
def make_department(db_session: AsyncSession):
    from app.models.department import Department

    async def _make_department(name: str | None = None, *, is_active: bool = True, timezone: str = "Asia/Karachi"):
        department = Department(name=name or f"Dept {os.urandom(3).hex()}", timezone=timezone, is_active=is_active)
        db_session.add(department)
        await db_session.commit()
        db_session.expunge(department)
        return department

    return _make_department


@pytest.fixture
def make_doctor(db_session: AsyncSession, make_user, make_department):
    """A doctor profile with its own login (doctor role) and department."""
    from decimal import Decimal

    from app.models.doctor import Doctor

    async def _make_doctor(
        *,
        name: str | None = None,
        department=None,
        specialization: str = "General Medicine",
        years_of_experience: int = 5,
        consultation_fee: Decimal | None = Decimal("100.00"),
        is_active: bool = True,
        **fields,
    ) -> Doctor:
        user = await make_user(RoleCode.doctor, name=name)
        department = department or await make_department()
        doctor = Doctor(
            user_id=user.id,
            department_id=department.id,
            specialization=specialization,
            years_of_experience=years_of_experience,
            consultation_fee=consultation_fee,
            is_active=is_active,
            **fields,
        )
        db_session.add(doctor)
        await db_session.commit()
        db_session.expunge(doctor)
        return doctor

    return _make_doctor


@pytest.fixture
def make_patient(db_session: AsyncSession, make_user):
    """A patient profile; with `with_account=True` it also gets a patient login."""
    from datetime import date

    from app.models.patient import Patient

    async def _make_patient(
        *,
        first_name: str = "Pat",
        last_name: str | None = None,
        date_of_birth: date = date(1990, 5, 17),
        with_account: bool = False,
        is_active: bool = True,
        **fields,
    ) -> Patient:
        user_id = None
        if with_account:
            user_id = (await make_user(RoleCode.patient, name=f"{first_name} {last_name or 'Patient'}")).id
        patient = Patient(
            user_id=user_id,
            first_name=first_name,
            last_name=last_name or f"Patient{os.urandom(2).hex()}",
            date_of_birth=date_of_birth,
            is_active=is_active,
            **fields,
        )
        db_session.add(patient)
        await db_session.commit()
        db_session.expunge(patient)
        return patient

    return _make_patient


async def login_as(client: AsyncClient, db_session: AsyncSession, user_id) -> dict[str, str]:
    """Log in as an existing fixture user (by id)."""
    user = await db_session.get(User, user_id)
    return await login(client, user.email)


@pytest.fixture
def freeze_clock(monkeypatch):
    """Pin `app.core.clock.utcnow()` (what every service reads) to an instant."""
    from app.core import clock

    def _freeze(instant):
        monkeypatch.setattr(clock, "utcnow", lambda: instant)

    return _freeze


@pytest.fixture
async def clinic(client, db_session, make_department, make_doctor, make_patient, make_user):
    """A small working clinic for scheduling and appointment tests.

    Two doctors (same department) work 09:00-17:00 local every day in 30-minute
    slots. `clinic.slot(days_ahead, "10:00")` gives an exact slot start (UTC).
    """
    from datetime import date, datetime, time, timedelta
    from types import SimpleNamespace
    from zoneinfo import ZoneInfo

    from app.models.schedule import ScheduleTemplate

    tz_name = "Asia/Karachi"
    tz = ZoneInfo(tz_name)
    department = await make_department(timezone=tz_name)
    doctor_a = await make_doctor(name="Doctor Alpha", department=department)
    doctor_b = await make_doctor(name="Doctor Beta", department=department)
    today = datetime.now(tz).date()
    for doctor in (doctor_a, doctor_b):
        for weekday in range(7):
            db_session.add(
                ScheduleTemplate(
                    doctor_id=doctor.id,
                    weekday=weekday,
                    start_time=time(9, 0),
                    end_time=time(17, 0),
                    slot_minutes=30,
                    valid_from=today - timedelta(days=30),
                )
            )
    await db_session.commit()

    patient_a = await make_patient(first_name="Alice", with_account=True)
    patient_b = await make_patient(first_name="Bob", with_account=True)
    walk_in = await make_patient(first_name="Walker")
    receptionist = await make_user(RoleCode.receptionist)
    admin = await make_user(RoleCode.admin)

    def slot(days_ahead: int = 3, hhmm: str = "10:00"):
        hour, minute = map(int, hhmm.split(":"))
        local = datetime.combine(today + timedelta(days=days_ahead), time(hour, minute), tzinfo=tz)
        return local.astimezone(ZoneInfo("UTC"))

    async def headers_for(user_id):
        return await login_as(client, db_session, user_id)

    return SimpleNamespace(
        tz=tz,
        tz_name=tz_name,
        today=today,
        department=department,
        doctor_a=doctor_a,
        doctor_b=doctor_b,
        patient_a=patient_a,
        patient_b=patient_b,
        walk_in=walk_in,
        receptionist=receptionist,
        admin=admin,
        slot=slot,
        headers_for=headers_for,
        date=date,
    )
