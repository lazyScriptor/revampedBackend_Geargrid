// Which customers may get a new rental bill: green (give), yellow (old money first), red (owner's code).
//
// The days counted are UNPAID days, not days out: someone who keeps a machine two months and pays
// every week stays green. The credit limit follows what the customer has paid the shop before.
import AppError from "../utils/AppError.js";
import { planIncludes } from "./planService.js";
import { parseJsonField } from "../utils/jsonFields.js";
import { dayInShopTz, wholeDaysBetween } from "../utils/rentalDays.js";
import {
  OPEN_INVOICE_STATUSES_SQL,
  PAID_PER_INVOICE_SQL,
  lineStillOutSql,
  liveTotalExpr,
  owedExpr,
} from "../utils/invoiceBalance.js";
import { refreshAccruals } from "./accrualService.js";
import { loadCustomerCallSummaries } from "./callSummaryHelper.js";
import { listApprovers, verifyApproverPin } from "../modules/retail/index.js";

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
/** Cents left over from rounding are not a debt. */
const OWES = 1;

// ── Settings (custom_settings.customer_risk) ─────────────────────────────────
export const RISK_MODES = ["off", "warn", "block"];
const NUMBERS = {
  warnDays: { fallback: 14, min: 1, max: 365 },
  stopDays: { fallback: 30, min: 2, max: 730 },
  limitMin: { fallback: 2500, min: 0, max: 10_000_000 },
  limitMax: { fallback: 15000, min: 0, max: 10_000_000 },
};

export const normalizeRiskSettings = (raw) => {
  const saved = parseJsonField(raw, {}) || {};
  const out = {
    mode: RISK_MODES.includes(saved.mode) ? saved.mode : "warn",
    askReturnDay: typeof saved.askReturnDay === "boolean" ? saved.askReturnDay : true,
  };
  for (const [key, r] of Object.entries(NUMBERS)) {
    const n = saved[key];
    out[key] = Number.isInteger(n) && n >= r.min && n <= r.max ? n : r.fallback;
  }
  return out;
};

export const getRiskSettings = async (models) => {
  const config = models?.TenantConfig?.findOne ? await models.TenantConfig.findOne() : null;
  const settings = normalizeRiskSettings(parseJsonField(config?.custom_settings, {})?.customer_risk);
  // Not in this shop's plan: off, whatever was saved before.
  if (!(await planIncludes(models, "customers.risk"))) settings.mode = "off";
  if (!(await planIncludes(models, "invoices.return_day"))) settings.askReturnDay = false;
  return settings;
};

export const updateRiskSettings = async (models, body = {}) => {
  const patch = {};
  if (body?.mode !== undefined) {
    if (!RISK_MODES.includes(body.mode)) throw new AppError(`mode must be one of: ${RISK_MODES.join(", ")}.`, 400);
    patch.mode = body.mode;
  }
  if (body?.askReturnDay !== undefined) {
    if (typeof body.askReturnDay !== "boolean") throw new AppError("askReturnDay must be true or false.", 400);
    patch.askReturnDay = body.askReturnDay;
  }
  for (const [key, r] of Object.entries(NUMBERS)) {
    if (body?.[key] === undefined) continue;
    if (!Number.isInteger(body[key]) || body[key] < r.min || body[key] > r.max) {
      throw new AppError(`${key} must be a whole number from ${r.min} to ${r.max}.`, 400);
    }
    patch[key] = body[key];
  }
  let config = await models.TenantConfig.findOne();
  if (!config) config = await models.TenantConfig.create({ business_display_name: "My Rental Co" });
  const custom = parseJsonField(config.custom_settings, {}) || {};
  const next = { ...normalizeRiskSettings(custom.customer_risk), ...patch };
  if (next.stopDays <= next.warnDays) throw new AppError("The red days must be more than the yellow days.", 400);
  if (next.limitMax < next.limitMin) throw new AppError("The highest limit must not be below the lowest limit.", 400);
  await config.update({ custom_settings: { ...custom, customer_risk: next } });
  return next;
};

