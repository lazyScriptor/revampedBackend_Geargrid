import { parseJsonField } from "../../utils/jsonFields.js";
import { emitToTenant } from "../../sockets/emitters.js";
import { evaluateCustomers } from "../../modules/tiers/index.js";

export default async function recalculateCustomerTiers(ctx) {
  const { tenantDbName, models, job, reportProgress } = ctx;
  const params = parseJsonField(job?.params, {});
  const reasonContext = params.reasonContext || "settings_changed";
  const settingsHistoryId = params.settingsHistoryId || null;

  await reportProgress({ totalCount: 0, processedCount: 0, progress: 5 });

  const result = await evaluateCustomers(models, "all", {
    reasonContext,
    changedBy: job?.user_id ?? null,
    ignoreGrace: reasonContext === "settings_changed",
    onProgress: async ({ processed, total }) => {
      const pct = total > 0 ? Math.min(99, Math.max(10, Math.round((processed / total) * 95))) : 95;
      await reportProgress({
        totalCount: total,
        processedCount: processed,
        progress: pct,
      });
    },
  });

  if (settingsHistoryId && models?.CustomerTierSettingsHistory?.update) {
    await models.CustomerTierSettingsHistory.update(
      { customers_moved: result.moved },
      { where: { history_id: settingsHistoryId } },
    ).catch(() => {});
  }

  if (tenantDbName) {
    try {
      emitToTenant(tenantDbName, "data:changed", {
        topics: ["customers", "dashboard"],
        at: Date.now(),
      });
    } catch {
      // Socket layer not active in CLI/tests
    }
  }

  return {
    status: "completed",
    resultPayload: {
      evaluated: result.evaluated,
      updated: result.updated,
      moved: result.moved,
      distribution: result.distribution,
    },
    summary: `Evaluated ${result.evaluated} customers (${result.moved} moved tier).`,
  };
}
