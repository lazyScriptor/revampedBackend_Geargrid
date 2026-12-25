import { DataTypes } from "sequelize";

// Cash that left (OUT) or entered (IN) the drawer through a locker button. A shop cost also has a
// normal EXPENSES row (expense_id): that row holds the money, this one says which button was used.
// A cancelled move stays on record. What a person owes = their OUT − their IN, cancelled ones left out.
export default (sequelize) =>
  sequelize.define(
    "LockerCashMove",
    {
      move_id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      tile_id: { type: DataTypes.INTEGER, allowNull: false },
      direction: { type: DataTypes.STRING(3), allowNull: false }, // OUT | IN
      amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
      note: { type: DataTypes.STRING(200), allowNull: true },
      expense_id: { type: DataTypes.INTEGER, allowNull: true },
      recorded_by_user_id: { type: DataTypes.INTEGER, allowNull: true },
      cancelled_at: { type: DataTypes.DATE, allowNull: true },
      cancelled_by_user_id: { type: DataTypes.INTEGER, allowNull: true },
    },
    {
      tableName: "LOCKER_CASH_MOVES",
      timestamps: true,
      indexes: [
        { name: "idx_locker_move_created", fields: ["createdAt"] },
        { name: "idx_locker_move_tile", fields: ["tile_id"] },
      ],
    },
  );
