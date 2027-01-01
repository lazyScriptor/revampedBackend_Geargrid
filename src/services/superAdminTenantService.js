import { Op } from "sequelize";
import { permissionRows } from "../config/permissionCatalog.js";
import bcrypt from "bcrypt";
import crypto from "crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getMasterModels } from "../models/master/index.js";
import { masterSequelize, getTenantConnection } from "../config/database.js";
import { initTenantModels } from "../models/index.js";
import AppError from "../utils/AppError.js";
import { normalizeOverrides } from "../config/planCatalog.js";
import { openSession, SUPPORT_HOURS } from "./authService.js";
import { clearPlanCache, countUsage, getTenantPlan } from "./planService.js";
import { buildShopNotice } from "../config/paymentNotice.js";
import { getNoticeDefaults } from "./paymentNoticeService.js";
import { clearTenantStatusCache } from "../utils/tenantStatusCache.js";
import { issueAdminResetCode } from "./passwordResetService.js";
import { pickWhatsAppNumber } from "../utils/whatsappPhone.js";
import { updateCorsOrigins } from "../config/cors-config.js";
import { revokeUserDevices } from "./userService.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TENANT_MIGRATIONS_DIR = path.resolve(__dirname, "..", "..", "migrations", "tenant");

// Mark every existing tenant migration file as APPLIED in this fresh tenant DB.
// sync() already created tables matching the latest models, so re-running historical
// migrations would either be no-ops or actively harmful. Future migrations still run.
const baselineTenantMigrations = async (conn) => {
  try {
    await conn.getQueryInterface().createTable("SequelizeMeta", {
      name: { type: "VARCHAR(255)", primaryKey: true, allowNull: false },
    }).catch(() => {}); // ignore if exists

    const files = fs
      .readdirSync(TENANT_MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".js") || f.endsWith(".cjs"))
      .sort();

    for (const f of files) {
      await conn.query("INSERT IGNORE INTO `SequelizeMeta` (`name`) VALUES (:name)", {
        replacements: { name: f },
      });
    }
  } catch (err) {
    console.warn("⚠️ baselineTenantMigrations failed:", err.message);
  }
};

// New shops are given every permission in the catalogue (src/config/permissionCatalog.js).
const PERMISSION_CATALOG = permissionRows();

// ============================================================================
// TENANT LISTING
// ============================================================================
// MySQL stores JSON columns as longtext, and mysql2 sometimes returns them as raw
// strings. Normalize so the frontend can always rely on real objects/arrays.
const JSON_TENANT_FIELDS = ["branding", "feature_flags", "cors_whitelist"];

// Strip object keys that are purely numeric strings — these come from accidental
// `{...stringValue}` spreads in older client code and pollute the JSON column.
const stripCorruptedSpreadKeys = (val) => {
  if (!val || typeof val !== "object" || Array.isArray(val)) return val;
  const cleaned = {};
  for (const k of Object.keys(val)) {
    if (!/^\d+$/.test(k)) cleaned[k] = val[k];
  }
  return cleaned;
};

const normalizeTenant = (plain) => {
  for (const key of JSON_TENANT_FIELDS) {
    let val = plain[key];
    if (typeof val === "string") {
      try { val = JSON.parse(val); } catch { /* leave as-is */ }
    }
    if (key === "branding" || key === "feature_flags") {
      val = stripCorruptedSpreadKeys(val);
    }
    plain[key] = val;
  }
  return plain;
};

// Same cleanup applied to incoming PATCH payloads so a client that still sends
// a polluted object can't write the bad data back to the DB.
const sanitizeUpdatePayload = (updates) => {
  if (updates.branding) updates.branding = stripCorruptedSpreadKeys(updates.branding);
  if (updates.feature_flags) updates.feature_flags = stripCorruptedSpreadKeys(updates.feature_flags);
  return updates;
};

