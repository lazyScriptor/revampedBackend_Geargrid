import { QueryTypes } from "sequelize";
import {
  OPEN_INVOICE_STATUSES_SQL,
  PAID_PER_INVOICE_SQL,
  liveTotalExpr,
  owedExpr,
} from "../../utils/invoiceBalance.js";
import { dayInShopTz } from "../../utils/rentalDays.js";
import { ensureFreshAccruals } from "../../services/accrualService.js";
import { touchCustomerBrief } from "../../services/customerBriefService.js";
import { notifyEvent } from "../../services/pushEventService.js";
import {
  SHOP_TIMEZONE,
  getTierSettings,
  readTierConfigRecord,
  resolveTierMeta,
} from "./settings.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// Bills are stored in UTC; a visit is a shop day. Sri Lanka has no daylight saving.
const SHOP_DAY_SQL = "DATE(DATE_ADD(i.issued_date, INTERVAL 330 MINUTE))";

/** Whole points for money received plus visits, so nobody is one hidden decimal short of a level. */
export const pointsFor = (paid, visits, points) =>
  Math.max(
    0,
    Math.floor(Number(paid || 0) / Number(points?.rupees_per_point || 100)) +
      Math.round(Number(visits || 0) * Number(points?.points_per_visit ?? 10)),
  );

export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const customerDisplayName = (c) => {
  if (!c) return "";
  const full = [c.first_name, c.last_name]
    .map((s) => (s ? String(s).trim() : ""))
    .filter(Boolean)
    .join(" ");
  if (full) return full;
  if (c.company_name && String(c.company_name).trim()) return String(c.company_name).trim();
  return `Customer #${c.customer_id}`;
};

export const qualifiesForFixedTier = (tier, metricValue, billCount, isLastCatchAll = false) => {
  if (isLastCatchAll) return true;
  const minAmt = Number(tier.min_amount || 0);
  const hasBillsRule = tier.min_bills != null && Number(tier.min_bills) > 0;
  const meetsAmount = Number(metricValue || 0) >= minAmt;

  if (!hasBillsRule) {
    return meetsAmount;
  }

  const meetsBills = Number(billCount || 0) >= Number(tier.min_bills);
  if (tier.combine === "both") {
    return meetsAmount && meetsBills;
  }
  // If combine === "either" and a non-last tier has min_amount === 0 alongside min_bills,
  // avoid matching 0-activity customers on the empty amount rule.
  if (minAmt === 0) {
    return meetsBills;
  }
  return meetsAmount || meetsBills;
};

export const computeFixedRawLevel = ({ metricValue = 0, billCount = 0 }, settings) => {
  const sorted = [...(settings?.tiers || [])].sort((a, b) => a.level - b.level);
  if (sorted.length === 0) return 1;
  for (let i = 0; i < sorted.length; i += 1) {
    const isLast = i === sorted.length - 1;
    if (qualifiesForFixedTier(sorted[i], metricValue, billCount, isLast)) {
      return Number(sorted[i].level);
    }
  }
  return Number(sorted[sorted.length - 1].level);
};

/**
 * Assigns rank-based levels across active non-walk-in customers.
 * Customers with identical metricValue share the same 1-based competition rank
 * (tied customers get the higher tier). Each tier keeps its optional min_amount
 * / min_bills floor so low-activity customers don't float into top tiers.
 */
