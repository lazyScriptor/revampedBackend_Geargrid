import { describe, it, expect } from "vitest";
import { elapsedRentalDays, openEndedExtraDays, graceMinutesOf, lineOutMoment } from "../../src/utils/rentalDays.js";
import { lineAccrual } from "../../src/services/accrualService.js";
import { executeReturnOnInvoice } from "../../src/services/invoiceService.js";
import { normalizeGraceMinutes, getRentalDaySettings, saveRentalDaySettings } from "../../src/services/rentalDaySettingsService.js";

const H = 3600e3;
const out = new Date("2026-12-01T09:30:00.000Z"); // 3:00 pm in Colombo
const at = (hours) => new Date(out.getTime() + hours * H);

describe("a rental day is 24 hours plus the return grace", () => {
  it("the owner's example: out 3 pm, back 4:30 pm next day = 1 day with a 2 hour grace", () => {
    expect(elapsedRentalDays(out, at(25.5), 120)).toBe(1);
  });
  it("5:30 pm next day (26.5 h) is 2 days", () => {
    expect(elapsedRentalDays(out, at(26.5), 120)).toBe(2);
  });
  it("10 days and 1 hour is 10 days; the grace does not stretch every day", () => {
    expect(elapsedRentalDays(out, at(10 * 24 + 1), 120)).toBe(10);
    expect(elapsedRentalDays(out, at(10 * 24 + 2.5), 120)).toBe(11);
    expect(elapsedRentalDays(out, at(10 * 24 + 26), 120)).toBe(11);
  });
  it("exactly 24 h + grace is still 1 day, a minute more is 2", () => {
    expect(elapsedRentalDays(out, at(26), 120)).toBe(1);
    expect(elapsedRentalDays(out, new Date(at(26).getTime() + 60e3), 120)).toBe(2);
  });
  it("never less than 1 day, even for a same-day return", () => {
    expect(elapsedRentalDays(out, at(0.5), 120)).toBe(1);
    expect(elapsedRentalDays(out, at(-3), 120)).toBe(1);
  });
  it("grace 0 (the default) is today's rule: anything past 24 hours is the next day", () => {
    expect(elapsedRentalDays(out, at(29))).toBe(2);
    expect(elapsedRentalDays(out, at(25.5), 0)).toBe(2);
    expect(elapsedRentalDays(out, at(24), 0)).toBe(1);
    expect(elapsedRentalDays(out, at(10 * 24 + 1))).toBe(11);
  });
});

describe("the grace is read from the line's locked value", () => {
  const line = (g) => ({ borrow_date: "2026-12-01", expected_return_date: "2026-12-01", track_overdue: 0, locked_minimum_days: 1, locked_extra_daily_rate: 100, locked_day_grace_minutes: g });
  it("graceMinutesOf: missing, bad or negative values count as 0; capped at 720", () => {
    expect(graceMinutesOf({})).toBe(0);
    expect(graceMinutesOf({ locked_day_grace_minutes: "abc" })).toBe(0);
    expect(graceMinutesOf({ locked_day_grace_minutes: -5 })).toBe(0);
    expect(graceMinutesOf({ locked_day_grace_minutes: 120 })).toBe(120);
    expect(graceMinutesOf({ locked_day_grace_minutes: "90" })).toBe(90);
    expect(graceMinutesOf({ locked_day_grace_minutes: 9999 })).toBe(720);
  });
  it("two lines of the same bill with different locked graces are counted differently", () => {
    expect(openEndedExtraDays(line(120), out, at(25.5))).toBe(0);
    expect(openEndedExtraDays(line(0), out, at(25.5))).toBe(1);
  });
  it("accrual, return and the rest agree for the same moment", async () => {
    for (const grace of [0, 120]) {
      for (const hours of [23, 25.5, 26.5, 49, 241]) {
        const l = { ...line(grace), line_id: 1, equipment_id: 1, borrow_quantity: 2, good_returned_qty: 0, defective_returned_qty: 0, line_status: "Active", line_total_amount: 200 };
        const issued = out.toISOString();
        const now = at(hours);
        const a = lineAccrual(l, issued, now);
        const inv = { invoice_id: 1, customer_id: 1, status: "Active", total_amount: 200, sub_total: 200, rental_total: 200, issued_date: issued, InvoiceLines: [l] };
        const r = await executeReturnOnInvoice({}, { invoice_id: 1, lines_returned: [{ line_id: 1, good_qty: 2, defective_qty: 0 }] }, 1, { dryRun: true, now, actualReturnDate: now, preloadedInvoice: inv, preloadedTotalPaid: 0 });
        const expected = Math.max(0, elapsedRentalDays(lineOutMoment(l, issued), now, grace) - 1);
        expect(a.accrued_days).toBe(expected);
        expect(r.lineResults[0].extra_days).toBe(expected);
        expect(a.accrued_charge).toBe(r.rentalDaysAdded);
        expect(r.rentalDaysAdded).toBe(expected * 100 * 2);
        expect(r.totalLateFees).toBe(0);
      }
    }
  });
});

