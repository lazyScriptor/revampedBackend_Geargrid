import { Op, QueryTypes } from "sequelize";
import { ZodError } from "zod";
import { getCachedTenantConnection } from "../config/database.js";
import { initTenantModels } from "../models/index.js";
import { isUserAdmin } from "../services/userService.js";
import * as bulkJobService from "../services/bulkJobService.js";
import recalculateCustomerTiers from "../workers/handlers/recalculateCustomerTiers.js";
import {
  OPEN_INVOICE_STATUSES_SQL,
  PAID_PER_INVOICE_SQL,
  liveTotalExpr,
  owedExpr,
} from "../utils/invoiceBalance.js";
import { dayInShopTz } from "../utils/rentalDays.js";
import AppError from "../utils/AppError.js";
import catchAsync from "../utils/catchAsync.js";
import {
  SHOP_TIMEZONE,
  countCurrentLevels,
  evaluateCustomers,
  fetchCustomerTierFigures,
  previewTiers,
  readTierConfigRecord,
  resolveTierMeta,
  validateTierSettings,
} from "../modules/tiers/index.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const INLINE_RECALC_THRESHOLD = 500;

export const getModels = (req) => {
  const conn = getCachedTenantConnection(req.user.tenantDbName);
  return initTenantModels(conn);
};

export const resolveReqLang = (req) => {
  const raw = String(req.query?.lang || req.headers?.["accept-language"] || "en")
    .trim()
    .toLowerCase();
  if (raw.startsWith("si")) return "si";
  return "en";
};

export const requireAdmin = async (req, _res, next) => {
  try {
    const models = getModels(req);
    const userId = req.user?.userId || req.user?.id;
    const user = await models.User.findByPk(userId, {
      attributes: ["user_id", "is_active"],
      include: models.Role
        ? [
            {
              model: models.Role,
              attributes: ["role_id", "role_name", "hierarchy_level", "is_active"],
              through: { attributes: [] },
            },
          ]
        : [],
    });
    if (!isUserAdmin(user)) {
      return next(new AppError("Administrator access is required.", 403));
    }
    return next();
  } catch (err) {
    return next(err);
  }
};

const parseOrThrowSettings = (rawBody) => {
  try {
    return validateTierSettings(rawBody);
  } catch (err) {
    if (err instanceof ZodError) {
      const msg = err.issues?.[0]?.message || "Invalid customer tier settings.";
      throw new AppError(msg, 400);
    }
    throw err;
  }
};

const createAndRunRecalcJob = async (models, tenantDbName, userId, { reasonContext, settingsHistoryId }) => {
  const activeCount = models.Customer?.count
    ? await models.Customer.count({
        where: {
          customer_delete_status: false,
          is_walk_in: { [Op.not]: true },
        },
      }).catch(() => 0)
    : 0;

  let job = await bulkJobService.createJob(models, {
    userId,
    operation: "recalculate_customer_tiers",
    entity: "customers",
    mode: "update",
    params: { reasonContext, settingsHistoryId },
  });

  if (activeCount <= INLINE_RECALC_THRESHOLD) {
    try {
      await bulkJobService.updateProgress(models, job.job_id, {
        progress: 10,
        processedCount: 0,
        totalCount: activeCount,
      });
      const result = await recalculateCustomerTiers({
        tenantDbName,
        models,
        job,
        reportProgress: ({ progress, processedCount, totalCount }) =>
          bulkJobService.updateProgress(models, job.job_id, {
            progress,
            processedCount,
            totalCount,
          }),
      });
      job = await bulkJobService.completeJob(models, job.job_id, {
        resultPayload: result.resultPayload || null,
      });
    } catch (err) {
      await bulkJobService.failJob(models, job.job_id, err?.message || "Recalculation failed");
      throw err;
    }
  }

  return job;
};

const persistSettingsChange = async (
  models,
  tenantDbName,
  userId,
  nextSettings,
  source = "manual",
) => {
  const rec = await readTierConfigRecord(models);
  const { config, customSettings, settings: previousSettings } = rec;
  if (!config) {
    throw new AppError("Tenant config missing.", 500);
  }

  const now = new Date();
  let lastSavedCounts = null;
  try {
    const figures = await fetchCustomerTierFigures(models, "all", { now, settings: nextSettings });
    lastSavedCounts = countCurrentLevels(figures, nextSettings);
  } catch {
    lastSavedCounts = null;
  }

  await config.update({
    custom_settings: {
      ...customSettings,
      customer_tiers: {
        ...nextSettings,
        suggestion: null,
        ...(lastSavedCounts ? { last_saved_counts: lastSavedCounts } : {}),
      },
    },
  });

  let historyEntry = null;
  if (models.CustomerTierSettingsHistory?.create) {
    historyEntry = await models.CustomerTierSettingsHistory.create({
      previous_settings: previousSettings,
      new_settings: nextSettings,
      source,
      customers_moved: 0,
      changed_by: userId ?? null,
    });
  }

  const job = await createAndRunRecalcJob(models, tenantDbName, userId, {
    reasonContext: "settings_changed",
    settingsHistoryId: historyEntry?.history_id ?? null,
  });

  return { settings: nextSettings, job, history_id: historyEntry?.history_id ?? null };
};