export const computeRankAssignments = (figuresList, settings) => {
  const out = new Map();
  if (!Array.isArray(figuresList) || figuresList.length === 0) return out;

  const sortedTiers = [...(settings?.tiers || [])].sort((a, b) => a.level - b.level);
  const shares = settings.rank_shares || [];
  const totalCount = figuresList.length;
  const lastLevel = Number(sortedTiers[sortedTiers.length - 1].level);

  const cumulativeBounds = [];
  let runningPct = 0;
  for (let i = 0; i < sortedTiers.length - 1; i += 1) {
    runningPct += Number(shares[i] || 0);
    cumulativeBounds.push(Math.round((runningPct / 100) * totalCount));
  }

  const ordered = [...figuresList].sort((a, b) => {
    const diff = Number(b.metricValue || 0) - Number(a.metricValue || 0);
    if (diff !== 0) return diff;
    const bDiff = Number(b.billCount || 0) - Number(a.billCount || 0);
    if (bDiff !== 0) return bDiff;
    return Number(a.customer_id) - Number(b.customer_id);
  });

  let currentRank = 1;
  for (let i = 0; i < ordered.length; i += 1) {
    const item = ordered[i];
    if (i > 0 && Number(item.metricValue || 0) < Number(ordered[i - 1].metricValue || 0)) {
      currentRank = i + 1;
    }

    let assigned = lastLevel;
    for (let tIdx = 0; tIdx < sortedTiers.length - 1; tIdx += 1) {
      const tier = sortedTiers[tIdx];
      const bound = cumulativeBounds[tIdx];
      const meetsRank = bound > 0 && currentRank <= bound;
      const meetsFloor = qualifiesForFixedTier(tier, item.metricValue, item.billCount, false);
      if (meetsRank && meetsFloor) {
        assigned = Number(tier.level);
        break;
      }
    }
    out.set(Number(item.customer_id), assigned);
  }

  return out;
};

/**
 * Pure decision function for one customer's tier state. Zero I/O.
 */
