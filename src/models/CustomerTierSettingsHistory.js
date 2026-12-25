import { DataTypes } from "sequelize";

export default (sequelize) => {
  const CustomerTierSettingsHistory = sequelize.define(
    "CustomerTierSettingsHistory",
    {
      history_id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      previous_settings: {
        type: DataTypes.JSON,
        allowNull: false,
      },
      new_settings: {
        type: DataTypes.JSON,
        allowNull: false,
      },
      source: {
        type: DataTypes.STRING(32),
        allowNull: false,
        defaultValue: "manual",
      },
      customers_moved: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
      changed_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
    },
    {
      tableName: "CUSTOMER_TIER_SETTINGS_HISTORY",
      timestamps: true,
      updatedAt: false,
      indexes: [
        {
          fields: ["createdAt"],
          name: "idx_customer_tier_settings_hist_created",
        },
      ],
    },
  );

  return CustomerTierSettingsHistory;
};
