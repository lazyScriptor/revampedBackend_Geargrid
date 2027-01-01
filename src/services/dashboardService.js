import { Op, fn, col, QueryTypes } from "sequelize";
import * as reportService from "./reportService.js";
import { tenantTodayYmd, tenantNDaysAgoYmd, ymdInTz } from "../utils/dateRange.js";
import { unitsInUsePerDay } from "../utils/fleetUse.js";
import {
  OPEN_INVOICE_STATUSES_SQL,
  PAID_PER_INVOICE_SQL,
  liveTotalExpr,
  owedExpr,
  unitsOutExpr,
  lineStillOutSql,
} from "../utils/invoiceBalance.js";
import { getTenantPlan } from "./planService.js";
import AppError from "../utils/AppError.js";
import {
  computeCallFilterCounts,
  loadCustomerCallSummaries,
  matchesCallStateFilter,
} from "./callSummaryHelper.js";
import {
  CUSTOMER_BADGE_ATTRIBUTES,
  CUSTOMER_TIER_ATTRIBUTES,
  buildBadgeFigures,
  buildTierDecoration,
  getTierSettings,
} from "../modules/tiers/index.js";

// The badge is a few columns of CUSTOMERS plus the shop's level names: no extra joins.
const BADGE_COLUMNS = [...CUSTOMER_TIER_ATTRIBUTES, ...CUSTOMER_BADGE_ATTRIBUTES, "rating"];
const CUSTOMER_BADGE_SQL = BADGE_COLUMNS.map((col) => `c.${col}`).join(", ");
const badgeOf = (row, tierSettings) => ({
  status: row.customer_status,
  ...buildTierDecoration(row, tierSettings),
  ...buildBadgeFigures(row),
});
const withoutBadgeColumns = (row) =>
  Object.fromEntries(Object.entries(row).filter(([k]) => k !== "customer_status" && !BADGE_COLUMNS.includes(k)));

// ============================================================================
// WIDGET CATALOG — source of truth for all available widgets (code-defined,
// not DB-stored, so no sync issues when widgets are added/removed in code).
// ============================================================================
export const WIDGET_CATALOG = [
  {
    widget_key: "revenue_kpi",
    display_name: "Revenue",
    description: "Total revenue with sparkline trend for the selected period",
    required_permission: null,
    default_w: 3, default_h: 2, min_w: 2, min_h: 2,
  },
  {
    widget_key: "net_profit_kpi",
    display_name: "Net Profit",
    description: "Net profit (revenue minus all expenses) for the selected period",
    required_permission: null,
    default_w: 3, default_h: 2, min_w: 2, min_h: 2,
  },
  {
    widget_key: "outstanding_debt_kpi",
    display_name: "Outstanding Debt",
    description: "Total unpaid invoice balances across all active rentals",
    required_permission: null,
    default_w: 3, default_h: 2, min_w: 2, min_h: 2,
  },
  {
    widget_key: "active_rentals_kpi",
    display_name: "Active Rentals",
    description: "Count of currently active rental invoices",
    required_permission: null,
    default_w: 3, default_h: 2, min_w: 2, min_h: 2,
  },
  {
    widget_key: "revenue_trend_chart",
    display_name: "Revenue Trend",
    description: "30-day daily revenue bar chart",
    required_permission: null,
    default_w: 6, default_h: 3, min_w: 4, min_h: 3,
  },
  {
    widget_key: "expense_trend_chart",
    display_name: "Money Out Each Day",
    description: "Everything written down in Expenses, by day",
    required_permission: null,
    default_w: 6, default_h: 3, min_w: 4, min_h: 3,
  },
  {
    widget_key: "utilization_sparkline",
    display_name: "Fleet Utilization",
    description: "7-day equipment utilization rate sparkline",
    required_permission: "inventory_permission",
    default_w: 6, default_h: 3, min_w: 4, min_h: 3,
  },
  {
    widget_key: "returns_today",
    display_name: "Returns Due",
    description: "Rentals due back today and overdue — actionable list",
    required_permission: null,
    default_w: 6, default_h: 4, min_w: 3, min_h: 3,
  },
  {
    widget_key: "maintenance_queue",
    display_name: "Maintenance Queue",
    description: "Open defect logs requiring technician attention",
    required_permission: "inventory_permission",
    default_w: 6, default_h: 4, min_w: 3, min_h: 3,
  },
  {
    widget_key: "category_revenue",
    display_name: "Revenue by Category",
    description: "Revenue per equipment family (all Grinders, all Drills...) for the selected period",
    required_permission: "inventory_permission",
    default_w: 6, default_h: 4, min_w: 3, min_h: 3,
  },
  {
    widget_key: "top_earning_machines",
    display_name: "Top Earning Machines",
    description: "The machines that earned the most in the selected period",
    required_permission: "inventory_permission",
    default_w: 6, default_h: 4, min_w: 3, min_h: 3,
  },
  {
    widget_key: "idle_machines",
    display_name: "Idle Machines",
    description: "Machines with no rentals in the selected period, dearest first",
    required_permission: "inventory_permission",
    default_w: 6, default_h: 4, min_w: 3, min_h: 3,
  },
  {
    widget_key: "open_money",
    display_name: "Money Owed",
    description: "Open invoices with unpaid balances, aged by issue date",
    // Any one of these. Whoever may open bills already sees what each one owes.
    required_permission: ["invoice:view", "inventory_permission"],
    default_w: 6, default_h: 4, min_w: 3, min_h: 3,
  },
  {
    widget_key: "open_returns",
    display_name: "Equipment Not Returned",
    description: "Open invoices with rental equipment still out",
    required_permission: null,
    default_w: 6, default_h: 4, min_w: 3, min_h: 3,
  },
  {
    widget_key: "revenue_by_tier",
    display_name: "Revenue by Customer Tier",
    description: "Customer count, revenue share, and unpaid balance across customer tiers",
    required_permission: "customer:view",
    default_w: 6, default_h: 4, min_w: 3, min_h: 3,
  },
];

