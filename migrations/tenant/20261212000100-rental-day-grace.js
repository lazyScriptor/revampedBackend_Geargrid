import { DataTypes } from "sequelize";
import { addColumnIfMissing } from "../lib/schemaGuards.js";

// The length of a rental day is "24 hours plus a return grace", set per shop. The grace in force when a
// line is dispatched is copied onto the line, so changing the shop's setting later never changes a
// bill that is already written. Existing lines keep 0 (= the old rule: anything past 24 hours is a day).
export const up = async ({ context: qi }) => {
  await addColumnIfMissing(qi, "INVOICE_LINES", "locked_day_grace_minutes", {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 0,
  });
};

export const down = async ({ context: qi }) => {
  const cols = await qi.describeTable("INVOICE_LINES");
  if (cols.locked_day_grace_minutes) await qi.removeColumn("INVOICE_LINES", "locked_day_grace_minutes");
};
