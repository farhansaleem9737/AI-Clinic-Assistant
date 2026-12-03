import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAuth } from "../context/useAuth";
import { bookAppointment, checkTime, getNextAvailable } from "../services/appointmentService";
import { getPublicDepartments } from "../services/departmentService";
import { getPublicAvailability, getPublicDoctor, getPublicDoctors, getPublicSpecializations } from "../services/doctorService";
import { getPatient, listPatients } from "../services/patientService";
import { setDraftOwner } from "../services/drafts";
import { getAvailability } from "../services/scheduleService";
import { appointment, authAs, PERMISSIONS, publicDoctor } from "../test/fixtures";
import { longDate } from "../utils/calendar";
import { formatLongDate, formatSlotTime, isoDateIn } from "../utils/datetime";
import BookAppointment from "./BookAppointment";

vi.mock("../context/useAuth");
vi.mock("../services/appointmentService");
vi.mock("../services/departmentService");
vi.mock("../services/doctorService");
vi.mock("../services/patientService");
vi.mock("../services/scheduleService");

const TZ = "Asia/Karachi";
// Today in the clinic's timezone, so the date-and-time step opens on it.
const DAY = isoDateIn(new Date(), TZ);
const SLOT = `${DAY}T10:00:00Z`;
const LATER = `${DAY}T10:30:00Z`;
const apiError = (message, status, code = "X") => ({ response: { status, data: { error: { code, message } } } });
const free = (slots, unavailable = []) => ({
  data: { doctor_id: "doc-1", timezone: TZ, bookable_until: "2099-12-31", days: [{ date: DAY, slots, unavailable }] },
});
// Another date in the same month as DAY, so both show on the opening calendar.
const OTHER_DAY = DAY.endsWith("-01") ? `${DAY.slice(0, 8)}02` : `${DAY.slice(0, 8)}01`;
const slot = (startsAt) => ({ starts_at: startsAt, ends_at: new Date(Date.parse(startsAt) + 30 * 60000).toISOString().replace(".000Z", "Z") });
const doctorsPage = (items) => ({ data: { items, total: items.length, page: 1, page_size: 9 } });

const SARAH = publicDoctor({ photo_url: null });
const JAMES = publicDoctor({
  id: "doc-2",
  name: "James Lee",
  specialization: "Neurologist",
  department_id: "dep-2",
  department_name: "Neurology",
  consultation_fee: null,
  availability: { status: "available", next_available: SLOT, available_today: true, limited: false },
});

function renderBooking(auth, query = "") {
  useAuth.mockReturnValue(auth);
  return render(
    <MemoryRouter initialEntries={[`/appointments/book${query ? `?${query}` : ""}`]}>
      <Routes>
        <Route path="/appointments/book" element={<BookAppointment />} />
      </Routes>
    </MemoryRouter>
  );
}

const patient = () => authAs("John Doe", ["patient"], PERMISSIONS.patient);
// These tests pick times themselves: "Choose custom time" (D120; Automatic token is the default).
async function customTime(user) {
  const radio = await screen.findByRole("radio", { name: /Choose custom time/ });
  if (!radio.checked) await user.click(radio);
}
const nextFree = (startsAt, extra = {}) => ({
  data: {
    doctor_id: "doc-1", date: DAY, timezone: TZ, slot: startsAt ? slot(startsAt) : null, queue_position: startsAt ? 3 : null,
    consultation_minutes: 30, booked_count: 2, free_count: startsAt ? 5 : 0, next_date: null, ...extra,
  },
});
const lastDoctorQuery = () => getPublicDoctors.mock.calls.at(-1)[0];

beforeEach(() => {
  vi.resetAllMocks();
  getPublicDoctors.mockResolvedValue(doctorsPage([SARAH, JAMES]));
  getPublicDoctor.mockResolvedValue({ data: SARAH });
  getPublicSpecializations.mockResolvedValue({ data: ["Cardiologist", "Neurologist"] });
  getPublicDepartments.mockResolvedValue({
    data: { items: [{ id: "dep-1", name: "Cardiology" }, { id: "dep-2", name: "Neurology" }] },
  });
  getPublicAvailability.mockResolvedValue(free([slot(SLOT), slot(LATER)]));
  getAvailability.mockResolvedValue({ data: { timezone: TZ, slots: [] } });
  getNextAvailable.mockResolvedValue(nextFree(SLOT));
});

