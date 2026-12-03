"""A time the patient types themselves (D135): checked as a whole interval
against the doctor's hours and every booking, booked at once or held for the
doctor's approval as the doctor's policy says, and released if nobody decides
in time. The clinic fixture's doctors work 09:00-17:00 Asia/Karachi daily."""

from datetime import timedelta

from sqlalchemy import select, update

from app.models.appointment import Appointment
from app.models.notification import Notification
from tests.test_hybrid_scheduling import POLICY

APPTS = "/api/v1/appointments"


async def set_policy(client, clinic, **changes):
    doctor = await clinic.headers_for(clinic.doctor_a.user_id)
    response = await client.put(
        f"/api/v1/doctors/{clinic.doctor_a.id}/scheduling-policy",
        json={**POLICY, "consultation_minutes": 20, **changes},
        headers=doctor,
    )
    assert response.status_code == 200, response.text
    return response.json()


async def book(client, clinic, headers, starts_at, mode="manual", **body):
    return await client.post(
        f"{APPTS}/",
        json={"doctor_id": str(clinic.doctor_a.id), "starts_at": starts_at.isoformat(), "booking_mode": mode, **body},
        headers=headers,
    )


async def check(client, clinic, headers, starts_at):
    response = await client.get(
        f"{APPTS}/time-check",
        params={"doctor_id": str(clinic.doctor_a.id), "starts_at": starts_at.isoformat()},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    return response.json()


async def test_a_new_policy_defaults_to_20_minutes_and_approval(client, clinic):
    doctor = await clinic.headers_for(clinic.doctor_a.user_id)
    policy = (await client.get(f"/api/v1/doctors/{clinic.doctor_a.id}/scheduling-policy", headers=doctor)).json()
    assert policy["configured"] is False
    assert policy["consultation_minutes"] == 20 and policy["custom_time_requests"] == "approval"
    assert policy["standard_durations"] == [15, 20, 30]


async def test_an_accepted_typed_time_blocks_every_overlapping_listed_time(client, clinic):
    await set_policy(client, clinic, custom_time_requests="auto_accept")
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    bob = await clinic.headers_for(clinic.patient_b.user_id)

    preview = await check(client, clinic, alice, clinic.slot(3, "10:10"))
    assert preview["available"] and not preview["requires_approval"]
    assert preview["consultation_minutes"] == 20
    assert preview["ends_at"].startswith(clinic.slot(3, "10:30").strftime("%Y-%m-%dT%H:%M"))

    booked = await book(client, clinic, alice, clinic.slot(3, "10:10"))
    assert booked.status_code == 201, booked.text
    assert booked.json()["status"] == "scheduled" and booked.json()["booking_mode"] == "manual"

    # 10:00-10:20 and 10:20-10:40 both overlap 10:10-10:30; 10:40 does not.
    for hhmm in ("10:00", "10:20"):
        taken = await book(client, clinic, bob, clinic.slot(3, hhmm), "custom")
        assert taken.status_code == 409, hhmm
    assert (await book(client, clinic, bob, clinic.slot(3, "10:40"), "custom")).status_code == 201

    # The listed times show 10:00 and 10:20 as unavailable.
    day = (clinic.today + timedelta(days=3)).isoformat()
    public = await client.get(
        f"/api/v1/public/doctors/{clinic.doctor_a.id}/availability", params={"date_from": day, "date_to": day}
    )
    assert public.status_code == 200, public.text
    free = {s["starts_at"][11:16] for d in public.json()["days"] for s in d["slots"]}
    assert clinic.slot(3, "10:40").strftime("%H:%M") not in free  # Bob's now
    assert clinic.slot(3, "10:00").strftime("%H:%M") not in free
    assert clinic.slot(3, "10:20").strftime("%H:%M") not in free
    assert clinic.slot(3, "11:00").strftime("%H:%M") in free


async def test_a_typed_time_waits_for_the_doctor_by_default(client, clinic, db_session):
    await set_policy(client, clinic)  # custom_time_requests omitted: approval
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    bob = await clinic.headers_for(clinic.patient_b.user_id)
    doctor = await clinic.headers_for(clinic.doctor_a.user_id)

    assert (await check(client, clinic, alice, clinic.slot(3, "11:05")))["requires_approval"] is True
    requested = await book(client, clinic, alice, clinic.slot(3, "11:05"))
    assert requested.status_code == 201, requested.text
    appt = requested.json()
    assert appt["status"] == "requested"

    # The doctor is told, and the time is held meanwhile: nobody else can take it.
    notes = (await db_session.scalars(select(Notification).where(Notification.user_id == clinic.doctor_a.user_id))).all()
    assert any(n.type == "appointment_requested" for n in notes)
    assert (await book(client, clinic, bob, clinic.slot(3, "11:00"), "custom")).status_code == 409

    approved = await client.post(f"{APPTS}/{appt['id']}/status", json={"status": "scheduled"}, headers=doctor)
    assert approved.status_code == 200, approved.text
    assert approved.json()["status"] == "scheduled"


async def test_a_declined_request_frees_its_time(client, clinic):
    await set_policy(client, clinic)
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    bob = await clinic.headers_for(clinic.patient_b.user_id)
    doctor = await clinic.headers_for(clinic.doctor_a.user_id)
    appt = (await book(client, clinic, alice, clinic.slot(3, "12:05"))).json()
    declined = await client.post(
        f"{APPTS}/{appt['id']}/status",
        json={"status": "cancelled", "cancellation_reason": "doctor_unavailable", "note": "Fully booked that morning"},
        headers=doctor,
    )
    assert declined.status_code == 200, declined.text
    assert (await book(client, clinic, bob, clinic.slot(3, "12:00"), "custom")).status_code == 201


async def test_refused_typed_times_say_why_and_offer_nearby_times(client, clinic):
    await set_policy(client, clinic, custom_time_requests="auto_accept")
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    bob = await clinic.headers_for(clinic.patient_b.user_id)

    # Past closing: 16:50 + 20 minutes would end at 17:10.
    late = await check(client, clinic, alice, clinic.slot(3, "16:50"))
    assert late["available"] is False and late["code"] == "OUTSIDE_WORKING_HOURS" and late["alternatives"]
    refused = await book(client, clinic, alice, clinic.slot(3, "16:50"))
    assert refused.status_code == 409 and refused.json()["error"]["code"] == "OUTSIDE_WORKING_HOURS"

    # Overlapping someone else's booking: never overrides it.
    assert (await book(client, clinic, bob, clinic.slot(3, "14:00"), "custom")).status_code == 201
    clash = await book(client, clinic, alice, clinic.slot(3, "14:10"))
    assert clash.status_code == 409 and clash.json()["error"]["code"] == "SLOT_TAKEN"
    assert clash.json()["error"]["details"]["alternatives"]

    # Not on a 5-minute mark; in the past.
    assert (await book(client, clinic, alice, clinic.slot(3, "10:07"))).json()["error"]["code"] == "INVALID_CUSTOM_TIME"
    past = await check(client, clinic, alice, clinic.slot(-1, "10:00"))
    assert past["available"] is False and past["code"] == "TIME_IN_PAST"


async def test_a_doctor_can_turn_typed_times_off(client, clinic):
    await set_policy(client, clinic, custom_time_requests="disabled")
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    refused = await book(client, clinic, alice, clinic.slot(3, "10:10"))
    assert refused.status_code == 400 and refused.json()["error"]["code"] == "CUSTOM_TIME_DISABLED"


async def test_an_unanswered_request_lapses_and_releases_its_time(client, clinic, db_session):
    await set_policy(client, clinic)
    alice = await clinic.headers_for(clinic.patient_a.user_id)
    bob = await clinic.headers_for(clinic.patient_b.user_id)
    appt = (await book(client, clinic, alice, clinic.slot(3, "15:05"))).json()
    await db_session.execute(
        update(Appointment).where(Appointment.id == appt["id"]).values(created_at=Appointment.created_at - timedelta(hours=25))
    )
    await db_session.commit()

    # The lapsed request no longer holds the time: it is released when Bob books.
    taken = await book(client, clinic, bob, clinic.slot(3, "15:00"), "custom")
    assert taken.status_code == 201, taken.text
    lapsed = await db_session.get(Appointment, appt["id"], populate_existing=True)
    assert lapsed.status.value == "cancelled"


async def test_the_front_desk_books_typed_times_without_waiting_for_approval(client, clinic):
    await set_policy(client, clinic)
    desk = await clinic.headers_for(clinic.receptionist.id)
    booked = await book(client, clinic, desk, clinic.slot(4, "09:35"), patient_id=str(clinic.patient_a.id))
    assert booked.status_code == 201, booked.text
    assert booked.json()["status"] == "scheduled"