export const getAllTenants = async () => {
  const { Tenant, GlobalUser } = getMasterModels();

  const tenants = await Tenant.findAll({
    include: [{ model: GlobalUser, attributes: ["global_user_id", "email"] }],
    order: [["createdAt", "ASC"]],
  });

  return tenants.map((t) => {
    const plain = t.get({ plain: true });
    plain.userCount = plain.GlobalUsers?.length || 0;
    delete plain.GlobalUsers;
    delete plain.encrypted_db_pass;
    return normalizeTenant(plain);
  });
};

export const getTenantDetails = async (tenantId) => {
  const { Tenant, GlobalUser } = getMasterModels();

  const tenant = await Tenant.findByPk(tenantId, {
    include: [{ model: GlobalUser, attributes: ["global_user_id", "email"] }],
  });

  if (!tenant) throw new AppError("Tenant not found.", 404);

  const plain = normalizeTenant(tenant.get({ plain: true }));
  delete plain.encrypted_db_pass;

  let tenantConfig = null;
  try {
    const conn = await getTenantConnection(
      tenant.db_name,
      tenant.db_user,
      tenant.encrypted_db_pass,
      tenant.db_host,
    );
    const models = initTenantModels(conn);
    tenantConfig = await models.TenantConfig.findOne({
      order: [["updatedAt", "DESC"]],
      raw: true,
    });
  } catch {
    // Tenant DB unreachable — don't crash
  }

  return { tenant: plain, tenantConfig };
};

// ============================================================================
// CREATE TENANT (full provisioning)
// ============================================================================
export const createTenant = async ({
  display_name,
  contact_email,
  admin_username,
  admin_password,
  tier = "Basic",
  monthly_rate = 0,
  db_name_slug,
}) => {
  const { Tenant, GlobalUser } = getMasterModels();

  // Guard: email must be unique across all global users
  if (admin_username) {
    if (admin_username.includes("@")) throw new AppError("A username can't contain @.", 400);
    if (await GlobalUser.findOne({ where: { username: admin_username } })) throw new AppError("That username is already taken.", 400);
  }
  const existing = await GlobalUser.findOne({ where: { email: contact_email } });
  if (existing) throw new AppError("A user with this email already exists.", 400);

  // Generate IDs & DB name
  const tenant_id = crypto.randomUUID();
  const rawSlug = (db_name_slug || display_name)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/, "")
    .slice(0, 25);
  const db_name = `geargrid_${rawSlug}_${Date.now().toString(36)}`;

  const dbUser = process.env.USERNAME || "root";
  const dbPass = process.env.PASSWORD || "";
  const dbHost = process.env.HOST || "127.0.0.1";

  // 1. Create MySQL database
  await masterSequelize.query(`CREATE DATABASE IF NOT EXISTS \`${db_name}\``);

  let tenant = null;
  try {
    // 2. Insert tenant record in master DB
    tenant = await Tenant.create({
      tenant_id,
      db_name,
      db_user: dbUser,
      encrypted_db_pass: dbPass,
      db_host: dbHost,
      display_name,
      contact_email,
      tier,
      monthly_rate,
      subscription_status: "Active",
      feature_flags: {
        continuous_return: true,
        accounting_module: true,
        bulk_import: true,
        maintenance_module: true,
      },
      branding: {
        primaryColor: "#2563eb",
        secondaryColor: "#4f46e5",
        accentColor: "#3b82f6",
        logoUrl: null,
        businessName: display_name,
      },
    });

    // 3. Connect to new tenant DB and sync all tables
    const conn = await getTenantConnection(db_name, dbUser, dbPass, dbHost);
    const models = initTenantModels(conn);
    await conn.sync({ force: false });

    // 3b. Mark every existing tenant migration as APPLIED for this fresh DB.
    // sync() just created tables matching the current models, so historical
    // migrations would be no-ops or worse if re-run. Future migrations after
    // this point will still execute on `npm run db:migrate`.
    await baselineTenantMigrations(conn);

    // 4. Seed TenantConfig
    await models.TenantConfig.create({
      business_display_name: display_name,
      primary_color: "#2563eb",
      secondary_color: "#4f46e5",
      currency_code: "LKR",
      timezone: "Asia/Colombo",
      status: 1,
    });

    // 5. Seed default Warehouse
    const warehouse = await models.Warehouse.create({
      location_name: "Main Warehouse",
      address: null,
      contact_number: null,
    });

    // 6. Seed default Roles
    const adminRole = await models.Role.create({ role_name: "Admin", hierarchy_level: 100 });
    await models.Role.create({ role_name: "Manager", hierarchy_level: 50 });
    await models.Role.create({ role_name: "Technician", hierarchy_level: 20 });

    // 7. Seed Permissions and assign all to Admin role
    const permissions = [];
    for (const perm of PERMISSION_CATALOG) {
      const [p] = await models.Permission.findOrCreate({
        where: { permission_code: perm.permission_code },
        defaults: perm,
      });
      permissions.push(p);
    }
    await adminRole.setPermissions(permissions);

    // 8. Create admin user in tenant DB
    const password_hash = await bcrypt.hash(admin_password, 12);
    const tenantUser = await models.User.create({
      username: admin_username,
      email: contact_email,
      password_hash,
      first_name: "Admin",
      last_name: "User",
      nic_no: `ADMIN-${Date.now()}`,
      warehouse_id: warehouse.warehouse_id,
      is_active: true,
    });
    await tenantUser.addRole(adminRole);

    // 9. Create GlobalUser entry (enables login from master auth)
    await GlobalUser.create({
      email: contact_email,
      username: admin_username,
      password_hash,
      target_tenant_id: tenant_id,
    });

    const plain = tenant.get({ plain: true });
    delete plain.encrypted_db_pass;
    return plain;
  } catch (err) {
    // Rollback: remove master DB record if provisioning failed mid-way
    if (tenant) {
      await Tenant.destroy({ where: { tenant_id } }).catch(() => {});
    }
    await masterSequelize
      .query(`DROP DATABASE IF EXISTS \`${db_name}\``)
      .catch(() => {});
    throw err;
  }
};

