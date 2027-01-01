import { describe, it, expect, vi } from "vitest";
import { completeInvoice, reopenInvoice, updateInvoiceFees, addContinuousPayment, processReturn } from "../../src/services/invoiceService.js";

// Minimal in-memory tenant models for the invoice-closing rules.
const makeModels = ({ invoice, lines = [], payments = [] }) => {
  const traces = [];
  const inv = { ...invoice };
  inv.update = vi.fn(async (p) => Object.assign(inv, p));
  const models = {
    _inv: inv,
    _traces: traces,
    sequelize: { transaction: async (fn) => fn({ LOCK: { UPDATE: "UPDATE" } }) },
    Invoice: {
      findByPk: async () => (inv.invoice_id ? inv : null),
      // running-charge refresh after a return: the invoice with its lines
      findAll: async () => (inv.invoice_id ? [{ ...inv, accrued_charges: 0, InvoiceLines: lines, update: vi.fn() }] : []),
    },
    InvoiceLine: {
      findAll: async () => lines,
      count: async ({ where }) => lines.filter((l) => !where.line_status || l.line_status === where.line_status).length,
      findByPk: async (id) => lines.find((l) => l.line_id === id),
    },
    Payment: {
      sum: async (_c, { where }) => payments.filter((p) => !(where.is_voided === false && p.is_voided)).reduce((s, p) => s + p.payment_amount, 0),
      create: vi.fn(async (p) => payments.push({ ...p, is_voided: false })),
    },
    Customer: { update: vi.fn(async () => {}) },
    InvoiceTrace: { create: vi.fn(async (t) => traces.push(t)) },
  };
  return models;
};
const line = (over = {}) => ({ line_id: 1, borrow_quantity: 2, good_returned_qty: 2, defective_returned_qty: 0, line_status: "Returned", ...over });
const base = (over = {}) => ({ invoice_id: 9, customer_id: 4, total_amount: 10000, transport_fee: 0, discount_amount: 0, status: "PendingPayment", id_card_status: 1, ...over });

