// Paying in parts on a REAL MySQL, the clock moved by hand; skipped unless GG_TEST_MYSQL_URL is set.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

vi.mock("../../src/services/pushEventService.js", async (o) => ({ ...(await o()), notifyEvent: vi.fn(async () => {}) }));
const { initTenantModels } = await import("../../src/models/index.js");
const { addContinuousPayment, createDispatchInvoice, processReturn } = await import("../../src/services/invoiceService.js");
const { getCallToday, getNewBillRisk, savePaymentPlan, stopPaymentPlan } = await import("../../src/services/customerRiskService.js");

const on = (day, time = "10:00") => vi.setSystemTime(new Date(`${day}T${time}:00+05:30`));

describe.skipIf(!DB_URL)("paying in parts, real MySQL", () => {
  let sequelize, m, user, machine, n = 0;
  const person = (first_name) => m.Customer.create({ nic_number: `${++n}V`, first_name, last_name: "X", phone_number: `07700000${10 + n}` });
  /** A machine out for 20 days at Rs 1,000, back on 1 January, nothing paid. */
  const debt = async (c) => {
    on("2026-12-12");
    const inv = await createDispatchInvoice(m, { customer_id: c.customer_id, items: [{ equipment_id: machine.equipment_id, borrow_date: "2026-12-12", expected_return_date: "2027-01-01", locked_base_price: 1000, locked_minimum_days: 1, locked_extra_daily_rate: 1000, borrow_quantity: 1, track_overdue: true }], fees: {} }, user.user_id);
    on("2027-01-01");
    const line = await m.InvoiceLine.findOne({ where: { invoice_id: inv.invoice_id } });
    await processReturn(m, { invoice_id: inv.invoice_id, final_payment_amount: 0, lines_returned: [{ line_id: line.line_id, good_qty: 1, defective_qty: 0 }] }, user.user_id);
    return inv.invoice_id;
  };
  const pay = (id, amount, extra = {}) => addContinuousPayment(m, id, { amount, method: "Cash", ...extra }, user.user_id);
  const risk = async (c) => (await getNewBillRisk(m, { customerId: c.customer_id })).risk;
  const lists = async (c) => {
    const d = await getCallToday(m);
    const has = (rows) => rows.find((r) => r.customer_id === c.customer_id);
    return { call: has(d.customers), paying: has(d.paying), first: d.customers[0]?.customer_id };
  };
  const agree = (c, over = {}) => savePaymentPlan(m, { customerId: c.customer_id, amount: 5000, every: "week", firstOn: "2027-01-08", userId: user.user_id, ...over });

  beforeAll(async () => {
    sequelize = await openTestDb("payment_plan");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    user = await m.User.create({ username: "cashier", email: "c@x.test", password_hash: "x", first_name: "C", last_name: "T", is_active: true });
    const cat = await m.EquipmentCategory.create({ category_name: "c" });
    const wh = await m.Warehouse.create({ location_name: "w" });
    machine = await m.Equipment.create({ category_id: cat.category_id, warehouse_id: wh.warehouse_id, is_bulk_item: true, equipment_name: "Mixer", total_owned_qty: 100, available_qty: 100, base_rental_price: 1000, minimum_rental_days: 1, extra_daily_rate: 1000 });
    vi.useFakeTimers({ toFake: ["Date"] });
  }, 60000);
  afterAll(async () => { vi.useRealTimers(); await sequelize?.close(); });

  it("the whole story: 5,000 a week, one week missed, then paid to the end", async () => {
    const c = await person("Sunil");
    const id = await debt(c);
    on("2027-01-05");
    await pay(id, 1000); // before the plan: does not count as a part
    on("2027-01-05", "10:05");
    expect(await agree(c)).toMatchObject({ state: "ok", on: "2027-01-08", to_pay: 5000, paid: 0, owes: 19000, missed_before: 0 });
    on("2027-01-08");
    expect((await lists(c)).call.plan).toMatchObject({ state: "today", to_pay: 5000 });
    await pay(id, 5000);
    expect(await lists(c)).toMatchObject({ call: undefined, paying: { plan: { state: "ok", on: "2027-01-15" } } });

    on("2027-01-16", "00:30"); // the 15th went by
    expect(await risk(c)).toMatchObject({ level: "red", reason: "plan_missed", plan: { to_pay: 5000 } });
    expect((await lists(c)).first).toBe(c.customer_id);
    await pay(id, 100);
    expect((await risk(c)).level).toBe("red");
    await pay(id, 4900);
    expect(await risk(c)).toMatchObject({ plan: { state: "ok", on: "2027-01-22" } });

    on("2027-02-10"); // paid every week, 40 days after the return: still not red
    await pay(id, 5000, { payment_date: "2027-02-10" });
    await pay(id, 3000);
    expect(await risk(c)).toMatchObject({ plan: { state: "missed", to_pay: 1000 } });
    await pay(id, 1000);
    expect(await risk(c)).toMatchObject({ level: "green", plan: null, owes: 0 });
    // A new bill is judged on its own, the old plan stays closed.
    await debt(c);
    on("2027-02-10");
    expect(await risk(c)).toMatchObject({ level: "red", reason: "days", plan: null });
    expect((await m.PaymentPlan.findOne({ where: { customer_id: c.customer_id } })).status).toBe("done");
  }, 60000);

  it("yellow, not red, 40 days later while it is kept", async () => {
    const c = await person("Kamal");
    const id = await debt(c);
    on("2027-02-10");
    expect((await risk(c)).level).toBe("red");
    await agree(c, { firstOn: "2027-02-10" });
    await pay(id, 5000);
    expect(await risk(c)).toMatchObject({ level: "yellow", reason: "plan", plan: { on: "2027-02-17" } });
    // Money given back again counts against it.
    await pay(id, 5000, { is_refund: true });
    expect((await risk(c)).plan.state).toBe("today");
  }, 60000);

  it("a new plan replaces the old one and remembers that one was missed; it can be stopped", async () => {
    const c = await person("Amal");
    await debt(c);
    on("2027-01-05");
    await agree(c);
    on("2027-01-10");
    expect(await agree(c, { amount: 2000, every: "month", firstOn: "2027-01-31" })).toMatchObject({ amount: 2000, every: "month", state: "ok", missed_before: 1 });
    expect(await m.PaymentPlan.count({ where: { customer_id: c.customer_id, status: "active" } })).toBe(1);
    await stopPaymentPlan(m, { customerId: c.customer_id });
    expect((await risk(c)).plan).toBeNull();
    await expect(stopPaymentPlan(m, { customerId: c.customer_id })).rejects.toMatchObject({ statusCode: 404 });
  }, 60000);

  it("a machine still out past its day stays on the call list", async () => {
    const c = await person("Nimal");
    on("2027-01-01");
    await createDispatchInvoice(m, { customer_id: c.customer_id, items: [{ equipment_id: machine.equipment_id, borrow_date: "2027-01-01", expected_return_date: "2027-01-02", locked_base_price: 1000, locked_minimum_days: 1, locked_extra_daily_rate: 1000, borrow_quantity: 1, track_overdue: true }], fees: {} }, user.user_id);
    on("2027-01-20");
    await agree(c, { firstOn: "2027-01-27", amount: 500 });
    expect((await lists(c)).call).toMatchObject({ step: 0, plan: { state: "ok" } });
  }, 60000);

  it("refuses what makes no sense", async () => {
    const c = await person("Ruwan");
    on("2027-01-05");
    await expect(agree(c)).rejects.toMatchObject({ code: "owes_nothing" });
    await debt(c);
    on("2027-01-05");
    await expect(agree(c, { amount: 0 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(agree(c, { amount: 90000 })).rejects.toMatchObject({ code: "over_owed" });
    await expect(agree(c, { every: "day" })).rejects.toMatchObject({ statusCode: 400 });
    for (const firstOn of ["2027-01-04", "2027-06-01", "soon", undefined]) await expect(agree(c, { firstOn })).rejects.toMatchObject({ statusCode: 400 });
  }, 60000);
});
