import { DataTypes } from "sequelize";
import { addColumnIfMissing, ensureEnumValues, tableExists } from "../lib/schemaGuards.js";

// A single payment can be cancelled on its own (not only by deleting its bill). `voided_by_user_id`
// is set only then, which is how those are told apart from payments voided with a deleted bill.
export const up = async ({ context: qi }) => {
  if (await tableExists(qi, "PAYMENTS")) {
    await addColumnIfMissing(qi, "PAYMENTS", "voided_by_user_id", {
      type: DataTypes.INTEGER,
      allowNull: true,
      defaultValue: null,
    });
  }
  if (await tableExists(qi, "ACTIVITY_EVENTS")) {
    await ensureEnumValues(qi, "ACTIVITY_EVENTS", "type", ["payment_restored"]);
  }
};

export const down = async () => {
  // Additive migration; down is intentionally a no-op to preserve data.
};
