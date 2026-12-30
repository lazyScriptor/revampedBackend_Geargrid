// The equipment sheet's save on real MySQL: many machines in one go, and machines swapping numbers.
// Skipped unless GG_TEST_MYSQL_URL is set.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

const { initTenantModels } = await import("../../src/models/index.js");
const { saveEquipmentSheet } = await import("../../src/services/equipmentNumberService.js");

describe.skipIf(!DB_URL)("equipment sheet save on real MySQL", () => {
  let sequelize;
  let models;

  beforeAll(async () => {
    sequelize = await openTestDb("equipment_sheet");
    models = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    await models.EquipmentCategory.bulkCreate([{ category_name: "Drills" }, { category_name: "Pumps" }]);
    await models.Warehouse.create({ location_name: "Main" });
    await models.Equipment.bulkCreate(
      Array.from({ length: 200 }, (_, i) => ({
        category_id: 1, warehouse_id: 1, equipment_name: `Drill - ${i + 1}`, serial_number: `EQ-${String(i + 1).padStart(3, "0")}`,
        base_rental_price: 500, extra_daily_rate: 400, is_bulk_item: i === 0, rented_qty: i === 1 ? 1 : 0, available_qty: i === 1 ? 0 : 1,
      })),
    );
  }, 60000);
  afterAll(() => sequelize?.close());

  it("saves every edit and leaves the other details alone", async () => {
    const updates = Array.from({ length: 200 }, (_, i) => ({ key: `m${i + 1}`, equipment_id: i + 1, changes: i % 2 ? { base_rental_price: String(600 + i) } : { category_id: 2 } }));
    expect(await saveEquipmentSheet(models, { updates })).toMatchObject({ saved: true, updated: 200 });
    const all = await models.Equipment.findAll({ order: ["equipment_id"] });
    expect(all.map((e) => Number(e.base_rental_price))).toEqual(all.map((_, i) => (i % 2 ? 600 + i : 500)));
    expect(all.map((e) => e.category_id)).toEqual(all.map((_, i) => (i % 2 ? 1 : 2)));
    expect(all.every((e) => Number(e.extra_daily_rate) === 400)).toBe(true);
    expect(all[0].is_bulk_item).toBe(true);
    expect(all[1].available_qty).toBe(0);
  });

  it("lets machines take each other's numbers, and still refuses a number another machine keeps", async () => {
    const serial = (id, serial_number) => ({ key: `m${id}`, equipment_id: id, changes: { serial_number } });
    expect(await saveEquipmentSheet(models, { updates: [serial(3, "EQ-004"), serial(4, "EQ-005"), serial(5, "EQ-003")] })).toMatchObject({ saved: true });
    const numbers = async () => (await models.Equipment.findAll({ where: { equipment_id: [3, 4, 5] }, order: ["equipment_id"] })).map((e) => e.serial_number);
    expect(await numbers()).toEqual(["EQ-004", "EQ-005", "EQ-003"]);

    expect(await saveEquipmentSheet(models, { updates: [serial(3, "EQ-005"), serial(4, "EQ-006")] })).toMatchObject({ saved: false, errors: [{ key: "m4", code: "number_taken" }] });
    expect(await numbers()).toEqual(["EQ-004", "EQ-005", "EQ-003"]);
  });
});