export const DEFAULT_LAYOUT = [
  { i: "revenue_kpi",         x: 0, y: 0, w: 3, h: 2 },
  { i: "net_profit_kpi",      x: 3, y: 0, w: 3, h: 2 },
  { i: "outstanding_debt_kpi",x: 6, y: 0, w: 3, h: 2 },
  { i: "active_rentals_kpi",  x: 9, y: 0, w: 3, h: 2 },
  { i: "revenue_trend_chart", x: 0, y: 2, w: 6, h: 3 },
  { i: "utilization_sparkline",x: 6, y: 2, w: 6, h: 3 },
  { i: "returns_today",       x: 0, y: 5, w: 6, h: 4 },
  { i: "maintenance_queue",   x: 6, y: 5, w: 6, h: 4 },
  { i: "open_money",          x: 0, y: 9, w: 6, h: 4 },
  { i: "open_returns",        x: 6, y: 9, w: 6, h: 4 },
];

/** The cards this shop's plan has. An unknown plan has them all. */
const cardsInPlan = async (models) => {
  const features = (await getTenantPlan(models?.sequelize?.config?.database))?.features;
  return WIDGET_CATALOG.filter((w) => features?.[`dashboard.${w.widget_key}`] !== false);
};

/** A saved dashboard is worth keeping while at least half of its cards are still in the plan. */
const stillUseful = (layout, cards) => {
  if (!Array.isArray(layout) || !layout.length) return false;
  return layout.filter((l) => cards.some((c) => c.widget_key === l.i)).length * 2 >= layout.length;
};

/**
 * The first dashboard. With cards switched off, the ones left sit two to a row with no holes, in the
 * app's own 4-column grid. (DEFAULT_LAYOUT is still in the old 12 columns: the app then uses its own.)
 */
export const startLayout = (cards) => {
  const on = new Set(cards.map((c) => c.widget_key));
  if (DEFAULT_LAYOUT.every((l) => on.has(l.i))) return DEFAULT_LAYOUT;
  const isChart = (key) => key.endsWith("_chart");
  const known = new Set([...DEFAULT_LAYOUT.map((l) => l.i), "expense_trend_chart"]);
  const keys = [...on].filter((k) => known.has(k));
  return [...keys.filter(isChart), ...keys.filter((k) => !isChart(k))].map((i, n) => ({
    i, x: (n % 2) * 2, y: Math.floor(n / 2) * 3, w: 2, h: isChart(i) || i.endsWith("_kpi") ? 2 : 3,
  }));
};

