import uuid
from datetime import date

from pydantic import AwareDatetime
from fastapi import APIRouter, Depends, Header, Query, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps.auth import require_any_permission, require_permission
from app.api.deps.pagination import page_params
from app.core.permissions import Perm, Principal
from app.core.storage import get_optional_storage
from app.db.session import get_db
from app.models.appointment import AppointmentStatus
from app.schemas.appointment import (
    AppointmentCounts,
    AppointmentDayCounts,
    AppointmentCreate,
    AppointmentDetailRead,
    AppointmentDoctor,
    AppointmentPatientProfile,
    AppointmentRead,
    AppointmentStaffDetailRead,
    AppointmentStaffRead,
    AppointmentUpdate,
    NextAvailable,
    NextAvailableSlot,
    Reschedule,
    StatusChange,
    StatusHistoryRead,
    TimeCheck,
)
from app.schemas.common import Page
from app.schemas.patient import PatientSummary
from app.services import appointment_service, file_service
from app.services.appointment_service import (
    AppointmentDetail,
    AppointmentFilters,
    AppointmentScope,
    AppointmentSort,
    AppointmentView,
)
from app.services.pagination import PageParams

router = APIRouter(prefix="/appointments", tags=["appointments"])

READ = (Perm.appointment_read_own, Perm.appointment_read_assigned, Perm.appointment_read_any)
# Doctors and staff see internal notes; patients do not.
STAFF_VIEW = (Perm.appointment_read_any, Perm.appointment_read_assigned)


