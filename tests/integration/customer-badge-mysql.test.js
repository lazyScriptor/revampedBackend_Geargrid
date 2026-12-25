// The customer badge on real MySQL: points, visits, lifetime money and the warnings.
// Skipped unless GG_TEST_MYSQL_URL is set.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

vi.mock("../../src/services/pushEventService.js", async () => ({
  ...(await vi.importActual("../../src/services/pushEventService.js")),
  notifyEvent: vi.fn().mockResolvedValue({ sent: 0 }),
}));

const { initTenantModels } = await import("../../src/models/index.js");
const { up: badgeMigration, down: badgeDown } = await import("../../migrations/tenant/20261226000100-customer-badge.js");
const { evaluateCustomers, flushScheduledTierEvaluations } = await import("../../src/modules/tiers/index.js");
const { getAllCustomers } = await import("../../src/services/customerService.js");
const { getOpenInvoices, getReturnsDueToday } = await import("../../src/services/dashboardService.js");
const { cancelPayment } = await import("../../src/services/paymentCancelService.js");
const reviews = await import("../../src/services/invoiceReviewService.js");

const NOW = new Date();
const daysAgo = (n) => new Date(NOW.getTime() - n * 86400000);

describe.skipIf(!DB_URL)("customer badge on real MySQL", () => {
  let sequelize, models, user, n = 0;
  const people = {};

  const person = async (key, extra = {}) => {
    n += 1;
    people[key] = await models.Customer.create({
      customer_type: "Individual", nic_number: `BADGE-${n}`, first_name: "Badge", last_name: key,
      phone_number: `+9477100${String(n).padStart(4, "0")}`, ...extra,
    });
    return people[key].customer_id;
  };
  const bill = async (customer_id, { total, paid = total, at = daysAgo(5), status = "Completed", ...rest }) => {
    const inv = await models.Invoice.create({
      customer_id, issued_by_user_id: user.user_id, number_of_days_of_the_bill: 1, issued_date: at,
      total_amount: total, sub_total: total, status, ...rest,
    });
    if (paid) {
      inv.pay = await models.Payment.create({ invoice_id: inv.invoice_id, payment_amount: paid, method: "Cash", payment_date: at, received_by_user_id: user.user_id });
    }
    return inv;
  };
  const read = async (key) => {
    const { customers } = await getAllCustomers(models, { search: people[key].phone_number, skip_count: "true", limit: 5 });
    return customers.find((c) => c.customer_id === people[key].customer_id);
  };

  beforeAll(async () => {
    sequelize = await openTestDb("badge");
    models = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 1");
    const context = sequelize.getQueryInterface();
    await badgeDown({ context });
    await badgeMigration({ context });
    await badgeMigration({ context });
    user = await models.User.create({ username: "badge", email: "badge@synthetic.test", password_hash: "x", first_name: "T", last_name: "U", nic_no: "B-1", is_active: true });
    await models.TenantConfig.create({ business_display_name: "Test hire", timezone: "Asia/Colombo" });

    const often = await person("often");
    for (let i = 0; i < 6; i += 1) await bill(often, { total: 800, at: daysAgo(3 + i * 4) });

    const split = await person("split"); // one job, five bills, same shop day
    const morning = new Date(`${daysAgo(6).toISOString().slice(0, 10)}T04:00:00Z`);
    for (let i = 0; i < 5; i += 1) await bill(split, { total: 300, at: new Date(morning.getTime() + i * 60000) });

    await bill(await person("huge"), { total: 60000 });

    const old = await person("quiet"); // good a year ago
    for (let i = 0; i < 4; i += 1) await bill(old, { total: 10000, at: daysAgo(300 + i) });

    const owes = await person("owes");
    await bill(owes, { total: 5000, paid: 1000, status: "PendingPayment" });
    await bill(owes, { total: 3000, paid: 0, status: "Active", at: daysAgo(4) });

    const discount = await person("discount");
    await bill(discount, { total: 1000, discount_amount: 20000 });

    const refund = await person("refund");
    const r = await bill(refund, { total: 1000, paid: 3000 });
    await models.Payment.create({ invoice_id: r.invoice_id, payment_amount: -2000, method: "Cash", payment_date: daysAgo(4), received_by_user_id: user.user_id });

    const breaks = await person("breaks");
    const eq = await models.Equipment.create({ equipment_name: "Badge mixer", rental_price: 100, daily_rental_rate: 100, total_qty: 5, available_qty: 5 }).catch(() => null);
    for (let i = 0; i < 2; i += 1) {
      const b = await bill(breaks, { total: 1000, at: daysAgo(8 + i) });
      await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
      await models.DefectLog.create({ equipment_id: eq?.equipment_id ?? 1, reported_on_invoice_id: b.invoice_id, defective_quantity: 1, pending_quantity: 1, defect_description: "x", reported_date: daysAgo(7) });
      await sequelize.query("SET FOREIGN_KEY_CHECKS = 1");
    }
    await person("fresh");
    const bad = await person("blocked", { status: "Blacklisted" });
    for (let i = 0; i < 4; i += 1) await bill(bad, { total: 9000, at: daysAgo(3 + i) });

    await evaluateCustomers(models, "all");
  }, 120000);

  afterAll(async () => { await sequelize?.close(); });

  it("a customer who comes often but pays little is Regular", async () => {
    expect(await read("often")).toMatchObject({ tier_key: "regular", tier_metric_value: 108, tier_bill_count: 6, lifetime_paid: 4800, lifetime_visits: 6 });
  });
  it("many bills on one day are one visit", async () => {
    expect(await read("split")).toMatchObject({ tier_metric_value: 25, tier_bill_count: 1, lifetime_visits: 1, lifetime_paid: 1500 });
  });
  it("one huge bill does not make a Key customer", async () => {
    expect(await read("huge")).toMatchObject({ tier_key: "regular", tier_metric_value: 610 });
  });
  it("a customer who went quiet keeps the lifetime money but not the level", async () => {
    expect(await read("quiet")).toMatchObject({ tier_key: "new", tier_metric_value: 0, lifetime_paid: 40000, lifetime_visits: 4 });
  });
  it("unpaid visits earn no visit points, and only money on returned machines is marked as owed", async () => {
    expect(await read("owes")).toMatchObject({ tier_metric_value: 10, tier_bill_count: 0, lifetime_visits: 2, lifetime_paid: 1000, returned_owed: 4000 });
  });
  it("discounts and refunded money earn nothing", async () => {
    expect((await read("discount")).tier_metric_value).toBe(20);
    expect(await read("refund")).toMatchObject({ lifetime_paid: 1000, tier_metric_value: 20 });
  });
  it("warns about broken machines, and gives a blocked customer the bottom level", async () => {
    expect(await read("breaks")).toMatchObject({ damage_bills: 2, damage_warning: true });
    expect(await read("blocked")).toMatchObject({ status: "Blacklisted", tier_key: "new", lifetime_paid: 36000 });
  });
  it("a new customer has zeroes and is not rated yet; a real rating changes that", async () => {
    expect(await read("fresh")).toMatchObject({ lifetime_paid: 0, lifetime_visits: 0, is_rated: false, tier_key: "new" });
    const inv = await models.Invoice.findOne({ where: { customer_id: people.often.customer_id } });
    expect((await read("often")).is_rated).toBe(false);
    await reviews.create(models, inv.invoice_id, { rating: 5 }, user.user_id);
    await flushScheduledTierEvaluations();
    expect((await read("often")).is_rated).toBe(true);
  });
  it("cancelling a payment takes it out of the lifetime money", async () => {
    const id = await person("cancel");
    const inv = await bill(id, { total: 5000, status: "Active" });
    await evaluateCustomers(models, [id]);
    expect((await read("cancel")).lifetime_paid).toBe(5000);
    await cancelPayment(models, inv.invoice_id, inv.pay.payment_id, { reason: { key: "other", note: "typed wrong" } }, user.user_id);
    await flushScheduledTierEvaluations();
    expect((await read("cancel")).lifetime_paid).toBe(0);
  });
  it("a second run changes nothing", async () => {
    await evaluateCustomers(models, "all");
    expect((await evaluateCustomers(models, "all")).updated).toBe(0);
  });
  it("dashboard rows carry the badge", async () => {
    const { rows } = await getOpenInvoices(models, { view: "money", olderThanDays: 0 });
    const row = rows.find((r) => r.customer.customer_id === people.owes.customer_id);
    expect(row.customer.badge).toMatchObject({ status: "Active", tier_key: "new", returned_owed: 4000, lifetime_paid: 1000 });
    expect((await getReturnsDueToday(models)).items).toEqual([]);
  });
});