// Called per request so "today" is recomputed each time. Previously this was
// an IIFE that froze the default to the server's boot time and the server's
// UTC date — both wrong for long-lived processes and for tenants east of UTC.
// Without a `period` the web app opens on this month as well.
const buildDefaultFilters = (tenantTz) => ({
  period: "month",
  startDate: `${tenantTodayYmd(tenantTz).slice(0, 7)}-01`,
  endDate: tenantTodayYmd(tenantTz),
  warehouseId: null,
});

/**
 * The dashboard set for this person's role (DASHBOARD_TEMPLATES): its cards are the only ones they
 * have, also under "customise". Null = every card: an admin, or any role without one.
 */
const roleDashboard = async (models, userId) => {
  const user = await models.User.findByPk(userId, {
    attributes: ["user_id"],
    include: [{ model: models.Role, attributes: ["role_id", "hierarchy_level", "is_active"], through: { attributes: [] } }],
  });
  const roles = (user?.Roles ?? []).filter((r) => r.is_active !== false);
  if (!roles.length || roles.some((r) => Number(r.hierarchy_level) >= 100)) return null;
  const templates = await models.DashboardTemplate.findAll({
    where: { role_id: roles.map((r) => r.role_id), is_active: true },
    order: [["template_id", "DESC"]],
  });
  const layouts = roles.map((r) => templates.find((t) => t.role_id === r.role_id)?.layout_json);
  if (!layouts.every((l) => Array.isArray(l) && l.length)) return null;
  const cards = new Map();
  for (const item of layouts.flat()) if (!cards.has(item.i)) cards.set(item.i, item);
  return [...cards.values()];
};

// ============================================================================
// 1. DASHBOARD CONFIG — effective layout for a user (their own > their role's > default)
// ============================================================================
export const getConfig = async (models, userId, tenantTz) => {
  const defaults = buildDefaultFilters(tenantTz);
  const [planCards, roleLayout, pref] = await Promise.all([
    cardsInPlan(models),
    roleDashboard(models, userId),
    models.UserDashboardPreference.findOne({ where: { user_id: userId } }),
  ]);
  const widgetCatalog = roleLayout ? planCards.filter((c) => roleLayout.some((l) => l.i === c.widget_key)) : planCards;

  if (stillUseful(pref?.custom_layout_json, widgetCatalog)) {
    return {
      layout: pref.custom_layout_json,
      savedFilters: pref.saved_filters_json || defaults,
      widgetCatalog,
      source: "user",
    };
  }

  return {
    layout: roleLayout ?? startLayout(widgetCatalog),
    savedFilters: pref?.saved_filters_json || defaults,
    widgetCatalog,
    source: roleLayout ? "role_template" : "default",
  };
};

// ============================================================================
// 2. SYNC USER PREFERENCES (debounced PATCH from frontend)
// ============================================================================
export const syncPreferences = async (models, userId, { layout, filters }) => {
  // null layout is the "reset" signal — clear saved layout so getConfig falls back to DEFAULT_LAYOUT
  const [pref] = await models.UserDashboardPreference.upsert(
    {
      user_id: userId,
      custom_layout_json: layout ?? null,
      saved_filters_json: filters ?? null,
      last_synced_at: new Date(),
    },
    { returning: true },
  );
  return pref;
};

// ============================================================================
// 3. DASHBOARD KPIs (delegates to reportService + adds active rental count)
// ============================================================================
export const getKPIs = async (models, filters = {}) => {
  const [cards, baseKpis, activeCount, waitingCount] = await Promise.all([
    cardsInPlan(models),
    reportService.getDashboardKPIs(models, filters),
    models.Invoice.count({ where: { status: "Active" } }),
    models.Invoice.count({ where: { status: "PendingPayment" } }),
  ]);

  const all = {
    ...baseKpis,
    activeRentalsCount: activeCount, // machines still out
    waitingBillsCount: waitingCount, // everything is back, the bill is not finished
    openBillsCount: activeCount + waitingCount, // the same bills `outstandingDebt` is counted on
  };

  // Only the numbers of the cards this shop has leave the server.
  const shown = new Set(cards.flatMap((c) => CARD_NUMBERS[c.widget_key] ?? []));
  const kept = new Set(Object.values(CARD_NUMBERS).flat());
  return Object.fromEntries(Object.entries(all).filter(([k]) => !kept.has(k) || shown.has(k)));
};

