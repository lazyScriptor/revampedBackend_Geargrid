import { emitToTenant } from "../../sockets/emitters.js";
import { evaluateCustomers } from "./engine.js";

const DEFAULT_DELAY_MS = 1500;

// Map<dbKey, { models, customerIds: Set<number>, timer: NodeJS.Timeout | null }>
const pendingByTenant = new Map();
const inFlightPromises = new Set();

const dbKeyOf = (models) => models?.sequelize?.config?.database || "default";

const runBucket = async (dbKey) => {
  const bucket = pendingByTenant.get(dbKey);
  if (!bucket) return null;
  bucket.timer = null;

  const ids = [...bucket.customerIds];
  bucket.customerIds.clear();
  const models = bucket.models;

  if (bucket.customerIds.size === 0 && !bucket.timer) {
    pendingByTenant.delete(dbKey);
  }

  if (!models || ids.length === 0) return null;

  const task = (async () => {
    try {
      const result = await evaluateCustomers(models, ids, { reasonContext: "auto" });
      const dbName = models?.sequelize?.config?.database;
      if (dbName && (result.moved > 0 || result.updated > 0)) {
        try {
          emitToTenant(dbName, "data:changed", {
            topics: ["customers", "dashboard"],
            at: Date.now(),
          });
        } catch {
          // Socket layer may be uninitialized in tests or scripts
        }
      }
      return result;
    } catch (err) {
      console.error("[CustomerTiers] Scheduled evaluation failed:", err?.message || err);
      return null;
    }
  })();

  inFlightPromises.add(task);
  task.finally(() => inFlightPromises.delete(task));
  return task;
};

const enqueueEvaluation = (models, ids, delayMs) => {
  const dbKey = dbKeyOf(models);
  let bucket = pendingByTenant.get(dbKey);
  if (!bucket) {
    bucket = { models, customerIds: new Set(), timer: null };
    pendingByTenant.set(dbKey, bucket);
  } else {
    bucket.models = models;
  }

  for (const id of ids) {
    bucket.customerIds.add(id);
  }

  if (bucket.timer) {
    clearTimeout(bucket.timer);
  }

  bucket.timer = setTimeout(() => {
    runBucket(dbKey);
  }, delayMs);
  bucket.timer.unref?.();
};

/**
 * Schedules background tier evaluation for one or more customer IDs.
 * - If a Sequelize `transaction` is passed, attaches `transaction.afterCommit(...)` so rolled-back
 *   writes never evaluate.
 * - Coalesces multiple writes for the same tenant + customer(s) inside `delayMs`.
 * - Never throws and never slows or fails the caller's request.
 */
export const scheduleCustomerTierEvaluation = (
  models,
  customerIds,
  { transaction = null, delayMs = DEFAULT_DELAY_MS } = {},
) => {
  try {
    if (!models) return;
    const raw = Array.isArray(customerIds) ? customerIds : [customerIds];
    const ids = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (ids.length === 0) return;

    const trigger = () => {
      try {
        enqueueEvaluation(models, ids, delayMs);
      } catch (err) {
        console.error("[CustomerTiers] Failed to enqueue evaluation:", err?.message || err);
      }
    };

    if (transaction && typeof transaction.afterCommit === "function") {
      transaction.afterCommit(trigger);
    } else {
      trigger();
    }
  } catch (err) {
    console.error("[CustomerTiers] scheduleCustomerTierEvaluation error:", err?.message || err);
  }
};

/** For tests: immediately executes all queued buckets and awaits any in-flight work. */
export const flushScheduledTierEvaluations = async () => {
  const keys = [...pendingByTenant.keys()];
  const runs = [];
  for (const key of keys) {
    const bucket = pendingByTenant.get(key);
    if (bucket?.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    runs.push(runBucket(key));
  }
  await Promise.allSettled([...runs, ...inFlightPromises]);
};

/** For tests: clears pending timers without running them. */
export const clearScheduledTierEvaluations = () => {
  for (const bucket of pendingByTenant.values()) {
    if (bucket?.timer) clearTimeout(bucket.timer);
  }
  pendingByTenant.clear();
};
