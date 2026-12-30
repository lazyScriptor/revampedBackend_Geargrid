// The same dates must give the same money on every screen: dashboard, Accounting, notifications.
// On a REAL MySQL; skipped unless GG_TEST_MYSQL_URL is set (see mysqlTestDb.js).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

const notifyEvent = vi.fn(async () => {});
vi.mock("../../src/services/pushEventService.js", async (original) => ({ ...(await original()), notifyEvent }));

const { initTenantModels } = await import("../../src/models/index.js");
const { getKPIs } = await import("../../src/services/dashboardService.js");
const { getFilteredInvoices, getFilteredPayments } = await import("../../src/services/accountingService.js");
const { getActivitySummary } = await import("../../src/services/activityService.js");
const { getAllCustomersReport } = await import("../../src/services/customerReportService.js");
const { createDispatchInvoice, processReturn, addContinuousPayment } = await import("../../src/services/invoiceService.js");

const T = 60000;
const tenantTz = "Asia/Colombo";
const DEC = { startDate: "2026-12-01", endDate: "2026-12-30", tenantTz };
const dec = { dateFrom: "2026-12-01", dateTo: "2026-12-30", tenantTz };
const at = (shopTime) => new Date(`${shopTime}+05:30`);

describe.skipIf(!DB_URL)("one meaning for every money number, real MySQL", () => {
  let sequelize, m, user, ann, ben, machine;

  const bill = (customer, day, total, extra = {}) =>
    m.Invoice.create({
      customer_id: customer.customer_id, user_id: user.user_id, issued_by_user_id: user.user_id, issued_date: at(`${day}T10:00:00`),
      number_of_days_of_the_bill: 1, sub_total: total, total_amount: total, status: "Completed", ...extra,
    });
  const pay = (inv, when, amount, extra = {}) =>
    m.Payment.create({ invoice_id: inv.invoice_id, payment_amount: amount, payment_date: at(when), method: "Cash", received_by_user_id: user.user_id, ...extra });

  beforeAll(async () => {
    sequelize = await openTestDb("money_numbers");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    user = await m.User.create({ username: "cashier", email: "c@x.test", password_hash: "x", first_name: "C", last_name: "T", nic_no: "N1", is_active: true });
    ann = await m.Customer.create({ nic_number: "1V", first_name: "Ann", last_name: "A", phone_number: "0770000001" });
    ben = await m.Customer.create({ nic_number: "2V", first_name: "Ben", last_name: "B", phone_number: "0770000002" });
    const cat = await m.EquipmentCategory.create({ category_name: "c" });
    const wh = await m.Warehouse.create({ location_name: "w" });
    machine = await m.Equipment.create({ category_id: cat.category_id, warehouse_id: wh.warehouse_id, is_bulk_item: true, equipment_name: "Drill", total_owned_qty: 100, available_qty: 100, base_rental_price: 5000, minimum_rental_days: 1, extra_daily_rate: 1000 });

    // An old bill, paid in both months.
    const old = await bill(ann, "2026-11-10", 9000);
    await pay(old, "2026-11-12T12:00:00", 2000);
    await pay(old, "2026-12-01T03:00:00", 7000); // still 30 November in UTC
    // A December bill paid three times, one of them handed back.
    const three = await bill(ann, "2026-12-05", 1500);
    await pay(three, "2026-12-05T10:00:00", 1000);
    await pay(three, "2026-12-06T10:00:00", 1000);
    await pay(three, "2026-12-07T10:00:00", -500);
    // Still open: 400 left on the bill and 600 running, and one that is all back.
    const out = await bill(ben, "2026-12-10", 1000, { status: "Active", accrued_charges: 600 });
    await pay(out, "2026-12-30T23:50:00", 600);
    await bill(ben, "2026-12-11", 300, { status: "PendingPayment" });
    // Paid more than billed so far: the rest is running.
    const ahead = await bill(ben, "2026-12-12", 100, { status: "Active", accrued_charges: 900 });
    await pay(ahead, "2026-12-12T10:00:00", 400);
    // A mistake: deleted with its payment cancelled. Its message stays in the list.
    const mistake = await bill(ann, "2026-12-16", 20000, { is_deleted: true });
    await pay(mistake, "2026-12-16T10:00:00", 20000, { is_voided: true });
    await m.ActivityEvent.create({ type: "payment", amount: 20000, invoice_id: mistake.invoice_id, occurred_at: at("2026-12-16T10:00:00"), data: {} });
    // Outside the dates.
    await pay(old, "2026-12-31T00:10:00", 50);
  }, T);
  afterAll(() => sequelize?.close());

  it("gives the same received money on the dashboard, in Accounting and in the notifications", async () => {
    const received = 7000 + 1000 + 1000 - 500 + 600 + 400;
    const kpis = await getKPIs(m, DEC);
    expect(kpis).toMatchObject({ totalRevenue: received, grossRevenue: 10000, totalRefunds: 500 });
    expect((await getFilteredInvoices(m, dec)).summary.received).toBe(received);
    expect((await getFilteredPayments(m, { ...dec, pageSize: 2 })).summary).toEqual({ in: 10000, given_back: 500, received });
    const feed = await getActivitySummary(m, { from: dec.dateFrom, to: dec.dateTo }, { userId: user.user_id });
    expect(feed.money).toEqual({ in: 10000, given_back: 500, received });

    // The daily chart covers the same dates on the shop's calendar, and adds up to the same number.
    expect(kpis.revenueTrend.map((d) => d.date)).toEqual(["2026-12-01", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-12", "2026-12-30"]);
    expect(kpis.revenueTrend.reduce((s, d) => s + Number(d.revenue), 0)).toBe(received);
  });

  it("leaves the whole-shop number out while a list is narrowed", async () => {
    expect((await getFilteredInvoices(m, { ...dec, status: "Active" })).summary.received).toBeNull();
    const feed = await getActivitySummary(m, { from: dec.dateFrom, to: dec.dateTo, customer: "Ann" }, { userId: user.user_id });
    expect(feed.money).toBeNull();
    // A tapped tile only changes the list below, not the period.
    expect((await getActivitySummary(m, { from: dec.dateFrom, to: dec.dateTo, types: "discount" }, { userId: user.user_id })).money.received).toBe(9500);
  });

  it("splits what is owed and counts every open bill", async () => {
    const kpis = await getKPIs(m, DEC);
    expect(kpis).toMatchObject({
      outstandingDebt: 1000 + 300 + 600, outstandingBilled: 400 + 300, outstandingRunning: 600 + 600,
      activeRentalsCount: 2, waitingBillsCount: 1, openBillsCount: 3,
    });
  });

  it("says when no expense was written down", async () => {
    expect((await getKPIs(m, DEC)).expensesEntered).toBe(false);
    await m.Expense.create({ category: "Operational", amount: 200, date: at("2026-12-09T10:00:00"), description: "fuel", logged_by_user_id: user.user_id, user_id: user.user_id });
    expect(await getKPIs(m, DEC)).toMatchObject({ expensesEntered: true, totalExpenses: 200 });
  });

  it("customers report: billed, paid and owed are about the same bills", async () => {
    const { rows, totals } = await getAllCustomersReport(m, DEC);
    const of = (c) => rows.find((r) => r.customer_id === c.customer_id);
    // Ann's November bill and the 7,000 paid on it are not part of December's bills.
    expect(Number(of(ann).total_revenue)).toBe(1500);
    expect(Number(of(ann).total_paid)).toBe(1500);
    expect(Number(of(ann).balance_due)).toBe(0);
    expect(Number(of(ben).balance_due)).toBe(1900);
    expect(totals.totalBalance).toBe(1900);
  });

  it("invoice list: a full page of bills, each with all its payments", async () => {
    const first = await getFilteredInvoices(m, { ...dec, pageSize: 2, page: 1, sortField: "issued_date", sortOrder: "asc" });
    const second = await getFilteredInvoices(m, { ...dec, pageSize: 2, page: 2, sortField: "issued_date", sortOrder: "asc" });
    expect(first.rows.map((r) => r.total_paid)).toEqual([1500, 600]);
    expect(second.rows.map((r) => r.total_paid)).toEqual([0, 400]);
    expect(first.totalCount).toBe(4);
    expect(first.summary).toMatchObject({ total_paid: 2500, outstanding: 1900 });
  });

  it("an advance and money taken at a return are in the activity list, without a second alert", async () => {
    const today = new Date().toLocaleDateString("en-CA", { timeZone: tenantTz });
    const inv = await createDispatchInvoice(
      m,
      { customer_id: ben.customer_id, items: [{ equipment_id: machine.equipment_id, borrow_quantity: 1, borrow_date: today, expected_return_date: today, track_overdue: false, locked_base_price: 5000, locked_minimum_days: 1, locked_extra_daily_rate: 1000 }], fees: { advance: 2000 } },
      user.user_id,
    );
    const lines = await m.InvoiceLine.findAll({ where: { invoice_id: inv.invoice_id } });
    await processReturn(m, { invoice_id: inv.invoice_id, returned_items: [{ line_id: lines[0].line_id, good_qty: 1, defective_qty: 0 }], final_payment_amount: 1000, payment_method: "Cash" }, user.user_id);
    await addContinuousPayment(m, inv.invoice_id, { amount: 2000, method: "Cash" }, user.user_id);
    await vi.waitFor(() => expect(notifyEvent.mock.calls.map((c) => c[1])).toContain("payment_received"));

    const events = await m.ActivityEvent.findAll({ where: { invoice_id: inv.invoice_id, type: "payment" }, order: ["event_id"] });
    expect(events.map((e) => Number(e.amount))).toEqual([2000, 1000, 2000]);
    expect(events.map((e) => e.data.method)).toEqual(["Cash", "Cash", "Cash"]);
    expect(notifyEvent.mock.calls.filter((c) => c[1] === "payment_received")).toHaveLength(1);
  });
});