/** Which of the `/kpis` numbers each card draws. */
const MONEY_IN = ["totalRevenue", "grossRevenue", "totalRefunds", "revenueTrend"];
const CARD_NUMBERS = {
  revenue_kpi: MONEY_IN,
  revenue_trend_chart: MONEY_IN,
  expense_trend_chart: ["expenseTrend"],
  net_profit_kpi: ["totalRevenue", "totalExpenses", "capitalPurchases", "depreciation", "netProfit", "expensesEntered"],
  outstanding_debt_kpi: ["outstandingDebt", "outstandingBilled", "outstandingRunning", "openBillsCount"],
  active_rentals_kpi: ["activeRentalsCount", "waitingBillsCount", "openBillsCount"],
};

// ============================================================================
// 4. UTILIZATION SPARKLINE — 7-day fleet utilization %
// ============================================================================
export const getUtilizationSparkline = async (models, { warehouseId, tenantTz } = {}) => {
  const totalOwnedResult = await models.Equipment.sum("total_owned_qty", {
    where: { is_archived: false, ...(warehouseId ? { warehouse_id: warehouseId } : {}) },
  });
  const totalOwned = parseInt(totalOwnedResult) || 0;

  const days = [6, 5, 4, 3, 2, 1, 0].map((n) => tenantNDaysAgoYmd(tenantTz, n));
  const replacements = { from: days[0], today: days[6], ...(warehouseId && { warehouseId }) };

  // Lines still out, or that came back inside the week.
  const lines = await models.sequelize.query(
    `SELECT il.line_id, il.invoice_id, il.equipment_id, il.borrow_quantity, il.good_returned_qty, il.defective_returned_qty,
            DATE_FORMAT(il.borrow_date, '%Y-%m-%d') AS borrow_date,
            DATE_FORMAT(il.actual_return_date, '%Y-%m-%d') AS actual_return_date,
            e.total_owned_qty
     FROM INVOICE_LINES il
     JOIN INVOICES i ON i.invoice_id = il.invoice_id AND i.is_deleted = 0
     JOIN EQUIPMENT e ON e.equipment_id = il.equipment_id AND e.is_archived = 0
     WHERE il.borrow_date <= :today
       AND (${lineStillOutSql("il")} OR il.actual_return_date >= :from)
       ${warehouseId ? "AND e.warehouse_id = :warehouseId" : ""}`,
    { replacements, type: QueryTypes.SELECT },
  );

  // Only lines of several units can have come back on more than one day.
  const inParts = lines.filter(
    (l) => l.borrow_quantity > 1 && l.actual_return_date && Number(l.good_returned_qty) + Number(l.defective_returned_qty) > 0,
  );
  const traces = inParts.length
    ? await models.sequelize.query(
        // Returns made on the Settle page keep the chosen day on the settlement, not in the trace.
        `SELECT t.state_payload, COALESCE(s.return_date, t.occurred_at) AS occurred_at
         FROM INVOICE_TRACE t
         LEFT JOIN CUSTOMER_SETTLEMENTS s
           ON s.settlement_id = CAST(JSON_UNQUOTE(JSON_EXTRACT(t.state_payload, '$.settlement_id')) AS UNSIGNED)
         WHERE t.event_action = 'RETURN_PROCESSED' AND t.invoice_id IN (:invoiceIds)
         ORDER BY t.occurred_at, t.trace_id`,
        { replacements: { invoiceIds: [...new Set(inParts.map((l) => l.invoice_id))] }, type: QueryTypes.SELECT },
      )
    : [];

  const toYmd = (date) => ymdInTz(date, tenantTz);
  const sparklineData = unitsInUsePerDay(lines, traces, days, toYmd).map(({ date, rented }) => ({
    date,
    rented,
    utilization: totalOwned > 0 ? Math.min(100, Math.round((rented / totalOwned) * 100)) : 0,
  }));

  return { sparklineData, currentRate: sparklineData[6].utilization, totalOwned };
};

