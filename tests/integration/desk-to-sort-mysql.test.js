// The approval desk's "to sort" list and its three actions, on a REAL MySQL (a mocked model accepts
// columns that do not exist). Skipped unless GG_TEST_MYSQL_URL is set.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { initTenantModels } from "../../src/models/index.js";
import { getApprovalDesk } from "../../src/modules/retail/approvalService.js";
import {
  createAndLinkUnlistedSaleLines,
  linkUnlistedSaleLines,
  markUnlistedOneOff,
} from "../../src/modules/retail/sales/saleLinesService.js";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

const T = 60000;

describe.skipIf(!DB_URL)("approval desk: items to sort, real MySQL", () => {
  let sequelize, m, user, customer, wh, cat;

  const sold = async (description, fields = {}) => {
    const inv = await m.Invoice.create({ customer_id: customer.customer_id, issued_by_user_id: user.user_id, total_amount: 700, sub_total: 700, advance_paid: 700, number_of_days_of_the_bill: 0, status: "Completed", issued_date: new Date("2026-12-20T04:00:00Z") });
    return m.InvoiceSaleLine.create({ invoice_id: inv.invoice_id, line_kind: "unlisted", description, warehouse_id: wh.warehouse_id, qty: 2, base_qty: 2, unit_price: 350, line_total: 700, ...fields });
  };
  const list = async () => JSON.parse(JSON.stringify(await getApprovalDesk(m, { tab: "to_sort" })));
  const onHand = async (product_id) => Number((await m.RetailStockLevel.findOne({ where: { product_id } }))?.qty_on_hand ?? 0);
  const item = (name) => ({ name, category_id: cat.category_id, sell_price: 350, avg_cost: 200, tracking: "counted" });

  beforeAll(async () => {
    sequelize = await openTestDb("desksort");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    user = await m.User.create({ username: "u", email: "u@x.test", password_hash: "x", first_name: "U", last_name: "T", nic_no: "N", is_active: true });
    customer = await m.Customer.create({ nic_number: "1V", first_name: "A", last_name: "B", phone_number: "0770000001" });
    wh = await m.Warehouse.create({ location_name: "w" });
    cat = await m.RetailCategory.create({ name: "Fittings" });
  }, T);
  beforeEach(async () => {
    for (const t of ["INVOICE_SALE_LINES", "INVOICES"]) await sequelize.query(`DELETE FROM ${t}`);
  });
  afterAll(async () => { await sequelize?.close(); });

  it("lists unlisted items with their bill, and leaves out sorted and voided ones", async () => {
    const line = await sold("Brass valve");
    await sold("Sorted already", { sorted_at: new Date() });
    await sold("From a deleted bill", { status: "voided" });
    const desk = await list();
    expect(desk.total).toBe(1);
    expect(desk.items[0]).toMatchObject({ description: "Brass valve", Invoice: { invoice_id: line.invoice_id, issued_date: "2026-12-20T04:00:00.000Z" } });
  });

  it("one-off takes the item off the list", async () => {
    const line = await sold("Scrap");
    await markUnlistedOneOff(m, { saleLineIds: [line.sale_line_id], userId: user.user_id });
    expect((await list()).total).toBe(0);
  });

  it("creating the item takes the sold pieces from its opening stock, and a later one can be linked", async () => {
    const first = await sold("Flange");
    const { product } = await createAndLinkUnlistedSaleLines(m, { saleLineIds: [first.sale_line_id], productPayload: item("Flange"), openingQty: 10, openingCost: 200, warehouseId: wh.warehouse_id, userId: user.user_id });
    expect(await onHand(product.product_id)).toBe(8);

    const second = await sold("flange");
    await linkUnlistedSaleLines(m, { saleLineIds: [second.sale_line_id], productId: product.product_id, userId: user.user_id });
    expect(await onHand(product.product_id)).toBe(6);
    expect((await list()).total).toBe(0);
  }, T);
});
