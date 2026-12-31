// Hardware typed on a rental bill: the customer pays for it, the rental accounts never see it.
// On a REAL MySQL; skipped unless GG_TEST_MYSQL_URL is set (see mysqlTestDb.js).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

const { initTenantModels } = await import("../../src/models/index.js");
const { getKPIs } = await import("../../src/services/dashboardService.js");
const { getDailyCashFlow } = await import("../../src/services/reportService.js");
const { getChartData, getFilteredInvoices, getFilteredPayments, getTransactionJournal } = await import("../../src/services/accountingService.js");
const { cleanHardwareItems, getHardwareAccounts, splitPayments } = await import("../../src/services/hardwareItemsService.js");
const { cancelPayment } = await import("../../src/services/paymentCancelService.js");
const { createDispatchInvoice, processReturn, addContinuousPayment, updateInvoiceFees } = await import("../../src/services/invoiceService.js");

const T = 60000;
const tenantTz = "Asia/Colombo";
const today = new Date().toLocaleDateString("en-CA", { timeZone: tenantTz });
const range = { dateFrom: today, dateTo: today, tenantTz };

describe("hardware items, the sums", () => {
  it("pays hardware first and gives it back last", () => {
    expect(splitPayments(300, [200, 500, 100])).toEqual([200, 100, 0]);
    expect(splitPayments(300, [1000, -800, -200])).toEqual([300, -100, -200]);
    expect(splitPayments(0.3, [0.1, 0.1, 0.1])).toEqual([0.1, 0.1, 0.1]);
  });
  it("needs a name and an amount", () => {
    expect(cleanHardwareItems([{ name: " Bolt ", amount: "250.555" }])).toEqual({ items: [{ name: "Bolt", amount: 250.56 }], total: 250.56 });
    expect(cleanHardwareItems(undefined)).toEqual({ items: [], total: 0 });
    for (const bad of [[{ name: "", amount: 5 }], [{ name: "x", amount: 0 }], [{ name: "x", amount: -5 }], [{ name: "x", amount: "a" }], "x", Array(31).fill({ name: "x", amount: 1 })])
      expect(() => cleanHardwareItems(bad)).toThrow();
  });
});

