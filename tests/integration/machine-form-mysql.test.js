// Adding and changing machines from the form, against a real database.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initTenantModels } from "../../src/models/index.js";
import { addMachines, copiesOf } from "../../src/services/equipmentAddService.js";
import { updateEquipment } from "../../src/services/equipmentService.js";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

describe.skipIf(!DB_URL)("the machine form", () => {
  let sequelize, m, group;
  const base = (extra = {}) => ({ equipment_name: "Hilti breaker", category_id: group, base_rental_price: 600, ...extra });
  const add = (extra) => addMachines(m, base(extra));
  const numbers = (list) => list.map((x) => x.serial_number);

  beforeAll(async () => {
    sequelize = await openTestDb("machine_form");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS=0");
    await sequelize.sync({ force: true });
    await sequelize.query("SET FOREIGN_KEY_CHECKS=1");
    await m.Warehouse.create({ location_name: "Main", address: "x" });
    group = (await m.EquipmentCategory.create({ category_name: "Breakers" })).category_id;
  }, 90000);
  afterAll(async () => sequelize?.close());

  it("needs only a name, a group and a price", async () => {
    const [one] = await add();
    expect(one).toMatchObject({ serial_number: "EQ-001", equipment_name: "Hilti breaker", total_owned_qty: 1, available_qty: 1, minimum_rental_days: 1, is_bulk_item: false });
    expect(Number(one.extra_daily_rate)).toBe(600);
  });

  it("250 for 5 days is 50 for each day after", async () => {
    const [plank] = await add({ equipment_name: "Plank", base_rental_price: 250, minimum_rental_days: 5, is_bulk_item: true, total_owned_qty: 50 });
    expect(Number(plank.extra_daily_rate)).toBe(50);
    expect(plank).toMatchObject({ is_bulk_item: true, total_owned_qty: 50, available_qty: 50 });
  });

  it("three drills become three machines with their own numbers and names", async () => {
    const list = await add({ equipment_name: "Drill - 4", equipment_name_si: "ඩ්‍රිල්", copies: 3 });
    expect(list.map((x) => x.equipment_name)).toEqual(["Drill - 4", "Drill - 5", "Drill - 6"]);
    expect(list.map((x) => x.equipment_name_si)).toEqual(["ඩ්‍රිල් - 4", "ඩ්‍රිල් - 5", "ඩ්‍රිල් - 6"]);
    expect(numbers(list)).toEqual(["EQ-003", "EQ-004", "EQ-005"]);
  });

  it("two counters saving at once never get the same number", async () => {
    const all = (await Promise.all([add({ copies: 4 }), add({ copies: 4 }), add()])).flat();
    expect(new Set(numbers(all)).size).toBe(9);
  }, 30000);

  it("says whose number it is, also when that machine was removed", async () => {
    const [old] = await add({ equipment_name: "Old pump", serial_number: "P-1" });
    await expect(add({ serial_number: " p-1 " })).rejects.toMatchObject({ statusCode: 409, code: "number_taken", data: { name: "Old pump", removed: false } });
    await old.update({ is_archived: true });
    await expect(add({ serial_number: "P-1" })).rejects.toMatchObject({ data: { removed: true } });
    const [other] = await add({ equipment_name: "New pump" });
    await expect(updateEquipment(m, other.equipment_id, { serial_number: "P-1" })).rejects.toMatchObject({ code: "number_taken" });
  });

  it("saves nothing when one of several can't be saved", async () => {
    const before = await m.Equipment.count();
    await expect(add({ copies: 3, equipment_name: "x".repeat(252) })).rejects.toBeTruthy();
    expect(await m.Equipment.count()).toBe(before);
  });

  it.each([
    [{ equipment_name: " " }, "name_required"],
    [{ base_rental_price: "" }, "price_required"],
    [{ base_rental_price: -1 }, "price_required"],
    [{ category_id: "" }, "category_required"],
    [{ category_id: 999 }, "category_required"],
    [{ warehouse_id: 999 }, "warehouse_required"],
    [{ total_owned_qty: 0 }, "qty_invalid"],
    [{ copies: 51 }, "qty_invalid"],
    [{ copies: 2, is_bulk_item: true }, "qty_invalid"],
  ])("refuses %j", async (extra, code) => {
    await expect(add(extra)).rejects.toMatchObject({ statusCode: 400, code });
  });

  it("free things can be added", async () => {
    const [pin] = await add({ equipment_name: "Pin", base_rental_price: 0 });
    expect(Number(pin.base_rental_price)).toBe(0);
  });

  it("changing: the count can't go below what is out or broken, and many can't become one", async () => {
    const [set] = await add({ equipment_name: "Props", is_bulk_item: true, total_owned_qty: 10 });
    await set.update({ rented_qty: 3, defective_qty: 1, available_qty: 6 });
    const change = (data) => updateEquipment(m, set.equipment_id, data);
    await expect(change({ total_owned_qty: 3 })).rejects.toMatchObject({ code: "qty_below_out", data: { out: 3, broken: 1 } });
    await expect(change({ total_owned_qty: 0 })).rejects.toMatchObject({ code: "qty_below_out" });
    await expect(change({ is_bulk_item: false })).rejects.toMatchObject({ code: "many_together" });
    await expect(change({ serial_number: " " })).rejects.toMatchObject({ code: "number_required" });
    expect(await change({ total_owned_qty: 12, base_rental_price: 80 })).toMatchObject({ available_qty: 8, equipment_name: "Props" });
  });

  it("counts copies for the plan's limit", () => {
    expect([copiesOf({}), copiesOf({ copies: 5 }), copiesOf({ copies: "x" }), copiesOf({ copies: -4 })]).toEqual([1, 5, 1, 1]);
  });
});
