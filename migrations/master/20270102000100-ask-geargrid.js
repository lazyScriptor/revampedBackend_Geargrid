// Ask GearGrid: questions from shops and the monthly credit ledger they are paid from.
// They live in the master database because the super admin console reads across shops.
import { DataTypes } from "sequelize";
import { tableExists, addIndexIfMissing } from "../lib/schemaGuards.js";

export const up = async ({ context: qi }) => {
  const now = qi.sequelize.literal("CURRENT_TIMESTAMP");
  const id = { type: DataTypes.INTEGER, autoIncrement: true, allowNull: false, primaryKey: true };
  const shop = { type: DataTypes.STRING(36), allowNull: false };

  if (!(await tableExists(qi, "ASK_SHOPS"))) {
    await qi.createTable("ASK_SHOPS", {
      tenant_id: { type: DataTypes.STRING(36), allowNull: false, primaryKey: true },
      staff_can_ask: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      createdAt: { type: DataTypes.DATE, allowNull: false, defaultValue: now },
      updatedAt: { type: DataTypes.DATE, allowNull: false, defaultValue: now },
    });
  }

  if (!(await tableExists(qi, "ASK_QUESTIONS"))) {
    await qi.createTable("ASK_QUESTIONS", {
      question_id: id,
      tenant_id: shop,
      user_id: { type: DataTypes.INTEGER, allowNull: false },
      user_name: { type: DataTypes.STRING(120), allowNull: false },
      kind: { type: DataTypes.STRING(40), allowNull: false },
      kind_name_en: { type: DataTypes.STRING(80), allowNull: true },
      kind_name_si: { type: DataTypes.STRING(80), allowNull: true },
      topic: { type: DataTypes.STRING(40), allowNull: true },
      screen: { type: DataTypes.STRING(200), allowNull: true },
      body: { type: DataTypes.TEXT, allowNull: false },
      cost: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      month: { type: DataTypes.STRING(7), allowNull: false },
      status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: "waiting" },
      answer: { type: DataTypes.TEXT, allowNull: true },
      answered_by: { type: DataTypes.INTEGER, allowNull: true },
      answered_at: { type: DataTypes.DATE, allowNull: true },
      follow_up_of: { type: DataTypes.INTEGER, allowNull: true },
      by_support: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      idempotency_key: { type: DataTypes.STRING(64), allowNull: false },
      seen_at: { type: DataTypes.DATE, allowNull: true },
      createdAt: { type: DataTypes.DATE, allowNull: false, defaultValue: now },
      updatedAt: { type: DataTypes.DATE, allowNull: false, defaultValue: now },
    });
  }
  await addIndexIfMissing(qi, "ASK_QUESTIONS", ["tenant_id", "idempotency_key"], { name: "uq_ask_question_key", unique: true });
  await addIndexIfMissing(qi, "ASK_QUESTIONS", ["status", "createdAt"], { name: "idx_ask_question_status" });
  await addIndexIfMissing(qi, "ASK_QUESTIONS", ["tenant_id", "createdAt"], { name: "idx_ask_question_shop" });

  if (!(await tableExists(qi, "ASK_CREDIT_LEDGER"))) {
    await qi.createTable("ASK_CREDIT_LEDGER", {
      entry_id: id,
      tenant_id: shop,
      month: { type: DataTypes.STRING(7), allowNull: false },
      type: { type: DataTypes.STRING(12), allowNull: false },
      amount: { type: DataTypes.INTEGER, allowNull: false },
      question_id: { type: DataTypes.INTEGER, allowNull: true },
      reason: { type: DataTypes.STRING(200), allowNull: true },
      super_admin_id: { type: DataTypes.INTEGER, allowNull: true },
      createdAt: { type: DataTypes.DATE, allowNull: false, defaultValue: now },
    });
  }
  await addIndexIfMissing(qi, "ASK_CREDIT_LEDGER", ["tenant_id", "month"], { name: "idx_ask_ledger_shop_month" });
};

export const down = async ({ context: qi }) => {
  for (const table of ["ASK_CREDIT_LEDGER", "ASK_QUESTIONS", "ASK_SHOPS"]) {
    if (await tableExists(qi, table)) await qi.dropTable(table);
  }
};
