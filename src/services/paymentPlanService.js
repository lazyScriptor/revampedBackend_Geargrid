// Paying in parts: a customer who owes money agrees to pay an amount every week, two weeks or month.
// Kept or missed is worked out from the payments on those bills, so a payment taken anywhere counts at once.
import { parseJsonField } from "../utils/jsonFields.js";

export const PLAN_STEPS = ["week", "two_weeks", "month"];
const CENT = 0.01;
const MAX_TURNS = 1200;

/** The n-th payment day (0 = the first). A month keeps its day number, or the last day of a short month. */
export const payDay = (firstOn, every, n) => {
  const [y, m, d] = String(firstOn).slice(0, 10).split("-").map(Number);
  const date =
    every === "month"
      ? new Date(Date.UTC(y, m - 1 + n, Math.min(d, new Date(Date.UTC(y, m + n, 0)).getUTCDate())))
      : new Date(Date.UTC(y, m - 1, d + n * (every === "two_weeks" ? 14 : 7)));
  return date.toISOString().slice(0, 10);
};

/** Pure: is the plan kept today? "ok" = nothing to pay yet, "today" = pay today, "missed" = a payment day went by. */
export const planState = ({ amount, every, first_on }, paid, owes, today) => {
  const each = Number(amount);
  let passed = 0;
  while (passed < MAX_TURNS && payDay(first_on, every, passed) < today) passed += 1;
  const reached = passed + (payDay(first_on, every, passed) === today ? 1 : 0);
  const turnsPaid = Math.max(0, Math.floor((paid + CENT) / each));
  const state = turnsPaid < passed ? "missed" : turnsPaid < reached ? "today" : "ok";
  const short = state === "ok" ? each * (turnsPaid + 1) - Math.max(0, paid) : each * reached - paid;
  return { state, on: payDay(first_on, every, turnsPaid), to_pay: Math.round(Math.min(short, owes) * 100) / 100 };
};

const select = (models, sql, replacements) =>
  models.sequelize.query(sql, { replacements, type: models.sequelize.constructor?.QueryTypes?.SELECT || "SELECT" });

/**
 * The running plans of these customers, as a Map by customer. `billsBy` holds their open bills with `owes`.
 * A plan whose bills are all paid is closed here, so a later bill never wakes it up again.
 */
export const loadPlans = async (models, billsBy, today) => {
  const ids = [...billsBy.keys()];
  const found = new Map();
  if (!ids.length || !models.PaymentPlan) return found;
  const plans = await models.PaymentPlan.findAll({ where: { customer_id: ids, status: "active" }, order: [["plan_id", "ASC"]] });
  if (!plans.length) return found;
  const missed = await models.PaymentPlan.findAll({ where: { customer_id: plans.map((p) => p.customer_id), status: "missed" }, attributes: ["customer_id"] });
  const paidRows = await select(
    models,
    // What was entered after the plan was agreed; money given back counts against it.
    `SELECT pl.plan_id, COALESCE(SUM(p.payment_amount), 0) AS paid
     FROM PAYMENT_PLANS pl
     JOIN PAYMENTS p ON p.is_voided = 0 AND JSON_CONTAINS(pl.invoice_ids, CAST(p.invoice_id AS JSON))
       AND COALESCE(p.entered_at, p.payment_date) >= pl.createdAt
     WHERE pl.plan_id IN (:planIds) GROUP BY pl.plan_id`,
    { planIds: plans.map((p) => p.plan_id) },
  );
  const paidBy = new Map(paidRows.map((r) => [Number(r.plan_id), Number(r.paid) || 0]));
  for (const plan of plans) {
    const invoiceIds = (parseJsonField(plan.invoice_ids, []) || []).map(Number);
    const owes = (billsBy.get(plan.customer_id) || []).filter((b) => invoiceIds.includes(Number(b.invoice_id))).reduce((s, b) => s + b.owes, 0);
    if (owes <= 1) {
      await plan.update({ status: "done", ended_at: new Date() });
      continue;
    }
    const paid = paidBy.get(plan.plan_id) || 0;
    found.set(plan.customer_id, {
      plan_id: plan.plan_id,
      amount: Number(plan.amount),
      every: plan.every,
      first_on: String(plan.first_on).slice(0, 10),
      invoice_ids: invoiceIds,
      paid: Math.round(paid * 100) / 100,
      owes: Math.round(owes * 100) / 100,
      missed_before: missed.filter((m) => m.customer_id === plan.customer_id).length,
      ...planState(plan, paid, owes, today),
    });
  }
  return found;
};
