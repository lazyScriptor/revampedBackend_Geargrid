// A machine back before its return date: with the shop's switch on, only the days used are charged.
// Real MySQL, the clock moved by hand.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";
import { earlyReturnCredit } from "../../src/utils/rentalDays.js";

const { initTenantModels } = await import("../../src/models/index.js");
const { addContinuousPayment, completeInvoice, createDispatchInvoice, previewReturn, processReturn, updateInvoiceFees } = await import("../../src/services/invoiceService.js");
const { previewSettlement, saveSettlement } = await import("../../src/services/customerSettlementService.js");
const { getRentalDaySettings, saveRentalDaySettings } = await import("../../src/services/rentalDaySettingsService.js");
const { buildEventSentence } = await import("../../src/services/activityService.js");

const at = (day, time = "15:32") => new Date(`${day}T${time}:00+05:30`);
const OUT = "2026-12-31";
const price = { locked_base_price: 600, locked_minimum_days: 3, locked_extra_daily_rate: 150 };
const line = { borrow_date: OUT, expected_return_date: "2027-01-06", track_overdue: true, ...price };
const credit = (back, over = {}) => earlyReturnCredit({ ...line, ...over }, at(OUT), back, new Date(back.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10));

describe("unused days, the sums", () => {
  it("keeps the first price whole and takes off only the days after it", () => {
    expect(credit(at("2027-01-02"))).toEqual({ agreed_days: 6, used_days: 2, credit: 450 });
    expect(credit(at("2027-01-04"))).toEqual({ agreed_days: 6, used_days: 4, credit: 300 });
    expect(credit(at(OUT, "16:00")).used_days).toBe(1);
  });
  it("past 24 hours is the next day, and the shop's grace counts", () => {
    expect(credit(at("2027-01-04", "17:00"))).toMatchObject({ used_days: 5, credit: 150 });
    expect(credit(at("2027-01-04", "17:00"), { locked_day_grace_minutes: 120 })).toMatchObject({ used_days: 4, credit: 300 });
  });
  it("26 hours is still one day: 11 pm to half past midnight two dates later", () => {
    const late = { ...line, expected_return_date: "2027-01-04", locked_base_price: 500, locked_minimum_days: 1, locked_extra_daily_rate: 500 };
    const used = (grace) => earlyReturnCredit({ ...late, locked_day_grace_minutes: grace }, at(OUT, "23:00"), at("2027-01-02", "00:30"), "2027-01-02").used_days;
    expect([used(120), used(0)]).toEqual([1, 2]);
  });
  it("with no time known, counts by the calendar", () => {
    expect(earlyReturnCredit(line, at(OUT), new Date("2027-01-03"), "2027-01-03").used_days).toBe(3);
  });
  it("gives nothing on the day, after it, or when no return date was given", () => {
    for (const d of ["2027-01-06", "2027-01-09"]) expect(credit(at(d, "08:00")).credit).toBe(0);
    expect(credit(at("2027-01-02"), { expected_return_date: OUT, track_overdue: false }).credit).toBe(0);
  });
  it("a plain daily price: 7 days at 500, back after 2", () => {
    expect(credit(at("2027-01-02"), { expected_return_date: "2027-01-07", locked_base_price: 500, locked_minimum_days: 1, locked_extra_daily_rate: 500 })).toEqual({ agreed_days: 7, used_days: 2, credit: 2500 });
  });
});