// ── The rule ─────────────────────────────────────────────────────────────────
/** Pure: one open bill → how many days are unpaid, and how much is due by today. */
export const billStanding = (bill, today) => {
  const total = money(bill.total);
  const paid = money(bill.paid);
  const owes = Math.max(0, money(total - paid));
  const out = Boolean(bill.out_since);
  const lateDays = out && bill.due_back ? Math.max(0, wholeDaysBetween(bill.due_back, today)) : 0;
  if (!out) {
    const since = bill.returned_on || bill.issued_on;
    return { out, daysOut: 0, owes, due: owes, unpaidDays: owes > OWES ? Math.max(0, wholeDaysBetween(since, today)) : 0, lateDays };
  }
  const daysOut = Math.max(1, wholeDaysBetween(bill.out_since, today));
  // A bill with a return day is priced up to that day at once; only the days gone by are due.
  const billedDays = Math.max(daysOut, Number(bill.planned_days) || 0);
  const due = Math.max(0, money((total * daysOut) / billedDays - paid));
  const paidDays = total > 0 ? Math.floor((Math.max(0, paid) / total) * billedDays + 1e-6) : billedDays;
  return { out, daysOut, owes, due, unpaidDays: due > OWES ? Math.max(0, daysOut - paidDays) : 0, lateDays };
};

export const creditLimit = (paidBefore, settings) =>
  Math.min(settings.limitMax, Math.max(settings.limitMin, Math.floor(Math.max(0, Number(paidBefore) || 0) / 2)));

/** Pure: the customer's open bills and what they paid before → their colour. */
export const standingOf = ({ bills = [], paidBefore = 0, billCount = 0, blocked = false }, settings, today) => {
  const rows = bills.map((b) => ({ invoice_id: b.invoice_id, ...billStanding(b, today) }));
  const days = Math.max(0, ...rows.map((r) => r.unpaidDays));
  const due = money(rows.reduce((s, r) => s + r.due, 0));
  const limit = creditLimit(paidBefore, settings);
  const level =
    blocked || days > settings.stopDays ? "red" : days > settings.warnDays || due > limit ? "yellow" : "green";
  const reason = blocked ? "blocked" : days > settings.warnDays ? "days" : due > limit ? "limit" : null;
  return {
    level,
    reason,
    days,
    owes: money(rows.reduce((s, r) => s + r.owes, 0)),
    due,
    limit,
    late_days: Math.max(0, ...rows.map((r) => r.lateDays)),
    is_new: billCount === 0,
    bills: rows
      .filter((r) => r.owes > OWES || r.out)
      .sort((a, b) => b.unpaidDays - a.unpaidDays || b.owes - a.owes)
      .map((r) => ({ invoice_id: r.invoice_id, owes: r.owes, unpaid_days: r.unpaidDays, days_out: r.daysOut, late_days: r.lateDays, out: r.out })),
  };
};

// ── Reading the bills ────────────────────────────────────────────────────────
const select = (models, sql, replacements) =>
  models.sequelize.query(sql, { replacements, type: models.sequelize.constructor?.QueryTypes?.SELECT || "SELECT" });