describe("a line with a due date is counted in calendar dates: the grace does not apply", () => {
  it("a tracked line due 2 Dec, back 3 Dec at 1 am is 1 late day whatever the grace", async () => {
    const l = { line_id: 1, equipment_id: 1, borrow_quantity: 1, good_returned_qty: 0, defective_returned_qty: 0, line_status: "Active", line_total_amount: 100, borrow_date: "2026-12-01", expected_return_date: "2026-12-02", track_overdue: 1, locked_minimum_days: 1, locked_extra_daily_rate: 100, locked_day_grace_minutes: 720 };
    const inv = { invoice_id: 1, customer_id: 1, status: "Active", total_amount: 100, sub_total: 100, rental_total: 100, issued_date: "2026-12-01T04:00:00.000Z", InvoiceLines: [l] };
    const now = new Date("2026-12-02T20:00:00.000Z"); // 1:30 am on 3 Dec in Colombo
    const r = await executeReturnOnInvoice({}, { invoice_id: 1, lines_returned: [{ line_id: 1, good_qty: 1, defective_qty: 0 }] }, 1, { dryRun: true, now, preloadedInvoice: inv, preloadedTotalPaid: 0 });
    expect(r.totalLateFees).toBe(100);
  });
});

describe("the shop setting (TENANT_CONFIG.custom_settings.rental_day.grace_minutes)", () => {
  const fakeModels = (custom) => {
    const row = { custom_settings: custom, update: async (v) => Object.assign(row, v) };
    return { row, TenantConfig: { findOne: async () => row, create: async () => row } };
  };
  it("validates whole minutes 0..720", () => {
    expect(normalizeGraceMinutes(0)).toBe(0);
    expect(normalizeGraceMinutes("120")).toBe(120);
    expect(normalizeGraceMinutes(720)).toBe(720);
    for (const bad of [-1, 721, 1.5, "x", "", null, undefined, true, NaN]) expect(normalizeGraceMinutes(bad)).toBeNull();
  });
  it("defaults to 0 and reads a stored value, also from a JSON string", async () => {
    expect((await getRentalDaySettings(fakeModels(null))).grace_minutes).toBe(0);
    expect((await getRentalDaySettings(fakeModels({ rental_day: { grace_minutes: 120 } }))).grace_minutes).toBe(120);
    const s = await getRentalDaySettings(fakeModels(JSON.stringify({ rental_day: { grace_minutes: 90 } })));
    expect(s).toMatchObject({ grace_minutes: 90, day_length_minutes: 1530 });
    expect((await getRentalDaySettings(fakeModels({ rental_day: { grace_minutes: 5000 } }))).grace_minutes).toBe(0);
  });
  it("saving merges and leaves other settings alone; bad input is a 400", async () => {
    const m = fakeModels({ phone: "077", whatsapp: { on: true } });
    const out = await saveRentalDaySettings(m, { grace_minutes: 120 });
    expect(out).toMatchObject({ grace_minutes: 120, day_length_minutes: 1560, day_hours: 24 });
    expect(m.row.custom_settings).toEqual({ phone: "077", whatsapp: { on: true }, rental_day: { grace_minutes: 120 } });
    await expect(saveRentalDaySettings(m, { grace_minutes: 721 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(saveRentalDaySettings(m, {})).rejects.toMatchObject({ statusCode: 400 });
  });
});
