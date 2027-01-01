import { DataTypes } from "sequelize";

// "Rs. 5,000 every week until it is paid." Whether it is kept is never stored: it is worked out from the payments.
export default (sequelize) =>
  sequelize.define(
    "PaymentPlan",
    {
      plan_id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      customer_id: { type: DataTypes.INTEGER, allowNull: false },
      // The bills that were owed when it was agreed. Later bills are judged on their own.
      invoice_ids: { type: DataTypes.JSON, allowNull: false },
      amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
      every: { type: DataTypes.STRING(12), allowNull: false, validate: { isIn: [["week", "two_weeks", "month"]] } },
      first_on: { type: DataTypes.DATEONLY, allowNull: false },
      status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: "active", validate: { isIn: [["active", "done", "replaced", "stopped", "missed"]] } },
      ended_at: { type: DataTypes.DATE, allowNull: true },
      created_by_user_id: { type: DataTypes.INTEGER, allowNull: true },
    },
    { tableName: "PAYMENT_PLANS", timestamps: true, indexes: [{ name: "idx_payment_plans_customer", fields: ["customer_id", "status"] }] },
  );