export const getSettings = catchAsync(async (req, res) => {
  const models = getModels(req);
  const rec = await readTierConfigRecord(models);

  let history = [];
  if (models.CustomerTierSettingsHistory?.findAll) {
    const rows = await models.CustomerTierSettingsHistory.findAll({
      include: models.User
        ? [
            {
              model: models.User,
              as: "ChangedByUser",
              attributes: ["user_id", "username", "first_name", "last_name"],
              required: false,
            },
          ]
        : [],
      order: [
        ["createdAt", "DESC"],
        ["history_id", "DESC"],
      ],
      limit: 15,
    });
    history = rows.map((r) => (typeof r.toJSON === "function" ? r.toJSON() : r));
  }

  res.status(200).json({
    status: "success",
    data: {
      settings: rec.settings,
      suggestion: rec.suggestion,
      history,
    },
  });
});

export const updateSettings = catchAsync(async (req, res) => {
  const models = getModels(req);
  const validated = parseOrThrowSettings(req.body);
  const userId = req.user?.userId || req.user?.id || null;
  const out = await persistSettingsChange(
    models,
    req.user?.tenantDbName,
    userId,
    validated,
    "manual",
  );
  res.status(200).json({
    status: "success",
    data: out,
  });
});

export const previewSettings = catchAsync(async (req, res) => {
  const models = getModels(req);
  const validated = parseOrThrowSettings(req.body);
  const lang = resolveReqLang(req);
  const result = await previewTiers(models, validated, { now: new Date(), lang });
  res.status(200).json({
    status: "success",
    data: result,
  });
});

export const applySuggestion = catchAsync(async (req, res) => {
  const models = getModels(req);
  const rec = await readTierConfigRecord(models);
  if (!rec.suggestion || !Array.isArray(rec.suggestion.proposed_tiers)) {
    throw new AppError("No active tier suggestion to apply.", 404);
  }
  const validated = parseOrThrowSettings({
    ...rec.settings,
    tiers: rec.suggestion.proposed_tiers,
  });
  const userId = req.user?.userId || req.user?.id || null;
  const out = await persistSettingsChange(
    models,
    req.user?.tenantDbName,
    userId,
    validated,
    "monthly_suggestion",
  );
  res.status(200).json({
    status: "success",
    data: out,
  });
});

export const dismissSuggestion = catchAsync(async (req, res) => {
  const models = getModels(req);
  const rec = await readTierConfigRecord(models);
  if (rec.config && rec.rawTiersBlock?.suggestion) {
    await rec.config.update({
      custom_settings: {
        ...rec.customSettings,
        customer_tiers: {
          ...rec.rawTiersBlock,
          suggestion: null,
        },
      },
    });
  }
  res.status(200).json({
    status: "success",
    data: { suggestion: null },
  });
});

export const revertSettings = catchAsync(async (req, res) => {
  const models = getModels(req);
  const historyId = Number(req.params.historyId);
  if (!Number.isInteger(historyId) || historyId <= 0) {
    throw new AppError("Invalid historyId.", 400);
  }
  const row = await models.CustomerTierSettingsHistory.findByPk(historyId);
  if (!row) {
    throw new AppError("Settings history entry not found.", 404);
  }
  const validated = parseOrThrowSettings(row.previous_settings);
  const userId = req.user?.userId || req.user?.id || null;
  const out = await persistSettingsChange(
    models,
    req.user?.tenantDbName,
    userId,
    validated,
    "revert",
  );
  res.status(200).json({
    status: "success",
    data: out,
  });
});

