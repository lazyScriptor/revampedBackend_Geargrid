import { DataTypes, Sequelize } from "sequelize";
import {
  tableExists,
  hasColumn,
  addColumnIfMissing,
  addIndexIfMissing,
  repairZeroDates,
} from "../lib/schemaGuards.js";
import { syncPermissionCatalog } from "../lib/permissionSync.js";

const CUSTOMER_TIER_COLUMNS = [
  ["tier_level", { type: DataTypes.TINYINT, allowNull: true, defaultValue: null }],
  ["tier_auto_level", { type: DataTypes.TINYINT, allowNull: true, defaultValue: null }],
  ["tier_override_level", { type: DataTypes.TINYINT, allowNull: true, defaultValue: null }],
  ["tier_override_reason", { type: DataTypes.STRING(255), allowNull: true, defaultValue: null }],
  ["tier_override_until", { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null }],
  ["tier_override_by", { type: DataTypes.INTEGER, allowNull: true, defaultValue: null }],
  ["tier_since", { type: DataTypes.DATE, allowNull: true, defaultValue: null }],
  ["tier_metric_value", { type: DataTypes.DECIMAL(12, 2), allowNull: true, defaultValue: null }],
  ["tier_bill_count", { type: DataTypes.INTEGER, allowNull: true, defaultValue: null }],
  ["tier_evaluated_at", { type: DataTypes.DATE, allowNull: true, defaultValue: null }],
  ["tier_below_since", { type: DataTypes.DATE, allowNull: true, defaultValue: null }],
];

export const up = async ({ context: qi }) => {
  const sequelize = qi.sequelize;

  if (await tableExists(qi, "CUSTOMERS")) {
    await repairZeroDates(qi, "CUSTOMERS");
    for (const [col, def] of CUSTOMER_TIER_COLUMNS) {
      await addColumnIfMissing(qi, "CUSTOMERS", col, def);
    }
    await addIndexIfMissing(qi, "CUSTOMERS", ["tier_level"], {
      name: "idx_customers_tier_level",
    });
  }

  if (!(await tableExists(qi, "CUSTOMER_TIER_HISTORY"))) {
    await qi.createTable("CUSTOMER_TIER_HISTORY", {
      history_id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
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
      createdAt: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: Sequelize.literal("CURRENT_TIMESTAMP"),
      },
    });
  }
  await addIndexIfMissing(qi, "CUSTOMER_TIER_HISTORY", ["customer_id", "createdAt"], {
    name: "idx_customer_tier_history_cust_created",
  });

  if (!(await tableExists(qi, "CUSTOMER_TIER_SETTINGS_HISTORY"))) {
    await qi.createTable("CUSTOMER_TIER_SETTINGS_HISTORY", {
      history_id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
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
      createdAt: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: Sequelize.literal("CURRENT_TIMESTAMP"),
      },
    });
  }
  await addIndexIfMissing(qi, "CUSTOMER_TIER_SETTINGS_HISTORY", ["createdAt"], {
    name: "idx_customer_tier_settings_hist_created",
  });

  await syncPermissionCatalog(sequelize);
};

export const down = async ({ context: qi }) => {
  if (await tableExists(qi, "CUSTOMER_TIER_SETTINGS_HISTORY")) {
    await qi.dropTable("CUSTOMER_TIER_SETTINGS_HISTORY");
  }
  if (await tableExists(qi, "CUSTOMER_TIER_HISTORY")) {
    await qi.dropTable("CUSTOMER_TIER_HISTORY");
  }
  if (await tableExists(qi, "CUSTOMERS")) {
    try {
      await qi.removeIndex("CUSTOMERS", "idx_customers_tier_level");
    } catch {
      // ignore if index already absent
    }
    for (const [col] of [...CUSTOMER_TIER_COLUMNS].reverse()) {
      if (await hasColumn(qi, "CUSTOMERS", col)) {
        await qi.removeColumn("CUSTOMERS", col);
      }
    }
  }
};
