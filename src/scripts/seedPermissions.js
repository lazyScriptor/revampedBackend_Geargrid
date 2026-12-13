#!/usr/bin/env node
/**
 * Seed Granular Permissions
 * Seeds the full fine-grained permission catalog into a tenant database.
 * Usage: node src/scripts/seedPermissions.js --tenant geargrid_tenant_template
 */
import { masterSequelize, getTenantConnection } from "../config/database.js";
import { initTenantModels } from "../models/index.js";
import { initMasterModels } from "../models/master/index.js";
import { permissionRows } from "../config/permissionCatalog.js";
import { QueryTypes } from "sequelize";

const args = process.argv.slice(2);
const tenantIdx = args.indexOf("--tenant");

if (tenantIdx === -1) {
  console.error(
    "Usage: node src/scripts/seedPermissions.js --tenant <db_name>",
  );
  process.exit(1);
}

const tenantDbName = args[tenantIdx + 1];

// Complete permission catalog (one list, shared with provisioning and the migrations)
const PERMISSION_CATALOG = permissionRows();

(async () => {
  try {
    await masterSequelize.authenticate();
    initMasterModels(masterSequelize);

    // Get tenant connection details
    const tenants = await masterSequelize.query(
      "SELECT db_name, db_user, encrypted_db_pass, db_host FROM TENANTS WHERE db_name = :dbName",
      { replacements: { dbName: tenantDbName }, type: QueryTypes.SELECT },
    );

    if (tenants.length === 0) {
      console.error(`❌ Tenant "${tenantDbName}" not found.`);
      process.exit(1);
    }

    const t = tenants[0];
    const conn = await getTenantConnection(
      t.db_name,
      t.db_user,
      t.encrypted_db_pass,
      t.db_host,
    );
    const models = initTenantModels(conn);
    await conn.sync();

    let created = 0;
    let skipped = 0;

    for (const perm of PERMISSION_CATALOG) {
      const [, wasCreated] = await models.Permission.findOrCreate({
        where: { permission_code: perm.permission_code },
        defaults: perm,
      });
      if (wasCreated) created++;
      else skipped++;
    }

    // Auto-grant all permissions to Admin roles (hierarchy_level >= 100 or role_name 'Admin')
    const [adminRoles] = await conn.query(
      'SELECT role_id FROM roles WHERE hierarchy_level >= 100 OR LOWER(role_name) = "admin"'
    );
    const [allPerms] = await conn.query('SELECT permission_id FROM permissions');
    for (const admin of adminRoles) {
      for (const p of allPerms) {
        await conn.query(
          `INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (${admin.role_id}, ${p.permission_id})`
        );
      }
    }

    console.log(
      `✅ Permission seed complete for "${tenantDbName}": ${created} created, ${skipped} already existed. Admin roles updated.`,
    );
    process.exit(0);
  } catch (error) {
    console.error("❌ Seed failed:", error.message);
    process.exit(1);
  }
})();