// ============================================================================
// TENANT CONFIG UPDATE
// ============================================================================
const UPDATABLE_FIELDS = [
  "subscription_status", "tier", "max_users", "feature_flags",
  "display_name", "contact_email", "contact_phone",
  "monthly_rate", "next_billing_date",
  "cors_whitelist", "branding", "internal_notes",
  "default_language",
];

const parseJsonField = (val) => {
  if (val == null) return {};
  if (typeof val === "string") {
    try { return JSON.parse(val) || {}; } catch { return {}; }
  }
  return val;
};

const syncTenantConfigFromMaster = async (tenant) => {
  try {
    const conn = await getTenantConnection(
      tenant.db_name,
      tenant.db_user,
      tenant.encrypted_db_pass,
      tenant.db_host,
    );
    const models = initTenantModels(conn);

    const branding = parseJsonField(tenant.branding);
    const updates = {};
    if (branding.businessName) updates.business_display_name = branding.businessName;
    else if (tenant.display_name) updates.business_display_name = tenant.display_name;
    if (branding.primaryColor) updates.primary_color = branding.primaryColor;
    if (branding.secondaryColor) updates.secondary_color = branding.secondaryColor;
    if (branding.logoUrl !== undefined) updates.logo_url = branding.logoUrl || null;

    if (Object.keys(updates).length === 0) return;

    const existing = await models.TenantConfig.findOne({
      order: [["updatedAt", "DESC"]],
    });
    if (existing) {
      await existing.update(updates);
    } else {
      await models.TenantConfig.create({
        business_display_name: updates.business_display_name || "My Rental Co",
        primary_color: updates.primary_color || "#2563eb",
        secondary_color: updates.secondary_color || "#4f46e5",
        logo_url: updates.logo_url || null,
        currency_code: "LKR",
        timezone: "Asia/Colombo",
        status: 1,
      });
    }
  } catch (err) {
    console.warn(
      `⚠️ Could not sync TenantConfig for ${tenant.db_name}:`,
      err.message,
    );
  }
};

