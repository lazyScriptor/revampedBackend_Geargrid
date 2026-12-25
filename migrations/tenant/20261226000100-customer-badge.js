import { DataTypes } from "sequelize";
import { addColumnIfMissing, hasColumn, tableExists } from "../lib/schemaGuards.js";

// Figures the customer badge shows. Worked out by the tier evaluation (after each payment, bill or
// return, and every night), so customer search stays a plain read of CUSTOMERS.
const COLUMNS = [
  ["lifetime_paid", { type: DataTypes.DECIMAL(14, 2), allowNull: true, defaultValue: null }],
  ["lifetime_visits", { type: DataTypes.INTEGER, allowNull: true, defaultValue: null }],
  ["returned_owed", { type: DataTypes.DECIMAL(12, 2), allowNull: true, defaultValue: null }],
  ["damage_bills", { type: DataTypes.INTEGER, allowNull: true, defaultValue: null }],
  ["rating_count", { type: DataTypes.INTEGER, allowNull: true, defaultValue: null }],
];

export const up = async ({ context: qi }) => {
  if (!(await tableExists(qi, "CUSTOMERS"))) return;
  for (const [col, def] of COLUMNS) await addColumnIfMissing(qi, "CUSTOMERS", col, def);
};

export const down = async ({ context: qi }) => {
  if (!(await tableExists(qi, "CUSTOMERS"))) return;
  for (const [col] of [...COLUMNS].reverse()) {
    if (await hasColumn(qi, "CUSTOMERS", col)) await qi.removeColumn("CUSTOMERS", col);
  }
};
