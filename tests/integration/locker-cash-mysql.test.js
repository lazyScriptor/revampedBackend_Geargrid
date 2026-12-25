// The locker's big buttons on a REAL MySQL 8: debts, expenses, cancelling, the drawer total, and
// the migration. Skipped unless GG_TEST_MYSQL_URL is set (see whatsapp-mysql.test.js).
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { initTenantModels } from "../../src/models/index.js";
import * as cash from "../../src/services/lockerCashService.js";
import { getStatus, startLocker, recordClosing } from "../../src/services/cashLockerService.js";
import { up } from "../../migrations/tenant/20261225000100-locker-tiles.js";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

vi.mock("../../src/sockets/emitters.js", () => ({ emitToUser: vi.fn(), emitToTenant: vi.fn() }));

describe.skipIf(!DB_URL)("locker buttons on real MySQL", () => {
  let db, models, owner, staff, chintaka, tiles;
  const tile = (key) => tiles.find((t) => t.system_key === key);
  const drawer = async (viewer) => (await getStatus(models, { viewer })).expected_now;
  const debt = async () => (await cash.listTiles(models, { canManage: true })).find((t) => t.tile_id === chintaka.tile_id).balance;
  const out = (tile_id, amount, extra = {}) => cash.recordMove(models, { tile_id, direction: "OUT", amount, userId: staff.user_id, ...extra });

  beforeAll(async () => {
    db = await openTestDb("lockercash");
    models = initTenantModels(db);
    await db.query("SET FOREIGN_KEY_CHECKS=0");
    await db.sync({ force: true });
    // An existing shop has no such tables: the migration makes them, and running it again is harmless.
    await db.query("DROP TABLE LOCKER_CASH_MOVES");
    await db.query("DROP TABLE LOCKER_TILES");
    await up({ context: db.getQueryInterface() });
    await up({ context: db.getQueryInterface() });
    owner = await models.User.create({ first_name: "Own", last_name: "Er", username: "own", email: "o@x.lk", password_hash: "x", nic_no: String(Math.random()).slice(2, 12) });
    staff = await models.User.create({ first_name: "Sta", last_name: "Ff", username: "sta", email: "s@x.lk", password_hash: "x", nic_no: String(Math.random()).slice(2, 12) });
  }, 60000);
  afterAll(async () => { await db?.close(); });

  it("two screens opening at once get one set of buttons", async () => {
    await Promise.all([cash.listTiles(models), cash.listTiles(models), cash.listTiles(models)]);
    tiles = await cash.listTiles(models);
    expect(tiles.map((t) => t.system_key)).toEqual(["home", "bank", "diesel", "tea", "repair", "other"]);
    chintaka = await cash.createTile(models, { kind: "person", name: "චින්තක", photo: "data:image/webp;base64,AAAA" });
    tiles = await cash.listTiles(models);
    expect(tiles[0].name).toBe("චින්තක"); // people come first
    expect(tiles[0]).not.toHaveProperty("balance"); // staff never receive debts
  });

  it("needs a started locker", async () => {
    await expect(out(chintaka.tile_id, 100)).rejects.toThrow(/not been started/);
    await startLocker(models, { counted: 20000, sent_home: 0, userId: owner.user_id, now: new Date(Date.now() - 5000) });
  });

  it("a person taking cash owes it and it is not an expense; bringing it back clears it", async () => {
    await out(chintaka.tile_id, 5000);
    expect(await drawer()).toBe(15000);
    expect(await debt()).toBe(5000);
    expect(await models.Expense.count()).toBe(0);
    await cash.recordMove(models, { tile_id: chintaka.tile_id, direction: "IN", amount: 6000, userId: staff.user_id });
    expect(await drawer()).toBe(21000);
    expect(await debt()).toBe(-1000); // the shop owes them
  });

  it("diesel is one expense and leaves the drawer once; it cannot come back in", async () => {
    await out(tile("diesel").tile_id, 3000);
    const expenses = await models.Expense.findAll();
    expect(expenses).toHaveLength(1);
    expect(expenses[0]).toMatchObject({ category: "Fuel & Transport", description: "Diesel", paid_from_locker: true });
    expect(await drawer()).toBe(18000);
    await expect(cash.recordMove(models, { tile_id: tile("diesel").tile_id, direction: "IN", amount: 1, userId: 1 })).rejects.toThrow(/cannot come back/);
  });

  it("other: out is an expense with its note, in is loose cash", async () => {
    await out(tile("other").tile_id, 200, { note: "Bulbs" });
    expect((await models.Expense.findOne({ where: { category: "Other" } })).description).toBe("Bulbs");
    await cash.recordMove(models, { tile_id: tile("other").tile_id, direction: "IN", amount: 200, userId: staff.user_id });
    expect(await drawer()).toBe(18000);
    expect(await models.Expense.count()).toBe(2);
  });

  it("cancelling puts everything back and stays on the list", async () => {
    const move = await out(tile("tea").tile_id, 750);
    expect(await drawer()).toBe(17250);
    await cash.cancelMove(models, { moveId: move.move_id, userId: staff.user_id });
    await cash.cancelMove(models, { moveId: move.move_id, userId: staff.user_id }); // twice is harmless
    expect(await drawer()).toBe(18000);
    expect(await models.Expense.count()).toBe(2);
    expect(await models.ExpenseAudit.count({ where: { action: "DELETED" } })).toBe(1);
    const row = (await getStatus(models, { viewer: { userId: staff.user_id } })).movements.find((m) => m.move_id === move.move_id);
    expect(row).toMatchObject({ cancelled: true, in_drawer: false, can_cancel: false, tile_id: tile("tea").tile_id });
  });

  it("staff cancel only their own fresh entries; the owner cancels any", async () => {
    const move = await out(chintaka.tile_id, 1000);
    await expect(cash.cancelMove(models, { moveId: move.move_id, userId: 999 })).rejects.toThrow(/Only the owner/);
    await expect(cash.cancelMove(models, { moveId: move.move_id, userId: staff.user_id, now: Date.now() + cash.STAFF_CANCEL_MS + 5000 })).rejects.toThrow(/Only the owner/);
    await recordClosing(models, { counted: 17000, sent_home: 0, userId: staff.user_id, now: new Date(Date.now() + 2000) });
    await expect(cash.cancelMove(models, { moveId: move.move_id, userId: staff.user_id })).rejects.toThrow(/Only the owner/);
    await cash.cancelMove(models, { moveId: move.move_id, userId: owner.user_id, canManage: true });
    expect(await drawer()).toBe(17000); // already counted: the debt goes, the counted cash stays
    expect(await debt()).toBe(-1000);
  });

  it("refuses bad input and hidden buttons", async () => {
    for (const amount of [0, -5, "abc", undefined]) await expect(out(chintaka.tile_id, amount)).rejects.toThrow(/greater than 0/);
    await expect(cash.createTile(models, { kind: "person", name: "x", photo: "data:image/svg+xml;base64,AAAA" })).rejects.toThrow(/photo/);
    await expect(cash.createTile(models, { kind: "other", name: "x" })).rejects.toThrow(/Choose one of/);
    await cash.updateTile(models, chintaka.tile_id, { is_hidden: true });
    await expect(out(chintaka.tile_id, 100)).rejects.toThrow(/not found/);
    expect((await cash.listTileMoves(models, { tileId: chintaka.tile_id })).length).toBe(3); // history stays
  });
});
