// Permissions rebuild: every code the server and the app check is now listed in
// src/config/permissionCatalog.js. This brings each shop in line with it:
//   - adds missing codes (dashboard:manage_templates, reports:export, and any others a shop lacks)
//   - rewrites group and description text to the catalogue's wording
//   - Administrators get every code
//   - the two bill-signature codes were checked by the server but never in the new-shop list, so
//     the screens only worked for people who got them by hand. Give signature:view to every role
//     that has invoice:view, and signature:request to every role that has invoice:edit.
// Nothing else is granted to non-admin roles, and nothing is taken away.
import { syncPermissionCatalog, grantCodeToHolders } from "../lib/permissionSync.js";

export const up = async ({ context: qi }) => {
  const sequelize = qi.sequelize;
  await syncPermissionCatalog(sequelize);
  await grantCodeToHolders(sequelize, { fromCode: "invoice:view", toCode: "invoice:signature:view" });
  await grantCodeToHolders(sequelize, { fromCode: "invoice:edit", toCode: "invoice:signature:request" });
};

// Descriptions cannot be restored and the codes may already be held; a rollback leaves them in place.
export const down = async () => {};