const openBills = (models, customerIds) =>
  select(
    models,
    `SELECT i.invoice_id, i.customer_id,
        ${liveTotalExpr("i")} AS total, COALESCE(p.total_paid, 0) AS paid,
        i.issued_date, l.planned_days,
        DATE_FORMAT(l.out_since, '%Y-%m-%d') AS out_since,
        DATE_FORMAT(l.due_back, '%Y-%m-%d') AS due_back,
        DATE_FORMAT(l.returned_on, '%Y-%m-%d') AS returned_on
     FROM INVOICES i
     JOIN CUSTOMERS c ON c.customer_id = i.customer_id AND c.customer_delete_status = 0 AND c.is_walk_in = 0
     LEFT JOIN ${PAID_PER_INVOICE_SQL} p ON p.invoice_id = i.invoice_id
     LEFT JOIN (
       SELECT il.invoice_id,
         MIN(CASE WHEN ${lineStillOutSql("il")} THEN il.borrow_date END) AS out_since,
         MIN(CASE WHEN ${lineStillOutSql("il")} AND il.track_overdue = 1 THEN il.expected_return_date END) AS due_back,
         MAX(CASE WHEN ${lineStillOutSql("il")} THEN DATEDIFF(il.expected_return_date, il.borrow_date) END) AS planned_days,
         MAX(il.actual_return_date) AS returned_on
       FROM INVOICE_LINES il GROUP BY il.invoice_id
     ) l ON l.invoice_id = i.invoice_id
     WHERE i.is_deleted = 0 AND i.status IN ${OPEN_INVOICE_STATUSES_SQL}
       AND (${owedExpr("i")} > 0 OR l.out_since IS NOT NULL)
       ${customerIds ? "AND i.customer_id IN (:customerIds)" : ""}`,
    customerIds ? { customerIds } : {},
  ).then((rows) => rows.map((r) => ({ ...r, issued_on: dayInShopTz(new Date(r.issued_date)) })));

const paidBefore = (models, customerIds) =>
  select(
    models,
    `SELECT i.customer_id, COUNT(DISTINCT i.invoice_id) AS bill_count, COALESCE(SUM(p.payment_amount), 0) AS paid
     FROM INVOICES i LEFT JOIN PAYMENTS p ON p.invoice_id = i.invoice_id AND p.is_voided = 0
     WHERE i.is_deleted = 0 AND i.customer_id IN (:customerIds) GROUP BY i.customer_id`,
    { customerIds },
  );

const nameOf = (c) =>
  (c.customer_type === "Business" && c.company_name ? c.company_name : `${c.first_name || ""} ${c.last_name || ""}`).trim();

const group = (rows) => {
  const map = new Map();
  for (const r of rows) map.set(Number(r.customer_id), [...(map.get(Number(r.customer_id)) || []), r]);
  return map;
};

/** The colours of these customers, worst first. */
const standingsFor = async (models, customerIds, settings, now) => {
  const customers = await models.Customer.findAll({ where: { customer_id: customerIds, customer_delete_status: false } });
  const open = await models.Invoice.findAll({ where: { customer_id: customerIds, status: "Active" }, attributes: ["invoice_id"] });
  if (open.length) await refreshAccruals(models, { invoiceIds: open.map((i) => i.invoice_id), now });
  const [bills, paid] = await Promise.all([openBills(models, customerIds), paidBefore(models, customerIds)]);
  const billsBy = group(bills);
  const paidBy = new Map(paid.map((r) => [Number(r.customer_id), r]));
  const order = { red: 2, yellow: 1, green: 0 };
  return customers
    .map((c) => ({
      customer_id: c.customer_id,
      name: nameOf(c),
      ...standingOf(
        {
          bills: billsBy.get(c.customer_id) || [],
          paidBefore: paidBy.get(c.customer_id)?.paid,
          billCount: Number(paidBy.get(c.customer_id)?.bill_count) || 0,
          blocked: c.status === "Blacklisted",
        },
        settings,
        dayInShopTz(now),
      ),
      ...(c.is_walk_in ? { is_new: false } : {}),
    }))
    .sort((a, b) => order[b.level] - order[a.level] || b.days - a.days);
};

const idsOf = (...ids) => [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];

