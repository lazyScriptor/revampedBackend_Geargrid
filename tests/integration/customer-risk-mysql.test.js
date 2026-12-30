// Late customers and new bills, on a REAL MySQL; skipped unless GG_TEST_MYSQL_URL is set.
import bcrypt from "bcrypt";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

vi.mock("../../src/services/pushEventService.js", async (original) => ({ ...(await original()), notifyEvent: vi.fn(async () => {}) }));

const { initTenantModels } = await import("../../src/models/index.js");
const { createDispatchInvoice } = await import("../../src/services/invoiceService.js");
const { getCallToday, getNewBillRisk, updateRiskSettings } = await import("../../src/services/customerRiskService.js");

const T = 60000;
const ymd = (n) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo" }).format(new Date(Date.now() - n * 86400000));

describe.skipIf(!DB_URL)("customer colour, real MySQL", () => {
  let sequelize, m, owner, machine, good, late, worst, blocked, weekly;
  let n = 0;
  const person = (name, extra = {}) => m.Customer.create({ nic_number: `${++n}V`, first_name: name, last_name: "X", phone_number: `07700000${10 + n}`, ...extra });
  const line = (days, extra = {}) => ({ equipment_id: machine.equipment_id, borrow_date: ymd(days), expected_return_date: ymd(days), locked_base_price: 100, locked_minimum_days: 1, locked_extra_daily_rate: 100, borrow_quantity: 1, track_overdue: false, ...extra });
  const give = (c, extra = {}) => createDispatchInvoice(m, { customer_id: c.customer_id, items: [line(0)], fees: {}, ...extra }, owner.user_id);
  /** A machine taken `days` ago and still out: Rs 100 a day. */
  const old = (c, days, paid = 0) =>
    createDispatchInvoice(m, { customer_id: c.customer_id, items: [line(days)], fees: { advance: paid }, issued_date: `${ymd(days)}T08:00:00+05:30` }, owner.user_id);

  beforeAll(async () => {
    sequelize = await openTestDb("customer_risk");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    owner = await m.User.create({ username: "owner", email: "o@x.test", password_hash: await bcrypt.hash("pw", 4), first_name: "The", last_name: "Owner", nic_no: "N1", is_active: true, approval_pin_hash: await bcrypt.hash("4321", 4) });
    const role = await m.Role.create({ role_name: "Owner", hierarchy_level: 100 });
    await owner.addRole(role);
    const cat = await m.EquipmentCategory.create({ category_name: "c" });
    const wh = await m.Warehouse.create({ location_name: "w" });
    machine = await m.Equipment.create({ category_id: cat.category_id, warehouse_id: wh.warehouse_id, is_bulk_item: true, equipment_name: "Drill", total_owned_qty: 100, available_qty: 100, base_rental_price: 100, minimum_rental_days: 1, extra_daily_rate: 100 });
    good = await person("Good");
    late = await person("Late");
    worst = await person("Worst");
    weekly = await person("Weekly");
    blocked = await person("Blocked", { status: "Blacklisted" });
    await old(late, 16);
    await old(worst, 40);
    await old(weekly, 40, 3700);
  }, T);
  afterAll(() => sequelize?.close());

  const risk = async (c, extra = {}) => getNewBillRisk(m, { customerId: c.customer_id, ...extra });

  it("gives each customer the right colour", async () => {
    expect((await risk(good)).risk).toMatchObject({ level: "green", is_new: true });
    expect((await risk(late)).risk).toMatchObject({ level: "yellow", reason: "days", is_new: false });
    expect((await risk(worst)).risk).toMatchObject({ level: "red" });
    expect((await risk(weekly)).risk).toMatchObject({ level: "green" });
    expect((await risk(blocked)).risk).toMatchObject({ level: "red", reason: "blocked" });
    // Renting for someone who is late shows that person.
    expect((await risk(good, { forCustomerId: worst.customer_id })).risk).toMatchObject({ level: "red", name: "Worst X" });
  }, T);

  it("lists who to call, the latest first", async () => {
    const { steps, customers } = await getCallToday(m);
    expect(steps).toEqual([7, 14, 21, 30]);
    expect(customers.map((c) => [c.name, c.step])).toEqual([["Worst X", 30], ["Late X", 14]]);
    expect(customers[0].bills).toHaveLength(1);
  }, T);

  it("only warns at first, but always refuses a blocked customer", async () => {
    expect((await risk(worst)).needs_code).toBe(false);
    await expect(give(blocked)).rejects.toMatchObject({ code: "customer_blocked" });
    await expect(give(late)).resolves.toBeTruthy();
  }, T);

  it("needs the owner's code once blocking is on, even from the owner's own login", async () => {
    await updateRiskSettings(m, { mode: "block" });
    expect(await risk(worst)).toMatchObject({ needs_code: true, approvers: [{ user_id: owner.user_id, display_name: "The Owner" }] });
    await expect(give(good)).resolves.toBeTruthy();
    await expect(give(worst)).rejects.toMatchObject({ code: "customer_risk", statusCode: 403 });
    await expect(give(good, { borrowed_on_behalf_of_customer_id: worst.customer_id })).rejects.toMatchObject({ code: "customer_risk" });
    const stock = (await machine.reload()).available_qty;
    await expect(give(worst, { risk_approval: { approver_user_id: owner.user_id, code: "9999" } })).rejects.toMatchObject({ code: "wrong_code", statusCode: 403 });
    expect((await machine.reload()).available_qty).toBe(stock);
    expect((await owner.reload()).pin_failed_count).toBe(1);

    const inv = await give(worst, { risk_approval: { approver_user_id: owner.user_id, code: "4321" } });
    const event = await m.ActivityEvent.findOne({ where: { invoice_id: inv.invoice_id, type: "invoice_created" } });
    const data = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
    expect(data.risk_allowed).toMatchObject({ level: "red", approved_by_name: "The Owner" });
  }, T);

  it("locks the code after five wrong tries", async () => {
    for (let i = 0; i < 5; i++) await give(worst, { risk_approval: { approver_user_id: owner.user_id, code: "0000" } }).catch(() => {});
    await expect(give(worst, { risk_approval: { approver_user_id: owner.user_id, code: "4321" } })).rejects.toMatchObject({ statusCode: 423 });
  }, T);

  it("a paid-up customer is free again", async () => {
    const [bill] = (await risk(late)).risk.bills;
    await m.Payment.create({ invoice_id: bill.invoice_id, payment_amount: bill.owes, payment_date: new Date(), method: "Cash" });
    expect((await risk(late)).needs_code).toBe(false);
    await expect(give(late)).resolves.toBeTruthy();
  }, T);
});
