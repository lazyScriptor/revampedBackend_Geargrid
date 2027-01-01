// Plan checks for routes. Separate from requirePermission on purpose: shop admins skip permission
// checks, but a plan applies to everyone in the shop, admins included.
import { getCachedTenantConnection } from "../config/database.js";
import { initTenantModels } from "../models/index.js";
import { isMoneyLocked } from "../services/billLock.js";
import { assertWithinLimit, getTenantPlan } from "../services/planService.js";
import AppError from "../utils/AppError.js";

const refuse = (plan) => new AppError(`This isn't included in your ${plan.tier} plan. Contact GearGrid to upgrade.`, 403);

/** Run after protect or deviceAuth. Passes when the shop's plan includes any of the keys. */
export const requireFeature = (...keys) => async (req, res, next) => {
  const plan = await getTenantPlan(req.user?.tenantDbName ?? req.tenantDbName);
  if (!plan || keys.some((k) => plan.features[k] !== false)) return next();
  next(refuse(plan));
};

/**
 * On plans with the lock, a bill stays as it is once money was taken on it or the customer holds it on paper. GearGrid support,
 * inside the shop through "Open shop", can still put a real mistake right.
 */
const locksBills = async (req) => !req.user.isImpersonation && (await getTenantPlan(req.user?.tenantDbName))?.features["invoices.print_lock"] === true;
/** Undoing a settlement takes money back off several bills at once. */
export const refuseSettlementUndo = async (req, res, next) =>
  next((await locksBills(req)) ? new AppError("Money that was taken can't be cancelled. Contact GearGrid if it is a mistake.", 403) : undefined);
export const refuseOnceLocked = async (req, res, next) => {
  if (!(await locksBills(req))) return next();
  try {
    const locked = await isMoneyLocked(initTenantModels(getCachedTenantConnection(req.user.tenantDbName)), req.params.id);
    next(locked ? new AppError("Money was taken on this bill, or it is printed, so it can't be deleted and its payments can't be cancelled. Contact GearGrid if it is a mistake.", 403) : undefined);
  } catch (err) {
    next(err);
  }
};

const filled = (v) => Number(v) > 0;
/** The parts of a new bill a plan can leave out, and how to tell that one is being used. */
const BILL_PARTS = [
  ["invoices.hardware", "Hardware items", (b) => Array.isArray(b.hardware_items) && b.hardware_items.length > 0],
  ["invoices.discount", "A discount", (b) => filled(b.fees?.discount) || filled(b.discount) || filled(b.discount_amount)],
  ["invoices.transport", "A transport fee", (b) => filled(b.fees?.transport) || filled(b.transport_fee)],
  ["invoices.bill_date", "Changing the bill date", (b) => Boolean(b.issued_date)],
  ["invoices.on_behalf", "A bill for someone else", (b) => Boolean(b.borrowed_on_behalf_of_customer_id)],
];
/** A discount added while settling several bills together. */
const SETTLEMENT_PARTS = [["invoices.discount", "A discount", (b) => Array.isArray(b.discounts) && b.discounts.some((d) => filled(d?.amount ?? d?.pct))]];

const refuseParts = (parts) => async (req, res, next) => {
  const used = parts.filter(([, , uses]) => uses(req.body ?? {}));
  if (!used.length) return next();
  const plan = await getTenantPlan(req.user?.tenantDbName);
  const off = plan && used.find(([key]) => plan.features[key] === false);
  next(off ? new AppError(`${off[1]} isn't included in your ${plan.tier} plan. Remove it, or contact GearGrid.`, 403) : undefined);
};

const refuseBillParts = refuseParts(BILL_PARTS);
export const refuseOffBillParts = async (req, res, next) => {
  // A bill keeps the NIC unless told otherwise, so without this part it is told otherwise, not refused.
  const plan = await getTenantPlan(req.user?.tenantDbName);
  if (plan?.features["invoices.held_id"] === false) req.body = { ...req.body, held_document_type: null };
  return refuseBillParts(req, res, next);
};
export const refuseOffSettlementParts = refuseParts(SETTLEMENT_PARTS);

/** Run after protect. `adding(req)` says how many the request adds; zero or less is always fine. */
export const enforceLimit = (limitKey, adding = () => 1) => async (req, res, next) => {
  try {
    const dbName = req.user?.tenantDbName;
    if (!dbName) return next();
    const models = initTenantModels(getCachedTenantConnection(dbName));
    await assertWithinLimit(models, dbName, limitKey, adding(req));
    next();
  } catch (err) {
    next(err);
  }
};

/**
 * A machine returned damaged goes to the repair queue, and only Maintenance can bring it back into
 * stock. Without Maintenance it would be stranded, so the return is refused before anything changes.
 */
export const refuseDamagedWithoutMaintenance = async (req, res, next) => {
  const lines = Array.isArray(req.body?.lines_returned) ? req.body.lines_returned : [];
  if (!lines.some((l) => (parseInt(l?.defective_qty) || 0) > 0)) return next();
  const plan = await getTenantPlan(req.user?.tenantDbName);
  if (plan && plan.features.maintenance === false) {
    return next(new AppError(`Damaged returns need Maintenance, which isn't included in your ${plan.tier} plan. Return the machine as good and add a damage fee.`, 403));
  }
  next();
};