/** For the new bill screen: the customer, or the person they rent for when that one is worse. */
export const getNewBillRisk = async (models, { customerId, forCustomerId = null, now = new Date() }) => {
  const settings = await getRiskSettings(models);
  if (settings.mode === "off") return { mode: "off", ask_return_day: settings.askReturnDay, risk: null, needs_code: false, approvers: [] };
  const [worst] = await standingsFor(models, idsOf(customerId, forCustomerId), settings, now);
  if (!worst) throw new AppError("Customer not found.", 404);
  const needsCode = settings.mode === "block" && worst.level !== "green" && worst.reason !== "blocked";
  const approvers = needsCode
    ? (await listApprovers(models)).filter((a) => a.has_pin).map(({ user_id, display_name }) => ({ user_id, display_name }))
    : [];
  return { mode: settings.mode, ask_return_day: settings.askReturnDay, risk: worst, needs_code: needsCode, approvers };
};

/**
 * Before a rental bill is saved. Runs outside the bill's transaction, so a wrong code still counts
 * towards the lock when the bill is refused. Returns what to write on the bill's history, or null.
 */
export const checkNewBillRisk = async (models, { customerId, forCustomerId, approval, userId, now = new Date() }) => {
  // A customer marked "do not rent" is refused whatever the setting is.
  const customer = customerId ? await models.Customer?.findByPk?.(customerId) : null;
  if (customer?.status === "Blacklisted") {
    throw new AppError("This customer is blocked. Do not give a new bill.", 403, "customer_blocked");
  }
  const settings = await getRiskSettings(models);
  if (settings.mode !== "block") return null;
  const [worst] = await standingsFor(models, idsOf(customerId, forCustomerId), settings, now);
  if (!worst || worst.level === "green") return null;
  if (!approval?.code) {
    throw new AppError(
      worst.level === "red"
        ? "This customer is over the red limit. The owner's code is needed."
        : "This customer must pay the old money first, or the owner's code is needed.",
      403,
      "customer_risk",
    );
  }
  const approver = await verifyApproverPin(models, userId, approval.approver_user_id, String(approval.code), { now });
  return {
    level: worst.level,
    days: worst.days,
    owes: worst.owes,
    approved_by: approver.user_id,
    approved_by_name: [approver.first_name, approver.last_name].filter(Boolean).join(" ").trim() || approver.username,
  };
};

// ── Call today ───────────────────────────────────────────────────────────────
export const callSteps = (settings) =>
  [...new Set([7, settings.warnDays, 21, settings.stopDays])].filter((d) => d <= settings.stopDays).sort((a, b) => a - b);

/** Customers to call: money unpaid for 7 days or more, or a machine past its return day. */
export const getCallToday = async (models, { now = new Date() } = {}) => {
  const settings = await getRiskSettings(models);
  const steps = callSteps(settings);
  const billsBy = group(await openBills(models, null));
  const ids = [...billsBy.keys()];
  if (!ids.length) return { steps, customers: [] };
  const [customers, paid] = await Promise.all([
    models.Customer.findAll({ where: { customer_id: ids } }),
    paidBefore(models, ids),
  ]);
  const paidBy = new Map(paid.map((r) => [Number(r.customer_id), r]));
  const today = dayInShopTz(now);
  const rows = customers
    .map((c) => {
      const s = standingOf(
        { bills: billsBy.get(c.customer_id), paidBefore: paidBy.get(c.customer_id)?.paid, billCount: 1, blocked: c.status === "Blacklisted" },
        settings,
        today,
      );
      const days = Math.max(s.days, s.late_days);
      return {
        customer_id: c.customer_id,
        name: nameOf(c),
        phone: c.phone_number || null,
        address: [c.address_line1, c.address_line2].filter(Boolean).join(", ") || null,
        level: s.level,
        days,
        step: [...steps].reverse().find((d) => days >= d) ?? 0,
        owes: s.owes,
        due: s.due,
        bills: s.bills,
      };
    })
    .filter((r) => r.step > 0 || r.bills.some((b) => b.late_days > 0))
    .sort((a, b) => b.step - a.step || b.owes - a.owes || b.days - a.days);
  const calls = await loadCustomerCallSummaries(models, rows.map((r) => r.customer_id), { now });
  return { steps, customers: rows.map((r) => ({ ...r, last_call: calls.get(r.customer_id) || null })) };
};