const recomputeCorsOrigins = async () => {
  const { PlatformConfig, Tenant } = getMasterModels();
  let globalOrigins = [];
  try {
    const config = await PlatformConfig.findByPk("cors_origins");
    if (config?.config_value) {
      const val = config.config_value;
      globalOrigins = typeof val === "string" ? JSON.parse(val) : val || [];
    }
  } catch {
    /* ignore */
  }
  const tenants = await Tenant.findAll({ attributes: ["cors_whitelist"] });
  const tenantOrigins = tenants.flatMap((t) => {
    const w = t.cors_whitelist;
    if (Array.isArray(w)) return w;
    if (typeof w === "string") {
      try { return JSON.parse(w) || []; } catch { return []; }
    }
    return [];
  });
  const merged = Array.from(new Set([...globalOrigins, ...tenantOrigins]));
  updateCorsOrigins(merged);
};

export const updateTenantConfig = async (tenantId, updates) => {
  const { Tenant } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);

  updates = sanitizeUpdatePayload({ ...updates });
  const filtered = {};
  for (const key of UPDATABLE_FIELDS) {
    if (updates[key] !== undefined) filtered[key] = updates[key];
  }

  const storedFlags = parseJsonField(tenant.feature_flags);
  if (filtered.feature_flags !== undefined) {
    const flags = parseJsonField(filtered.feature_flags);
    filtered.feature_flags = { ...flags, plan_overrides: normalizeOverrides(flags.plan_overrides) };
    // Only the overdue actions change this: a form saved from an older screen must not undo a timer.
    if (storedFlags.payment_notice) filtered.feature_flags.payment_notice = storedFlags.payment_notice;
    else delete filtered.feature_flags.payment_notice;
  }
  // Not overdue any more: the timer and its wording go with it.
  if (filtered.subscription_status !== undefined && filtered.subscription_status !== "Overdue" && storedFlags.payment_notice) {
    const { payment_notice, ...rest } = parseJsonField(filtered.feature_flags ?? tenant.feature_flags);
    filtered.feature_flags = rest;
  }

  await tenant.update(filtered);
  await tenant.reload();
  // A tier or exception change applies to the shop's very next request.
  clearPlanCache();
  clearTenantStatusCache();

  // Sync display_name + branding into the tenant's own TENANT_CONFIG
  if (filtered.display_name !== undefined || filtered.branding !== undefined) {
    await syncTenantConfigFromMaster(tenant);
  }

  // Refresh global CORS allow-list if per-tenant whitelist changed
  if (filtered.cors_whitelist !== undefined) {
    try { await recomputeCorsOrigins(); } catch (e) {
      console.warn("⚠️ recomputeCorsOrigins failed:", e.message);
    }
  }

  const plain = normalizeTenant(tenant.get({ plain: true }));
  delete plain.encrypted_db_pass;
  return plain;
};

export { recomputeCorsOrigins };

// ============================================================================
// LOGO UPLOAD
// ============================================================================
export const saveTenantLogo = async (tenantId, fileUrl) => {
  const { Tenant } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);

  const currentBranding =
    typeof tenant.branding === "string"
      ? (() => { try { return JSON.parse(tenant.branding); } catch { return {}; } })()
      : tenant.branding || {};
  const cleanedBranding = stripCorruptedSpreadKeys(currentBranding);
  cleanedBranding.logoUrl = fileUrl;

  await tenant.update({ branding: cleanedBranding });
  await tenant.reload();
  await syncTenantConfigFromMaster(tenant);

  const plain = normalizeTenant(tenant.get({ plain: true }));
  delete plain.encrypted_db_pass;
  return plain;
};

export const updateTenantSubscription = updateTenantConfig;