// ============================================================================
// 5. RETURNS DUE TODAY (and overdue)
// ============================================================================
export const getReturnsDueToday = async (models, { warehouseId } = {}) => {
  const rows = await models.sequelize.query(
    `SELECT
      il.line_id,
      i.invoice_id,
      c.customer_id,
      c.first_name,
      c.last_name,
      c.company_name,
      c.customer_type,
      c.phone_number,
      c.status AS customer_status,
      ${CUSTOMER_BADGE_SQL},
      e.equipment_name,
      il.expected_return_date,
      ${unitsOutExpr("il")} AS borrow_quantity,
      DATEDIFF(CURDATE(), il.expected_return_date) AS days_overdue
    FROM INVOICE_LINES il
    JOIN INVOICES i   ON i.invoice_id   = il.invoice_id AND i.is_deleted = 0
    JOIN CUSTOMERS c  ON c.customer_id  = i.customer_id
    JOIN EQUIPMENT e  ON e.equipment_id = il.equipment_id
    WHERE ${lineStillOutSql("il")}
      AND il.expected_return_date <= CURDATE()
      AND (il.track_overdue IS NULL OR il.track_overdue = TRUE)
      ${warehouseId ? "AND e.warehouse_id = :warehouseId" : ""}
    ORDER BY il.expected_return_date ASC
    LIMIT 60`,
    {
      replacements: warehouseId ? { warehouseId } : {},
      type: models.sequelize.constructor.QueryTypes.SELECT,
    },
  );

  const overdueCount = rows.filter((r) => parseInt(r.days_overdue) > 0).length;

  const tierSettings = await getTierSettings(models);
  const items = rows.map((r) => ({ ...withoutBadgeColumns(r), badge: badgeOf(r, tierSettings) }));
  return { items, total: rows.length, overdueCount };
};

// ============================================================================
// 6. MAINTENANCE QUEUE — open defects
// ============================================================================
export const getMaintenanceQueue = async (models, { warehouseId } = {}) => {
  const rows = await models.sequelize.query(
    `SELECT
      dl.log_id,
      dl.defective_quantity,
      dl.pending_quantity,
      dl.repaired_quantity,
      dl.repair_status,
      dl.reported_date,
      dl.defect_description,
      e.equipment_name,
      e.serial_number,
      ec.category_name,
      u.first_name AS tech_first_name,
      u.last_name  AS tech_last_name
    FROM DEFECT_LOGS dl
    JOIN EQUIPMENT e          ON e.equipment_id  = dl.equipment_id
    JOIN EQUIPMENT_CATEGORIES ec ON ec.category_id = e.category_id
    LEFT JOIN USERS u         ON u.user_id        = dl.assigned_technician_id
    WHERE dl.repair_status IN ('Pending Assignment', 'In Repair', 'Partially Resolved')
      ${warehouseId ? "AND e.warehouse_id = :warehouseId" : ""}
    ORDER BY dl.reported_date ASC
    LIMIT 30`,
    {
      replacements: warehouseId ? { warehouseId } : {},
      type: models.sequelize.constructor.QueryTypes.SELECT,
    },
  );

  const pendingCount = rows.filter((r) => r.repair_status === "Pending Assignment").length;

  return { items: rows, total: rows.length, pendingCount };
};

// ============================================================================
// 7. ROLE TEMPLATES (admin management)
// ============================================================================
export const listTemplates = async (models) => {
  const templates = await models.DashboardTemplate.findAll({
    where: { is_active: true },
    include: [
      { model: models.Role, attributes: ["role_id", "role_name"], required: false },
      { model: models.User, as: "Creator", attributes: ["user_id", "first_name", "last_name"], required: false },
    ],
    order: [["createdAt", "DESC"]],
  });
  return templates;
};

export const upsertTemplate = async (models, payload, creatorUserId) => {
  const { template_id, template_name, role_id, layout_json } = payload;

  if (template_id) {
    const existing = await models.DashboardTemplate.findByPk(template_id);
    if (!existing) throw new Error("Template not found");
    await existing.update({ template_name, role_id, layout_json });
    return existing;
  }

  return models.DashboardTemplate.create({
    template_name,
    role_id: role_id || null,
    layout_json,
    created_by_user_id: creatorUserId,
  });
};

export const deleteTemplate = async (models, templateId) => {
  const template = await models.DashboardTemplate.findByPk(templateId);
  if (!template) throw new Error("Template not found");
  await template.update({ is_active: false });
};

// ============================================================================
// 8. OPEN INVOICES — unpaid money & equipment not yet returned
// ============================================================================
const ALLOWED_OPEN_AGE_DAYS = new Set([0, 7, 14, 30, 90]);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const ALLOWED_CALL_FILTERS = new Set([
  "all",
  "not_called_today",
  "no_answer",
  "promised",
  "promise_missed",
  "call_again_today",
  "calls_to_note",
]);

