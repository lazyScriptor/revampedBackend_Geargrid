// customerReportService.js — aggregate customer queries for the Reports surface.
//
// Everything is computed on read with a single SQL join. The only cached
// aggregate on a customer row is Customer.rating, which is refreshed by the
// review service on every review write.

import { parseTenantDayRange } from "../utils/dateRange.js";
import { liveTotalExpr } from "../utils/invoiceBalance.js";
import { findCustomerIdsBySearch, idsForSqlIn } from "../utils/customerSearch.js";
import { buildTierDecoration, getTierSettings, resolveTierMeta } from "../modules/tiers/index.js";

// All-customers report. One row per customer, with revenue / paid / balance /
// overdue figures aggregated across all of their invoices in the period.
// Overdue is summed from invoice lines still Active and past expected_return.
export const getAllCustomersReport = async (models, filters = {}) => {
  const { start, end, startYmd, endYmd } = parseTenantDayRange(
    filters.startDate,
    filters.endDate,
    filters.tenantTz,
  );

  // Customers are searched by name, customer ID, NIC, and phone number.
  const search = (filters.search || "").trim();
  const searchIds = search ? idsForSqlIn(await findCustomerIdsBySearch(models, search)) : null;

  const rows = await models.sequelize.query(
    `SELECT
        c.customer_id,
        c.customer_type,
        c.first_name,
        c.last_name,
        c.company_name,
        c.phone_number,
        c.nic_number,
        c.status,
        c.rating,
        c.parent_customer_id,
        c.is_id_retained_currently,
        c.deposit_balance,
        c.tier_level,
        c.tier_auto_level,
        c.tier_override_level,
        c.tier_override_reason,
        c.tier_override_until,
        c.tier_since,
        c.tier_metric_value,
        c.tier_bill_count,
        COUNT(DISTINCT i.invoice_id) AS invoice_count,
        COALESCE(SUM(${liveTotalExpr()}), 0) AS total_revenue,
        COALESCE(p_agg.total_paid, 0) AS total_paid,
        GREATEST(0,
          COALESCE(SUM(${liveTotalExpr()}), 0)
          - COALESCE(p_agg.total_paid, 0)
        ) AS balance_due,
        COALESCE(od.overdue_amount, 0) AS overdue_amount,
        COALESCE(rv.avg_rating, c.rating) AS avg_rating,
        MAX(i.issued_date) AS last_rental_date
      FROM CUSTOMERS c
      LEFT JOIN INVOICES i
        ON i.customer_id = c.customer_id
       AND i.is_deleted = 0
       AND i.issued_date BETWEEN :rangeStart AND :rangeEnd
      LEFT JOIN (
        SELECT i.customer_id, SUM(p.payment_amount) AS total_paid
        FROM PAYMENTS p
        JOIN INVOICES i ON i.invoice_id = p.invoice_id AND i.is_deleted = 0
        WHERE p.payment_amount > 0
          AND p.is_voided = 0
          AND p.payment_date BETWEEN :rangeStart AND :rangeEnd
        GROUP BY i.customer_id
      ) p_agg ON p_agg.customer_id = c.customer_id
      LEFT JOIN (
        -- extra / late days so far on machines still out (same figure as the invoice and the ledger)
        SELECT i.customer_id, SUM(il.accrued_charge) AS overdue_amount
        FROM INVOICE_LINES il
        JOIN INVOICES i ON i.invoice_id = il.invoice_id AND i.is_deleted = 0
        WHERE il.line_status = 'Active'
          AND il.track_overdue = 1 -- open-ended days are rental, not overdue
        GROUP BY i.customer_id
      ) od ON od.customer_id = c.customer_id
      LEFT JOIN (
        SELECT customer_id, AVG(rating) AS avg_rating
        FROM INVOICE_REVIEWS
        WHERE is_primary = TRUE AND rating IS NOT NULL
        GROUP BY customer_id
      ) rv ON rv.customer_id = c.customer_id
      WHERE c.customer_delete_status = FALSE
        AND COALESCE(c.is_walk_in, 0) = 0
        ${searchIds ? "AND c.customer_id IN (:searchIds)" : ""}
      GROUP BY c.customer_id
      ORDER BY total_revenue DESC, c.customer_id DESC`,
    {
      replacements: {
        rangeStart: start,
        rangeEnd: end,
        ...(searchIds ? { searchIds } : {}),
      },
      type: models.sequelize.constructor.QueryTypes.SELECT,
    },
  );

  const tierSettings = await getTierSettings(models);
  const decoratedAll = rows.map((r) => ({
    ...r,
    ...buildTierDecoration(r, tierSettings),
  }));

  const byTierMap = new Map(
    (tierSettings.tiers || []).map((t) => [
      Number(t.level),
      {
        level: Number(t.level),
        key: t.key,
        name: resolveTierMeta(tierSettings, t.level)?.name || t.name.en,
        color: t.color,
        customer_count: 0,
        total_revenue: 0,
        total_paid: 0,
        total_balance: 0,
      },
    ]),
  );

  for (const r of decoratedAll) {
    if (r.tier_level != null && byTierMap.has(Number(r.tier_level))) {
      const b = byTierMap.get(Number(r.tier_level));
      b.customer_count += 1;
      b.total_revenue += parseFloat(r.total_revenue) || 0;
      b.total_paid += parseFloat(r.total_paid) || 0;
      b.total_balance += parseFloat(r.balance_due) || 0;
    }
  }

  let filteredRows = decoratedAll;
  if (filters.tier !== undefined && filters.tier !== null && String(filters.tier).trim() !== "") {
    const rawTier = String(filters.tier).trim().toLowerCase();
    if (rawTier === "unranked") {
      filteredRows = decoratedAll.filter((r) => r.tier_level == null);
    } else {
      const wanted = new Set(rawTier.split(",").map((s) => Number(s.trim())).filter(Boolean));
      filteredRows = decoratedAll.filter((r) => r.tier_level != null && wanted.has(Number(r.tier_level)));
    }
  }

  // Roster totals — useful for the page KPIs.
  const totals = filteredRows.reduce(
    (acc, r) => {
      acc.totalRevenue += parseFloat(r.total_revenue) || 0;
      acc.totalPaid += parseFloat(r.total_paid) || 0;
      acc.totalBalance += parseFloat(r.balance_due) || 0;
      acc.totalOverdue += parseFloat(r.overdue_amount) || 0;
      acc.customerCount += 1;
      return acc;
    },
    { totalRevenue: 0, totalPaid: 0, totalBalance: 0, totalOverdue: 0, customerCount: 0 },
  );

  return {
    rows: filteredRows,
    totals,
    by_tier: [...byTierMap.values()],
    dateRange: { startDate: startYmd, endDate: endYmd },
  };
};