export const decideTier = (
  input,
  settings,
  now = new Date(),
  { tz = SHOP_TIMEZONE, ignoreGrace = false, reasonContext = "auto" } = {},
) => {
  const maxLevel = Math.max(1, (settings?.tiers || []).length);
  const clampLevel = (lvl) => Math.min(Math.max(1, Number(lvl)), maxLevel);

  const metricValue = round2(Math.max(0, Number(input.metricValue || 0)));
  const billCount = Math.max(0, Math.trunc(Number(input.billCount || 0)));
  const totalOwed = round2(Math.max(0, Number(input.totalOwed || 0)));
  const daysSincePayment =
    input.daysSincePayment != null && Number.isFinite(Number(input.daysSincePayment))
      ? Math.max(0, Number(input.daysSincePayment))
      : null;

  const prev = input.prev || {};
  const prevLevel = prev.tier_level != null ? Number(prev.tier_level) : null;
  const prevAuto = prev.tier_auto_level != null ? clampLevel(prev.tier_auto_level) : null;
  const prevBelowSince = prev.tier_below_since ? new Date(prev.tier_below_since) : null;

  const rawQualifiedLevel = clampLevel(
    input.precomputedRawLevel != null
      ? input.precomputedRawLevel
      : computeFixedRawLevel({ metricValue, billCount }, settings),
  );

  // 1. Auto level + downgrade grace
  const graceDays = Math.max(0, Number(settings?.downgrade_grace_days ?? 30));
  let nextAutoLevel;
  let nextBelowSince = null;

  if (prevAuto == null || ignoreGrace || graceDays <= 0) {
    nextAutoLevel = rawQualifiedLevel;
    nextBelowSince = null;
  } else if (rawQualifiedLevel <= prevAuto) {
    // Improved or held level -> immediate update & clear any grace hold
    nextAutoLevel = rawQualifiedLevel;
    nextBelowSince = null;
  } else {
    // Dropped below previous auto level
    const belowStart =
      prevBelowSince && !Number.isNaN(prevBelowSince.getTime()) ? prevBelowSince : now;
    const elapsedDays = (now.getTime() - belowStart.getTime()) / DAY_MS;
    if (elapsedDays >= graceDays) {
      nextAutoLevel = rawQualifiedLevel;
      nextBelowSince = null;
    } else {
      nextAutoLevel = prevAuto;
      nextBelowSince = belowStart;
    }
  }

  // 2. Manual override expiry check
  const todayYmd = dayInShopTz(now, tz);
  let nextOverrideLevel =
    prev.tier_override_level != null ? clampLevel(prev.tier_override_level) : null;
  let nextOverrideReason = prev.tier_override_reason ?? null;
  let nextOverrideUntil = prev.tier_override_until
    ? String(prev.tier_override_until).slice(0, 10)
    : null;
  let nextOverrideBy = prev.tier_override_by != null ? Number(prev.tier_override_by) : null;
  let overrideExpired = false;

  if (nextOverrideLevel != null && nextOverrideUntil && nextOverrideUntil < todayYmd) {
    overrideExpired = true;
    nextOverrideLevel = null;
    nextOverrideReason = null;
    nextOverrideUntil = null;
    nextOverrideBy = null;
  }

  // 3. Effective tier precedence: Blacklisted > Manual Override > Unpaid Cap > Auto
  const isBlacklisted = input.status === "Blacklisted";
  const capCfg = settings?.unpaid_cap || {};
  const capTargetLevel = clampLevel(capCfg.cap_at_level ?? 3);
  const overMaxOwed =
    Boolean(capCfg.enabled) && Number(capCfg.max_owed || 0) > 0 && totalOwed > Number(capCfg.max_owed);
  const overMaxDays =
    Boolean(capCfg.enabled) &&
    totalOwed > 0.009 &&
    Number(capCfg.max_days_since_payment || 0) > 0 &&
    daysSincePayment != null &&
    daysSincePayment >= Number(capCfg.max_days_since_payment);
  const unpaidCapTriggered = (overMaxOwed || overMaxDays) && nextAutoLevel < capTargetLevel;

  let effectiveLevel;
  let activeRule;

  if (isBlacklisted) {
    effectiveLevel = clampLevel(settings?.blacklisted_level ?? maxLevel);
    activeRule = "blacklisted";
  } else if (nextOverrideLevel != null) {
    effectiveLevel = nextOverrideLevel;
    activeRule = "manual_override";
  } else if (unpaidCapTriggered) {
    effectiveLevel = capTargetLevel;
    activeRule = "unpaid_cap";
  } else {
    effectiveLevel = nextAutoLevel;
    activeRule = "auto";
  }

  const levelChanged = prevLevel !== effectiveLevel;
  const shouldWriteHistory = levelChanged || overrideExpired;

  let historyReason = null;
  if (shouldWriteHistory) {
    if (reasonContext === "settings_changed") {
      historyReason = "settings_changed";
    } else if (reasonContext === "manual_override") {
      historyReason = "manual_override";
    } else if (reasonContext === "override_removed") {
      historyReason = "override_removed";
    } else if (activeRule === "blacklisted") {
      historyReason = "blacklisted";
    } else if (overrideExpired) {
      historyReason = "override_expired";
    } else if (activeRule === "unpaid_cap") {
      historyReason = "unpaid_cap";
    } else if (prevLevel == null || effectiveLevel < prevLevel) {
      historyReason = "auto_up";
    } else {
      historyReason = "auto_down";
    }
  }

  const nextTierSince =
    prevLevel == null || levelChanged || !prev.tier_since ? now : new Date(prev.tier_since);

  // User refinement #4: ONLY treat as real upgrade when customer previously had a non-null tier.
  const isRealUpgrade = prevLevel !== null && effectiveLevel < prevLevel;

  return {
    tier_level: effectiveLevel,
    tier_auto_level: nextAutoLevel,
    tier_override_level: nextOverrideLevel,
    tier_override_reason: nextOverrideReason,
    tier_override_until: nextOverrideUntil,
    tier_override_by: nextOverrideBy,
    tier_since: nextTierSince,
    tier_metric_value: metricValue,
    tier_bill_count: billCount,
    tier_below_since: nextBelowSince,
    rawQualifiedLevel,
    totalOwed,
    daysSincePayment,
    activeRule,
    prevLevel,
    levelChanged,
    overrideExpired,
    shouldWriteHistory,
    historyReason,
    isRealUpgrade,
  };
};

/**
 * Fetches metric totals, bill counts, open owed amount, last payment date, and existing
 * tier state for target customers in ONE grouped SQL query.
 */
