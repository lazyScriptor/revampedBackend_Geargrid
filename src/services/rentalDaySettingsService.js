// The length of a rental day, set per shop by the platform owner (super admin console).
//
// A rental day is 24 hours plus a return grace: "1 day = 26 hours" in the console means a 2-hour grace.
// Stored in the shop's TENANT_CONFIG.custom_settings as `rental_day.grace_minutes` (0 = today's rule).
// The value in force when a line is dispatched is copied onto the line (`locked_day_grace_minutes`),
// so changing it never changes a bill that is already written.
import AppError from "../utils/AppError.js";
import { parseJsonField } from "../utils/jsonFields.js";
import { getMasterModels } from "../models/master/index.js";
import { getTenantConnection } from "../config/database.js";
import { initTenantModels } from "../models/index.js";
import { MAX_DAY_GRACE_MINUTES } from "../utils/rentalDays.js";

export const DEFAULT_RENTAL_DAY = { grace_minutes: 0 };

/** Whole minutes from 0 to 720, or null when the input is not that. */
export const normalizeGraceMinutes = (v) => {
  if (v === "" || v === null || v === undefined || typeof v === "boolean") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > MAX_DAY_GRACE_MINUTES) return null;
  return n;
};

const shape = (graceMinutes, onlyDaysUsed = false) => ({
  grace_minutes: graceMinutes,
  // A machine back before its return date: charge only the days used (off = all the agreed days).
  only_days_used: onlyDaysUsed === true,
  day_hours: 24,
  // What the console shows: a day is 24 hours plus the grace.
  day_length_minutes: 24 * 60 + graceMinutes,
});

/** The shop's setting (always a valid number; anything unreadable counts as 0). */
export const getRentalDaySettings = async (models) => {
  const config = models?.TenantConfig?.findOne ? await models.TenantConfig.findOne() : null;
  const saved = parseJsonField(parseJsonField(config?.custom_settings, {})?.rental_day, {});
  return shape(normalizeGraceMinutes(saved?.grace_minutes) ?? 0, saved?.only_days_used);
};

/** Save the grace and/or the early-return rule (super admin). Merges into custom_settings, leaving every other setting alone. */
export const saveRentalDaySettings = async (models, input = {}) => {
  const changesRule = typeof input.only_days_used === "boolean";
  const grace = normalizeGraceMinutes(input.grace_minutes);
  if (grace === null && !(changesRule && input.grace_minutes === undefined)) {
    throw new AppError(`grace_minutes must be a whole number of minutes from 0 to ${MAX_DAY_GRACE_MINUTES}.`, 400);
  }
  let config = await models.TenantConfig.findOne();
  if (!config) config = await models.TenantConfig.create({ business_display_name: "My Rental Co", custom_settings: {} });
  const custom = parseJsonField(config.custom_settings, {});
  const next = { ...parseJsonField(custom.rental_day, {}) };
  if (grace !== null) next.grace_minutes = grace;
  if (changesRule) next.only_days_used = input.only_days_used;
  await config.update({ custom_settings: { ...custom, rental_day: next } });
  return shape(normalizeGraceMinutes(next.grace_minutes) ?? 0, next.only_days_used);
};

const modelsOfTenant = async (tenantId) => {
  const { Tenant } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);
  const conn = await getTenantConnection(tenant.db_name, tenant.db_user, tenant.encrypted_db_pass, tenant.db_host);
  return initTenantModels(conn);
};

export const getTenantRentalDay = async (tenantId) => getRentalDaySettings(await modelsOfTenant(tenantId));
export const saveTenantRentalDay = async (tenantId, input) => saveRentalDaySettings(await modelsOfTenant(tenantId), input);