export const getSummary = catchAsync(async (req, res) => {
  const models = getModels(req);
  const lang = resolveReqLang(req);
  const rec = await readTierConfigRecord(models);
  const settings = rec.settings;
  const tz = rec.timezone || SHOP_TIMEZONE;
  const now = new Date();

  const fromYmd =
    req.query.from && /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from))
      ? String(req.query.from)
      : dayInShopTz(new Date(now.getTime() - (settings.window_days || 180) * DAY_MS), tz);
  const toYmd =
    req.query.to && /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to))
      ? String(req.query.to)
      : dayInShopTz(now, tz);

  const selectType = models.sequelize?.constructor?.QueryTypes?.SELECT || QueryTypes.SELECT;
  const grouped = await models.sequelize.query(
    `SELECT
      c.tier_level,
      COUNT(*) AS customer_count,
      COALESCE(SUM(COALESCE(inv.billed_total, 0)), 0) AS billed_total,
      COALESCE(SUM(COALESCE(pay.paid_total, 0)), 0) AS paid_total,
      COALESCE(SUM(COALESCE(op.owed_total, 0)), 0) AS owed_total
    FROM CUSTOMERS c
    LEFT JOIN (
      SELECT i.customer_id, COALESCE(SUM(${liveTotalExpr("i")}), 0) AS billed_total
      FROM INVOICES i
      WHERE i.is_deleted = 0
        AND DATE(i.issued_date) BETWEEN :fromYmd AND :toYmd
      GROUP BY i.customer_id
    ) inv ON inv.customer_id = c.customer_id
    LEFT JOIN (
      SELECT i.customer_id, COALESCE(SUM(p.payment_amount), 0) AS paid_total
      FROM PAYMENTS p
      INNER JOIN INVOICES i ON i.invoice_id = p.invoice_id
      WHERE p.is_voided = 0
        AND i.is_deleted = 0
        AND DATE(p.payment_date) BETWEEN :fromYmd AND :toYmd
      GROUP BY i.customer_id
    ) pay ON pay.customer_id = c.customer_id
    LEFT JOIN (
      SELECT i.customer_id, COALESCE(SUM(GREATEST(0, ${owedExpr("i", "ps.total_paid")})), 0) AS owed_total
      FROM INVOICES i
      LEFT JOIN ${PAID_PER_INVOICE_SQL} ps ON ps.invoice_id = i.invoice_id
      WHERE i.is_deleted = 0
        AND i.status IN ${OPEN_INVOICE_STATUSES_SQL}
      GROUP BY i.customer_id
    ) op ON op.customer_id = c.customer_id
    WHERE c.customer_delete_status = 0
      AND COALESCE(c.is_walk_in, 0) = 0
    GROUP BY c.tier_level`,
    {
      replacements: { fromYmd, toYmd },
      type: selectType,
    },
  );

  const byLevel = new Map();
  let unrankedCount = 0;
  let totalCustomers = 0;
  let totalPaid = 0;
  let totalBilled = 0;
  let totalOwed = 0;

  for (const row of grouped || []) {
    const cnt = Number(row.customer_count || 0);
    const paid = Number(row.paid_total || 0);
    const billed = Number(row.billed_total || 0);
    const owed = Number(row.owed_total || 0);
    totalCustomers += cnt;
    totalPaid += paid;
    totalBilled += billed;
    totalOwed += owed;
    if (row.tier_level == null) {
      unrankedCount += cnt;
    } else {
      byLevel.set(Number(row.tier_level), {
        customer_count: cnt,
        paid_total: paid,
        billed_total: billed,
        owed_total: owed,
      });
    }
  }

  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const totalRevenueMetric = settings.metric === "billed" ? totalBilled : totalPaid;

  const tiers = [...(settings.tiers || [])]
    .sort((a, b) => a.level - b.level)
    .map((t) => {
      const meta = resolveTierMeta(settings, t.level, lang);
      const b = byLevel.get(Number(t.level)) || {
        customer_count: 0,
        paid_total: 0,
        billed_total: 0,
        owed_total: 0,
      };
      const metricTotal = settings.metric === "billed" ? b.billed_total : b.paid_total;
      return {
        level: Number(t.level),
        key: t.key,
        name: meta?.name || t.name.en,
        color: t.color,
        icon: t.icon,
        customer_count: b.customer_count,
        customer_share_pct:
          totalCustomers > 0 ? r2((b.customer_count / totalCustomers) * 100) : 0,
        paid_total: r2(b.paid_total),
        billed_total: r2(b.billed_total),
        metric_total: r2(metricTotal),
        revenue_share_pct:
          totalRevenueMetric > 0 ? r2((metricTotal / totalRevenueMetric) * 100) : 0,
        owed_total: r2(b.owed_total),
      };
    });

  res.status(200).json({
    status: "success",
    data: {
      enabled: settings.enabled,
      line_mode: settings.line_mode,
      metric: settings.metric,
      window_days: settings.window_days,
      show_on: settings.show_on,
      from: fromYmd,
      to: toYmd,
      total_customers: totalCustomers,
      unranked_count: unrankedCount,
      total_paid: r2(totalPaid),
      total_billed: r2(totalBilled),
      total_owed: r2(totalOwed),
      tiers,
    },
  });
});

export { evaluateCustomers };