export const fetchCustomerTierFigures = async (
  models,
  targetIds = "all",
  { now = new Date(), settings } = {},
) => {
  // window_days 0 = all time
  const rawWindowDays = Number(settings?.window_days ?? 180);
  const winStart = rawWindowDays === 0 ? new Date(0) : new Date(now.getTime() - Math.max(1, rawWindowDays) * DAY_MS);
  // Ceiled to next whole second so MySQL DATETIME(0) rounding doesn't exclude bills stamped at `now`.
  const winEnd = new Date(Math.ceil(now.getTime() / 1000) * 1000);

  const isSubset = Array.isArray(targetIds) && targetIds.length > 0;
  const needAllForRank = settings?.line_mode === "rank";
  const applyIdFilter = isSubset && !needAllForRank;

  // Formatted as UTC text on purpose: Sequelize formats Date replacements in the server's local zone,
  // but the connection stores and compares UTC (so the window would drift on a non-UTC machine).
  const sqlUtc = (d) => d.toISOString().slice(0, 19).replace("T", " ");
  const replacements = { winStart: sqlUtc(winStart), winEnd: sqlUtc(winEnd) };
  let whereExtra = "";
  if (applyIdFilter) {
    whereExtra = " AND c.customer_id IN (:targetIds)";
    replacements.targetIds = targetIds.map(Number);
  }

  const sql = `
    SELECT
      c.customer_id,
      c.first_name,
      c.last_name,
      c.company_name,
      c.status,
      c.tier_level,
      c.tier_auto_level,
      c.tier_override_level,
      c.tier_override_reason,
      c.tier_override_until,
      c.tier_override_by,
      c.tier_since,
      c.tier_metric_value,
      c.tier_bill_count,
      c.tier_evaluated_at,
      c.tier_below_since,
      COALESCE(win_inv.bill_count, 0) AS bill_count,
      COALESCE(win_inv.billed_total, 0) AS billed_total,
      COALESCE(win_pay.paid_total, 0) AS paid_total,
      COALESCE(win_visit.visits, 0) AS paid_visits,
      c.lifetime_paid, c.lifetime_visits, c.returned_owed, c.damage_bills, c.rating_count,
      COALESCE(life_pay.paid, 0) AS new_lifetime_paid,
      COALESCE(life_inv.visits, 0) AS new_lifetime_visits,
      COALESCE(open_inv.returned_owed, 0) AS new_returned_owed,
      COALESCE(dmg.bills, 0) AS new_damage_bills,
      COALESCE(rev.ratings, 0) AS new_rating_count,
      COALESCE(open_inv.total_owed, 0) AS total_owed,
      open_inv.oldest_unpaid_issued_at,
      last_pay.last_payment_at
    FROM CUSTOMERS c
    LEFT JOIN (
      SELECT
        i.customer_id,
        COUNT(*) AS bill_count,
        COALESCE(SUM(${liveTotalExpr("i")}), 0) AS billed_total
      FROM INVOICES i
      WHERE i.is_deleted = 0
        AND i.issued_date >= :winStart
        AND i.issued_date <= :winEnd
      GROUP BY i.customer_id
    ) win_inv ON win_inv.customer_id = c.customer_id
    LEFT JOIN (
      SELECT
        i.customer_id,
        COALESCE(SUM(p.payment_amount), 0) AS paid_total
      FROM PAYMENTS p
      INNER JOIN INVOICES i ON i.invoice_id = p.invoice_id
      WHERE p.is_voided = 0
        AND i.is_deleted = 0
        AND p.payment_date >= :winStart
        AND p.payment_date <= :winEnd
      GROUP BY i.customer_id
    ) win_pay ON win_pay.customer_id = c.customer_id
    LEFT JOIN (
      SELECT i.customer_id, COUNT(DISTINCT ${SHOP_DAY_SQL}) AS visits
      FROM INVOICES i
      INNER JOIN ${PAID_PER_INVOICE_SQL} vp ON vp.invoice_id = i.invoice_id
      WHERE i.is_deleted = 0
        AND i.issued_date >= :winStart
        AND i.issued_date <= :winEnd
        AND vp.total_paid > 0
        AND ${owedExpr("i", "vp.total_paid")} <= 0.009
      GROUP BY i.customer_id
    ) win_visit ON win_visit.customer_id = c.customer_id
    LEFT JOIN (
      SELECT i.customer_id, SUM(p.payment_amount) AS paid
      FROM PAYMENTS p
      INNER JOIN INVOICES i ON i.invoice_id = p.invoice_id
      WHERE p.is_voided = 0 AND i.is_deleted = 0
      GROUP BY i.customer_id
    ) life_pay ON life_pay.customer_id = c.customer_id
    LEFT JOIN (
      SELECT i.customer_id, COUNT(DISTINCT ${SHOP_DAY_SQL}) AS visits
      FROM INVOICES i
      WHERE i.is_deleted = 0
      GROUP BY i.customer_id
    ) life_inv ON life_inv.customer_id = c.customer_id
    LEFT JOIN (
      SELECT i.customer_id, COUNT(DISTINCT i.invoice_id) AS bills
      FROM DEFECT_LOGS d
      INNER JOIN INVOICES i ON i.invoice_id = d.reported_on_invoice_id
      WHERE i.is_deleted = 0 AND d.reported_date >= :winStart
      GROUP BY i.customer_id
    ) dmg ON dmg.customer_id = c.customer_id
    LEFT JOIN (
      SELECT r.customer_id, COUNT(*) AS ratings
      FROM INVOICE_REVIEWS r
      WHERE r.is_primary = 1 AND r.rating IS NOT NULL
      GROUP BY r.customer_id
    ) rev ON rev.customer_id = c.customer_id
    LEFT JOIN (
      SELECT
        i.customer_id,
        COALESCE(SUM(${owedExpr("i", "paid_sub.total_paid")}), 0) AS total_owed,
        COALESCE(SUM(CASE WHEN i.status = 'PendingPayment' THEN GREATEST(0, ${owedExpr("i", "paid_sub.total_paid")}) ELSE 0 END), 0) AS returned_owed,
        MIN(CASE WHEN ${owedExpr("i", "paid_sub.total_paid")} > 0.009 THEN i.issued_date ELSE NULL END) AS oldest_unpaid_issued_at
      FROM INVOICES i
      LEFT JOIN ${PAID_PER_INVOICE_SQL} paid_sub ON paid_sub.invoice_id = i.invoice_id
      WHERE i.is_deleted = 0
        AND i.status IN ${OPEN_INVOICE_STATUSES_SQL}
      GROUP BY i.customer_id
    ) open_inv ON open_inv.customer_id = c.customer_id
    LEFT JOIN (
      SELECT
        i.customer_id,
        MAX(p.payment_date) AS last_payment_at
      FROM PAYMENTS p
      INNER JOIN INVOICES i ON i.invoice_id = p.invoice_id
      WHERE p.is_voided = 0
        AND p.payment_amount > 0
        AND i.is_deleted = 0
      GROUP BY i.customer_id
    ) last_pay ON last_pay.customer_id = c.customer_id
    WHERE c.customer_delete_status = 0
      AND COALESCE(c.is_walk_in, 0) = 0
      ${whereExtra}
    ORDER BY c.customer_id ASC
  `;

  const rows = await models.sequelize.query(sql, {
    replacements,
    type: QueryTypes.SELECT,
  });

  return rows.map((r) => {
    const byPoints = settings?.metric === "points";
    const visits = Math.max(0, Number(r.paid_visits || 0));
    const metricValue = byPoints
      ? pointsFor(r.paid_total, visits, settings.points)
      : Math.max(0, Number((settings?.metric === "billed" ? r.billed_total : r.paid_total) || 0));
    const totalOwed = Math.max(0, Number(r.total_owed || 0));
    const refDate = r.last_payment_at || r.oldest_unpaid_issued_at || null;
    let daysSincePayment = null;
    if (totalOwed > 0.009 && refDate) {
      const parsed = new Date(refDate);
      if (!Number.isNaN(parsed.getTime())) {
        daysSincePayment = Math.max(0, Math.floor((now.getTime() - parsed.getTime()) / DAY_MS));
      }
    }

    return {
      ...r,
      customer_id: Number(r.customer_id),
      metricValue: round2(metricValue),
      billCount: byPoints ? visits : Math.max(0, Number(r.bill_count || 0)),
      badge: {
        lifetime_paid: round2(r.new_lifetime_paid),
        lifetime_visits: Number(r.new_lifetime_visits || 0),
        returned_owed: round2(r.new_returned_owed),
        damage_bills: Number(r.new_damage_bills || 0),
        rating_count: Number(r.new_rating_count || 0),
      },
      totalOwed: round2(totalOwed),
      daysSincePayment,
    };
  });
};

