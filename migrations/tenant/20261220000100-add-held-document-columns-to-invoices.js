import { DataTypes } from "sequelize";
import { addColumnIfMissing, tableExists } from "../lib/schemaGuards.js";

export const up = async ({ context: qi }) => {
  if (await tableExists(qi, "INVOICES")) {
    await addColumnIfMissing(qi, "INVOICES", "held_document_type", {
      type: DataTypes.STRING(20),
      allowNull: true,
      defaultValue: null,
    });
    await addColumnIfMissing(qi, "INVOICES", "document_returned_at", {
      type: DataTypes.DATE,
      allowNull: true,
      defaultValue: null,
    });
  }
};

export const down = async () => {
  // Additive migration; down is intentionally a no-op to preserve data.
};
