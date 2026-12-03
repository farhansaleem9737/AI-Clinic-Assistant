import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_TOO_YOUNG, accountBirthDateError, birthDateError, isCalendarDate, isoYearsAgo } from "./validation";

// Date of birth and the minimum account age (D136): the same rule as the server.
describe("account holder's date of birth", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 3, 12, 0)); // 3 December 2026, local time
  });
  afterEach(() => vi.useRealTimers());

  it("accepts an adult and someone turning 18 today, refuses someone turning 18 tomorrow", () => {
    expect(accountBirthDateError("1990-05-17")).toBe("");
    expect(accountBirthDateError("2008-12-03")).toBe("");
    expect(accountBirthDateError("2008-12-04")).toBe(ACCOUNT_TOO_YOUNG);
  });

  it("judges the whole date, not the year alone", () => {
    expect(accountBirthDateError("2008-12-31")).toBe(ACCOUNT_TOO_YOUNG); // 2026 - 2008 = 18, birthday not yet
    expect(accountBirthDateError("2026-01-01")).toBe(ACCOUNT_TOO_YOUNG); // this year
    expect(accountBirthDateError("2026-12-03")).toBe(ACCOUNT_TOO_YOUNG); // today, e.g. the sign-up day
  });

  it("refuses future, missing and impossible dates", () => {
    expect(accountBirthDateError("2026-12-04")).toBe("Date of birth cannot be in the future.");
    expect(accountBirthDateError("")).toBe("Enter your date of birth.");
    expect(accountBirthDateError("2001-02-30")).toBe("Enter a valid date of birth.");
    expect(accountBirthDateError("2001-13-01")).toBe("Enter a valid date of birth.");
    expect(isCalendarDate("2024-02-29")).toBe(true);
    expect(isCalendarDate("2026-02-29")).toBe(false);
  });

  it("counts a 29 February birthday from 1 March in other years", () => {
    vi.setSystemTime(new Date(2026, 1, 28, 12, 0));
    expect(isoYearsAgo(18)).toBe("2008-02-28");
    expect(accountBirthDateError("2008-02-29")).toBe(ACCOUNT_TOO_YOUNG);
    vi.setSystemTime(new Date(2026, 2, 1, 12, 0));
    expect(accountBirthDateError("2008-02-29")).toBe("");
  });

  it("staff-registered records have no minimum age", () => {
    expect(birthDateError("2026-11-20")).toBe("");
  });
});
