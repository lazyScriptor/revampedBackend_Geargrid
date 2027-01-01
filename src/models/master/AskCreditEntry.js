import { DataTypes } from "sequelize";

// Append-only. A shop's balance for a month is the sum of `amount` for that month; nothing here is
// ever updated or deleted.
export default (sequelize) =>
  sequelize.define(
    "AskCreditEntry",
    {
      entry_id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      tenant_id: { type: DataTypes.STRING(36), allowNull: false },
      month: { type: DataTypes.STRING(7), allowNull: false },
      // allowance | grant | reserve | charge | release
      type: { type: DataTypes.STRING(12), allowNull: false },
      // What it does to the balance: reserve is negative, release positive, charge is zero
      // because the credits already left when they were reserved.
      amount: { type: DataTypes.INTEGER, allowNull: false },
      question_id: { type: DataTypes.INTEGER, allowNull: true },
      reason: { type: DataTypes.STRING(200), allowNull: true },
      super_admin_id: { type: DataTypes.INTEGER, allowNull: true },
    },
    {
      tableName: "ASK_CREDIT_LEDGER",
      timestamps: true,
      updatedAt: false,
      indexes: [{ name: "idx_ask_ledger_shop_month", fields: ["tenant_id", "month"] }],
    },
  );
