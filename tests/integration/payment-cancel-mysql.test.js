// Cancelling one payment and undoing it with an administrator's password, on a REAL MySQL.
// Skipped unless GG_TEST_MYSQL_URL is set (see mysqlTestDb.js).
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import bcrypt from "bcrypt";
import { initTenantModels } from "../../src/models/index.js";
import * as invoices from "../../src/services/invoiceService.js";
import { cancelPayment, restorePayment } from "../../src/services/paymentCancelService.js";
import { clearAdminPasswordLimiter } from "../../src/services/adminPasswordService.js";
import { deleteInvoice, restoreInvoice } from "../../src/services/invoiceDeletionService.js";
import { heldAdvances } from "../../src/services/cashLockerService.js";
import { up as migrate } from "../../migrations/tenant/20261225200000-payment-cancel-and-undo.js";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

const why = { key: "wrong_amount" };
const T = 60000;

describe.skipIf(!DB_URL)("cancel a payment and bring it back, real MySQL", () => {
  let sequelize, m, cashier, owner, customer, eq;

  const makeBill = (fees = {}) =>
    invoices.createDispatchInvoice(
      m,
      {
        customer_id: customer.customer_id,
        items: [{ equipment_id: eq.equipment_id, borrow_quantity: 1, borrow_date: today(), expected_return_date: today(), track_overdue: false, locked_base_price: 5000, locked_minimum_days: 1, locked_extra_daily_rate: 1000 }],
        fees,
      },
      cashier.user_id,
    );
  const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Colombo" });
  const pays = (id) => m.Payment.findAll({ where: { invoice_id: id }, order: [["payment_id", "ASC"]] });
  const view = async (id) => (await invoices.getInvoiceById(m, id)).toJSON();
  const wallet = async () => Number((await m.Customer.findByPk(customer.customer_id)).deposit_balance);
  const undo = (inv, pay, admin_password, userId = cashier.user_id, extra = {}) =>
    restorePayment(m, inv, pay, { admin_password }, userId, { shopKey: "t", ...extra });
  const code = (c) => expect.objectContaining({ code: c });

  beforeAll(async () => {
    sequelize = await openTestDb("paycancel");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 1");
    const adminRole = await m.Role.create({ role_name: "Administrator", hierarchy_level: 100 });
    const staffRole = await m.Role.create({ role_name: "Cashier", hierarchy_level: 10 });
    const user = async (name, role, pw, is_active = true) => {
      const u = await m.User.create({ username: name, email: `${name}@x.test`, password_hash: await bcrypt.hash(pw, 4), first_name: name, last_name: "T", nic_no: `N-${name}`, is_active });
      await u.setRoles([role]);
      return u;
    };
    owner = await user("owner", adminRole, "owner-pw");
    await user("second", adminRole, "second-pw");
    await user("gone", adminRole, "gone-pw", false);
    cashier = await user("cashier", staffRole, "cashier-pw");
    customer = await m.Customer.create({ nic_number: "1V", first_name: "A", last_name: "B", phone_number: "0770000001", deposit_balance: 3000 });
    const cat = await m.EquipmentCategory.create({ category_name: "c" });
    const wh = await m.Warehouse.create({ location_name: "w" });
    eq = await m.Equipment.create({ category_id: cat.category_id, warehouse_id: wh.warehouse_id, is_bulk_item: true, equipment_name: "Drill", total_owned_qty: 100, available_qty: 100, base_rental_price: 5000, minimum_rental_days: 1, extra_daily_rate: 1000 });
  }, T);
  beforeEach(() => clearAdminPasswordLimiter());
  afterAll(async () => { await sequelize?.close(); });

  it("the migration can run twice and adds the column and the event type", async () => {
    const qi = sequelize.getQueryInterface();
    await sequelize.query("ALTER TABLE PAYMENTS DROP COLUMN voided_by_user_id");
    await migrate({ context: qi });
    await migrate({ context: qi });
    expect(await qi.describeTable("PAYMENTS")).toHaveProperty("voided_by_user_id");
    expect((await qi.describeTable("ACTIVITY_EVENTS")).type.type).toContain("payment_restored");
  }, T);

  it("cancelling takes the money off the bill, keeps the record, and an admin password brings it back", async () => {
    const { invoice_id: id } = await makeBill({ advance: 2000, advance_payment_method: "Cash" });
    await invoices.addContinuousPayment(m, id, { amount: 1500, method: "Card" }, cashier.user_id);
    const [, second] = await pays(id);

    const res = await cancelPayment(m, id, second.payment_id, { reason: why }, cashier.user_id);
    expect(res).toMatchObject({ is_voided: true, total_paid: 2000, amount: 1500 });

    const seen = await view(id);
    expect(seen.Payments.map((p) => Number(p.payment_amount))).toEqual([2000]);
    expect(seen.CancelledPayments).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(seen)).CancelledPayments[0]).toMatchObject({ payment_id: second.payment_id, is_voided: true, voided_by_user_id: cashier.user_id });
    const trace = seen.InvoiceTraces.find((x) => x.event_action === "PAYMENT_CANCELLED");
    expect(trace.actor_user_id).toBe(cashier.user_id);
    expect(trace.comments).toContain("Wrong amount");

    const back = await undo(id, second.payment_id, "second-pw");
    expect(back).toMatchObject({ is_voided: false, total_paid: 3500, approved_by: "second T" });
    const after = await view(id);
    expect(after.Payments).toHaveLength(2);
    expect(after.CancelledPayments).toHaveLength(0);
    const ev = await m.ActivityEvent.findOne({ where: { invoice_id: id, type: "payment_restored" } });
    expect(ev.risk).toBe("high");
    // the password is written nowhere
    const all = JSON.stringify([await m.InvoiceTrace.findAll(), await m.ActivityEvent.findAll()]);
    expect(all).not.toContain("second-pw");
  }, T);

  it("needs a real reason; cannot cancel twice, or a payment of another bill", async () => {
    const a = await makeBill({ advance: 1000, advance_payment_method: "Cash" });
    const b = await makeBill({ advance: 1000, advance_payment_method: "Cash" });
    const [pa] = await pays(a.invoice_id);
    await expect(cancelPayment(m, a.invoice_id, pa.payment_id, {}, cashier.user_id)).rejects.toEqual(code("reason_required"));
    await expect(cancelPayment(m, b.invoice_id, pa.payment_id, { reason: why }, cashier.user_id)).rejects.toMatchObject({ statusCode: 404 });
    await cancelPayment(m, a.invoice_id, pa.payment_id, { reason: why }, cashier.user_id);
    await expect(cancelPayment(m, a.invoice_id, pa.payment_id, { reason: why }, cashier.user_id)).rejects.toEqual(code("payment_already_cancelled"));
  }, T);

  it("two people cancelling at once: only one succeeds and the wallet moves once", async () => {
    const start = await wallet();
    const { invoice_id: id } = await makeBill({ advance: 1000, advance_payment_method: "WalletDeposit" });
    const [p] = await pays(id);
    expect(await wallet()).toBe(start - 1000);
    const done = await Promise.allSettled([1, 2, 3].map(() => cancelPayment(m, id, p.payment_id, { reason: why }, cashier.user_id)));
    expect(done.filter((d) => d.status === "fulfilled")).toHaveLength(1);
    expect(await wallet()).toBe(start);
    await undo(id, p.payment_id, "owner-pw");
    expect(await wallet()).toBe(start - 1000);
  }, T);

  it("will not bring wallet money back when the wallet has been spent", async () => {
    const { invoice_id: id } = await makeBill({ advance: 500, advance_payment_method: "WalletDeposit" });
    const [p] = await pays(id);
    await cancelPayment(m, id, p.payment_id, { reason: why }, cashier.user_id);
    const before = await wallet();
    await m.Customer.update({ deposit_balance: 100 }, { where: { customer_id: customer.customer_id } });
    await expect(undo(id, p.payment_id, "owner-pw")).rejects.toEqual(code("wallet_too_low"));
    expect(await wallet()).toBe(100);
    expect((await m.Payment.findByPk(p.payment_id)).is_voided).toBe(true);
    await m.Customer.update({ deposit_balance: before }, { where: { customer_id: customer.customer_id } });
  }, T);

  it("a cancelled advance is no longer cash held by the locker, and returns with the undo", async () => {
    const { invoice_id: id } = await makeBill({ advance: 2000, advance_payment_method: "Cash" });
    await invoices.addContinuousPayment(m, id, { amount: 700, method: "Cash" }, cashier.user_id);
    const [adv] = await pays(id);
    const held = async () => heldAdvances([await m.Invoice.findByPk(id, { include: [m.Payment, m.InvoiceLine, { model: m.Customer }] })]).reduce((s, h) => s + h.advance, 0);
    expect(await held()).toBe(2000);
    await cancelPayment(m, id, adv.payment_id, { reason: why }, cashier.user_id);
    expect(await held()).toBe(0);
    await undo(id, adv.payment_id, "owner-pw");
    expect(await held()).toBe(2000);
    expect(Number((await m.Invoice.findByPk(id)).advance_paid)).toBe(2000);
  }, T);

  it("refunds: the payment behind a refund stays until the refund is cancelled", async () => {
    const { invoice_id: id } = await makeBill({ advance: 2000, advance_payment_method: "Cash" });
    await invoices.addContinuousPayment(m, id, { amount: 500, method: "Cash", is_refund: true }, cashier.user_id);
    const [pay, refund] = await pays(id);
    await expect(cancelPayment(m, id, pay.payment_id, { reason: why }, cashier.user_id)).rejects.toEqual(code("refund_depends_on_payment"));
    expect(await cancelPayment(m, id, refund.payment_id, { reason: why }, cashier.user_id)).toMatchObject({ total_paid: 2000 });
    await cancelPayment(m, id, pay.payment_id, { reason: why }, cashier.user_id);
    await expect(undo(id, refund.payment_id, "owner-pw")).rejects.toEqual(code("refund_exceeds_paid"));
  }, T);

  it("refuses finished bills and settlement payments", async () => {
    const { invoice_id: id } = await makeBill({ advance: 2000, advance_payment_method: "Cash" });
    const [p] = await pays(id);
    await m.Invoice.update({ status: "Completed" }, { where: { invoice_id: id } });
    await expect(cancelPayment(m, id, p.payment_id, { reason: why }, cashier.user_id)).rejects.toEqual(code("invoice_completed"));
    await m.Invoice.update({ status: "Active" }, { where: { invoice_id: id } });
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await p.update({ settlement_id: 9 });
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 1");
    await expect(cancelPayment(m, id, p.payment_id, { reason: why }, cashier.user_id)).rejects.toEqual(code("payment_in_settlement"));
  }, T);

  it("only an active administrator's password works, and guessing is stopped", async () => {
    const { invoice_id: id } = await makeBill({ advance: 2000, advance_payment_method: "Cash" });
    const [p] = await pays(id);
    await cancelPayment(m, id, p.payment_id, { reason: why }, cashier.user_id);
    await expect(undo(id, p.payment_id, "")).rejects.toEqual(code("admin_password_required"));
    await expect(undo(id, p.payment_id, { $ne: null })).rejects.toEqual(code("admin_password_required"));
    for (const wrong of ["cashier-pw", "gone-pw"]) {
      await expect(undo(id, p.payment_id, wrong)).rejects.toMatchObject({ statusCode: 403, code: "admin_password_wrong" });
    }
    const burst = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => undo(id, p.payment_id, `guess-${i}`)));
    expect(burst.filter((b) => b.reason.code === "admin_password_wrong")).toHaveLength(3);
    // even the right password waits now, for this person only
    await expect(undo(id, p.payment_id, "owner-pw")).rejects.toMatchObject({ statusCode: 429 });
    await undo(id, p.payment_id, "owner-pw", cashier.user_id, { now: new Date(Date.now() + 11 * 60 * 1000) });
    await cancelPayment(m, id, p.payment_id, { reason: why }, cashier.user_id);
    await undo(id, p.payment_id, "owner-pw", owner.user_id);
    expect((await m.Payment.findByPk(p.payment_id)).is_voided).toBe(false);
  }, T);

  it("deleting and restoring the bill does not revive a payment staff had cancelled", async () => {
    const { invoice_id: id } = await makeBill({ advance: 2000, advance_payment_method: "Cash" });
    await invoices.addContinuousPayment(m, id, { amount: 300, method: "Cash" }, cashier.user_id);
    const [, wrong] = await pays(id);
    await cancelPayment(m, id, wrong.payment_id, { reason: why }, cashier.user_id);
    const admin = { userId: owner.user_id, permissions: new Set(["*"]) };
    await deleteInvoice(m, id, admin, { reason: "Duplicate invoice" });
    await expect(undo(id, wrong.payment_id, "owner-pw")).rejects.toMatchObject({ statusCode: 404 });
    await restoreInvoice(m, id, admin);
    expect((await pays(id)).map((p) => p.is_voided)).toEqual([false, true]);
  }, T);

  it("bill lists count only valid payments and still show bills with none", async () => {
    const { invoice_id: id } = await makeBill({ advance: 2000, advance_payment_method: "Cash" });
    const [p] = await pays(id);
    await cancelPayment(m, id, p.payment_id, { reason: why }, cashier.user_id);
    const { getCustomerInvoices } = await import("../../src/services/customerService.js");
    const list = await getCustomerInvoices(m, customer.customer_id);
    const rows = Array.isArray(list) ? list : list.invoices || list.rows || list.data;
    const row = rows.map((r) => (r.toJSON ? r.toJSON() : r)).find((r) => r.invoice_id === id);
    expect(row).toBeTruthy();
    expect(row.Payments || []).toHaveLength(0);
  }, T);
});
