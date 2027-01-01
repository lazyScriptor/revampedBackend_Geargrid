import { DataTypes } from "sequelize";
import { hasColumn, repairZeroDates, tableExists } from "../lib/schemaGuards.js";

// A staff member's ID number is optional. It was saved as "", and the column is unique, so only one
// person per shop could be without one. Empty is now NULL, which any number of people may have.
export const up = async ({ context: qi }) => {
  if (!(await tableExists(qi, "USERS")) || !(await hasColumn(qi, "USERS", "nic_no"))) return;
  const { nic_no: column } = await qi.describeTable("USERS");
  if (!column.allowNull) {
    await repairZeroDates(qi, "USERS");
    // The unique index stays as it is: two people still can't share a number.
    await qi.changeColumn("USERS", "nic_no", { type: DataTypes.STRING(20), allowNull: true });
  }
  await qi.sequelize.query("UPDATE USERS SET nic_no = NULL WHERE TRIM(nic_no) = ''");
};

export const down = async () => {
  // Intentionally a no-op: people without a number could not be saved in the old column.
};
