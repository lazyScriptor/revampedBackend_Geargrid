// Brings a shop's PERMISSIONs table in line with src/config/permissionCatalog.js:
//   - inserts codes the shop does not have yet
//   - updates the group (module_name) and description text of codes it has
//   - gives every Administrator role (hierarchy_level >= 100) every code
// It never takes a permission away from a role and never gives one to a non-admin role.
// Safe to run any number of times. Table names are looked up case-insensitively because production
// MySQL is case-sensitive (ROLE_PERMISSIONs, not ROLE_PERMISSIONS).
import { permissionRows } from "../../src/config/permissionCatalog.js";

export const resolveTables = async (sequelize) => {
  const [tables] = await sequelize.query("SHOW TABLES");
  const names = tables.map((t) => Object.values(t)[0]);
  const find = (...candidates) => names.find((n) => candidates.includes(n.toLowerCase()));
  return {
    permTable: find("permissions"),
    rolePermTable: find("role_permissions"),
    rolesTable: find("roles"),
  };
};

export const grantIfMissing = async (sequelize, rolePermTable, roleId, permissionId) => {
  const [has] = await sequelize.query(
    `SELECT 1 FROM \`${rolePermTable}\` WHERE role_id = ? AND permission_id = ? LIMIT 1`,
    { replacements: [roleId, permissionId] },
  );
  if (has[0]) return false;
  await sequelize.query(`INSERT INTO \`${rolePermTable}\` (role_id, permission_id) VALUES (?, ?)`, {
    replacements: [roleId, permissionId],
  });
  return true;
};

export const syncPermissionCatalog = async (sequelize) => {
  const { permTable, rolePermTable, rolesTable } = await resolveTables(sequelize);
  const inserted = [];
  let updated = 0;

  for (const row of permissionRows()) {
    const [found] = await sequelize.query(
      `SELECT permission_id, module_name, description FROM \`${permTable}\` WHERE permission_code = ? LIMIT 1`,
      { replacements: [row.permission_code] },
    );
    if (!found[0]) {
      await sequelize.query(
        `INSERT INTO \`${permTable}\` (permission_code, module_name, description) VALUES (?, ?, ?)`,
        { replacements: [row.permission_code, row.module_name, row.description] },
      );
      inserted.push(row.permission_code);
    } else if (found[0].module_name !== row.module_name || found[0].description !== row.description) {
      await sequelize.query(
        `UPDATE \`${permTable}\` SET module_name = ?, description = ? WHERE permission_id = ?`,
        { replacements: [row.module_name, row.description, found[0].permission_id] },
      );
      updated += 1;
    }
  }

  // Administrators keep every permission, including ones the shop holds that the catalogue lacks.
  const [admins] = await sequelize.query(`SELECT role_id FROM \`${rolesTable}\` WHERE hierarchy_level >= 100`);
  const [perms] = await sequelize.query(`SELECT permission_id FROM \`${permTable}\``);
  let adminGrants = 0;
  for (const a of admins) {
    for (const p of perms) {
      if (await grantIfMissing(sequelize, rolePermTable, a.role_id, p.permission_id)) adminGrants += 1;
    }
  }

  return { inserted, updated, adminGrants, tables: { permTable, rolePermTable, rolesTable } };
};

/** Give `toCode` to every role that holds `fromCode`. Returns the role ids that gained it. */
export const grantCodeToHolders = async (sequelize, { fromCode, toCode }) => {
  const { permTable, rolePermTable } = await resolveTables(sequelize);
  const idOf = async (code) => {
    const [r] = await sequelize.query(`SELECT permission_id FROM \`${permTable}\` WHERE permission_code = ? LIMIT 1`, {
      replacements: [code],
    });
    return r[0]?.permission_id ?? null;
  };
  const fromId = await idOf(fromCode);
  const toId = await idOf(toCode);
  if (!fromId || !toId) return [];
  const [holders] = await sequelize.query(`SELECT role_id FROM \`${rolePermTable}\` WHERE permission_id = ?`, {
    replacements: [fromId],
  });
  const gained = [];
  for (const h of holders) {
    if (await grantIfMissing(sequelize, rolePermTable, h.role_id, toId)) gained.push(h.role_id);
  }
  return gained;
};