describe("step 1: select a doctor", () => {
  it("lists real doctors with their facts and availability, nothing selected yet", async () => {
    renderBooking(patient());
    expect(screen.getByRole("heading", { level: 1, name: "Book Appointment" })).toBeInTheDocument();
    expect(screen.getByText("Select Doctor").closest("li")).toHaveAttribute("aria-current", "step");

    const sarah = await screen.findByRole("radio", { name: /Dr\. Sarah Khan/ });
    expect(sarah).not.toBeChecked();
    const sarahCard = sarah.closest("label");
    expect(sarahCard).toHaveTextContent("Cardiologist");
    expect(sarahCard).toHaveTextContent("10 years experience");
    expect(sarahCard).toHaveTextContent("150.00");
    expect(sarahCard).toHaveTextContent("Available this week");

    const jamesCard = screen.getByRole("radio", { name: /Dr\. James Lee/ }).closest("label");
    expect(jamesCard).toHaveTextContent("Fee not available");
    expect(jamesCard).toHaveTextContent("Available today");
    expect(screen.getByRole("button", { name: /Continue/ })).toBeDisabled();
  });

  it("searches on the server once the user stops typing", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await screen.findByRole("radio", { name: /Sarah Khan/ });
    await user.type(screen.getByRole("searchbox", { name: /Search by doctor name/ }), "sarah");
    await waitFor(() => expect(lastDoctorQuery()).toMatchObject({ q: "sarah", page: 1 }));
  });

  it("filters by department and specialization together, with options from the API", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await screen.findByRole("radio", { name: /Sarah Khan/ });

    await user.selectOptions(screen.getByLabelText("Department"), "dep-2");
    await waitFor(() => expect(getPublicSpecializations).toHaveBeenLastCalledWith("dep-2"));
    await user.selectOptions(screen.getByLabelText("Specialization"), "Neurologist");
    await waitFor(() => expect(lastDoctorQuery()).toMatchObject({ department_id: "dep-2", specialization: "Neurologist" }));
  });

  it("says when nothing matches and can clear the filters", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await screen.findByRole("radio", { name: /Sarah Khan/ });
    getPublicDoctors.mockResolvedValue(doctorsPage([]));
    await user.type(screen.getByRole("searchbox"), "zzz");
    expect(await screen.findByText("No doctors match your search.")).toBeInTheDocument();

    getPublicDoctors.mockResolvedValue(doctorsPage([SARAH]));
    await user.click(screen.getByRole("button", { name: /Clear filters/ }));
    expect(await screen.findByRole("radio", { name: /Sarah Khan/ })).toBeInTheDocument();
    expect(screen.getByRole("searchbox")).toHaveValue("");
  });

  it("clears a selection that the new filters exclude", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await user.click(await screen.findByRole("radio", { name: /Sarah Khan/ }));
    expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled();

    getPublicDoctors.mockResolvedValue(doctorsPage([JAMES]));
    await user.selectOptions(screen.getByLabelText("Department"), "dep-2");
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeDisabled());
  });

  it("selects with the keyboard like a radio group", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    const sarah = await screen.findByRole("radio", { name: /Sarah Khan/ });
    sarah.focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: /James Lee/ })).toBeChecked();
    expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled();
  });
});

