import { expect, it } from "vitest";
import { dateValue, expiresAt } from "./StaffForm";

it("round-trips an expiry date across a DST change", () => {
  // 2026-03-29 and 2026-10-25 are DST change days in Europe.
  for (const day of ["2026-03-28", "2026-03-29", "2026-10-25", "2026-12-31"])
    expect(dateValue(expiresAt(day))).toBe(day);
  expect(dateValue(null)).toBe("");
});
