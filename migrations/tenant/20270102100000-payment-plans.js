// PAYMENT_PLANS: "Rs. 5,000 every week until it is paid", agreed with a customer who owes money.
// Safe to run twice; new shops get the table from model sync first.
import { DataTypes } from "sequelize";
import { addIndexIfMissing, tableExists } from "../lib/schemaGuards.js";

export const up = async ({ context: qi }) => {
  if (!(await tableExists(qi, "PAYMENT_PLANS"))) {
    await qi.createTable(
      "PAYMENT_PLANS",
      {
        plan_id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
        customer_id: { type: DataTypes.INTEGER, allowNull: false },
        invoice_ids: { type: DataTypes.JSON, allowNull: false },
        amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
        every: { type: DataTypes.STRING(12), allowNull: false },
        first_on: { type: DataTypes.DATEONLY, allowNull: false },
        status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: "active" },
        ended_at: { type: DataTypes.DATE, allowNull: true },
        created_by_user_id: { type: DataTypes.INTEGER, allowNull: true },
        createdAt: { type: DataTypes.DATE, allowNull: false },
        updatedAt: { type: DataTypes.DATE, allowNull: false },
      },
      { charset: "utf8mb4", collate: "utf8mb4_unicode_ci" },
    );
  }
  await addIndexIfMissing(qi, "PAYMENT_PLANS", ["customer_id", "status"], { name: "idx_payment_plans_customer" });
};

export const down = async ({ context: qi }) => {
  if (await tableExists(qi, "PAYMENT_PLANS")) await qi.dropTable("PAYMENT_PLANS");
};