const datesEqual = (a, b) => {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const da = new Date(a);
  const db = new Date(b);
  if (Number.isNaN(da.getTime()) || Number.isNaN(db.getTime())) return false;
  return Math.abs(da.getTime() - db.getTime()) < 1000;
};

const hasPersistedDiff = (row, decision) => {
  const nOrNull = (v) => (v == null ? null : Number(v));
  const rOrNull = (v) => (v == null ? null : round2(v));
  if (nOrNull(row.tier_level) !== decision.tier_level) return true;
  if (nOrNull(row.tier_auto_level) !== decision.tier_auto_level) return true;
  if (nOrNull(row.tier_override_level) !== (decision.tier_override_level ?? null)) return true;
  if ((row.tier_override_reason ?? null) !== (decision.tier_override_reason ?? null)) return true;
  const prevUntil = row.tier_override_until ? String(row.tier_override_until).slice(0, 10) : null;
  if (prevUntil !== (decision.tier_override_until ?? null)) return true;
  if (nOrNull(row.tier_override_by) !== (decision.tier_override_by ?? null)) return true;
  if (rOrNull(row.tier_metric_value) !== decision.tier_metric_value) return true;
  if (nOrNull(row.tier_bill_count) !== decision.tier_bill_count) return true;
  if (!datesEqual(row.tier_below_since, decision.tier_below_since)) return true;
  if (!datesEqual(row.tier_since, decision.tier_since)) return true;
  return false;
};