describe("steps 2 and 3", () => {
  async function chooseSarahAndTime(user) {
    await user.click(await screen.findByRole("radio", { name: /Sarah Khan/ }));
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    expect(await screen.findByRole("heading", { name: "Select Date & Time" })).toBeInTheDocument();
    await customTime(user);
    await user.click(await screen.findByRole("button", { name: formatSlotTime(SLOT, TZ) }));
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    expect(await screen.findByRole("heading", { name: "Confirm your appointment" })).toBeInTheDocument();
    // The details appear once the time has been re-checked against live availability.
    return screen.findByRole("region", { name: "Appointment Details" });
  }

  it("marks steps 1 and 2 complete and step 3 current", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await chooseSarahAndTime(user);
    expect(screen.getByText("Select Doctor").closest("li")).toHaveClass("done");
    expect(screen.getByText("Date & Time").closest("li")).toHaveClass("done");
    expect(screen.getByText("Confirm").closest("li")).toHaveAttribute("aria-current", "step");
  });

  it("shows the real doctor, date, time, location and fee before anything is booked", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    const details = await chooseSarahAndTime(user);
    expect(details).toHaveTextContent("Dr. Sarah Khan");
    expect(details).toHaveTextContent("Cardiologist");
    expect(details).toHaveTextContent(formatLongDate(SLOT, TZ));
    expect(details).toHaveTextContent(formatSlotTime(SLOT, TZ));
    expect(details).toHaveTextContent("Cardiology");
    expect(details).toHaveTextContent("150.00");
    expect(details.querySelector('[data-avatar="doctor"]')).not.toBeNull(); // illustrated fallback
    expect(screen.getByText("Please verify your details")).toBeInTheDocument();
    expect(bookAppointment).not.toHaveBeenCalled();
  });

  it("books through all three steps and shows the saved appointment", async () => {
    const user = userEvent.setup();
    bookAppointment.mockResolvedValue({
      data: appointment({ id: "appt-9", starts_at: SLOT, timezone: TZ, status: "scheduled" }),
    });
    renderBooking(patient());
    await chooseSarahAndTime(user);

    await user.type(screen.getByRole("textbox", { name: "Reason for Appointment" }), "Chest pain");
    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));
    expect(bookAppointment).toHaveBeenCalledWith(
      { doctor_id: "doc-1", starts_at: SLOT, reason: "Chest pain", booking_mode: "custom" },
      expect.any(String) // idempotency key
    );
    expect(bookAppointment.mock.calls[0][0]).not.toHaveProperty("patient_id");
    expect(bookAppointment.mock.calls[0][0]).not.toHaveProperty("status");

    expect(await screen.findByRole("heading", { name: "Your appointment is booked" })).toBeInTheDocument();
    expect(screen.getByText("Scheduled")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View Appointment Details" })).toHaveAttribute("href", "/appointments/appt-9");
    expect(screen.getByRole("link", { name: "My Appointments" })).toHaveAttribute("href", "/appointments");
    expect(screen.queryByRole("button", { name: /Confirm Appointment/ })).not.toBeInTheDocument();
  });

  it("counts the reason's characters and stops at 500", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await chooseSarahAndTime(user);
    const reason = screen.getByRole("textbox", { name: "Reason for Appointment" });
    expect(screen.getByText("0/500")).toBeInTheDocument();
    await user.type(reason, "Headache");
    expect(screen.getByText("8/500")).toBeInTheDocument();
    await user.clear(reason);
    await user.click(reason);
    await user.paste("x".repeat(600));
    expect(reason).toHaveValue("x".repeat(500));
    expect(screen.getByText("500/500")).toBeInTheDocument();
  });

  it("keeps the reason when going back to step 2 and returning", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await chooseSarahAndTime(user);
    await user.type(screen.getByRole("textbox", { name: "Reason for Appointment" }), "Follow-up");
    await user.click(screen.getByRole("button", { name: /Back/ }));
    expect(await screen.findByRole("heading", { name: "Select Date & Time" })).toBeInTheDocument();
    // The chosen time is still selected, so the patient can go straight on.
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    expect(await screen.findByRole("textbox", { name: "Reason for Appointment" })).toHaveValue("Follow-up");
  });

  it("keeps an unfinished booking while the patient visits other pages, and re-checks the time", async () => {
    const user = userEvent.setup();
    const { unmount } = renderBooking(patient());
    await chooseSarahAndTime(user);
    await user.type(screen.getByRole("textbox", { name: "Reason for Appointment" }), "Follow-up");
    unmount(); // e.g. a look at the dashboard

    const checks = getPublicAvailability.mock.calls.length;
    renderBooking(patient());
    expect(await screen.findByRole("heading", { name: "Confirm your appointment" })).toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: "Reason for Appointment" })).toHaveValue("Follow-up");
    const details = await screen.findByRole("region", { name: "Appointment Details" });
    expect(details).toHaveTextContent(formatSlotTime(SLOT, TZ));
    // A kept time is not a reservation: it is checked against live availability again.
    expect(getPublicAvailability.mock.calls.length).toBeGreaterThan(checks);
    expect(bookAppointment).not.toHaveBeenCalled();
  });

  it("restores a patient's booking after a reload without the typed reason", async () => {
    setDraftOwner("u-1");
    try {
      const user = userEvent.setup();
      const { unmount } = renderBooking(patient());
      await chooseSarahAndTime(user);
      await user.type(screen.getByRole("textbox", { name: "Reason for Appointment" }), "Chest pain");
      unmount();
      // A reload empties memory; only the tab's stored draft remains.
      setDraftOwner(null);
      setDraftOwner("u-1");
      expect(JSON.stringify(sessionStorage)).not.toContain("Chest pain");

      getPublicDoctor.mockClear();
      renderBooking(patient());
      expect(await screen.findByRole("heading", { name: "Confirm your appointment" })).toBeInTheDocument();
      expect(getPublicDoctor).toHaveBeenCalledWith("doc-1"); // the doctor is validated again
      expect(await screen.findByRole("textbox", { name: "Reason for Appointment" })).toHaveValue("");
      expect(await screen.findByRole("region", { name: "Appointment Details" })).toHaveTextContent("Dr. Sarah Khan");
    } finally {
      setDraftOwner(null);
    }
  });

  it("a finished booking is not restored: the next visit starts a new one", async () => {
    const user = userEvent.setup();
    bookAppointment.mockResolvedValue({ data: appointment({ id: "appt-9", starts_at: SLOT, timezone: TZ, status: "scheduled" }) });
    const { unmount } = renderBooking(patient());
    await chooseSarahAndTime(user);
    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));
    expect(await screen.findByRole("heading", { name: "Your appointment is booked" })).toBeInTheDocument();
    unmount();
    renderBooking(patient());
    expect(await screen.findByRole("radio", { name: /Sarah Khan/ })).not.toBeChecked();
    expect(screen.getByText("Select Doctor").closest("li")).toHaveAttribute("aria-current", "step");
  });

  it("sends one request however many times Confirm is pressed", async () => {
    const user = userEvent.setup();
    let finish;
    bookAppointment.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    renderBooking(patient());
    await chooseSarahAndTime(user);
    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));
    const busy = screen.getByRole("button", { name: /Booking/ });
    expect(busy).toBeDisabled();
    await user.click(busy);
    expect(bookAppointment).toHaveBeenCalledTimes(1);
    finish({ data: appointment({ id: "appt-9", starts_at: SLOT, timezone: TZ }) });
    expect(await screen.findByRole("heading", { name: "Your appointment is booked" })).toBeInTheDocument();
  });

  it("keeps the chosen doctor when going back to step 1", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await user.click(await screen.findByRole("radio", { name: /Sarah Khan/ }));
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    await user.click(await screen.findByRole("button", { name: /Back/ }));
    expect(await screen.findByRole("radio", { name: /Sarah Khan/ })).toBeChecked();
  });

  it("cannot continue from step 2 without a time", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await user.click(await screen.findByRole("radio", { name: /Sarah Khan/ }));
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    await customTime(user);
    await screen.findByRole("button", { name: formatSlotTime(SLOT, TZ) });
    expect(screen.getByRole("button", { name: /Continue/ })).toBeDisabled();
  });

  it("sends the patient back to fresh times when the slot was taken, keeping the reason", async () => {
    const user = userEvent.setup();
    bookAppointment.mockRejectedValue(apiError("That time is not available", 409, "SLOT_UNAVAILABLE"));
    renderBooking(patient());
    await chooseSarahAndTime(user);
    await user.type(screen.getByRole("textbox", { name: "Reason for Appointment" }), "Chest pain");
    const callsBefore = getPublicAvailability.mock.calls.length;

    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));
    expect(await screen.findByText(/this time was just booked by someone else/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Select Date & Time" })).toBeInTheDocument();
    await waitFor(() => expect(getPublicAvailability.mock.calls.length).toBeGreaterThan(callsBefore));
    expect(screen.getByRole("button", { name: /Continue/ })).toBeDisabled();

    await user.click(await screen.findByRole("button", { name: formatSlotTime(LATER, TZ) }));
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    expect(await screen.findByRole("textbox", { name: "Reason for Appointment" })).toHaveValue("Chest pain");
  });

  it("returns to choosing a doctor when the doctor stopped taking bookings", async () => {
    const user = userEvent.setup();
    bookAppointment.mockRejectedValue(
      apiError("Doctor not found or not accepting appointments", 404, "DOCTOR_UNAVAILABLE")
    );
    renderBooking(patient());
    await chooseSarahAndTime(user);
    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));
    expect(await screen.findByText(/no longer taking appointments/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Select a doctor" })).toBeInTheDocument();
  });

  it("a lost answer is checked with the same key, so the booking is never made twice", async () => {
    const user = userEvent.setup();
    bookAppointment
      .mockRejectedValueOnce({ request: {}, message: "Network Error", code: "ERR_NETWORK" }) // saved, answer lost
      .mockResolvedValueOnce({ data: appointment({ id: "appt-7", starts_at: SLOT, timezone: TZ, status: "scheduled" }) });
    renderBooking(patient());
    await chooseSarahAndTime(user);
    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));
    expect(await screen.findByText(/We're checking whether your appointment was created/, { selector: ".alert" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Your appointment is booked" }, { timeout: 4000 })).toBeInTheDocument();
    expect(bookAppointment).toHaveBeenCalledTimes(2);
    expect(bookAppointment.mock.calls[1][1]).toBe(bookAppointment.mock.calls[0][1]); // the same Idempotency-Key
  });

  it("when the server keeps failing, says a retry is safe and retries with the same key, even after leaving the step", async () => {
    const user = userEvent.setup();
    const fault = { response: { status: 500, data: { error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred", request_id: "abcd1234ef" } } } };
    bookAppointment.mockRejectedValue(fault);
    renderBooking(patient());
    await chooseSarahAndTime(user);
    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));
    expect(await screen.findByText(/Pressing Confirm again is safe/, {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByText("An unexpected error occurred")).not.toBeInTheDocument();
    const key = bookAppointment.mock.calls[0][1];

    await user.click(screen.getByRole("button", { name: /Back/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    await screen.findByRole("region", { name: "Appointment Details" });
    bookAppointment.mockResolvedValue({ data: appointment({ starts_at: SLOT, timezone: TZ, status: "scheduled" }) });
    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));
    expect(await screen.findByRole("heading", { name: "Your appointment is booked" })).toBeInTheDocument();
    expect(bookAppointment.mock.calls.every(([, k]) => k === key)).toBe(true);
  });

  it("shows other booking errors and lets the patient retry", async () => {
    const user = userEvent.setup();
    bookAppointment.mockRejectedValue(apiError("Complete your patient profile before booking", 400));
    renderBooking(patient());
    await chooseSarahAndTime(user);
    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));
    expect(await screen.findByText("Complete your patient profile before booking")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Confirm Appointment/ })).toBeEnabled();
  });
});

