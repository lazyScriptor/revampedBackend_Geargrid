import { DataTypes } from "sequelize";
import { addColumnIfMissing, tableExists } from "../lib/schemaGuards.js";

// Hardware items typed on a rental bill (a name for the shop and an amount). They are in the bill's
// total, but never in the rental accounts: `PAYMENTS.hardware_amount` is the part of each payment
// that paid for them.
export const up = async ({ context: qi }) => {
  const money = { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 };
  if (await tableExists(qi, "INVOICES")) {
    await addColumnIfMissing(qi, "INVOICES", "hardware_total", money);
    await addColumnIfMissing(qi, "INVOICES", "hardware_items", { type: DataTypes.JSON, allowNull: true });
  }
  if (await tableExists(qi, "PAYMENTS")) await addColumnIfMissing(qi, "PAYMENTS", "hardware_amount", money);
};

export const down = async () => {
  // Additive migration; down is intentionally a no-op to preserve data.
};
