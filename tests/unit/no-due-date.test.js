import { describe, it, expect } from "vitest";
import { hasDueDate, dueDateOf } from "../../src/utils/rentalDays.js";
import { executeReturnOnInvoice, previewReturn } from "../../src/services/invoiceService.js";

// A bill with one open-ended line (no due date, track_overdue 0) and one tracked line (due 2026-12-03).
const base = { borrow_quantity: 1, good_returned_qty: 0, defective_returned_qty: 0, line_status: "Active", locked_minimum_days: 1, locked_extra_daily_rate: 100, line_total_amount: 100, borrow_date: "2026-12-01" };
const openLine = { ...base, line_id: 1, equipment_id: 1, track_overdue: 0, expected_return_date: "2026-12-01" };
const trackedLine = { ...base, line_id: 2, equipment_id: 2, track_overdue: 1, expected_return_date: "2026-12-03" };
const invoice = (lines) => ({ invoice_id: 9, customer_id: 1, status: "Active", total_amount: 200, sub_total: 200, rental_total: 200, issued_date: "2026-12-01T04:00:00.000Z", InvoiceLines: lines });
const dry = (lines, returned, now) =>
  executeReturnOnInvoice(
    {},
    { invoice_id: 9, lines_returned: returned },
    1,
    { dryRun: true, now, preloadedInvoice: invoice(lines), preloadedTotalPaid: 0 },
  );
const NOW = new Date("2026-12-06T04:00:00.000Z"); // 5 days after the out moment

describe("hasDueDate / dueDateOf", () => {
  it("a line has a due date only when tracking is on", () => {
    for (const v of [true, 1, "1"]) expect(hasDueDate({ track_overdue: v })).toBe(true);
    for (const v of [false, 0, "0"]) expect(hasDueDate({ track_overdue: v })).toBe(false);
    expect(dueDateOf({ track_overdue: 0, expected_return_date: "2026-12-01" })).toBeNull();
    expect(dueDateOf({ track_overdue: 1, expected_return_date: "2026-12-03T00:00:00.000Z" })).toBe("2026-12-03");
    expect(dueDateOf({ track_overdue: 1, expected_return_date: null })).toBeNull();
  });
});

describe("returns: open-ended extra days are rental, only a due date makes a late fee", () => {
  it("open-ended extra days go to the subtotal, not to late fees, and the total is unchanged", async () => {
    const r = await dry([openLine], [{ line_id: 1, good_qty: 1, defective_qty: 0 }], NOW);
    expect(r.totalLateFees).toBe(0);
    expect(r.rentalDaysAdded).toBe(400); // 4 extra days x 100
    expect(r.totalExtraCharges).toBe(400);
    expect(r.newGrandTotal).toBe(600); // 200 + 400, same as before this change
    expect(r.newSubTotal).toBe(600);
    expect(r.maxLateDays).toBe(0);
    expect(r.maxExtraDays).toBe(4);
    expect(r.lineResults[0]).toMatchObject({ extra_days: 4, line_late_fee: 0, line_rental_days_fee: 400 });
  });

  it("a tracked line past its due date is a late fee (outside the subtotal)", async () => {
    const r = await dry([trackedLine], [{ line_id: 2, good_qty: 1, defective_qty: 0 }], NOW);
    expect(r.totalLateFees).toBe(300); // due 3 Dec, back 6 Dec
    expect(r.rentalDaysAdded).toBe(0);
    expect(r.newGrandTotal).toBe(500);
    expect(r.newSubTotal).toBe(200);
    expect(r.maxLateDays).toBe(3);
  });

  it("a mixed return splits the two, and the bill total is the sum of both", async () => {
    const r = await dry(
      [openLine, trackedLine],
      [{ line_id: 1, good_qty: 1, defective_qty: 0 }, { line_id: 2, good_qty: 1, defective_qty: 0 }],
      NOW,
    );
    expect(r.totalLateFees).toBe(300);
    expect(r.rentalDaysAdded).toBe(400);
    expect(r.totalExtraCharges).toBe(700);
    expect(r.newGrandTotal).toBe(900);
  });

  it("the preview reports the same split", async () => {
    const models = { Invoice: { findByPk: async () => invoice([openLine, trackedLine]) }, InvoiceLine: {} };
    const p = await previewReturn(models, 9, {
      lines_returned: [{ line_id: 1, good_qty: 1 }, { line_id: 2, good_qty: 1 }],
    });
    // "now" is the real clock here, so only check the split is by kind
    expect(p.actual_late_fees).toBeGreaterThan(0);
    expect(p.actual_rental_days).toBeGreaterThan(0);
    expect(p.now_late_fees).toBe(p.actual_late_fees);
    expect(p.rental_days_difference).toBe(0);
  });
});