const parseOpenInvoicesParams = ({
  view,
  olderThanDays = 7,
  onlyOverdue = 0,
  warehouseId = null,
  limit = 50,
  callFilter = null,
} = {}) => {
  if (view !== "money" && view !== "returns") {
    throw new AppError("Invalid view parameter. Expected 'money' or 'returns'.", 400);
  }

  const rawAge = olderThanDays === undefined || olderThanDays === "" ? 7 : Number(olderThanDays);
  if (!Number.isInteger(rawAge) || !ALLOWED_OPEN_AGE_DAYS.has(rawAge)) {
    throw new AppError("Invalid olderThanDays parameter. Expected 0, 7, 14, 30, or 90.", 400);
  }

  let onlyOverdueBool = false;
  if (onlyOverdue === 1 || onlyOverdue === "1" || onlyOverdue === true) {
    onlyOverdueBool = true;
  } else if (
    onlyOverdue !== 0 &&
    onlyOverdue !== "0" &&
    onlyOverdue !== false &&
    onlyOverdue !== undefined &&
    onlyOverdue !== ""
  ) {
    throw new AppError("Invalid onlyOverdue parameter. Expected 0 or 1.", 400);
  }

  const rawLimit = limit === undefined || limit === "" ? 50 : Number(limit);
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
    throw new AppError("Invalid limit parameter. Expected an integer between 1 and 100.", 400);
  }

  let parsedWarehouseId = null;
  if (warehouseId !== null && warehouseId !== undefined && warehouseId !== "") {
    parsedWarehouseId = Number(warehouseId);
    if (!Number.isInteger(parsedWarehouseId) || parsedWarehouseId <= 0) {
      throw new AppError("Invalid warehouseId parameter.", 400);
    }
  }

  let normalizedCallFilter = null;
  if (callFilter !== null && callFilter !== undefined && callFilter !== "") {
    const cf = String(callFilter).trim();
    if (!ALLOWED_CALL_FILTERS.has(cf)) {
      throw new AppError("Invalid callFilter parameter.", 400);
    }
    normalizedCallFilter = cf === "all" ? null : cf;
  }

  return {
    view,
    olderThanDays: rawAge,
    onlyOverdue: onlyOverdueBool,
    warehouseId: parsedWarehouseId,
    limit: rawLimit,
    callFilter: normalizedCallFilter,
  };
};

const buildAgingBuckets = (unpaidRows) => {
  const buckets = [
    { key: "0_7", count: 0, owed: 0 },
    { key: "8_14", count: 0, owed: 0 },
    { key: "15_30", count: 0, owed: 0 },
    { key: "31_90", count: 0, owed: 0 },
    { key: "90_plus", count: 0, owed: 0 },
  ];

  for (const r of unpaidRows) {
    let idx = 4;
    if (r.age_days <= 7) idx = 0;
    else if (r.age_days <= 14) idx = 1;
    else if (r.age_days <= 30) idx = 2;
    else if (r.age_days <= 90) idx = 3;

    buckets[idx].count += 1;
    buckets[idx].owed = round2(buckets[idx].owed + r.owed);
  }

  return buckets;
};

