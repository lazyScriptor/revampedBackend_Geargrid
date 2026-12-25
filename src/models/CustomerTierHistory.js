import { DataTypes } from "sequelize";

export default (sequelize) => {
  const CustomerTierHistory = sequelize.define(
    "CustomerTierHistory",
    {
      history_id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      customer_id: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },
      from_level: {
        type: DataTypes.TINYINT,
        allowNull: true,
      },
      to_level: {
        type: DataTypes.TINYINT,
        allowNull: false,
      },
      reason: {
        type: DataTypes.STRING(32),
        allowNull: false,
      },
      metric_value: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
      },
      changed_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
    },
    {
      tableName: "CUSTOMER_TIER_HISTORY",
      timestamps: true,
      updatedAt: false,
      indexes: [
        {
          fields: ["customer_id", "createdAt"],
          name: "idx_customer_tier_history_cust_created",
        },
      ],
    },
  );

  return CustomerTierHistory;
};
