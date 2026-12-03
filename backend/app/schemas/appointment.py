import uuid
from datetime import date, datetime
from typing import Literal

from pydantic import AwareDatetime, BaseModel, Field, field_validator, model_validator

from app.models.appointment import AppointmentStatus, CancellationReason
from app.models.patient import SexAtBirth
from app.schemas.patient import PatientSummary


class AppointmentCreate(BaseModel):
    doctor_id: uuid.UUID
    # Must be the start of a free slot returned by the availability endpoint.
    starts_at: AwareDatetime
    # Staff must name the patient; patients book for themselves and may omit it.
    patient_id: uuid.UUID | None = None
    # The patient's own words, optional. At most 500 characters.
    reason: str | None = Field(default=None, max_length=500)
    # D120: "auto" = the time came from GET /appointments/next-available (the
    # clinic's earliest free time, shown to the user before confirming);
    # "custom" = a free time the user chose. Both go through the same check.
    # "manual" (D135) = a time the user typed, not necessarily a listed one:
    # checked as a whole interval against the doctor's hours and every booking,
    # and held for the doctor's approval when their policy says so.
    booking_mode: Literal["auto", "custom", "manual"] = "custom"

    # Staff overrides (appointment:override, D117). Any of them takes the audited
    # override path; patients and the assistant can never use them.
    # A length other than the doctor's consultation length.
    duration_minutes: int | None = Field(default=None, ge=5, le=240)
    # Any 5-minute start within the doctor's working hours, not only a listed slot.
    custom_time: bool = False
    # Book into a time that is already taken, within the doctor's overbooking limit.
    double_booking: bool = False
    # Why: required for a double booking; recorded for every override.
    override_reason: str | None = Field(default=None, max_length=500)

    @property
    def is_override(self) -> bool:
        return self.duration_minutes is not None or self.custom_time or self.double_booking

    @field_validator("reason")
    @classmethod
    def blank_reason_is_none(cls, value: str | None) -> str | None:
        # Surrounding whitespace is dropped; a reason of only spaces is no reason.
        if value is None:
            return None
        return value.strip() or None


class AppointmentUpdate(BaseModel):
    """Staff annotations. Time, doctor and patient change only via reschedule."""

    reason: str | None = Field(default=None, max_length=500)
    staff_notes: str | None = Field(default=None, max_length=1000)


class StatusChange(BaseModel):
    status: AppointmentStatus
    # Required when cancelling.
    cancellation_reason: CancellationReason | None = None
    note: str | None = Field(default=None, max_length=500)

    @model_validator(mode="after")
    def cancellation_needs_reason(self):
        if self.status is AppointmentStatus.cancelled:
            if self.cancellation_reason is None:
                raise ValueError("cancellation_reason is required when cancelling")
            if self.cancellation_reason is CancellationReason.rescheduled:
                raise ValueError("Use the reschedule endpoint to reschedule")
        elif self.cancellation_reason is not None:
            raise ValueError("cancellation_reason is only valid when cancelling")
        return self


class Reschedule(BaseModel):
    starts_at: AwareDatetime
    # Defaults to the same doctor.
    doctor_id: uuid.UUID | None = None
    note: str | None = Field(default=None, max_length=500)


class AppointmentDoctor(BaseModel):
    """The doctor as shown on an appointment. Appointment responses only ever
    reach people authorised for that appointment, so the room (where to go)
    is included here even though it is not part of the public directory.
    ``is_verified`` follows the directory's rule (a licence is on file); the
    licence number itself is never sent."""

    id: uuid.UUID
    name: str
    title: str | None
    room_number: str | None
    specialization: str
    department_id: uuid.UUID
    photo_url: str | None = None
    department_name: str
    years_of_experience: int
    is_verified: bool