// Outstanding balances — only customers with balance_due > 0, age-bucketed by
// the days since their latest invoice was issued.
export const getOutstandingBalances = async (models, filters = {}) => {
  const data = await getAllCustomersReport(models, filters);
  const withBalance = data.rows.filter((r) => parseFloat(r.balance_due) > 0);

  const today = new Date();
  const buckets = {
    current: { label: "0-30 days", rows: [], total: 0 },
    thirtyToSixty: { label: "31-60 days", rows: [], total: 0 },
    sixtyToNinety: { label: "61-90 days", rows: [], total: 0 },
    overNinety: { label: "90+ days", rows: [], total: 0 },
  };

  for (const row of withBalance) {
    const last = row.last_rental_date ? new Date(row.last_rental_date) : today;
    const daysSince = Math.max(0, Math.floor((today - last) / (1000 * 60 * 60 * 24)));
    const amount = parseFloat(row.balance_due) || 0;
    const enriched = { ...row, days_since_last: daysSince };

    if (daysSince <= 30) {
      buckets.current.rows.push(enriched);
      buckets.current.total += amount;
    } else if (daysSince <= 60) {
      buckets.thirtyToSixty.rows.push(enriched);
      buckets.thirtyToSixty.total += amount;
    } else if (daysSince <= 90) {
      buckets.sixtyToNinety.rows.push(enriched);
      buckets.sixtyToNinety.total += amount;
    } else {
      buckets.overNinety.rows.push(enriched);
      buckets.overNinety.total += amount;
    }
  }

  return {
    buckets,
    rows: withBalance,
    grandTotal: withBalance.reduce((s, r) => s + (parseFloat(r.balance_due) || 0), 0),
    customerCount: withBalance.length,
    dateRange: data.dateRange,
  };
};