const badgeChanged = (row) =>
  Object.entries(row.badge || {}).some(([key, value]) => row[key] == null || round2(row[key]) !== value);

const summarizeDistribution = (decisions, settings, lang = "en") => {
  const tiers = [...(settings?.tiers || [])].sort((a, b) => a.level - b.level);
  const byLevel = new Map(
    tiers.map((t) => [
      Number(t.level),
      {
        level: Number(t.level),
        key: t.key,
        name: resolveTierMeta(settings, t.level, lang)?.name || t.name?.en || "",
        color: t.color,
        icon: t.icon,
        customer_count: 0,
        customer_share_pct: 0,
        metric_total: 0,
        revenue_share_pct: 0,
        owed_total: 0,
      },
    ]),
  );

  let totalCustomers = 0;
  let totalMetric = 0;
  let totalOwed = 0;

  for (const { decision } of decisions) {
    totalCustomers += 1;
    totalMetric += Number(decision.tier_metric_value || 0);
    totalOwed += Number(decision.totalOwed || 0);
    const bucket = byLevel.get(Number(decision.tier_level));
    if (bucket) {
      bucket.customer_count += 1;
      bucket.metric_total = round2(bucket.metric_total + Number(decision.tier_metric_value || 0));
      bucket.owed_total = round2(bucket.owed_total + Number(decision.totalOwed || 0));
    }
  }

  for (const bucket of byLevel.values()) {
    bucket.customer_share_pct =
      totalCustomers > 0 ? round2((bucket.customer_count / totalCustomers) * 100) : 0;
    bucket.revenue_share_pct =
      totalMetric > 0 ? round2((bucket.metric_total / totalMetric) * 100) : 0;
  }

  return {
    total_customers: totalCustomers,
    total_metric: round2(totalMetric),
    total_owed: round2(totalOwed),
    distribution: [...byLevel.values()],
  };
};

