import { DataTypes } from "sequelize";

export default (sequelize) =>
  sequelize.define(
    "AskQuestion",
    {
      question_id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      tenant_id: { type: DataTypes.STRING(36), allowNull: false },
      user_id: { type: DataTypes.INTEGER, allowNull: false },
      user_name: { type: DataTypes.STRING(120), allowNull: false },
      // The kind as it was when sent: editing the kinds later changes nothing here.
      kind: { type: DataTypes.STRING(40), allowNull: false },
      kind_name_en: { type: DataTypes.STRING(80), allowNull: true },
      kind_name_si: { type: DataTypes.STRING(80), allowNull: true },
      topic: { type: DataTypes.STRING(40), allowNull: true },
      screen: { type: DataTypes.STRING(200), allowNull: true },
      body: { type: DataTypes.TEXT, allowNull: false },
      cost: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      // The shop's calendar month it was sent in, "YYYY-MM". Its credits come from that month.
      month: { type: DataTypes.STRING(7), allowNull: false },
      status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: "waiting" },
      answer: { type: DataTypes.TEXT, allowNull: true },
      answered_by: { type: DataTypes.INTEGER, allowNull: true },
      answered_at: { type: DataTypes.DATE, allowNull: true },
      follow_up_of: { type: DataTypes.INTEGER, allowNull: true },
      by_support: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      idempotency_key: { type: DataTypes.STRING(64), allowNull: false },
      // When the asker saw the answer.
      seen_at: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: "ASK_QUESTIONS",
      timestamps: true,
      indexes: [
        { name: "uq_ask_question_key", unique: true, fields: ["tenant_id", "idempotency_key"] },
        { name: "idx_ask_question_status", fields: ["status", "createdAt"] },
        { name: "idx_ask_question_shop", fields: ["tenant_id", "createdAt"] },
      ],
    },
  );
