// "Machines working" for the last 7 days, on a REAL MySQL. Skipped unless GG_TEST_MYSQL_URL is set.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { initTenantModels } from "../../src/models/index.js";
import { getUtilizationSparkline } from "../../src/services/dashboardService.js";
import { processReturn } from "../../src/services/invoiceService.js";
import { tenantNDaysAgoYmd } from "../../src/utils/dateRange.js";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

const T = 60000;
const ago = (n) => tenantNDaysAgoYmd("Asia/Colombo", n);

describe.skipIf(!DB_URL)("machines working per day, real MySQL", () => {
  let sequelize, m, user, customer, wh, wh2, cat;

  const machine = (total_owned_qty = 10, extra = {}) =>
    m.Equipment.create({ category_id: cat.category_id, warehouse_id: wh.warehouse_id, is_bulk_item: true, equipment_name: "Drill", total_owned_qty, available_qty: 0, rented_qty: total_owned_qty, base_rental_price: 100, minimum_rental_days: 1, extra_daily_rate: 100, ...extra });
  const line = async (eq, fields, bill = {}) => {
    const inv = await m.Invoice.create({ customer_id: customer.customer_id, issued_by_user_id: user.user_id, total_amount: 100, sub_total: 100, advance_paid: 0, number_of_days_of_the_bill: 1, status: "Active", issued_date: new Date(`${fields.borrow_date}T04:00:00Z`), ...bill });
    return m.InvoiceLine.create({ invoice_id: inv.invoice_id, equipment_id: eq.equipment_id, expected_return_date: fields.borrow_date, borrow_quantity: 1, locked_base_price: 100, locked_minimum_days: 1, locked_extra_daily_rate: 100, line_total_amount: 100, ...fields });
  };
  const week = async (opts) => (await getUtilizationSparkline(m, opts)).sparklineData.map((d) => d.rented);

  beforeAll(async () => {
    sequelize = await openTestDb("fleetuse");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    user = await m.User.create({ username: "u", email: "u@x.test", password_hash: "x", first_name: "U", last_name: "T", nic_no: "N", is_active: true });
    customer = await m.Customer.create({ nic_number: "1V", first_name: "A", last_name: "B", phone_number: "0770000001" });
    cat = await m.EquipmentCategory.create({ category_name: "c" });
    wh = await m.Warehouse.create({ location_name: "w" });
    wh2 = await m.Warehouse.create({ location_name: "w2" });
  }, T);
  beforeEach(async () => {
    for (const t of ["DEFECT_LOGS", "INVOICE_TRACE", "INVOICE_LINES", "INVOICES", "EQUIPMENT"]) await sequelize.query(`DELETE FROM ${t}`);
  });
  afterAll(async () => { await sequelize?.close(); });

  it("an empty shop is zero of zero", async () => {
    expect(await getUtilizationSparkline(m)).toMatchObject({ totalOwned: 0, currentRate: 0 });
  });

  it("counts a finished rental on the days it was out, the return day included", async () => {
    await line(await machine(), { borrow_date: ago(4), actual_return_date: ago(2), good_returned_qty: 1, line_status: "Returned" });
    expect(await week()).toEqual([0, 0, 1, 1, 1, 0, 0]);
  });

  it("counts a late machine that is still out, and a rental from before the week", async () => {
    const eq = await machine();
    await line(eq, { borrow_date: ago(3), expected_return_date: ago(2), track_overdue: true });
    await line(eq, { borrow_date: ago(30), expected_return_date: ago(20), borrow_quantity: 2 });
    expect(await week()).toEqual([2, 2, 2, 3, 3, 3, 3]);
  });

  it("follows a line that comes back in parts, through the real return", async () => {
    const eq = await machine();
    const l = await line(eq, { borrow_date: ago(5), expected_return_date: ago(0), borrow_quantity: 5 });
    const back = (day, good_qty, defective_qty = 0) =>
      processReturn(m, { invoice_id: l.invoice_id, // The app sends the chosen day with each line, and the trace keeps it.
        lines_returned: [{ line_id: l.line_id, good_qty, defective_qty, actual_return_date: day }], actual_return_date: day, final_payment_amount: 0, date_reason: { key: "other", note: "typed later" } }, user.user_id);
    await back(ago(4), 2);
    await back(ago(2), 1, 1);
    expect(await week()).toEqual([0, 5, 5, 3, 3, 1, 1]);
  }, T);

  it("uses the return day chosen on the Settle page", async () => {
    const l = await line(await machine(), { borrow_date: ago(5), actual_return_date: ago(1), borrow_quantity: 3, good_returned_qty: 3, line_status: "Returned" });
    const settle = async (n, good_qty) => {
      const s = await m.CustomerSettlement.create({ customer_id: customer.customer_id, settled_at: new Date(), entered_at: new Date(), user_id: user.user_id, return_date: new Date(`${ago(n)}T06:00:00Z`) });
      await m.InvoiceTrace.create({ invoice_id: l.invoice_id, event_category: "SETTLEMENT", event_action: "RETURN_PROCESSED", state_payload: { lines_returned: [{ line_id: l.line_id, good_qty, defective_qty: 0 }], settlement_id: s.settlement_id } });
    };
    await settle(4, 2);
    await settle(1, 1);
    expect(await week()).toEqual([0, 3, 3, 1, 1, 1, 0]);
  });

  it("today is what is out now: a machine back today no longer counts", async () => {
    await line(await machine(), { borrow_date: ago(1), actual_return_date: ago(0), good_returned_qty: 1, line_status: "Returned" });
    expect(await week()).toEqual([0, 0, 0, 0, 0, 1, 0]);
  });

  it("never shows more of a machine than the shop owns", async () => {
    const eq = await machine(1);
    await line(eq, { borrow_date: ago(3), actual_return_date: ago(2), good_returned_qty: 1, line_status: "Returned" });
    await line(eq, { borrow_date: ago(2), actual_return_date: ago(1), good_returned_qty: 1, line_status: "Returned" });
    expect(await week()).toEqual([0, 0, 0, 1, 1, 1, 0]);
  });

  it("leaves out deleted bills, archived machines and other depots", async () => {
    const eq = await machine();
    await line(eq, { borrow_date: ago(3) }, { is_deleted: true });
    await line(await machine(5, { is_archived: true }), { borrow_date: ago(3) });
    await line(await machine(5, { warehouse_id: wh2.warehouse_id }), { borrow_date: ago(1) });
    expect(await week()).toEqual([0, 0, 0, 0, 0, 1, 1]);
    expect(await week({ warehouseId: wh.warehouse_id })).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });
});