/** A shop's plan as it applies today, with what it is using, for the console's shop panel. */
/** A reset code the console hands over itself, and what it needs to send it on WhatsApp. */
export const createTenantUserResetCode = async (tenantId, userId) => {
  const { Tenant } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);
  const conn = await getTenantConnection(tenant.db_name, tenant.db_user, tenant.encrypted_db_pass, tenant.db_host);
  const user = await initTenantModels(conn).User.findByPk(userId, { attributes: ["email", "username", "first_name", "phone_number", "is_active"] });
  if (!user) throw new AppError("User not found.", 404);
  if (!user.is_active) throw new AppError("This user is deactivated. Activate them first.", 400);
  const { code, minutes } = await issueAdminResetCode(user.email);
  return { code, minutes, name: user.first_name || user.username, username: user.username, whatsapp_digits: pickWhatsAppNumber(user.phone_number).digits || "" };
};

export const getTenantPlanDetails = async (tenantId) => {
  const { Tenant } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);
  const plan = await getTenantPlan(tenant.db_name);
  let usage = null;
  try {
    const conn = await getTenantConnection(tenant.db_name, tenant.db_user, tenant.encrypted_db_pass, tenant.db_host);
    usage = await countUsage(initTenantModels(conn));
  } catch (err) {
    console.warn("plans: could not count usage", err?.message);
  }
  return { plan, usage };
};

// ============================================================================
// STATUS CONTROLS
// ============================================================================
export const suspendTenant = async (tenantId) =>
  updateTenantConfig(tenantId, { subscription_status: "Suspended" });

export const activateTenant = async (tenantId) =>
  updateTenantConfig(tenantId, { subscription_status: "Active" });

/** Mark a shop overdue, or change the timer and wording of one that already is. */
export const markTenantOverdue = async (tenantId, input = {}) => {
  const { Tenant } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);
  const flags = parseJsonField(tenant.feature_flags);
  const existing = tenant.subscription_status === "Overdue" ? flags.payment_notice : null;
  const payment_notice = buildShopNotice(input, await getNoticeDefaults(), existing);
  await tenant.update({ subscription_status: "Overdue", feature_flags: { ...flags, payment_notice } });
  await tenant.reload();
  clearTenantStatusCache();
  return tenant;
};

// ============================================================================
// BILLING / PAYMENT HISTORY
// ============================================================================
export const recordPayment = async (tenantId, paymentData) => {
  const { Tenant, TenantSubscription } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);

  const payment = await TenantSubscription.create({
    tenant_id: tenantId,
    plan_name: paymentData.plan_name || "Monthly",
    amount: paymentData.amount || 0,
    currency: paymentData.currency || "LKR",
    status: paymentData.status || "Paid",
    billing_period_start: paymentData.billing_period_start || null,
    billing_period_end: paymentData.billing_period_end || null,
    paid_at: paymentData.status === "Paid" ? new Date() : null,
    method: paymentData.method || null,
    reference_number: paymentData.reference_number || null,
    notes: paymentData.notes || null,
  });

  // Auto-activate if payment received and tenant was overdue
  if (paymentData.status === "Paid" && tenant.subscription_status === "Overdue") {
    await updateTenantConfig(tenantId, { subscription_status: "Active" });
  }

  return payment.get({ plain: true });
};

export const getPaymentHistory = async (tenantId) => {
  const { TenantSubscription, Tenant } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);

  const payments = await TenantSubscription.findAll({
    where: { tenant_id: tenantId },
    order: [["createdAt", "DESC"]],
  });
  return payments.map((p) => p.get({ plain: true }));
};

// ============================================================================
// GLOBAL CORS MANAGEMENT
// ============================================================================
export const getGlobalCors = async () => {
  const { PlatformConfig } = getMasterModels();
  const config = await PlatformConfig.findByPk("cors_origins");
  if (!config) return { origins: [] };
  const val = config.config_value;
  const origins = typeof val === 'string' ? JSON.parse(val) : val;
  return { origins };
};