/**
 * Evaluates customer tiers for one ID list or `"all"` active customers.
 */
export const evaluateCustomers = async (
  models,
  ids = "all",
  {
    now = new Date(),
    settings = null,
    reasonContext = "auto",
    changedBy = null,
    dryRun = false,
    ignoreGrace = false,
    skipAccrualRefresh = false,
    lang = "en",
    onProgress = null,
  } = {},
) => {
  const cfgRecord = settings ? { settings, timezone: SHOP_TIMEZONE } : await readTierConfigRecord(models);
  const activeSettings = cfgRecord.settings;
  const tz = cfgRecord.timezone || SHOP_TIMEZONE;

  if (!activeSettings.enabled && !dryRun) {
    return {
      evaluated: 0,
      updated: 0,
      moved: 0,
      changes: [],
      total_customers: 0,
      total_metric: 0,
      total_owed: 0,
      distribution: [],
    };
  }

  if (Array.isArray(ids) && ids.length === 0) {
    return {
      evaluated: 0,
      updated: 0,
      moved: 0,
      changes: [],
      total_customers: 0,
      total_metric: 0,
      total_owed: 0,
      distribution: [],
    };
  }

  if (!skipAccrualRefresh && (activeSettings.metric === "billed" || activeSettings.unpaid_cap?.enabled)) {
    try {
      await ensureFreshAccruals(models, { now });
    } catch {
      // Non-fatal: e.g. test fixtures without EquipmentLine/accrual columns
    }
  }

  const allFigures = await fetchCustomerTierFigures(models, ids, { now, settings: activeSettings });
  const rankMap =
    activeSettings.line_mode === "rank"
      ? computeRankAssignments(allFigures, activeSettings)
      : null;

  const targetSet = Array.isArray(ids) ? new Set(ids.map(Number)) : null;
  const targetFigures = targetSet
    ? allFigures.filter((f) => targetSet.has(Number(f.customer_id)))
    : allFigures;

  const bypassGrace = ignoreGrace || reasonContext === "settings_changed";
  const results = [];
  const changes = [];
  const rowsToPersist = [];
  const historyRows = [];
  const touchedBriefIds = [];
  const pushCandidates = [];

  for (const fig of targetFigures) {
    const decision = decideTier(
      {
        customer_id: fig.customer_id,
        status: fig.status,
        metricValue: fig.metricValue,
        billCount: fig.billCount,
        totalOwed: fig.totalOwed,
        daysSincePayment: fig.daysSincePayment,
        precomputedRawLevel: rankMap ? rankMap.get(fig.customer_id) : null,
        prev: {
          tier_level: fig.tier_level,
          tier_auto_level: fig.tier_auto_level,
          tier_override_level: fig.tier_override_level,
          tier_override_reason: fig.tier_override_reason,
          tier_override_until: fig.tier_override_until,
          tier_override_by: fig.tier_override_by,
          tier_since: fig.tier_since,
          tier_below_since: fig.tier_below_since,
        },
      },
      activeSettings,
      now,
      { tz, ignoreGrace: bypassGrace, reasonContext },
    );

    results.push({ fig, decision });

    if (decision.levelChanged) {
      const fromMeta = resolveTierMeta(activeSettings, decision.prevLevel, lang);
      const toMeta = resolveTierMeta(activeSettings, decision.tier_level, lang);
      changes.push({
        customer_id: fig.customer_id,
        display_name: customerDisplayName(fig),
        from_level: decision.prevLevel,
        from_name: fromMeta?.name || null,
        to_level: decision.tier_level,
        to_name: toMeta?.name || null,
        reason: decision.historyReason,
        metric_value: decision.tier_metric_value,
        bill_count: decision.tier_bill_count,
      });
    }

    if (hasPersistedDiff(fig, decision) || badgeChanged(fig)) {
      rowsToPersist.push({ customer_id: fig.customer_id, decision, badge: fig.badge });
    }

    if (decision.shouldWriteHistory) {
      historyRows.push({
        customer_id: fig.customer_id,
        from_level: decision.prevLevel,
        to_level: decision.tier_level,
        reason: decision.historyReason,
        metric_value: decision.tier_metric_value,
        changed_by: changedBy ?? null,
        createdAt: now,
      });
    }

    if (decision.levelChanged || decision.overrideExpired) {
      touchedBriefIds.push(fig.customer_id);
    }

    if (
      !dryRun &&
      decision.isRealUpgrade &&
      (decision.tier_level === 1 || decision.tier_level === 2) &&
      reasonContext !== "settings_changed"
    ) {
      pushCandidates.push({
        customer_id: fig.customer_id,
        display_name: customerDisplayName(fig),
        tier_level: decision.tier_level,
      });
    }
  }

  if (!dryRun) {
    const BATCH = 100;
    for (let i = 0; i < rowsToPersist.length; i += BATCH) {
      const slice = rowsToPersist.slice(i, i + BATCH);
      await Promise.all(
        slice.map(({ customer_id, decision, badge }) =>
          models.Customer.update(
            {
              tier_level: decision.tier_level,
              tier_auto_level: decision.tier_auto_level,
              tier_override_level: decision.tier_override_level,
              tier_override_reason: decision.tier_override_reason,
              tier_override_until: decision.tier_override_until,
              tier_override_by: decision.tier_override_by,
              tier_since: decision.tier_since,
              tier_metric_value: decision.tier_metric_value,
              tier_bill_count: decision.tier_bill_count,
              tier_evaluated_at: now,
              tier_below_since: decision.tier_below_since,
              ...badge,
            },
            { where: { customer_id } },
          ),
        ),
      );
      if (onProgress) {
        await onProgress({
          processed: Math.min(i + slice.length, rowsToPersist.length),
          total: rowsToPersist.length,
        });
      }
    }

    if (rowsToPersist.length === 0 && onProgress) {
      await onProgress({ processed: targetFigures.length, total: targetFigures.length });
    }

    if (historyRows.length > 0 && models.CustomerTierHistory?.bulkCreate) {
      for (let i = 0; i < historyRows.length; i += 200) {
        await models.CustomerTierHistory.bulkCreate(historyRows.slice(i, i + 200));
      }
    }

    if (touchedBriefIds.length > 0) {
      try {
        await touchCustomerBrief(models, touchedBriefIds, { now });
      } catch (err) {
        console.error("[CustomerTiers] touchCustomerBrief failed:", err?.message || err);
      }
    }

    if (pushCandidates.length > 0) {
      const shopName = cfgRecord.config?.shop_name || "Shop";
      for (const item of pushCandidates) {
        const tierName = resolveTierMeta(activeSettings, item.tier_level, "en")?.name || `Tier ${item.tier_level}`;
        try {
          await notifyEvent(models, "customer_tier_up", {
            customerName: item.display_name,
            vars: {
              customer: item.display_name,
              tier: tierName,
              shop: shopName,
            },
            data: {
              type: "customer_tier_up",
              customer_id: String(item.customer_id),
              tier_level: String(item.tier_level),
            },
            link: "/customers",
            now,
          });
        } catch (err) {
          console.error("[CustomerTiers] notifyEvent failed:", err?.message || err);
        }
      }
    }
  }

  const dist = summarizeDistribution(results, activeSettings, lang);

  return {
    evaluated: targetFigures.length,
    updated: dryRun ? rowsToPersist.length : rowsToPersist.length,
    moved: changes.length,
    changes,
    ...dist,
  };
};

export const previewTiers = async (models, draftSettings, { now = new Date(), lang = "en" } = {}) => {
  const result = await evaluateCustomers(models, "all", {
    now,
    settings: draftSettings,
    reasonContext: "settings_changed",
    dryRun: true,
    ignoreGrace: true,
    lang,
  });

  return {
    tiers: result.distribution,
    total_customers: result.total_customers,
    total_metric: result.total_metric,
    total_owed: result.total_owed,
    moved_count: result.changes.length,
    changes: result.changes.slice(0, 200),
  };
};