export const getOpenInvoices = async (models, params = {}) => {
  const { view, olderThanDays, onlyOverdue, warehouseId, limit, callFilter } =
    parseOpenInvoicesParams(params);
  const today = tenantTodayYmd(params.tenantTz);
  const selectType = models.sequelize?.constructor?.QueryTypes?.SELECT || QueryTypes.SELECT;

  const warehouseLinesFilter = warehouseId
    ? "JOIN EQUIPMENT e ON e.equipment_id = il.equipment_id"
    : "";
  const warehouseLinesWhere = warehouseId ? "AND e.warehouse_id = :warehouseId" : "";
  const warehouseOuterWhere = warehouseId
    ? `AND EXISTS (
        SELECT 1 FROM INVOICE_LINES ilw
        JOIN EQUIPMENT ew ON ew.equipment_id = ilw.equipment_id
        WHERE ilw.invoice_id = i.invoice_id AND ew.warehouse_id = :warehouseId
      )`
    : "";

  const rawRows = await models.sequelize.query(
    `SELECT
      i.invoice_id,
      DATE_FORMAT(i.issued_date, '%Y-%m-%d') AS issued_date,
      GREATEST(0, DATEDIFF(:today, DATE(i.issued_date))) AS age_days,
      i.status,
      c.customer_id,
      c.first_name,
      c.last_name,
      c.company_name,
      c.customer_type,
      c.phone_number,
      c.status AS customer_status,
      ${CUSTOMER_BADGE_SQL},
      ${liveTotalExpr("i")} AS live_total,
      COALESCE(p.total_paid, 0) AS paid,
      ${owedExpr("i", "p.total_paid")} AS owed,
      COALESCE(i.accrued_charges, 0) AS accrued_charges,
      COALESCE(lines_agg.units_out, 0) AS units_out,
      DATE_FORMAT(lines_agg.earliest_due_date, '%Y-%m-%d') AS earliest_due_date,
      CASE
        WHEN lines_agg.overdue_due_date IS NULL THEN 0
        ELSE GREATEST(0, DATEDIFF(:today, lines_agg.overdue_due_date))
      END AS days_overdue,
      CASE WHEN lines_agg.units_out > 0 AND lines_agg.overdue_due_date IS NULL THEN 1 ELSE 0 END AS open_ended
    FROM INVOICES i
    JOIN CUSTOMERS c ON c.customer_id = i.customer_id
    LEFT JOIN ${PAID_PER_INVOICE_SQL} p ON p.invoice_id = i.invoice_id
    LEFT JOIN (
      SELECT
        il.invoice_id,
        SUM(${unitsOutExpr("il")}) AS units_out,
        -- Only lines with a due date (track_overdue on) have one; the stored date of the others is just the out date.
        MIN(CASE
          WHEN ${unitsOutExpr("il")} > 0
            AND (il.track_overdue IS NULL OR il.track_overdue = TRUE)
          THEN il.expected_return_date
          ELSE NULL
        END) AS earliest_due_date,
        MIN(CASE
          WHEN ${unitsOutExpr("il")} > 0
            AND (il.track_overdue IS NULL OR il.track_overdue = TRUE)
          THEN il.expected_return_date
          ELSE NULL
        END) AS overdue_due_date
      FROM INVOICE_LINES il
      ${warehouseLinesFilter}
      WHERE ${lineStillOutSql("il")}
        ${warehouseLinesWhere}
      GROUP BY il.invoice_id
    ) lines_agg ON lines_agg.invoice_id = i.invoice_id
    WHERE i.status IN ${OPEN_INVOICE_STATUSES_SQL}
      AND i.is_deleted = 0
      ${warehouseOuterWhere}`,
    {
      replacements: { today, ...(warehouseId ? { warehouseId } : {}) },
      type: selectType,
    },
  );

  const tierSettings = await getTierSettings(models);
  const normalized = (rawRows || [])
    .map((r) => {
      const owed = round2(Math.max(0, Number(r.owed) || 0));
      const unitsOut = parseInt(r.units_out, 10) || 0;
      const isUnpaid = owed > 0.009;
      const hasItemsOut = unitsOut > 0;
      const customerName =
        r.customer_type === "Business" && r.company_name
          ? r.company_name
          : `${r.first_name || ""} ${r.last_name || ""}`.trim();

      return {
        invoice_id: Number(r.invoice_id),
        issued_date: r.issued_date ? String(r.issued_date).slice(0, 10) : null,
        age_days: Math.max(0, parseInt(r.age_days, 10) || 0),
        status: r.status,
        customer: {
          customer_id: Number(r.customer_id),
          name: customerName,
          phone_number: r.phone_number || null,
          badge: badgeOf(r, tierSettings),
        },
        live_total: round2(Number(r.live_total) || 0),
        paid: round2(Number(r.paid) || 0),
        owed,
        accrued_charges: round2(Number(r.accrued_charges) || 0),
        units_out: unitsOut,
        items_out: [],
        earliest_due_date: r.earliest_due_date ? String(r.earliest_due_date).slice(0, 10) : null,
        days_overdue: Math.max(0, parseInt(r.days_overdue, 10) || 0),
        // Every line still out is open-ended (track_overdue off): it has no real due date.
        open_ended: hasItemsOut && Number(r.open_ended) === 1,
        is_unpaid: isUnpaid,
        has_items_out: hasItemsOut,
      };
    })
    .filter((r) => r.is_unpaid || r.has_items_out);

  const buckets = buildAgingBuckets(normalized.filter((r) => r.is_unpaid));

  const ageFiltered =
    olderThanDays > 0 ? normalized.filter((r) => r.age_days >= olderThanDays) : normalized;

  const moneyRowsAll = ageFiltered.filter((r) => r.is_unpaid);
  const returnsRowsAll = ageFiltered.filter(
    (r) => r.has_items_out && (!onlyOverdue || r.days_overdue > 0),
  );
  const bothRowsAll = ageFiltered.filter((r) => r.is_unpaid && r.has_items_out);

  const summary = {
    money: {
      count: moneyRowsAll.length,
      owed: round2(moneyRowsAll.reduce((s, r) => s + r.owed, 0)),
      owedWithItemsOut: round2(bothRowsAll.reduce((s, r) => s + r.owed, 0)),
      accruedCharges: round2(moneyRowsAll.reduce((s, r) => s + r.accrued_charges, 0)),
    },
    returns: {
      count: returnsRowsAll.length,
      unitsOut: returnsRowsAll.reduce((s, r) => s + r.units_out, 0),
      overdueCount: returnsRowsAll.filter((r) => r.days_overdue > 0).length,
    },
    both: {
      count: bothRowsAll.length,
      owed: round2(bothRowsAll.reduce((s, r) => s + r.owed, 0)),
    },
  };

  const unsortedRows =
    view === "money"
      ? [...moneyRowsAll].sort(
          (a, b) =>
            Number(b.has_items_out) - Number(a.has_items_out) ||
            b.owed - a.owed ||
            b.invoice_id - a.invoice_id,
        )
      : [...returnsRowsAll].sort(
          (a, b) =>
            b.days_overdue - a.days_overdue ||
            b.units_out - a.units_out ||
            b.invoice_id - a.invoice_id,
        );

  const customerIdsForCalls = unsortedRows.map((r) => r.customer.customer_id);
  const callSummaryMap = await loadCustomerCallSummaries(models, customerIdsForCalls, {
    tenantTz: params.tenantTz || "Asia/Colombo",
  });
  const callFilterCounts = computeCallFilterCounts(unsortedRows, callSummaryMap, {
    todayYmd: today,
  });

  const targetRows = callFilter
    ? unsortedRows.filter((r) =>
        matchesCallStateFilter(callSummaryMap.get(r.customer.customer_id) || null, callFilter, {
          todayYmd: today,
        }),
      )
    : unsortedRows;

  const totalCount = targetRows.length;
  const pagedRows = targetRows.slice(0, limit);

  for (const row of pagedRows) {
    const summaryObj = callSummaryMap.get(row.customer.customer_id) || null;
    if (summaryObj) {
      const { _called_today, ...cleanSummary } = summaryObj;
      row.last_call = cleanSummary;
    } else {
      row.last_call = null;
    }
  }

  if (pagedRows.length > 0) {
    const invoiceIds = pagedRows.map((r) => r.invoice_id);
    const itemRows = await models.sequelize.query(
      `SELECT
        il.invoice_id,
        e.equipment_name AS name,
        SUM(${unitsOutExpr("il")}) AS qty
      FROM INVOICE_LINES il
      JOIN EQUIPMENT e ON e.equipment_id = il.equipment_id
      WHERE il.invoice_id IN (:invoiceIds)
        AND ${lineStillOutSql("il")}
        ${warehouseLinesWhere}
      GROUP BY il.invoice_id, il.equipment_id, e.equipment_name
      HAVING qty > 0
      ORDER BY qty DESC, e.equipment_name ASC`,
      {
        replacements: { invoiceIds, ...(warehouseId ? { warehouseId } : {}) },
        type: selectType,
      },
    );

    const itemsByInvoice = new Map();
    for (const item of itemRows || []) {
      const invId = Number(item.invoice_id);
      if (!itemsByInvoice.has(invId)) itemsByInvoice.set(invId, []);
      itemsByInvoice.get(invId).push({
        name: item.name,
        qty: parseInt(item.qty, 10) || 0,
      });
    }

    for (const row of pagedRows) {
      row.items_out = itemsByInvoice.get(row.invoice_id) || [];
    }
  }

  return {
    summary,
    buckets,
    rows: pagedRows,
    totalCount,
    callFilterCounts,
  };
};