export const updateGlobalCors = async (origins) => {
  const { PlatformConfig } = getMasterModels();
  await PlatformConfig.upsert({
    config_key: "cors_origins",
    config_value: origins,
    updatedAt: new Date(),
  });
  // Rebuild combined allow-list (global + per-tenant whitelists)
  await recomputeCorsOrigins();
  return { origins };
};

// ============================================================================
// TENANT USERS (for impersonation picker)
// ============================================================================
export const getTenantUsers = async (tenantId) => {
  const { Tenant } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);

  try {
    const conn = await getTenantConnection(
      tenant.db_name,
      tenant.db_user,
      tenant.encrypted_db_pass,
      tenant.db_host,
    );
    const models = initTenantModels(conn);

    const users = await models.User.findAll({
      attributes: ["user_id", "username", "email", "first_name", "last_name", "is_active"],
      include: [
        {
          model: models.Role,
          attributes: ["role_id", "role_name"],
          through: { attributes: [] },
        },
      ],
      order: [["user_id", "ASC"]],
    });

    return users.map((u) => ({
      user_id: u.user_id,
      username: u.username,
      email: u.email,
      first_name: u.first_name,
      last_name: u.last_name,
      status: u.is_active ? "Active" : "Inactive",
      is_active: u.is_active,
      roles: u.Roles?.map((r) => r.role_name) || [],
      role_ids: u.Roles?.map((r) => r.role_id) || [],
    }));
  } catch {
    // Tenant DB unreachable — return empty list gracefully
    return [];
  }
};

// ============================================================================
// TENANT USER CRUD
// ============================================================================
const getTenantConn = async (tenantId) => {
  const { Tenant } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);
  const conn = await getTenantConnection(
    tenant.db_name,
    tenant.db_user,
    tenant.encrypted_db_pass,
    tenant.db_host,
  );
  return { conn, models: initTenantModels(conn) };
};

export const getTenantRoles = async (tenantId) => {
  const { models } = await getTenantConn(tenantId);
  const roles = await models.Role.findAll({ attributes: ["role_id", "role_name", "hierarchy_level"], order: [["hierarchy_level", "DESC"]] });
  return roles.map((r) => r.get({ plain: true }));
};

export const createTenantUser = async (tenantId, { username, email, password, first_name, last_name, role_id }) => {
  const { GlobalUser } = getMasterModels();

  // Email uniqueness guard
  const existingGU = await GlobalUser.findOne({ where: { email } });
  if (existingGU) throw new AppError("A user with this email already exists.", 400);
  if (username?.includes("@")) throw new AppError("A username can't contain @.", 400);
  if (username && (await GlobalUser.findOne({ where: { username } }))) throw new AppError("That username is already taken.", 400);

  const { Tenant } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);

  const conn = await getTenantConnection(tenant.db_name, tenant.db_user, tenant.encrypted_db_pass, tenant.db_host);
  const models = initTenantModels(conn);

  const existingUser = await models.User.findOne({ where: { email } });
  if (existingUser) throw new AppError("Email already exists in this tenant.", 400);

  const password_hash = await bcrypt.hash(password, 12);

  // Get first warehouse for the new user
  const warehouse = await models.Warehouse.findOne({ order: [["warehouse_id", "ASC"]] });

  const newUser = await models.User.create({
    username,
    email,
    password_hash,
    first_name,
    last_name,
    nic_no: `SA-${Date.now()}`,
    warehouse_id: warehouse?.warehouse_id || null,
    is_active: true,
  });

  // Assign role if provided
  if (role_id) {
    const role = await models.Role.findByPk(role_id);
    if (role) await newUser.addRole(role);
  }

  // Create GlobalUser entry so they can log in
  await GlobalUser.create({ email, username, password_hash, target_tenant_id: tenantId });
  await newUser.update({ must_change_password: true });

  const plain = newUser.get({ plain: true });
  delete plain.password_hash;
  const roles = await newUser.getRoles({ attributes: ["role_name"] });
  plain.roles = roles.map((r) => r.role_name);
  plain.status = "Active";
  return plain;
};

