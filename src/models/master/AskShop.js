import { DataTypes } from "sequelize";

// One row per shop that has used Ask GearGrid. It holds the shop's own setting, and it is the row
// that is locked while credits move, so two sends from one shop can't both spend the same credits.
export default (sequelize) =>
  sequelize.define(
    "AskShop",
    {
      tenant_id: { type: DataTypes.STRING(36), primaryKey: true },
      staff_can_ask: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    },
    { tableName: "ASK_SHOPS", timestamps: true },
  );
