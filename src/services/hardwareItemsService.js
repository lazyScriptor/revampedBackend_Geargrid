// Hardware items on a rental bill: nothing in stock, only what the cashier typed (a name and an amount).
//
// The customer pays one bill, so the amounts are in the bill's total and in what is owed. The rental
// accounts must not count them, so every payment remembers which part of it paid for hardware:
// hardware is paid first, and given back last. rental money = payment_amount − hardware_amount.
import { Op, literal } from "sequelize";
import AppError from "../utils/AppError.js";
import { parseTenantDayRange } from "../utils/dateRange.js";
import { findCustomerIdsBySearch, isWholeNumber } from "../utils/customerSearch.js";

const MAX_ITEMS = 30;
const MAX_AMOUNT = 9_999_999;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** What the cashier typed, checked. Returns the items and their total. */
export const cleanHardwareItems = (value) => {
  if (value === undefined || value === null) return { items: [], total: 0 };
  if (!Array.isArray(value)) throw new AppError("The hardware items are not valid.", 400);
  if (value.length > MAX_ITEMS) throw new AppError(`A bill can have at most ${MAX_ITEMS} hardware items.`, 400);
  const items = value.map((item) => {
    const name = String(item?.name ?? "").trim().slice(0, 80);
    const amount = round2(item?.amount);
    if (!name) throw new AppError("Every hardware item needs a name.", 400);
    if (!Number.isFinite(Number(item?.amount)) || amount <= 0 || amount > MAX_AMOUNT) {
      throw new AppError("Every hardware item needs an amount.", 400);
    }
    return { name, amount };
  });
  return { items, total: round2(items.reduce((sum, i) => sum + i.amount, 0)) };
};

/** The hardware part of each payment, in the order they were taken. Pure. */
export const splitPayments = (hardwareTotal, amounts) => {
  let paid = 0;
  let held = 0;
  return amounts.map((amount) => {
    paid = round2(paid + Number(amount));
    const now = Math.min(round2(hardwareTotal), Math.max(0, paid));
    const part = round2(now - held);
    held = now;
    return part;
  });
};

/** Works out again which part of a bill's payments is hardware. Called whenever a payment changes. */
export const shareHardwarePayments = async (models, invoiceId, transaction) => {
  if (!models?.Invoice?.unscoped || !models?.Payment) return;
  const bill = await models.Invoice.unscoped().findByPk(invoiceId, { attributes: ["invoice_id", "hardware_total"], raw: true, transaction });
  const total = Number(bill?.hardware_total) || 0;
  if (total <= 0) return;
  const payments = await models.Payment.findAll({
    where: { invoice_id: invoiceId, is_voided: false },
    attributes: ["payment_id", "payment_amount", "hardware_amount"],
    order: [["payment_id", "ASC"]],
    raw: true,
    transaction,
  });
  const parts = splitPayments(total, payments.map((p) => p.payment_amount));
  for (const [i, p] of payments.entries()) {
    if (round2(p.hardware_amount) === parts[i]) continue;
    await models.Payment.update({ hardware_amount: parts[i] }, { where: { payment_id: p.payment_id }, transaction });
  }
};

/** Money received for hardware between two moments (given back is taken off). */
export const getHardwareReceived = async (models, start, end) =>
  round2(await models.Payment.sum("hardware_amount", { where: { is_voided: false, payment_date: { [Op.between]: [start, end] } } }));

/** Accounting → Hardware: the bills with hardware on them, and what was sold, received and is still owed. */
export const getHardwareAccounts = async (models, query = {}) => {
  const page = Math.max(1, parseInt(query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(query.pageSize) || 25));
  const { start, end } = parseTenantDayRange(query.dateFrom || null, query.dateTo || null, query.tenantTz);
  const from = query.dateFrom ? start : new Date(0);
  const to = query.dateTo ? end : new Date("9999-12-31T00:00:00Z");

  const where = { hardware_total: { [Op.gt]: 0 }, issued_date: { [Op.between]: [from, to] } };
  if (query.search) {
    where[Op.or] = [
      { customer_id: { [Op.in]: await findCustomerIdsBySearch(models, query.search) } },
      ...(isWholeNumber(query.search) ? [{ invoice_id: parseInt(query.search) }] : []),
    ];
  }
  const paidPart = literal("(SELECT COALESCE(SUM(hp.hardware_amount), 0) FROM PAYMENTS hp WHERE hp.invoice_id = `Invoice`.`invoice_id` AND hp.is_voided = 0)");
  const [{ count, rows }, all, received] = await Promise.all([
    models.Invoice.findAndCountAll({
      where,
      attributes: ["invoice_id", "issued_date", "status", "hardware_total", "hardware_items", [paidPart, "hardware_paid"]],
      include: [{ model: models.Customer, attributes: ["customer_id", "first_name", "last_name", "company_name", "customer_type"] }],
      order: [["issued_date", "DESC"], ["invoice_id", "DESC"]],
      limit: pageSize,
      offset: (page - 1) * pageSize,
      distinct: true,
      col: "invoice_id",
    }),
    models.Invoice.findAll({ where, attributes: ["invoice_id", "hardware_total", [paidPart, "hardware_paid"]], raw: true }),
    // By the day it was paid, like the rental money. A whole-shop number: left out while searching.
    query.search ? null : getHardwareReceived(models, from, to),
  ]);
  const sold = round2(all.reduce((s, r) => s + Number(r.hardware_total), 0));
  const paid = round2(all.reduce((s, r) => s + Number(r.hardware_paid), 0));
  return {
    rows: rows.map((r) => {
      const json = r.toJSON();
      return { ...json, hardware_total: round2(json.hardware_total), hardware_paid: round2(json.hardware_paid) };
    }),
    totalCount: count,
    summary: { sold, received: received ?? paid, to_collect: round2(sold - paid) },
  };
};