export const updateTenantUser = async (tenantId, userId, { username, email, first_name, last_name, is_active, role_id, password }) => {
  const { GlobalUser } = getMasterModels();
  const { Tenant } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);

  const conn = await getTenantConnection(tenant.db_name, tenant.db_user, tenant.encrypted_db_pass, tenant.db_host);
  const models = initTenantModels(conn);

  const user = await models.User.findByPk(userId);
  if (!user) throw new AppError("User not found.", 404);

  const oldEmail = user.email;
  const updates = {};
  if (username !== undefined) updates.username = username;
  if (first_name !== undefined) updates.first_name = first_name;
  if (last_name !== undefined) updates.last_name = last_name;
  if (is_active !== undefined) updates.is_active = is_active;
  if (email !== undefined) updates.email = email;

  if (password) {
    updates.password_hash = await bcrypt.hash(password, 12);
  }

  await user.update(updates);

  // Update role if changed
  if (role_id !== undefined) {
    const role = await models.Role.findByPk(role_id);
    if (role) await user.setRoles([role]);
  }

  // Sync GlobalUser if email or password changed
  const emailChanged = email && email !== oldEmail;
  if (updates.username) {
    await GlobalUser.update({ username: updates.username }, { where: { email: oldEmail } }).catch((err) => {
      console.warn("username not added to login directory:", err?.message);
    });
  }
  if (emailChanged) {
    await GlobalUser.update({ email }, { where: { email: oldEmail } });
  }
  if (password && updates.password_hash) {
    await GlobalUser.update({ password_hash: updates.password_hash }, { where: { email: emailChanged ? email : oldEmail } });
  }

  const plain = user.get({ plain: true });
  delete plain.password_hash;
  const assignedRoles = await user.getRoles({ attributes: ["role_name"] });
  plain.roles = assignedRoles.map((r) => r.role_name);
  plain.status = user.is_active ? "Active" : "Inactive";
  return plain;
};

export const deleteTenantUser = async (tenantId, userId) => {
  const { GlobalUser, Tenant, PasswordResetCode } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);

  const conn = await getTenantConnection(tenant.db_name, tenant.db_user, tenant.encrypted_db_pass, tenant.db_host);
  const models = initTenantModels(conn);

  const user = await models.User.findByPk(userId, {
    include: [{ model: models.Role, attributes: ["hierarchy_level"] }],
  });
  if (!user) throw new AppError("User not found.", 404);

  // A shop must keep someone who can run it.
  if (user.is_active && user.Roles?.some((r) => Number(r.hierarchy_level) >= 100)) {
    const otherAdmin = await models.User.findOne({
      where: { user_id: { [Op.ne]: user.user_id }, is_active: true },
      include: [{ model: models.Role, where: { hierarchy_level: { [Op.gte]: 100 } }, attributes: ["role_id"] }],
    });
    if (!otherAdmin) throw new AppError("This is the shop's only active administrator, so it can't be removed.", 400);
  }

  const email = user.email;
  const login = await GlobalUser.findOne({ where: { email } });

  await revokeUserDevices(models, user.user_id);

  // Anyone with history stays on record, so old invoices and payments keep their name. They just can't log in.
  const where = (field) => ({ where: { [field]: user.user_id } });
  const history = (
    await Promise.all([
      models.Invoice.unscoped().count(where("issued_by_user_id")),
      models.Payment.count(where("received_by_user_id")),
      models.Expense.count(where("recorded_by_user_id")),
      models.InvoiceTrace.count(where("actor_user_id")),
    ])
  ).reduce((sum, n) => sum + n, 0);

  let archived = false;
  if (history > 0) {
    await user.update({ is_active: false });
    archived = true;
  } else {
    try {
      await user.setRoles([]);
      await user.destroy();
    } catch (err) {
      // Some other record still points at them: keep them on record, as with invoices.
      if (err?.name !== "SequelizeForeignKeyConstraintError") throw err;
      await user.update({ is_active: false });
      archived = true;
    }
  }

  if (login) await PasswordResetCode.destroy({ where: { global_user_id: login.global_user_id } });
  await GlobalUser.destroy({ where: { email } });
  return { archived };
};