class AppointmentRead(BaseModel):
    """Patient view. Includes what the caller may do next, so the UI can show
    only valid actions (the API re-checks every action anyway)."""

    id: uuid.UUID
    status: AppointmentStatus
    starts_at: datetime
    ends_at: datetime
    timezone: str
    reason: str | None
    doctor: AppointmentDoctor
    patient: PatientSummary
    cancellation_reason: CancellationReason | None
    cancellation_note: str | None
    cancelled_at: datetime | None
    rescheduled_from_id: uuid.UUID | None
    rescheduled_to_id: uuid.UUID | None
    allowed_transitions: list[AppointmentStatus]
    can_reschedule: bool
    created_at: datetime
    updated_at: datetime
    # D117: the booked length, and the day's queue token once checked in.
    duration_minutes: int = 0
    token_number: int | None = None
    queue_state: str | None = None
    # D120: how the time was chosen (null before D120), and the estimated place
    # in the doctor's day: the n-th active appointment by time. It can change
    # when an earlier booking is cancelled or moved; the arrival token above
    # (issued at check-in) never does.
    booking_mode: str | None = None
    queue_position: int | None = None


class NextAvailableSlot(BaseModel):
    starts_at: datetime
    ends_at: datetime


class NextAvailable(BaseModel):
    """The earliest free time with a doctor on a date (D120). Nothing is held:
    the booking re-checks it, and a conflict names the next one instead."""

    doctor_id: uuid.UUID
    date: date
    timezone: str
    slot: NextAvailableSlot | None
    queue_position: int | None = None
    consultation_minutes: int
    booked_count: int
    free_count: int
    # When the date has nothing free: the next date (within the booking window) that does.
    next_date: date | None = None


class TimeCheck(BaseModel):
    """Whether a typed-in time can be booked (D135). Nothing is held: the
    booking checks again. When it cannot, `code` and `message` say why and
    `alternatives` are the nearest free listed times that day."""

    doctor_id: uuid.UUID
    timezone: str
    starts_at: datetime
    ends_at: datetime | None = None
    consultation_minutes: int | None = None
    available: bool
    # The doctor approves typed-in times before they are booked.
    requires_approval: bool = False
    queue_position: int | None = None
    code: str | None = None
    message: str | None = None
    alternatives: list[NextAvailableSlot] = []


class AppointmentStaffRead(AppointmentRead):
    """Staff and doctor view: adds internal notes and booking provenance."""

    staff_notes: str | None
    booked_by_user_id: uuid.UUID
    # An authorized double booking (capacity lane above 0) and why staff overrode the rules.
    capacity_exception: bool = False
    override_reason: str | None = None


class AppointmentPatientProfile(BaseModel):
    """The patient's details beyond identification, for the appointment page.
    Never clinical data, never the login."""

    sex_at_birth: SexAtBirth
    phone: str | None
    email: str | None
    address: str | None


class _WithPatientProfile(BaseModel):
    # Null when the caller may see the appointment but not the patient's
    # record (a custom role with appointment but no patient permissions).
    patient_profile: AppointmentPatientProfile | None


class AppointmentDetailRead(AppointmentRead, _WithPatientProfile):
    """Single-appointment view (patient). Lists keep the lighter shape."""


class AppointmentStaffDetailRead(AppointmentStaffRead, _WithPatientProfile):
    """Single-appointment view (staff and doctors)."""


class StatusHistoryRead(BaseModel):
    from_status: AppointmentStatus | None
    to_status: AppointmentStatus
    changed_by_user_id: uuid.UUID | None
    reason: str | None
    changed_at: datetime


class AppointmentDayCounts(BaseModel):
    """Totals for a calendar view: on `day`, after today, before today (D79)."""

    timezone: str
    # Today and the requested day, as local dates in `timezone`.
    today: date
    day: date
    on_day: int
    upcoming: int
    past: int


class AppointmentCounts(BaseModel):
    """Totals per tab of the appointment list."""

    upcoming: int
    past: int
    all: int
    # With include_today=true only (D84): starting today, and today's date in the list's timezone.
    today: int | None = None
    today_date: date | None = None