describe.skipIf(!DB_URL)("hardware items on a bill, real MySQL", () => {
  let sequelize, m, user, ann, machine, inv;
  const items = () => [{ equipment_id: machine.equipment_id, borrow_quantity: 1, borrow_date: today, expected_return_date: today, track_overdue: false, locked_base_price: 5000, locked_minimum_days: 1, locked_extra_daily_rate: 1000 }];
  const parts = async (id) => (await m.Payment.findAll({ where: { invoice_id: id, is_voided: false }, order: ["payment_id"], raw: true })).map((p) => Number(p.hardware_amount));
  const received = async () => (await getKPIs(m, { startDate: today, endDate: today, tenantTz })).totalRevenue;

  beforeAll(async () => {
    sequelize = await openTestDb("hardware_items");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    user = await m.User.create({ username: "cashier", email: "c@x.test", password_hash: "x", first_name: "C", last_name: "T", nic_no: "N1", is_active: true });
    ann = await m.Customer.create({ nic_number: "1V", first_name: "Ann", last_name: "A", phone_number: "0770000001" });
    const cat = await m.EquipmentCategory.create({ category_name: "c" });
    const wh = await m.Warehouse.create({ location_name: "w" });
    machine = await m.Equipment.create({ category_id: cat.category_id, warehouse_id: wh.warehouse_id, is_bulk_item: true, equipment_name: "Drill", total_owned_qty: 100, available_qty: 100, base_rental_price: 5000, minimum_rental_days: 1, extra_daily_rate: 1000 });
  }, T);
  afterAll(() => sequelize?.close());

  it("adds the amounts to the bill, and the discount only takes from the rental", async () => {
    inv = await createDispatchInvoice(
      m,
      { customer_id: ann.customer_id, items: items(), hardware_items: [{ name: "Cutting disc", amount: 700 }, { name: "Drill bit", amount: 300 }], fees: { advance: 1500, transport: 200 } },
      user.user_id,
    );
    const saved = await m.Invoice.findByPk(inv.invoice_id);
    expect(Number(saved.total_amount)).toBe(6200);
    expect(Number(saved.sub_total)).toBe(5000);
    expect(Number(saved.hardware_total)).toBe(1000);
    expect(saved.toJSON().hardware_items).toEqual([{ name: "Cutting disc", amount: 700 }, { name: "Drill bit", amount: 300 }]);
    expect(await parts(inv.invoice_id)).toEqual([1000]);
    await expect(updateInvoiceFees(m, inv.invoice_id, { transport_fee: 200, discount_amount: 5201, discount_reason: { key: "other", note: "x y z" } }, user.user_id)).rejects.toThrow(/discount cannot be larger/);
  });

  it("rejects hardware without a machine", async () => {
    await expect(createDispatchInvoice(m, { customer_id: ann.customer_id, items: [], hardware_items: [{ name: "x", amount: 5 }] }, user.user_id)).rejects.toThrow();
  });

  it("leaves it out of every rental number and shows it on its own", async () => {
    expect(await received()).toBe(500);
    const list = await getFilteredInvoices(m, range);
    expect(list.rows[0]).toMatchObject({ total_amount: 5200, total_paid: 500, outstanding: 4700 });
    expect(list.summary).toMatchObject({ received: 500, total_paid: 500, total_amount: 5200, outstanding: 4700 });
    const pays = await getFilteredPayments(m, range);
    expect(pays.rows[0].payment_amount).toBe(500);
    expect(pays.summary.received).toBe(500);
    const journal = await getTransactionJournal(m, range);
    expect(Number((journal.rows ?? journal.transactions)[0].amount)).toBe(500);
    const charts = await getChartData(m, range);
    expect(Number(charts.paymentsByMethod[0].value)).toBe(500);
    expect(Number(charts.invoicesByStatus[0].value)).toBe(5200);
    expect((await getDailyCashFlow(m, { date: today, tenantTz })).totals).toMatchObject({ totalNet: 500, hardware: 1000 });

    const hw = await getHardwareAccounts(m, range);
    expect(hw.summary).toEqual({ sold: 1000, received: 1000, to_collect: 0 });
    expect(hw.totalCount).toBe(1);
    expect(hw.rows[0]).toMatchObject({ hardware_total: 1000, hardware_paid: 1000, hardware_items: [{ name: "Cutting disc" }, { name: "Drill bit" }] });
    expect((await getHardwareAccounts(m, { ...range, search: "Ann" })).totalCount).toBe(1);
    expect((await getHardwareAccounts(m, { ...range, search: "nobody" })).totalCount).toBe(0);
  });

  it("shares again when a payment is cancelled or put back, and hides a payment that was only hardware", async () => {
    const two = await createDispatchInvoice(m, { customer_id: ann.customer_id, items: items(), hardware_items: [{ name: "Bolt", amount: 400 }], fees: { advance: 400 } }, user.user_id);
    await addContinuousPayment(m, two.invoice_id, { amount: 1000, method: "Cash" }, user.user_id);
    expect(await parts(two.invoice_id)).toEqual([400, 0]);
    expect((await getFilteredPayments(m, range)).totalCount).toBe(2);
    const [first] = await m.Payment.findAll({ where: { invoice_id: two.invoice_id }, order: ["payment_id"] });
    await cancelPayment(m, two.invoice_id, first.payment_id, { reason: { key: "other", note: "typed twice" } }, user.user_id);
    expect(await parts(two.invoice_id)).toEqual([400]);
    expect(await received()).toBe(500 + 600);
    await (await m.Payment.findByPk(first.payment_id)).update({ is_voided: false });
    expect(await parts(two.invoice_id)).toEqual([400, 0]);
    expect(await received()).toBe(500 + 1000);
  });

  it("keeps the hardware in the total when the machine comes back", async () => {
    const lines = await m.InvoiceLine.findAll({ where: { invoice_id: inv.invoice_id } });
    await processReturn(m, { invoice_id: inv.invoice_id, returned_items: [{ line_id: lines[0].line_id, good_qty: 1, defective_qty: 0 }], final_payment_amount: 4700, payment_method: "Cash" }, user.user_id);
    const saved = await m.Invoice.findByPk(inv.invoice_id);
    expect(Number(saved.total_amount)).toBe(6200);
    expect(await parts(inv.invoice_id)).toEqual([1000, 0]);
  });
});
