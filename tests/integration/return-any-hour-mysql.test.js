// "Today" is today at every hour. A bare day used to be read as 05:30 shop time, so from midnight
// until then every return was refused as "in the future". Real MySQL, the clock moved by hand.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";
import { shopMoment } from "../../src/utils/rentalDays.js";

const { initTenantModels } = await import("../../src/models/index.js");
const { addContinuousPayment, createDispatchInvoice, previewReturn, processReturn, resolveIssuedDate } = await import("../../src/services/invoiceService.js");
const { previewSettlement } = await import("../../src/services/customerSettlementService.js");

const HOURS = ["00:00", "00:10", "03:35", "05:24", "05:31", "12:00", "18:45", "23:59"];
const at = (day, time) => new Date(`${day}T${time}:00+05:30`);
const TODAY = "2027-01-02";

describe("a day sent without a time", () => {
  it.each(HOURS)("today at %s means now", (time) => {
    const now = at(TODAY, time);
    expect(shopMoment(TODAY, now).getTime()).toBe(now.getTime());
    expect(resolveIssuedDate(TODAY, now).getTime()).toBe(now.getTime());
    expect(() => resolveIssuedDate("2027-01-03", now)).toThrow("future");
  });
  it("leaves other days and full times alone", () => {
    const now = at(TODAY, "03:35");
    expect(shopMoment("2027-01-01", now)).toEqual(new Date("2027-01-01"));
    expect(shopMoment("2027-01-01T10:00:00+05:30", now)).toEqual(at("2027-01-01", "10:00"));
  });
});

describe.skipIf(!DB_URL)("taking machines back, real MySQL", () => {
  let sequelize, m, user, ann, machine;
  // The bill in the picture: 600 for 3 days, 150 a day after, 31 December to 6 January.
  const bill = async () => {
    vi.setSystemTime(at("2026-12-31", "15:32"));
    const inv = await createDispatchInvoice(m, {
      customer_id: ann.customer_id,
      items: [{ equipment_id: machine.equipment_id, borrow_quantity: 1, borrow_date: "2026-12-31", expected_return_date: "2027-01-06", track_overdue: true, locked_base_price: 600, locked_minimum_days: 3, locked_extra_daily_rate: 150 }],
      fees: { advance: 1050 },
    }, user.user_id);
    const line = await m.InvoiceLine.findOne({ where: { invoice_id: inv.invoice_id } });
    return { id: inv.invoice_id, line };
  };
  const back = (b, day, extra = {}) => ({
    invoice_id: b.id, final_payment_amount: 0, payment_method: "Cash", release_id_card: false, actual_return_date: day,
    lines_returned: [{ line_id: b.line.line_id, good_qty: 1, defective_qty: 0, track_overdue: true, actual_return_date: day, actual_return_at: new Date().toISOString() }],
    ...extra,
  });

  beforeAll(async () => {
    sequelize = await openTestDb("return_any_hour");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    user = await m.User.create({ username: "cashier", email: "c@x.test", password_hash: "x", first_name: "C", last_name: "T", is_active: true });
    ann = await m.Customer.create({ nic_number: "1V", first_name: "Ann", last_name: "A", phone_number: "0770000001" });
    const cat = await m.EquipmentCategory.create({ category_name: "c" });
    const wh = await m.Warehouse.create({ location_name: "w" });
    machine = await m.Equipment.create({ category_id: cat.category_id, warehouse_id: wh.warehouse_id, is_bulk_item: true, equipment_name: "Castor", total_owned_qty: 100, available_qty: 100, base_rental_price: 600, minimum_rental_days: 3, extra_daily_rate: 150 });
    vi.useFakeTimers({ toFake: ["Date"] });
  }, 60000);
  afterEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterAll(async () => { vi.useRealTimers(); await sequelize?.close(); });

  it.each(HOURS)("works today at %s, on the return screen, in a payment and in Settle", async (time) => {
    const b = await bill();
    vi.setSystemTime(at(TODAY, time));
    await previewReturn(m, b.id, back(b, TODAY));
    await previewSettlement(m, ann.customer_id, { return_date: TODAY, returns: [{ equipment_id: machine.equipment_id, qty: 1 }] }, { userId: user.user_id });
    await processReturn(m, back(b, TODAY), user.user_id);
    await b.line.reload();
    expect(b.line.good_returned_qty).toBe(1);
    expect(String(b.line.actual_return_date).slice(0, 10)).toBe(TODAY);
    expect(Number((await m.Invoice.findByPk(b.id)).total_amount)).toBe(1050);
    await addContinuousPayment(m, b.id, { amount: 10, method: "Cash", payment_date: TODAY }, user.user_id);
  }, 30000);

  it("still refuses tomorrow, and a past day without a reason", async () => {
    const b = await bill();
    vi.setSystemTime(at(TODAY, "03:35"));
    await expect(processReturn(m, back(b, "2027-01-03"), user.user_id)).rejects.toThrow("future");
    await expect(processReturn(m, back(b, "2027-01-01"), user.user_id)).rejects.toThrow();
    await b.line.reload();
    expect(Number(b.line.good_returned_qty || 0)).toBe(0);
  }, 30000);
});
