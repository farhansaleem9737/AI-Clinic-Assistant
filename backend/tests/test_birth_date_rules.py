"""Date of birth and the minimum age to hold one's own patient account (D136).

Someone who manages their own account (self-registration, Google sign-up,
completing or editing their own profile) must be at least 18; patient records
the clinic's staff register (children, infants) have no minimum age. Age is
judged on the whole date in the clinic's timezone, never by subtracting years.
"""

from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from pydantic import ValidationError

from app.core.config import settings
from app.core.permissions import RoleCode
from app.schemas.common import _years_before, account_holder_birth_date
from app.schemas.google_auth import GooglePatientSignup
from app.schemas.patient import PatientCreate, PatientRegistration, PatientSelfCreate, PatientSelfUpdate
from tests.conftest import login_as

REGISTER = "/api/v1/auth/register"
ME = "/api/v1/patients/me"
TOO_YOUNG = "at least 18 years old to manage your own patient account"


def today() -> date:
    return datetime.now(ZoneInfo(settings.clinic_timezone)).date()


def registration(dob, email="dob@example.com") -> dict:
    return {"first_name": "Pat", "last_name": "Example", "date_of_birth": dob, "email": email, "password": "pw-123456"}


# ---- the rule itself ------------------------------------------------------------------------


def test_eighteen_today_is_allowed_and_tomorrow_is_not():
    on = date(2026, 12, 3)
    assert account_holder_birth_date(date(2008, 12, 3), today=on) == date(2008, 12, 3)  # 18th birthday today
    with pytest.raises(ValueError, match=TOO_YOUNG):
        account_holder_birth_date(date(2008, 12, 4), today=on)  # turns 18 tomorrow
    assert account_holder_birth_date(date(1990, 5, 17), today=on)


def test_the_whole_date_counts_not_the_year_alone():
    on = date(2026, 3, 1)
    # Born late in 2008: 2026 - 2008 = 18, but the birthday has not come yet.
    with pytest.raises(ValueError):
        account_holder_birth_date(date(2008, 12, 31), today=on)
    assert account_holder_birth_date(date(2008, 1, 1), today=on)


def test_a_29_february_birthday_counts_from_1_march_in_other_years():
    assert _years_before(date(2026, 2, 28), 18) == date(2008, 2, 28)
    # Born 29 Feb 2008: 18 on 1 March 2026 (no 29th that year), not on 27 February.
    with pytest.raises(ValueError):
        account_holder_birth_date(date(2008, 2, 29), today=date(2026, 2, 27))
    assert account_holder_birth_date(date(2008, 2, 29), today=date(2026, 3, 1))
    # On 29 February itself, someone born that day 18 years earlier is 18.
    assert account_holder_birth_date(date(2006, 2, 28), today=date(2024, 2, 29))


def test_future_this_year_and_impossible_dates_are_refused():
    with pytest.raises(ValueError, match="future"):
        account_holder_birth_date(today() + timedelta(days=1))
    with pytest.raises(ValueError, match=TOO_YOUNG):
        account_holder_birth_date(today())  # e.g. the sign-up day
    with pytest.raises(ValueError, match=TOO_YOUNG):
        account_holder_birth_date(date(today().year, 1, 1))
    with pytest.raises(ValidationError):
        PatientRegistration(**registration("2001-02-30"))  # not a calendar date
    with pytest.raises(ValidationError):
        PatientRegistration(**registration("2001-13-01"))


def test_every_self_managed_schema_applies_it_and_staff_registration_does_not():
    child = (today() - timedelta(days=400)).isoformat()
    for schema, data in (
        (PatientRegistration, registration(child)),
        (GooglePatientSignup, registration(child)),
        (PatientSelfCreate, {"first_name": "A", "last_name": "B", "date_of_birth": child}),
        (PatientSelfUpdate, {"date_of_birth": child}),
    ):
        with pytest.raises(ValidationError, match=TOO_YOUNG):
            schema(**data)
    # Staff register children and newborns.
    assert PatientCreate(first_name="Baby", last_name="B", date_of_birth=today()).date_of_birth == today()


def test_google_sign_up_needs_a_date_of_birth_and_never_invents_one():
    data = registration("1990-01-01")
    del data["date_of_birth"]
    with pytest.raises(ValidationError, match="date_of_birth"):
        GooglePatientSignup(**data)


# ---- through the API: no bypass ----------------------------------------------------------------


async def test_a_direct_registration_request_cannot_bypass_the_age(client):
    response = await client.post(REGISTER, json=registration(today().isoformat(), "young@example.com"))
    assert response.status_code == 422
    assert TOO_YOUNG in response.text
    adult = await client.post(REGISTER, json=registration("1990-05-17", "adult@example.com"))
    assert adult.status_code == 201, adult.text


async def test_reception_registers_an_infant(client, db_session, make_user):
    desk = await make_user(RoleCode.receptionist)
    headers = await login_as(client, db_session, desk.id)
    response = await client.post(
        "/api/v1/patients/",
        json={"first_name": "Newborn", "last_name": "Baby", "date_of_birth": (today() - timedelta(days=10)).isoformat()},
        headers=headers,
    )
    assert response.status_code == 201, response.text


async def test_a_wrong_saved_date_never_blocks_other_changes_and_can_be_corrected(client, db_session, make_patient):
    # A profile saved before D136 with the sign-up day as its date of birth.
    patient = await make_patient(with_account=True, date_of_birth=today())
    headers = await login_as(client, db_session, patient.user_id)

    other = await client.patch(ME, json={"phone": "+92 300 1234567"}, headers=headers)
    assert other.status_code == 200, other.text  # not blocked; the date is unchanged
    assert (await client.get(ME, headers=headers)).status_code == 200  # records stay reachable

    still_wrong = await client.patch(ME, json={"date_of_birth": (today() - timedelta(days=30)).isoformat()}, headers=headers)
    assert still_wrong.status_code == 422 and TOO_YOUNG in still_wrong.text
    fixed = await client.patch(ME, json={"date_of_birth": "1991-07-09"}, headers=headers)
    assert fixed.status_code == 200, fixed.text
    assert fixed.json()["date_of_birth"] == "1991-07-09"
