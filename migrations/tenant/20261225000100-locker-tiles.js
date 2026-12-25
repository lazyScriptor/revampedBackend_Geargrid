// Locker buttons (people, places, shop costs) and the cash that moves through them.
// Only adds two tables. New tenants get them from model sync first, so every step is guarded.
import { DataTypes } from "sequelize";
import { addIndexIfMissing, tableExists } from "../lib/schemaGuards.js";

const TABLE_OPTIONS = { charset: "utf8mb4", collate: "utf8mb4_unicode_ci" };
const stamps = {
  createdAt: { type: DataTypes.DATE, allowNull: false },
  updatedAt: { type: DataTypes.DATE, allowNull: false },
};

export const up = async ({ context: qi }) => {
  if (!(await tableExists(qi, "LOCKER_TILES"))) {
    await qi.createTable("LOCKER_TILES", {
      tile_id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      system_key: { type: DataTypes.STRING(20), allowNull: true },
      kind: { type: DataTypes.STRING(10), allowNull: false },
      name: { type: DataTypes.STRING(40), allowNull: true },
      icon: { type: DataTypes.STRING(20), allowNull: true },
      photo: { type: DataTypes.TEXT("medium"), allowNull: true },
      sort_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      is_hidden: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      ...stamps,
    }, TABLE_OPTIONS);
  }
  await addIndexIfMissing(qi, "LOCKER_TILES", ["system_key"], { name: "uq_locker_tile_system_key", unique: true });

  if (!(await tableExists(qi, "LOCKER_CASH_MOVES"))) {
    await qi.createTable("LOCKER_CASH_MOVES", {
      move_id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      tile_id: { type: DataTypes.INTEGER, allowNull: false },
      direction: { type: DataTypes.STRING(3), allowNull: false },
      amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
      note: { type: DataTypes.STRING(200), allowNull: true },
      expense_id: { type: DataTypes.INTEGER, allowNull: true },
      recorded_by_user_id: { type: DataTypes.INTEGER, allowNull: true },
      cancelled_at: { type: DataTypes.DATE, allowNull: true },
      cancelled_by_user_id: { type: DataTypes.INTEGER, allowNull: true },
      ...stamps,
    }, TABLE_OPTIONS);
  }
  await addIndexIfMissing(qi, "LOCKER_CASH_MOVES", ["createdAt"], { name: "idx_locker_move_created" });
  await addIndexIfMissing(qi, "LOCKER_CASH_MOVES", ["tile_id"], { name: "idx_locker_move_tile" });
};

export const down = async () => {
  // Additive only; the cash records are kept.
};