describe("completeInvoice", () => {
  it("closes a returned, settled invoice and leaves a trace", async () => {
    const m = makeModels({ invoice: base(), lines: [line()], payments: [{ payment_amount: 10000 }] });
    await completeInvoice(m, 9, {}, 3);
    expect(m._inv.status).toBe("Completed");
    expect(m._inv.id_card_status).toBe(1); // ID untouched unless asked
    expect(m._traces.at(-1).event_action).toBe("INVOICE_COMPLETED");
  });

  it("can release the held ID card at the same time", async () => {
    const m = makeModels({ invoice: base(), lines: [line()], payments: [{ payment_amount: 10000 }] });
    await completeInvoice(m, 9, { release_id_card: true }, 3);
    expect(m._inv.id_card_status).toBe(0);
    expect(m.Customer.update).toHaveBeenCalledWith({ is_id_retained_currently: false }, expect.anything());
  });

  it("refuses while items are still out", async () => {
    const m = makeModels({ invoice: base({ status: "Active" }), lines: [line({ good_returned_qty: 1, line_status: "Active" })], payments: [{ payment_amount: 10000 }] });
    await expect(completeInvoice(m, 9, {}, 3)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/1 item\(s\) are still out/) });
  });

  it("refuses while the customer still owes money", async () => {
    const m = makeModels({ invoice: base(), lines: [line()], payments: [{ payment_amount: 6000 }] });
    await expect(completeInvoice(m, 9, {}, 3)).rejects.toThrow(/still owes Rs\.4,000/);
  });

  it("refuses while money is still due back to the customer (advance / overpayment)", async () => {
    const m = makeModels({ invoice: base(), lines: [line()], payments: [{ payment_amount: 12000 }] });
    await expect(completeInvoice(m, 9, {}, 3)).rejects.toThrow(/Rs\.2,000 is still due back/);
  });

  it("ignores voided payments when checking the balance", async () => {
    const m = makeModels({ invoice: base(), lines: [line()], payments: [{ payment_amount: 10000 }, { payment_amount: 5000, is_voided: true }] });
    await expect(completeInvoice(m, 9, {}, 3)).resolves.toBeTruthy();
  });

  it("refuses twice, and for a missing invoice", async () => {
    await expect(completeInvoice(makeModels({ invoice: base({ status: "Completed" }) }), 9, {}, 3)).rejects.toMatchObject({ statusCode: 409 });
    await expect(completeInvoice(makeModels({ invoice: { invoice_id: null } }), 9, {}, 3)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("reopenInvoice", () => {
  it("puts an all-returned invoice back to 'awaiting close'", async () => {
    const m = makeModels({ invoice: base({ status: "Completed" }), lines: [line()] });
    await reopenInvoice(m, 9, 3);
    expect(m._inv.status).toBe("PendingPayment");
    expect(m._traces.at(-1).event_action).toBe("INVOICE_REOPENED");
  });
  it("only reopens completed invoices", async () => {
    await expect(reopenInvoice(makeModels({ invoice: base() }), 9, 3)).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe("discount and payments stay open until completion", () => {
  it("a discount can be given after everything is returned, and lowers the total", async () => {
    const m = makeModels({ invoice: base() });
    await updateInvoiceFees(m, 9, { discount_amount: 1500, discount_reason: { key: "regular_customer" } }, 3);
    expect(m._inv.total_amount).toBe(8500);
    expect(m._inv.discount_amount).toBe(1500);
  });
  it("rejects negative or oversized discounts", async () => {
    await expect(updateInvoiceFees(makeModels({ invoice: base() }), 9, { discount_amount: -5 }, 3)).rejects.toMatchObject({ statusCode: 400 });
    await expect(updateInvoiceFees(makeModels({ invoice: base() }), 9, { discount_amount: 20000 }, 3)).rejects.toMatchObject({ statusCode: 400 });
  });
  it("locks fees and payments once completed", async () => {
    await expect(updateInvoiceFees(makeModels({ invoice: base({ status: "Completed" }) }), 9, { discount_amount: 100 }, 3)).rejects.toMatchObject({ statusCode: 409 });
    await expect(addContinuousPayment(makeModels({ invoice: base({ status: "Completed" }) }), 9, { amount: 100, method: "Cash" }, 3)).rejects.toMatchObject({ statusCode: 409 });
  });
  it("a refund is still possible on a returned-but-open invoice", async () => {
    const m = makeModels({ invoice: base(), payments: [{ payment_amount: 12000 }] });
    await addContinuousPayment(m, 9, { amount: 2000, method: "Cash", is_refund: true }, 3);
    expect(m.Payment.create).toHaveBeenCalledWith(expect.objectContaining({ payment_amount: -2000 }), expect.anything());
  });
});

describe("returning the last machine", () => {
  it("never auto-completes, even when fully paid", async () => {
    const ln = { line_id: 1, invoice_id: 9, equipment_id: 5, borrow_quantity: 1, good_returned_qty: 0, defective_returned_qty: 0, line_status: "Active", expected_return_date: "2099-01-01", track_overdue: false, locked_extra_daily_rate: 0 };
    ln.update = async (p) => Object.assign(ln, p);
    const m = makeModels({ invoice: base({ status: "Active" }), lines: [ln], payments: [{ payment_amount: 10000 }] });
    m.Equipment = { findByPk: async () => ({ available_qty: 0, rented_qty: 1, defective_qty: 0, update: async () => {}, increment: async () => {}, decrement: async () => {}, save: async () => {} }), increment: async () => {}, decrement: async () => {}, update: async () => {} };
    m.DefectLog = { create: async () => {} };
    try {
      await processReturn(m, { invoice_id: 9, lines_returned: [{ line_id: 1, good_qty: 1, defective_qty: 0 }], final_payment_amount: 0 }, 3);
    } catch (e) {
      // the return flow touches more models than this stand-in provides; the status rule is what matters
      if (!m._inv.update.mock.calls.length) throw e;
    }
    const statusUpdates = m._inv.update.mock.calls.map((c) => c[0].status).filter(Boolean);
    expect(statusUpdates).toEqual(["PendingPayment"]); // "returned · awaiting close", never "Completed"
  });
});

describe("once money is taken or the bill is printed, amounts are only added to or taken off", () => {
  const why = { key: "regular_customer" };
  const locked = (over = {}, { paid = 1, prints = 0 } = {}) => {
    const m = makeModels({ invoice: base({ sub_total: 10000, rental_total: 10000, ...over }) });
    m.Payment.count = async ({ where }) => (where.is_voided === false ? paid : 0);
    m.InvoicePrintLog = { count: async () => prints };
    return m;
  };

  it.each([[{ paid: 1 }], [{ paid: 0, prints: 1 }]])("refuses typing over an amount: %o", async (how) => {
    const m = locked({ discount_amount: 500 }, how);
    await expect(updateInvoiceFees(m, 9, { discount_amount: 900, discount_reason: why }, 3)).rejects.toMatchObject({ statusCode: 409 });
    await expect(updateInvoiceFees(m, 9, { transport_fee: 900 }, 3)).rejects.toMatchObject({ statusCode: 409 });
    expect(m._inv).toMatchObject({ discount_amount: 500, total_amount: 10000 });
  });
  it("leaves a bill free while nothing is paid or printed", async () => {
    const m = locked({}, { paid: 0 });
    await updateInvoiceFees(m, 9, { transport_fee: 300 }, 3);
    expect(m._inv.total_amount).toBe(10300);
  });
  it("adds and takes off lines: one total on the bill, every step kept", async () => {
    const m = locked({ discount_amount: 500, total_amount: 9500 });
    await updateInvoiceFees(m, 9, { line: { kind: "discount", change: 200, reason: why } }, 3);
    expect(m._inv).toMatchObject({ discount_amount: 700, total_amount: 9300 });
    await updateInvoiceFees(m, 9, { line: { kind: "discount", change: -300, reason: why } }, 3);
    await updateInvoiceFees(m, 9, { line: { kind: "transport", change: 250, reason: { key: "other", note: "far site" } } }, 3);
    expect(m._inv).toMatchObject({ discount_amount: 400, transport_fee: 250, total_amount: 9850 });
    expect(m._traces.map((x) => [x.event_action, x.state_payload.kind, x.state_payload.before, x.state_payload.change, x.state_payload.after])).toEqual([
      ["FEE_LINE_ADDED", "discount", 500, 200, 700], ["FEE_LINE_ADDED", "discount", 700, -300, 400], ["FEE_LINE_ADDED", "transport", 0, 250, 250],
    ]);
  });
  it.each([
    ["no reason", { kind: "discount", change: 100 }],
    ["nothing to add", { kind: "discount", change: 0, reason: why }],
    ["not a number", { kind: "discount", change: "x", reason: why }],
    ["something else", { kind: "constructor", change: 5, reason: why }],
    ["more off than there is", { kind: "discount", change: -600, reason: why }],
    ["a discount above the bill", { kind: "discount", change: 20000, reason: why }],
  ])("refuses a line: %s", async (_n, line) => {
    const m = locked({ discount_amount: 500 });
    await expect(updateInvoiceFees(m, 9, { line }, 3)).rejects.toMatchObject({ statusCode: 400 });
    expect(m._inv.discount_amount).toBe(500);
  });
  it("tells the owner about each line, louder when it lowers what is owed", async () => {
    const m = locked({ discount_amount: 500, transport_fee: 100 });
    const sent = [];
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-05T05:00:00Z") }); // inside shop hours
    m.ActivityEvent = { create: async (e) => (sent.push(e), { event_id: 1, ...e }) };
    for (const [kind, change] of [["discount", 50], ["discount", -50], ["transport", 50], ["transport", -50]]) await updateInvoiceFees(m, 9, { line: { kind, change, reason: why } }, 3);
    vi.useRealTimers();
    expect(sent.map((e) => [e.type, e.data.fee_line, e.data.change, e.risk])).toEqual([["discount", "discount", 50, "high"], ["discount", "discount", -50, "normal"], ["discount", "transport", 50, "normal"], ["discount", "transport", -50, "high"]]);
  });
});