// ============================================================================
// PLATFORM DASHBOARD KPIs
// ============================================================================
export const getPlatformDashboard = async () => {
  const { Tenant, GlobalUser, TenantSubscription, sequelize } = getMasterModels();

  const [
    totalTenants,
    activeTenants,
    suspendedTenants,
    overdueTenants,
    totalGlobalUsers,
    tierBreakdown,
    recentRevenue,
  ] = await Promise.all([
    Tenant.count(),
    Tenant.count({ where: { subscription_status: "Active" } }),
    Tenant.count({ where: { subscription_status: "Suspended" } }),
    Tenant.count({ where: { subscription_status: "Overdue" } }),
    GlobalUser.count(),
    Tenant.findAll({
      attributes: [
        "tier",
        [sequelize.fn("COUNT", sequelize.col("tenant_id")), "count"],
      ],
      group: ["tier"],
      raw: true,
    }),
    TenantSubscription.sum("amount", { where: { status: "Paid" } }),
  ]);

  return {
    totalTenants,
    activeTenants,
    suspendedTenants,
    overdueTenants,
    totalGlobalUsers,
    tierBreakdown,
    totalRevenuePaid: recentRevenue || 0,
  };
};

// ============================================================================
// IMPERSONATION ENGINE
// ============================================================================
/**
 * Opens a shop for GearGrid's own admin. No shop password is used and nothing is added to the shop's
 * users: it is one of the shop's own logins, by default its top admin. Every opening is written to the
 * super admin log.
 */
export const openShop = async (superAdminId, tenantId, targetUserId = null) => {
  const { Tenant, AuditLog } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);

  const conn = await getTenantConnection(tenant.db_name, tenant.db_user, tenant.encrypted_db_pass, tenant.db_host);
  const models = initTenantModels(conn);
  const users = await models.User.findAll({
    where: { is_active: true, ...(targetUserId ? { user_id: targetUserId } : {}) },
    include: [{ model: models.Role, attributes: ["hierarchy_level"], through: { attributes: [] } }],
    order: [["user_id", "ASC"]],
  });
  const level = (u) => Math.max(-1, ...(u.Roles ?? []).map((r) => Number(r.hierarchy_level) || 0));
  const user = users.filter((u) => u.Roles?.length).sort((a, b) => level(b) - level(a))[0];
  if (!user) throw new AppError(targetUserId ? "This user is switched off or has no role." : "This shop has no active user to open it with.", 404);

  const session = await openSession(
    { email: user.email, db_name: tenant.db_name, db_user: tenant.db_user, encrypted_db_pass: tenant.encrypted_db_pass, db_host: tenant.db_host },
    { support: { superAdminId } },
  );
  await AuditLog.create({
    super_admin_id: superAdminId,
    action: "IMPERSONATION",
    target_tenant_id: tenantId,
    target_user_id: user.user_id,
    metadata: { targetUsername: user.username, tenantDbName: tenant.db_name },
  });
  return { token: session.accessToken, user: session.user, shop: tenant.display_name, hours: SUPPORT_HOURS };
};

// ============================================================================
// AUDIT LOG
// ============================================================================
export const getAuditLog = async (page = 1, limit = 50) => {
  const { AuditLog, SuperAdmin } = getMasterModels();
  const offset = (page - 1) * limit;

  const { count, rows } = await AuditLog.findAndCountAll({
    include: [{ model: SuperAdmin, attributes: ["email", "display_name"] }],
    order: [["createdAt", "DESC"]],
    limit,
    offset,
  });

  return { totalItems: count, logs: rows };
};