def _fields(view: AppointmentView) -> dict:
    a = view.appointment
    return dict(
        id=a.id,
        status=a.status,
        starts_at=a.starts_at,
        ends_at=a.ends_at,
        timezone=view.timezone,
        reason=a.reason,
        doctor=AppointmentDoctor(
            id=a.doctor_id,
            name=view.doctor_name,
            title=view.doctor_title,
            room_number=view.doctor_room,
            specialization=view.specialization,
            department_id=view.department_id,
            department_name=view.department_name,
            years_of_experience=view.years_of_experience,
            is_verified=view.doctor_verified,
            # Signed per response; no photo or no storage configured -> None.
            photo_url=file_service.photo_url_for_key(get_optional_storage(), view.doctor_photo_key),
        ),
        patient=PatientSummary(
            id=a.patient_id,
            mrn=view.patient_mrn,
            name=view.patient_name,
            date_of_birth=view.patient_dob,
            sex_at_birth=view.patient_sex,
            photo_url=file_service.photo_url_for_key(get_optional_storage(), view.patient_photo_key),
        ),
        cancellation_reason=a.cancellation_reason,
        cancellation_note=a.cancellation_note,
        cancelled_at=a.cancelled_at,
        rescheduled_from_id=a.rescheduled_from_id,
        rescheduled_to_id=view.rescheduled_to_id,
        allowed_transitions=view.allowed_transitions,
        can_reschedule=view.can_reschedule,
        created_at=a.created_at,
        updated_at=a.updated_at,
        duration_minutes=int((a.ends_at - a.starts_at).total_seconds() // 60),
        token_number=view.token_number,
        queue_state=view.queue_state,
        booking_mode=a.booking_mode,
        queue_position=view.queue_position,
    )


def _staff_fields(view: AppointmentView) -> dict:
    a = view.appointment
    return dict(
        staff_notes=a.staff_notes,
        booked_by_user_id=a.booked_by_user_id,
        capacity_exception=(a.capacity_lane or 0) > 0,
        override_reason=a.override_reason,
    )


def to_response(view: AppointmentView, principal: Principal) -> AppointmentRead:
    if principal.has_any(*STAFF_VIEW):
        return AppointmentStaffRead(**_fields(view), **_staff_fields(view))
    return AppointmentRead(**_fields(view))


def to_detail_response(detail: AppointmentDetail, principal: Principal) -> AppointmentDetailRead:
    profile = (
        AppointmentPatientProfile.model_validate(detail.patient, from_attributes=True) if detail.patient else None
    )
    if principal.has_any(*STAFF_VIEW):
        return AppointmentStaffDetailRead(**_fields(detail.view), **_staff_fields(detail.view), patient_profile=profile)
    return AppointmentDetailRead(**_fields(detail.view), patient_profile=profile)


ResponseModel = AppointmentStaffRead | AppointmentRead


def appointment_filters(
    patient_id: uuid.UUID | None = None,
    doctor_id: uuid.UUID | None = None,
    department_id: uuid.UUID | None = None,
    status_: list[AppointmentStatus] | None = Query(None, alias="status"),
    date_from: date | None = Query(None, description="Clinic-local calendar date"),
    date_to: date | None = Query(None, description="Clinic-local calendar date, inclusive"),
    q: str | None = Query(None, max_length=100, description="Search doctor name, specialization or department"),
    scope: AppointmentScope = Query(AppointmentScope.all, description="upcoming, past or all"),
    newest_first: bool = False,
    sort: AppointmentSort | None = Query(None, description="Column and direction, e.g. patient_asc"),
) -> AppointmentFilters:
    return AppointmentFilters(
        patient_id=patient_id,
        doctor_id=doctor_id,
        department_id=department_id,
        statuses=tuple(status_ or ()),
        date_from=date_from,
        date_to=date_to,
        q=q,
        scope=scope,
        newest_first=newest_first,
        sort=sort,
    )


@router.get("/", response_model=Page[AppointmentStaffRead] | Page[AppointmentRead])
async def list_appointments(
    filters: AppointmentFilters = Depends(appointment_filters),
    params: PageParams = Depends(page_params),
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(require_any_permission(*READ)),
):
    views, total = await appointment_service.list_appointments(db, principal, params, filters)
    return Page(
        items=[to_response(v, principal) for v in views], total=total, page=params.page, page_size=params.page_size
    )


@router.get("/counts", response_model=AppointmentCounts, response_model_exclude_none=True)
async def count_appointments(
    include_today: bool = Query(False, description="Also count appointments starting today"),
    filters: AppointmentFilters = Depends(appointment_filters),
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(require_any_permission(*READ)),
):
    """Upcoming / past / all totals for the list's tabs, under the same
    filters (the `scope` parameter itself is ignored)."""
    counts = await appointment_service.count_by_scope(db, principal, filters, include_today=include_today)
    return AppointmentCounts(
        upcoming=counts.upcoming, past=counts.past, all=counts.all, today=counts.today, today_date=counts.today_date
    )


@router.get("/day-counts", response_model=AppointmentDayCounts)
async def count_appointments_by_day(
    day: date | None = Query(None, description="Local calendar date; defaults to today"),
    filters: AppointmentFilters = Depends(appointment_filters),
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(require_any_permission(*READ)),
):
    """Today / Upcoming / Past totals for a doctor's calendar view: on `day`,
    after today and before today, in the doctor's timezone. Status and search
    filters apply; date_from/date_to and scope are ignored."""
    counts = await appointment_service.count_by_day(db, principal, filters, day)
    return AppointmentDayCounts(**counts.__dict__)


@router.get("/next-available", response_model=NextAvailable)
async def next_available(
    doctor_id: uuid.UUID,
    on: date = Query(alias="date", description="The doctor's local date"),
    patient_id: uuid.UUID | None = Query(None, description="Staff: skip times this patient is already booked"),
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(require_any_permission(Perm.appointment_create, Perm.appointment_create_own)),
):
    """Automatic token booking (D120): the earliest free time with the doctor
    on that date and its estimated place in the day. Reserves nothing; book it
    with POST / and booking_mode "auto"."""
    patient = None
    if patient_id is not None or not principal.has(Perm.appointment_create):
        patient = await appointment_service.resolve_patient(db, principal, patient_id)
    result = await appointment_service.next_available(
        db, principal, doctor_id, on, patient_id=patient.id if patient else None
    )
    return NextAvailable(
        doctor_id=result.doctor_id,
        date=result.day,
        timezone=result.timezone,
        slot=NextAvailableSlot(starts_at=result.slot.starts_at, ends_at=result.slot.ends_at) if result.slot else None,
        queue_position=result.queue_position,
        consultation_minutes=result.consultation_minutes,
        booked_count=result.booked_count,
        free_count=result.free_count,
        next_date=result.next_date,
    )


@router.get("/time-check", response_model=TimeCheck)
async def time_check(
    doctor_id: uuid.UUID,
    starts_at: AwareDatetime,
    patient_id: uuid.UUID | None = Query(None, description="Staff: the patient being booked"),
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(require_any_permission(Perm.appointment_create, Perm.appointment_create_own)),
):
    """"Request your own time" (D135): whether a typed-in start time can be
    booked with this doctor, the appointment it would be, whether the doctor
    approves it first, or why not and the nearest free times. Reserves
    nothing; book it with POST / and booking_mode "manual"."""
    patient = None
    if patient_id is not None or not principal.has(Perm.appointment_create):
        patient = await appointment_service.resolve_patient(db, principal, patient_id)
    result = await appointment_service.check_time(
        db, principal, doctor_id, starts_at, patient_id=patient.id if patient else None
    )
    return TimeCheck(
        doctor_id=result.doctor_id,
        timezone=result.timezone,
        starts_at=result.starts_at,
        ends_at=result.ends_at,
        consultation_minutes=result.consultation_minutes,
        available=result.available,
        requires_approval=result.requires_approval,
        queue_position=result.queue_position,
        code=result.code,
        message=result.message,
        alternatives=[NextAvailableSlot(starts_at=a.starts_at, ends_at=a.ends_at) for a in result.alternatives],
    )


@router.post("/", response_model=ResponseModel, status_code=status.HTTP_201_CREATED)
async def book_appointment(
    body: AppointmentCreate,
    response: Response,
    idempotency_key: str | None = Header(None, alias="Idempotency-Key", max_length=100),
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(require_any_permission(Perm.appointment_create, Perm.appointment_create_own)),
):
    view, replayed = await appointment_service.book(db, principal, body, idempotency_key)
    if replayed:
        response.status_code = status.HTTP_200_OK
        response.headers["Idempotent-Replayed"] = "true"
    return to_response(view, principal)


@router.get("/{appointment_id}", response_model=AppointmentStaffDetailRead | AppointmentDetailRead)
async def get_appointment(
    appointment_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(require_any_permission(*READ)),
):
    """One appointment with the patient's profile (when the caller may read
    the patient record). Lists and mutations return the lighter shape."""
    return to_detail_response(await appointment_service.get_detail(db, principal, appointment_id), principal)


@router.patch("/{appointment_id}", response_model=AppointmentStaffRead)
async def update_appointment(
    appointment_id: uuid.UUID,
    body: AppointmentUpdate,
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(require_permission(Perm.appointment_manage)),
):
    return to_response(await appointment_service.update(db, principal, appointment_id, body), principal)


@router.post("/{appointment_id}/status", response_model=ResponseModel)
async def change_status(
    appointment_id: uuid.UUID,
    body: StatusChange,
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(require_any_permission(*READ)),
):
    # Which transitions this caller may make on this appointment is decided by
    # the state machine in the service, not here.
    return to_response(await appointment_service.change_status(db, principal, appointment_id, body), principal)


@router.post("/{appointment_id}/reschedule", response_model=ResponseModel, status_code=status.HTTP_201_CREATED)
async def reschedule_appointment(
    appointment_id: uuid.UUID,
    body: Reschedule,
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(require_any_permission(Perm.appointment_manage, Perm.appointment_reschedule_own)),
):
    return to_response(await appointment_service.reschedule(db, principal, appointment_id, body), principal)


@router.get("/{appointment_id}/history", response_model=list[StatusHistoryRead])
async def appointment_history(
    appointment_id: uuid.UUID,
    db: AsyncSession = Depends(get_db),
    principal: Principal = Depends(require_any_permission(*READ)),
):
    rows = await appointment_service.history(db, principal, appointment_id)
    return [
        StatusHistoryRead(
            from_status=r.from_status,
            to_status=r.to_status,
            changed_by_user_id=r.changed_by_user_id,
            reason=r.reason,
            changed_at=r.changed_at,
        )
        for r in rows
    ]
