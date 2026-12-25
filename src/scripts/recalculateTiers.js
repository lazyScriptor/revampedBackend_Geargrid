import "dotenv/config";
import { QueryTypes } from "sequelize";
import { getTenantConnection, masterSequelize } from "../config/database.js";
import { initTenantModels } from "../models/index.js";
import { evaluateCustomers } from "../modules/tiers/index.js";

const parseTenantFilter = () => {
  const arg = process.argv.find((a) => a.startsWith("--tenant="));
  return arg ? arg.slice("--tenant=".length).trim() : null;
};

const run = async () => {
  const filter = parseTenantFilter();
  const tenants = await masterSequelize.query(
    "SELECT db_name, db_user, encrypted_db_pass, db_host, subscription_status FROM TENANTS",
    { type: QueryTypes.SELECT },
  );

  let okCount = 0;
  let errCount = 0;

  for (const tenant of tenants) {
    if (filter && tenant.db_name !== filter) continue;
    if (!filter && tenant.subscription_status === "Suspended") continue;

    try {
      const conn = await getTenantConnection(
        tenant.db_name,
        tenant.db_user,
        tenant.encrypted_db_pass,
        tenant.db_host,
      );
      const models = initTenantModels(conn);
      const res = await evaluateCustomers(models, "all", { reasonContext: "auto" });
      console.log(
        `[tiers:recalculate] ${tenant.db_name}: evaluated=${res.evaluated} updated=${res.updated} moved=${res.moved}`,
      );
      okCount += 1;
    } catch (err) {
      console.error(`[tiers:recalculate] ${tenant.db_name} failed: ${err?.message || err}`);
      errCount += 1;
    }
  }

  console.log(`[tiers:recalculate] done: ok=${okCount} failed=${errCount}`);
  process.exit(errCount > 0 ? 1 : 0);
};

run().catch((err) => {
  console.error("[tiers:recalculate] fatal:", err?.message || err);
  process.exit(1);
});