describe("step 2: date and time", () => {
  async function openStep2(user) {
    await user.click(await screen.findByRole("radio", { name: /Sarah Khan/ }));
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    await screen.findByRole("heading", { name: "Select Date & Time" });
    await customTime(user);
  }

  it("marks step 1 complete, step 2 current and step 3 upcoming", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await openStep2(user);
    expect(screen.getByText("Select Doctor").closest("li")).toHaveClass("done");
    expect(screen.getByText("(completed)")).toBeInTheDocument();
    expect(screen.getByText("Date & Time").closest("li")).toHaveAttribute("aria-current", "step");
    expect(screen.getByText("Confirm").closest("li")).toHaveClass("upcoming");
  });

  it("summarises the doctor chosen in step 1 from API data", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await openStep2(user);
    const summary = screen.getByRole("region", { name: "Selected doctor" });
    expect(within(summary).getByRole("heading", { name: "Dr. Sarah Khan" })).toBeInTheDocument();
    expect(summary).toHaveTextContent("Cardiologist · Cardiology");
    expect(summary).toHaveTextContent("10 years experience");
    expect(summary).toHaveTextContent("150.00");
    expect(summary).toHaveTextContent("Available this week");
    expect(summary.querySelector('[data-avatar="doctor"]')).not.toBeNull(); // illustrated fallback, no stock photo
  });

  it("shows free times, greys out unavailable ones, and states the clinic time zone", async () => {
    const user = userEvent.setup();
    getPublicAvailability.mockResolvedValue(free([slot(SLOT), slot(LATER)], [slot(`${DAY}T11:00:00Z`)]));
    renderBooking(patient());
    await openStep2(user);

    const times = await screen.findByRole("group", { name: `Times on ${longDate(DAY)}` });
    // Date -> Hour -> Time (D117): the 4 PM hour has no free time, so its chip is disabled.
    const hours = screen.getByRole("group", { name: "Hour" });
    expect(within(hours).getByRole("button", { name: "4 PM, no free times" })).toBeDisabled();
    expect(within(hours).getByRole("button", { name: /^3 PM, \d+ free$/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(longDate(DAY))).toHaveClass("accent-text");
    expect(screen.getByText(/Selected time zone: \(GMT\+05:00\)/)).toBeInTheDocument();
    for (const key of ["Selected date", "Available", "Unavailable"]) {
      expect(within(screen.getByRole("list", { name: "Calendar key" })).getByText(key)).toBeInTheDocument();
    }

    const ten = within(times).getByRole("button", { name: formatSlotTime(SLOT, TZ) });
    await user.click(ten);
    expect(ten).toHaveAttribute("aria-pressed", "true");
    expect(ten).toHaveClass("selected");
    expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled();
  });

  it("only dates with free times can be chosen, and choosing another date clears the time", async () => {
    const user = userEvent.setup();
    getPublicAvailability.mockResolvedValue({
      data: {
        doctor_id: "doc-1",
        timezone: TZ,
        bookable_until: "2099-12-31",
        days: [
          { date: DAY, slots: [slot(SLOT)], unavailable: [] },
          { date: OTHER_DAY, slots: [slot(`${OTHER_DAY}T09:00:00Z`)], unavailable: [] },
        ],
      },
    });
    renderBooking(patient());
    await openStep2(user);
    const calendar = screen.getByRole("group", { name: /^Dates in / });
    const dayButtons = within(calendar).getAllByRole("button");
    // Dates without free times are disabled.
    expect(dayButtons.filter((b) => !b.disabled)).toHaveLength(2);

    await user.click(await screen.findByRole("button", { name: formatSlotTime(SLOT, TZ) }));
    expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled();
    await user.click(within(calendar).getByRole("button", { name: new RegExp(`^${longDate(OTHER_DAY)}`) }));
    expect(screen.getByRole("button", { name: /Continue/ })).toBeDisabled();
    expect(await screen.findByRole("button", { name: formatSlotTime(`${OTHER_DAY}T09:00:00Z`, TZ) })).toBeInTheDocument();
  });

  it("loads the next month's availability when moving forward", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await openStep2(user);
    await screen.findByRole("button", { name: formatSlotTime(SLOT, TZ) });
    await user.click(screen.getByRole("button", { name: "Next month" }));
    const [year, month] = DAY.split("-").map(Number);
    const next = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`;
    await waitFor(() => expect(getPublicAvailability).toHaveBeenLastCalledWith("doc-1", next, expect.any(String)));
  });

  it("explains a failed availability request and can retry", async () => {
    const user = userEvent.setup();
    getPublicAvailability.mockRejectedValueOnce(apiError("Availability is temporarily unavailable", 503));
    renderBooking(patient());
    await openStep2(user);
    expect(await screen.findByText("Availability is temporarily unavailable")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: formatSlotTime(SLOT, TZ) })).toBeInTheDocument();
  });

  it("back to step 1 and a different doctor starts the time choice afresh", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    await openStep2(user);
    await user.click(await screen.findByRole("button", { name: formatSlotTime(SLOT, TZ) }));
    await user.click(screen.getByRole("button", { name: /Back/ }));
    await user.click(await screen.findByRole("radio", { name: /James Lee/ }));
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    await screen.findByRole("heading", { name: "Select Date & Time" });
    expect(getPublicAvailability).toHaveBeenLastCalledWith("doc-2", expect.any(String), expect.any(String));
    // The new doctor's own earliest time is assigned (automatic is the default per doctor), never Sarah's.
    await waitFor(() => expect(getNextAvailable).toHaveBeenLastCalledWith("doc-2", expect.any(String), null));
  });
});

describe("automatic token booking (the default)", () => {
  async function toStep2(user) {
    await user.click(await screen.findByRole("radio", { name: /Sarah Khan/ }));
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    await screen.findByRole("heading", { name: "Select Date & Time" });
    const auto = await screen.findByRole("radio", { name: /Automatic token/ });
    if (!auto.checked) await user.click(auto);
  }

  it("assigns the server's earliest time with its queue number, then books it as automatic", async () => {
    const user = userEvent.setup();
    bookAppointment.mockResolvedValue({
      data: appointment({ id: "0190aaaa-bbbb-7ccc-8ddd-0000feedbeef", starts_at: SLOT, timezone: TZ, booking_mode: "auto", queue_position: 3, duration_minutes: 30 }),
    });
    renderBooking(patient());
    await toStep2(user);
    expect(screen.getByText("We'll assign the next available appointment time.")).toBeInTheDocument();
    expect(await screen.findByText("Your assigned time")).toBeInTheDocument();
    expect(getNextAvailable).toHaveBeenLastCalledWith("doc-1", DAY, null);
    expect(screen.getByText("#3")).toBeInTheDocument();
    // No time to pick: the assigned one is already chosen.
    expect(screen.queryByRole("group", { name: /^Times on/ })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: /Continue/ }));

    const details = await screen.findByRole("region", { name: "Appointment Details" });
    expect(details).toHaveTextContent("Estimated start time");
    expect(details).toHaveTextContent("Automatic token: the next available time");
    expect(details).toHaveTextContent("Queue no.#3");
    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));
    expect(bookAppointment).toHaveBeenCalledWith(
      { doctor_id: "doc-1", starts_at: SLOT, reason: null, booking_mode: "auto" },
      expect.any(String)
    );
    expect(await screen.findByRole("heading", { name: "Your appointment is booked" })).toBeInTheDocument();
    expect(screen.getByText("APT-FEEDBEEF")).toBeInTheDocument(); // the permanent reference, from the id
    expect(screen.getByText(/This was the next available time/)).toBeInTheDocument();
  });

  it("a time taken meanwhile names the next one for review instead of booking it", async () => {
    const user = userEvent.setup();
    bookAppointment.mockRejectedValue({
      response: { status: 409, data: { error: { code: "SLOT_UNAVAILABLE", message: "That time was just taken.", details: { next_available: { starts_at: LATER, queue_position: 4 } } } } },
    });
    renderBooking(patient());
    await toStep2(user);
    await screen.findByText("Your assigned time");
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    await screen.findByRole("region", { name: "Appointment Details" });
    getNextAvailable.mockResolvedValue(nextFree(LATER, { queue_position: 4 }));
    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));

    expect(await screen.findByText(`Sorry, that time was just taken. The next available time is ${formatSlotTime(LATER, TZ)}: please review it and confirm again.`)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Select Date & Time" })).toBeInTheDocument();
    expect(await screen.findByText("#4")).toBeInTheDocument();
    expect(bookAppointment).toHaveBeenCalledTimes(1); // nothing else was booked
  });

  it("a full date offers the next date with free times", async () => {
    const user = userEvent.setup();
    getNextAvailable.mockResolvedValue(nextFree(null, { next_date: OTHER_DAY }));
    getPublicAvailability.mockResolvedValue({
      data: {
        doctor_id: "doc-1", timezone: TZ, bookable_until: "2099-12-31",
        days: [
          { date: DAY, slots: [], unavailable: [slot(SLOT)] },
          { date: OTHER_DAY, slots: [slot(`${OTHER_DAY}T09:00:00Z`)], unavailable: [] },
        ],
      },
    });
    renderBooking(patient());
    await toStep2(user);
    expect(await screen.findByText(`There are no free times on ${longDate(DAY)}.`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Continue/ })).toBeDisabled();
    getNextAvailable.mockResolvedValue(nextFree(`${OTHER_DAY}T09:00:00Z`));
    await user.click(screen.getByRole("button", { name: `See ${longDate(OTHER_DAY)}` }));
    await waitFor(() => expect(getNextAvailable).toHaveBeenLastCalledWith("doc-1", OTHER_DAY, null));
  });

  it("the front desk's automatic booking skips the chosen patient's own appointments", async () => {
    const user = userEvent.setup();
    getPatient.mockResolvedValue({ data: { id: "p-1", first_name: "John", last_name: "Doe", mrn: "MRN00000001", date_of_birth: "1990-01-01", is_active: true } });
    renderBooking(authAs("Rita", ["receptionist"], PERMISSIONS.receptionist), "patient=p-1");
    await screen.findByRole("region", { name: "Patient: John Doe" });
    await toStep2(user);
    await waitFor(() => expect(getNextAvailable).toHaveBeenLastCalledWith("doc-1", DAY, "p-1"));
  });
});

describe("arriving from the directory or a doctor's profile", () => {
  it("a doctor link starts at step 2 with that doctor", async () => {
    renderBooking(patient(), "doctor=doc-1");
    expect(await screen.findByRole("heading", { name: "Select Date & Time" })).toBeInTheDocument();
    expect(screen.getByText("Dr. Sarah Khan")).toBeInTheDocument();
    expect(getPublicDoctor).toHaveBeenCalledWith("doc-1");
  });

  it("a doctor and time from the profile open the confirm step, and nothing is booked yet", async () => {
    renderBooking(patient(), `doctor=doc-1&slot=${encodeURIComponent(SLOT)}`);
    expect(await screen.findByRole("heading", { name: "Confirm your appointment" })).toBeInTheDocument();
    // The details appear once the time has been re-checked against live availability.
    expect(await screen.findByRole("region", { name: "Appointment Details" })).toHaveTextContent(formatSlotTime(SLOT, TZ));
    expect(bookAppointment).not.toHaveBeenCalled();
  });

  it("does not offer a linked time that is no longer free", async () => {
    const user = userEvent.setup();
    getPublicAvailability.mockResolvedValue(free([slot(LATER)]));
    renderBooking(patient(), `doctor=doc-1&slot=${encodeURIComponent(SLOT)}`);
    expect(await screen.findByText("This time is no longer available. Please choose another time.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Confirm Appointment/ })).toBeDisabled(); // nothing to confirm
    await user.click(screen.getByRole("button", { name: "Choose another time" }));
    expect(await screen.findByRole("heading", { name: "Select Date & Time" })).toBeInTheDocument();
  });

  it("an unknown doctor id falls back to choosing a doctor", async () => {
    getPublicDoctor.mockRejectedValue(apiError("Doctor not found", 404));
    renderBooking(patient(), "doctor=nope");
    expect(await screen.findByText(/That doctor is not available for booking/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Select a doctor" })).toBeInTheDocument();
  });

  it("a malformed time in the link asks for a new time", async () => {
    renderBooking(patient(), "doctor=doc-1&slot=not-a-time");
    expect(await screen.findByText("That appointment link is not valid. Please choose a time.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Select Date & Time" })).toBeInTheDocument();
  });
});

describe("staff booking on behalf of a patient", () => {
  const JOHN = {
    id: "p-1",
    mrn: "MRN00000001",
    first_name: "John",
    last_name: "Doe",
    date_of_birth: "1994-04-15",
    sex_at_birth: "male",
    phone: "+1 555 123 4567",
    email: "john.doe@example.com",
    is_active: true,
    photo_url: null,
  };
  const ALI = { ...JOHN, id: "p-2", mrn: "MRN00000002", first_name: "Ali", last_name: "Raza", phone: null, email: null };
  const reception = () => authAs("Ayesha Malik", ["receptionist"], PERMISSIONS.receptionist);
  const TODAY_HOURS = [{ start_time: "09:00:00", end_time: "17:00:00" }];

  beforeEach(() => {
    getPatient.mockImplementation((id) => (id === "p-1" ? Promise.resolve({ data: JOHN }) : Promise.reject({ response: { status: 404 } })));
    listPatients.mockResolvedValue({ data: { items: [ALI], total: 1, page: 1, page_size: 8 } });
    getPublicDoctors.mockResolvedValue(
      doctorsPage([
        { ...SARAH, availability: { status: "available", next_available: `${OTHER_DAY}T05:00:00Z`, available_today: false, limited: false, today_hours: [] } },
        { ...JAMES, availability: { ...JAMES.availability, today_hours: TODAY_HOURS } },
      ])
    );
  });

  it("shows who the booking is for, from the patient record", async () => {
    renderBooking(reception(), "patient=p-1");
    expect(screen.getByRole("heading", { level: 1, name: "Book Appointment" })).toBeInTheDocument();
    expect(screen.getByText("Schedule an appointment for a patient.")).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Booking on behalf of a patient" })).toBeInTheDocument();
    const card = await screen.findByRole("region", { name: "Patient: John Doe" });
    for (const text of ["MRN: MRN00000001", "Active", "Male", "+1 555 123 4567", "john.doe@example.com"]) {
      expect(card).toHaveTextContent(text);
    }
    expect(card).toHaveTextContent(/\d+ years/);
    expect(getPatient).toHaveBeenCalledWith("p-1");
    expect(screen.getByText("Choose a doctor for this appointment.")).toBeInTheDocument();
  });

  it("doctor cards show today's hours or the next free day", async () => {
    renderBooking(reception(), "patient=p-1");
    const james = (await screen.findByRole("radio", { name: /James Lee/ })).closest("label");
    expect(james).toHaveTextContent("Available today");
    expect(james).toHaveTextContent("09:00 AM – 05:00 PM");
    const sarah = screen.getByRole("radio", { name: /Sarah Khan/ }).closest("label");
    expect(sarah).toHaveTextContent(/Next: /);
    // Not free today, but selectable: step 2 shows the later dates.
    await userEvent.click(screen.getByRole("radio", { name: /Sarah Khan/ }));
    expect(screen.getByRole("radio", { name: /Sarah Khan/ })).toBeChecked();
  });

  it("asks for a patient before continuing when none is chosen", async () => {
    renderBooking(reception());
    expect(await screen.findByRole("heading", { name: "No patient selected" })).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("radio", { name: /James Lee/ }));
    await userEvent.click(screen.getByRole("button", { name: /Continue/ }));
    expect(screen.getByText("Select the patient this appointment is for before continuing.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Select a doctor" })).toBeInTheDocument();
  });

  it("explains a patient who cannot be loaded", async () => {
    renderBooking(reception(), "patient=p-9");
    expect(await screen.findByText(/not found, or you do not have access/)).toBeInTheDocument();
  });

  it("changes the patient through a server-side search, warning that the draft is cleared", async () => {
    const user = userEvent.setup();
    renderBooking(reception(), "patient=p-1");
    await user.click(await screen.findByRole("radio", { name: /James Lee/ }));
    getPatient.mockImplementation((id) => Promise.resolve({ data: id === "p-2" ? ALI : JOHN }));
    await user.click(screen.getByRole("button", { name: /Change Patient/ }));
    const dialog = screen.getByRole("dialog", { name: "Change patient" });
    expect(dialog).toHaveTextContent("Changing the patient clears the doctor and time chosen so far.");
    await user.type(within(dialog).getByLabelText(/Search patients/), "ali");
    await user.click(await within(dialog).findByRole("radio", { name: /Ali Raza/ }));
    expect(listPatients).toHaveBeenLastCalledWith({ q: "ali", is_active: true, page_size: 8 });
    await user.click(within(dialog).getByRole("button", { name: "Use this patient" }));
    expect(await screen.findByRole("region", { name: "Patient: Ali Raza" })).toBeInTheDocument();
    expect(screen.queryByRole("radio", { checked: true })).not.toBeInTheDocument(); // the doctor choice was cleared
  });

  it("arriving from Doctor Schedules with a time but no patient asks for the patient, then confirms", async () => {
    const user = userEvent.setup();
    getPatient.mockResolvedValue({ data: ALI });
    renderBooking(reception(), `doctor=doc-1&slot=${encodeURIComponent(SLOT)}`);
    const dialog = await screen.findByRole("dialog", { name: "Select patient" });
    await user.type(within(dialog).getByLabelText(/Search patients/), "ali");
    await user.click(await within(dialog).findByRole("radio", { name: /Ali Raza/ }));
    await user.click(within(dialog).getByRole("button", { name: "Use this patient" }));
    // The doctor and time from the schedule are kept: straight to Confirm.
    expect(await screen.findByRole("heading", { name: "Confirm the appointment" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Patient: Ali Raza" })).toBeInTheDocument();
  });

  it("books through the same three steps for the chosen patient", async () => {
    const user = userEvent.setup();
    bookAppointment.mockResolvedValue({ data: appointment({ patient: { id: "p-1", name: "John Doe", mrn: "MRN00000001" } }) });
    renderBooking(reception(), "patient=p-1");
    await screen.findByRole("region", { name: "Patient: John Doe" });
    await user.click(await screen.findByRole("radio", { name: /Sarah Khan/ }));
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    await customTime(user);
    await user.click(await screen.findByRole("button", { name: formatSlotTime(SLOT, TZ) }));
    await user.click(screen.getByRole("button", { name: /Continue/ }));

    expect(await screen.findByText(/Booking on behalf of/, { selector: ".on-behalf-note" })).toHaveTextContent("John Doe (MRN MRN00000001)");
    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));
    expect(bookAppointment).toHaveBeenCalledWith(
      { doctor_id: "doc-1", starts_at: SLOT, reason: null, patient_id: "p-1", booking_mode: "custom" },
      expect.any(String)
    );
    expect(await screen.findByRole("heading", { name: "Appointment booked for John Doe" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Patient Record" })).toHaveAttribute("href", "/patients/p-1");
  });
});

describe("booking card markup", () => {
  it("uses the illustrated doctor avatar when there is no photo", async () => {
    renderBooking(patient());
    const card = (await screen.findByRole("radio", { name: /Sarah Khan/ })).closest("label");
    expect(within(card).queryByRole("img")).not.toBeInTheDocument(); // decorative illustration, no stock photo
    expect(card.querySelector('[data-avatar="doctor"]')).not.toBeNull();
  });
});

describe("mobile action bar (D135)", () => {
  it("keeps Back and Continue together in one pinned bar on every step, enabled as soon as a doctor is chosen", async () => {
    const user = userEvent.setup();
    renderBooking(patient());
    const continueButton = await screen.findByRole("button", { name: /Continue/ });
    const bar = continueButton.closest(".booking-action-bar");
    expect(bar).not.toBeNull();
    expect(within(bar).getByRole("button", { name: /Back/ })).toBeEnabled();
    expect(continueButton).toBeDisabled();
    expect(document.querySelectorAll(".booking-action-bar")).toHaveLength(1);
    // Choosing any doctor enables Continue at once, with no request needed.
    const requests = getPublicAvailability.mock.calls.length;
    await user.click(await screen.findByRole("radio", { name: /James Lee/ }));
    expect(continueButton).toBeEnabled();
    expect(getPublicAvailability.mock.calls.length).toBe(requests);
    // "Show more doctors" and every card stay before the bar, never under it.
    expect(bar.previousElementSibling).not.toBeNull();
    await user.click(continueButton);
    await screen.findByRole("heading", { name: "Select Date & Time" });
    expect(document.querySelectorAll(".booking-action-bar")).toHaveLength(1);
  });
});

describe("request your own time (D135)", () => {
  const TYPED = `${DAY}T10:10:00Z`; // 15:10 in Karachi
  const checked = (extra = {}) => ({
    data: {
      doctor_id: "doc-1", timezone: TZ, starts_at: TYPED, ends_at: `${DAY}T10:30:00Z`, consultation_minutes: 20,
      available: true, requires_approval: true, queue_position: 2, code: null, message: null, alternatives: [], ...extra,
    },
  });
  async function toOwnTime(user) {
    await user.click(await screen.findByRole("radio", { name: /Sarah Khan/ }));
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    await screen.findByRole("heading", { name: "Select Date & Time" });
    await customTime(user);
    await user.click(await screen.findByRole("radio", { name: "Request your own time" }));
  }

  it("checks a typed time with the server, shows its end, and books it as a request for the doctor", async () => {
    const user = userEvent.setup();
    checkTime.mockResolvedValue(checked());
    bookAppointment.mockResolvedValue({
      data: appointment({ starts_at: TYPED, timezone: TZ, status: "requested", booking_mode: "manual", duration_minutes: 20 }),
    });
    renderBooking(patient());
    await toOwnTime(user);
    expect(screen.getByText(/Availability will be checked against the doctor's schedule/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Preferred time"), { target: { value: "15:10" } });
    expect(await screen.findByText(/is available\. The doctor will review your request/)).toBeInTheDocument();
    expect(checkTime).toHaveBeenLastCalledWith("doc-1", `${DAY}T10:10:00.000Z`, null, expect.anything());
    expect(screen.getByText(formatSlotTime(`${DAY}T10:30:00Z`, TZ), { selector: "dd" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: /Continue/ }));

    const details = await screen.findByRole("region", { name: "Appointment Details" });
    expect(details).toHaveTextContent("Requested time");
    expect(details).toHaveTextContent("confirmed once approved");
    await user.click(screen.getByRole("button", { name: /Confirm Appointment/ }));
    expect(bookAppointment).toHaveBeenCalledWith(
      { doctor_id: "doc-1", starts_at: TYPED, reason: null, booking_mode: "manual" },
      expect.any(String)
    );
    expect(await screen.findByRole("heading", { name: "Your requested time has been sent to the doctor" })).toBeInTheDocument();
  });

  it("explains a refused time and offers nearby free times", async () => {
    const user = userEvent.setup();
    checkTime.mockResolvedValueOnce(
      checked({
        available: false, ends_at: null, code: "SLOT_TAKEN", message: "A 20-minute appointment at that time would overlap another booking.",
        alternatives: [slot(LATER)],
      })
    );
    renderBooking(patient());
    await toOwnTime(user);
    fireEvent.change(screen.getByLabelText("Preferred time"), { target: { value: "15:10" } });
    expect(await screen.findByText(/would overlap another booking/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Continue/ })).toBeDisabled();

    checkTime.mockResolvedValue(checked({ starts_at: LATER, ends_at: `${DAY}T10:50:00Z` }));
    await user.click(screen.getByRole("button", { name: formatSlotTime(LATER, TZ) }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
  });

  it("only one way of choosing is active: switching back to the listed times drops the typed one", async () => {
    const user = userEvent.setup();
    checkTime.mockResolvedValue(checked());
    renderBooking(patient());
    await toOwnTime(user);
    fireEvent.change(screen.getByLabelText("Preferred time"), { target: { value: "15:10" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
    await user.click(screen.getByRole("radio", { name: "Select available slot" }));
    expect(screen.getByRole("button", { name: /Continue/ })).toBeDisabled();
    expect(screen.queryByLabelText("Preferred time")).not.toBeInTheDocument();
  });

  it("is not offered when the doctor has turned typed times off", async () => {
    const user = userEvent.setup();
    getPublicAvailability.mockResolvedValue({
      data: { ...free([slot(SLOT)]).data, custom_time_requests: "disabled" },
    });
    renderBooking(patient());
    await user.click(await screen.findByRole("radio", { name: /Sarah Khan/ }));
    await user.click(screen.getByRole("button", { name: /Continue/ }));
    await customTime(user);
    await screen.findByRole("group", { name: /^Times on/ });
    expect(screen.queryByRole("radio", { name: "Request your own time" })).not.toBeInTheDocument();
  });
});