describe.skipIf(!DB_URL)("machines back early, real MySQL", () => {
  let sequelize, m, user, ann, machine, other;
  const bill = async ({ qty = 1, paid = 1050, fees = {}, item = {}, customer = ann, ...rest } = {}) => {
    vi.setSystemTime(at(OUT));
    const inv = await createDispatchInvoice(m, {
      customer_id: customer.customer_id,
      items: [{ equipment_id: machine.equipment_id, borrow_quantity: qty, ...line, ...item }],
      fees: { advance: paid, ...fees },
      ...rest,
    }, user.user_id);
    vi.setSystemTime(at("2027-01-02"));
    return { id: inv.invoice_id, line: await m.InvoiceLine.findOne({ where: { invoice_id: inv.invoice_id } }) };
  };
  const back = (b, qty = 1, extra = {}) =>
    processReturn(m, { invoice_id: b.id, final_payment_amount: 0, lines_returned: [{ line_id: b.line.line_id, good_qty: qty, defective_qty: 0 }], ...extra }, user.user_id);
  const read = async (b) => {
    const i = await m.Invoice.findByPk(b.id);
    const l = await m.InvoiceLine.findByPk(b.line.line_id);
    return { total: Number(i.total_amount), sub: Number(i.getDataValue("sub_total")), rental: Number(i.rental_total), line: Number(l.line_total_amount), status: i.status };
  };

  beforeAll(async () => {
    sequelize = await openTestDb("early_return");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    user = await m.User.create({ username: "cashier", email: "c@x.test", password_hash: "x", first_name: "C", last_name: "T", is_active: true });
    ann = await m.Customer.create({ nic_number: "1V", first_name: "Ann", last_name: "A", phone_number: "0770000001" });
    const cat = await m.EquipmentCategory.create({ category_name: "c" });
    const wh = await m.Warehouse.create({ location_name: "w" });
    const make = (equipment_name) => m.Equipment.create({ category_id: cat.category_id, warehouse_id: wh.warehouse_id, is_bulk_item: true, equipment_name, total_owned_qty: 900, available_qty: 900, base_rental_price: 600, minimum_rental_days: 3, extra_daily_rate: 150 });
    machine = await make("Castor");
    other = await make("Jack");
    vi.useFakeTimers({ toFake: ["Date"] });
  }, 60000);
  beforeEach(() => saveRentalDaySettings(m, { only_days_used: true }));
  afterAll(async () => { vi.useRealTimers(); await sequelize?.close(); });

  it("the switch and the day length are saved without touching each other, off by default", async () => {
    await saveRentalDaySettings(m, { grace_minutes: 120 });
    expect(await getRentalDaySettings(m)).toMatchObject({ grace_minutes: 120, only_days_used: true });
    await saveRentalDaySettings(m, { grace_minutes: 0 });
    await saveRentalDaySettings(m, { only_days_used: false });
    expect(await getRentalDaySettings(m)).toMatchObject({ grace_minutes: 0, only_days_used: false });
    expect(await getRentalDaySettings({})).toMatchObject({ only_days_used: false });
    await expect(saveRentalDaySettings(m, { only_days_used: "yes" })).rejects.toThrow();
  });

  it("switched off: all the agreed days, as before", async () => {
    await saveRentalDaySettings(m, { only_days_used: false });
    const b = await bill();
    await back(b);
    expect(await read(b)).toMatchObject({ total: 1050, sub: 1050, line: 1050 });
  });

  it("takes the unused days off, and closes only after the money is given back", async () => {
    const b = await bill();
    await back(b);
    expect(await read(b)).toEqual({ total: 600, sub: 600, rental: 600, line: 600, status: "PendingPayment" });
    await expect(completeInvoice(m, b.id, {}, user.user_id)).rejects.toThrow("450");
    await addContinuousPayment(m, b.id, { amount: 450, method: "Cash", is_refund: true, refund_reason: { key: "returned_early" } }, user.user_id);
    const told = await m.ActivityEvent.findOne({ where: { invoice_id: b.id, type: "refund" } });
    expect(JSON.stringify(told)).toContain("returned_early");
    await completeInvoice(m, b.id, {}, user.user_id);
    expect((await read(b)).status).toBe("Completed");
  });

  it("some now and some on time: only the early ones cost less", async () => {
    const b = await bill({ qty: 4, paid: 0 });
    expect((await read(b)).total).toBe(4200);
    await back(b, 1);
    expect(await read(b)).toMatchObject({ total: 3750, line: 3750, status: "Active" });
    vi.setSystemTime(at("2027-01-06", "10:00"));
    await back(b, 2);
    expect((await read(b)).total).toBe(3750);
    vi.setSystemTime(at("2027-01-08", "10:00"));
    await back(b, 1);
    expect(await read(b)).toMatchObject({ total: 4050, line: 4050 });
  });

  it("never takes from transport, hardware or a discount already given", async () => {
    const b = await bill({ paid: 0, fees: { transport: 300 }, hardware_items: [{ name: "Bolt", amount: 200 }] });
    await updateInvoiceFees(m, b.id, { discount_amount: 800, discount_reason: { key: "other", note: "x" } }, user.user_id);
    expect((await read(b)).total).toBe(750);
    await back(b);
    expect((await read(b)).total).toBe(500);
  });

  it("the return box's preview agrees, and a past day shows what it saves", async () => {
    const b = await bill();
    vi.setSystemTime(at("2027-01-05"));
    const ask = { actual_return_date: "2027-01-02", lines_returned: [{ line_id: b.line.line_id, good_qty: 1, defective_qty: 0, actual_return_date: "2027-01-02", actual_return_at: at("2027-01-02").toISOString() }] };
    expect(await previewReturn(m, b.id, ask)).toMatchObject({ early_credit: 450, rental_days_difference: 300, early_lines: [{ agreed_days: 6, used_days: 2, credit: 450 }] });
    await processReturn(m, { invoice_id: b.id, ...ask, date_reason: { key: "forgot_to_enter" } }, user.user_id);
    expect((await read(b)).total).toBe(600);
  });

  it("the time of the return counts, and a clock that runs ahead does not stop it", async () => {
    const timed = async (actual_return_at) => {
      const b = await bill({ paid: 0, item: { expected_return_date: "2027-01-07", locked_base_price: 500, locked_minimum_days: 1, locked_extra_daily_rate: 500 } });
      vi.setSystemTime(at("2027-01-02", "18:00"));
      await processReturn(m, { invoice_id: b.id, final_payment_amount: 0, actual_return_date: "2027-01-02", lines_returned: [{ line_id: b.line.line_id, good_qty: 1, defective_qty: 0, actual_return_date: "2027-01-02", actual_return_at }] }, user.user_id);
      return (await read(b)).total;
    };
    expect(await timed(at("2027-01-02", "15:00").toISOString())).toBe(1000);
    expect(await timed(at("2027-01-02", "17:55").toISOString())).toBe(1500);
    expect(await timed(at("2027-01-02", "18:20").toISOString())).toBe(1500);
  });

  it("Settle charges the same and says what to give back", async () => {
    const cat = await m.Customer.create({ nic_number: "3V", first_name: "Cat", last_name: "C", phone_number: "0770000003" });
    const b = await bill({ qty: 2, paid: 2100, customer: cat });
    const ask = { returns: [{ equipment_id: machine.equipment_id, qty: 2, placement: [{ line_id: b.line.line_id, qty: 2 }] }] };
    const p = await previewSettlement(m, cat.customer_id, ask, { userId: user.user_id });
    expect(p.totals).toMatchObject({ total_early_credit: 900, give_back: 900 });
    const mine = p.bills.find((x) => x.invoice_id === b.id);
    expect(mine).toMatchObject({ changes: { early_credit: 900 }, after: { total_amount: 1200, balance: 0, give_back: 900 }, stamps: { ready_to_close: false } });
    await saveSettlement(m, cat.customer_id, { ...ask, preview_version: p.preview_version }, user.user_id);
    expect(await read(b)).toMatchObject({ total: 1200, line: 1200 });
  });

  it("Settle's cheaper choice counts the money coming off", async () => {
    const bob = await m.Customer.create({ nic_number: "2V", first_name: "Bob", last_name: "B", phone_number: "0770000002" });
    const make = async (expected_return_date) => {
      vi.setSystemTime(at(OUT));
      return (await createDispatchInvoice(m, { customer_id: bob.customer_id, items: [{ equipment_id: other.equipment_id, borrow_quantity: 1, ...line, expected_return_date }], fees: {} }, user.user_id)).invoice_id;
    };
    await make("2027-01-03");
    const long = await make("2027-01-06");
    vi.setSystemTime(at("2027-01-02"));
    const ask = { returns: [{ equipment_id: other.equipment_id, qty: 1 }] };
    expect((await previewSettlement(m, bob.customer_id, ask, { userId: user.user_id })).cheaper_alternative).toMatchObject({ available: true, saving: 450 });
    const cheap = await previewSettlement(m, bob.customer_id, { ...ask, split_rule: "cheaper_for_customer" }, { userId: user.user_id });
    expect(cheap.bills.find((x) => x.changes.returned_qty > 0).invoice_id).toBe(long);
  });

  it("the owner's list says it in words", () => {
    const s = buildEventSentence("return", { invoice_id: 7, data: { returned_qty: 1, early_credit: 450, unused_days: 4 } });
    expect(s.en).toContain("4 day(s) early, Rs 450 taken off");
    expect(s.si).toContain("450");
  });
});
