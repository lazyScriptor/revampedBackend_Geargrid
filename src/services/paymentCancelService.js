import AppError from "../utils/AppError.js";
import { validateReason } from "./activitySettingsService.js";
import { recordActivity } from "./activityService.js";
import { touchCustomerBrief } from "./customerBriefService.js";
import { verifyAnyAdminPassword } from "./adminPasswordService.js";
import { scheduleCustomerTierEvaluation } from "../modules/tiers/index.js";

// Older test/tenant model sets may not have the activity feed.
const maybeRecordActivity = (models, event, opts) =>
  models?.ActivityEvent?.create ? recordActivity(models, event, opts) : null;

const TOLERANCE = 0.005;
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const lkr = (n) => `Rs.${Math.abs(round2(n)).toLocaleString()}`;

const parseId = (value, label) => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new AppError(`Invalid ${label}.`, 400);
  return id;
};

const loadLocked = async (models, invoiceId, paymentId, t) => {
  const lock = t.LOCK.UPDATE;
  // `findByPk` on Invoice already hides deleted bills.
  const invoice = await models.Invoice.findByPk(invoiceId, { transaction: t, lock });
  if (!invoice) throw new AppError("Invoice not found.", 404);
  const payment = await models.Payment.findOne({
    where: { payment_id: paymentId, invoice_id: invoiceId },
    transaction: t,
    lock,
  });
  if (!payment) throw new AppError("Payment not found on this bill.", 404);
  if (invoice.status === "Completed") {
    throw new AppError("This bill is finished. Open it again first.", 409, "invoice_completed");
  }
  if (payment.settlement_id) {
    throw new AppError(
      "This payment is part of a customer settlement. Cancel the settlement instead.",
      409,
      "payment_in_settlement",
    );
  }
  return { invoice, payment };
};

/** What the customer has paid on the bill, without cancelled payments. */
const netPaid = async (models, invoiceId, t) =>
  round2(
    await models.Payment.sum("payment_amount", {
      where: { invoice_id: invoiceId, is_voided: false },
      transaction: t,
    }),
  );

/** Wallet money moves with the payment: `delta` > 0 puts it back in the wallet, < 0 takes it again. */
const moveWallet = async (models, invoice, payment, delta, t) => {
  if (payment.method !== "WalletDeposit" || !delta) return 0;
  const customer = await models.Customer.findByPk(invoice.customer_id, { transaction: t, lock: t.LOCK.UPDATE });
  if (!customer) throw new AppError("Customer not found.", 404);
  const next = round2(Number(customer.deposit_balance || 0) + delta);
  if (next < -TOLERANCE) {
    throw new AppError(
      `The customer's wallet has only ${lkr(customer.deposit_balance)}; this needs ${lkr(delta)}.`,
      409,
      "wallet_too_low",
    );
  }
  await customer.update({ deposit_balance: Math.max(0, next) }, { transaction: t });
  return delta;
};

/** `advance_paid` on the bill is a copy of its advance; the cash locker falls back to it. */
const moveAdvance = async (invoice, payment, delta, t) => {
  if (!payment.is_advance) return;
  await invoice.update(
    { advance_paid: Math.max(0, round2(Number(invoice.advance_paid || 0) + delta)) },
    { transaction: t },
  );
};

/** POST /invoices/:id/payments/:paymentId/void  { reason: { key, note? } } */
export const cancelPayment = async (models, invoiceId, paymentId, { reason } = {}, userId, { now = new Date() } = {}) => {
  const iid = parseId(invoiceId, "invoice id");
  const pid = parseId(paymentId, "payment id");
  const why = await validateReason(models, "void", reason);

  return models.sequelize.transaction(async (t) => {
    const { invoice, payment } = await loadLocked(models, iid, pid, t);
    if (payment.is_voided) throw new AppError("This payment is already cancelled.", 409, "payment_already_cancelled");

    const amount = round2(payment.payment_amount);
    const after = round2((await netPaid(models, iid, t)) - amount);
    if (after < -TOLERANCE) {
      throw new AppError(
        "Money from this payment was already given back. Cancel that refund first.",
        409,
        "refund_depends_on_payment",
      );
    }

    await moveWallet(models, invoice, payment, amount, t);
    await moveAdvance(invoice, payment, -amount, t);
    await payment.update({ is_voided: true, voided_at: now, voided_by_user_id: userId }, { transaction: t });

    await models.InvoiceTrace.create(
      {
        invoice_id: iid,
        actor_user_id: userId,
        event_category: "FINANCE",
        event_action: "PAYMENT_CANCELLED",
        comments: `${amount < 0 ? "Refund" : "Payment"} of ${lkr(amount)} (${payment.method}) cancelled. Reason: ${why.label_en}${why.note ? ` (${why.note})` : ""}.`,
        state_payload: {
          payment_id: pid,
          amount,
          method: payment.method,
          reason_key: why.key,
          reason_note: why.note,
          reason_label_en: why.label_en,
          reason_label_si: why.label_si,
        },
      },
      { transaction: t },
    );
    await touchCustomerBrief(models, invoice.customer_id, { transaction: t, now });
    scheduleCustomerTierEvaluation(models, invoice.customer_id, { transaction: t });
    await maybeRecordActivity(
      models,
      {
        type: "payment_voided",
        invoice_id: iid,
        customer_id: invoice.customer_id,
        actor_user_id: userId,
        amount: Math.abs(amount),
        occurred_at: now,
        data: {
          payment_id: pid,
          method: payment.method,
          is_refund: amount < 0,
          reason_key: why.key,
          reason_note: why.note,
          reason_label_en: why.label_en,
          reason_label_si: why.label_si,
        },
      },
      { transaction: t },
    );

    return { invoice_id: iid, payment_id: pid, amount, is_voided: true, voided_at: now, total_paid: after };
  });
};

/** POST /invoices/:id/payments/:paymentId/restore  { admin_password } — undo a cancelled payment. */
export const restorePayment = async (
  models,
  invoiceId,
  paymentId,
  { admin_password } = {},
  userId,
  { shopKey = "", now = new Date() } = {},
) => {
  const iid = parseId(invoiceId, "invoice id");
  const pid = parseId(paymentId, "payment id");
  // Checked before the transaction: comparing passwords is slow and must not hold row locks.
  const admin = await verifyAnyAdminPassword(models, admin_password, { userId, shopKey, now });
  const adminName = `${admin.first_name || ""} ${admin.last_name || ""}`.trim() || admin.username;

  return models.sequelize.transaction(async (t) => {
    const { invoice, payment } = await loadLocked(models, iid, pid, t);
    if (!payment.is_voided || !payment.voided_by_user_id) {
      throw new AppError("This payment is not cancelled.", 409, "payment_not_cancelled");
    }

    const amount = round2(payment.payment_amount);
    const after = round2((await netPaid(models, iid, t)) + amount);
    if (after < -TOLERANCE) {
      throw new AppError(
        "This refund is more than the customer has paid now.",
        409,
        "refund_exceeds_paid",
      );
    }

    await moveWallet(models, invoice, payment, -amount, t);
    await moveAdvance(invoice, payment, amount, t);
    await payment.update({ is_voided: false, voided_at: null, voided_by_user_id: null }, { transaction: t });

    const approver = { approved_by_user_id: admin.user_id, approved_by_name: adminName };
    await models.InvoiceTrace.create(
      {
        invoice_id: iid,
        actor_user_id: userId,
        event_category: "FINANCE",
        event_action: "PAYMENT_RESTORED",
        comments: `Cancelled ${amount < 0 ? "refund" : "payment"} of ${lkr(amount)} (${payment.method}) brought back. Approved by ${adminName}.`,
        state_payload: { payment_id: pid, amount, method: payment.method, ...approver },
      },
      { transaction: t },
    );
    await touchCustomerBrief(models, invoice.customer_id, { transaction: t, now });
    scheduleCustomerTierEvaluation(models, invoice.customer_id, { transaction: t });
    await maybeRecordActivity(
      models,
      {
        type: "payment_restored",
        invoice_id: iid,
        customer_id: invoice.customer_id,
        actor_user_id: userId,
        amount: Math.abs(amount),
        occurred_at: now,
        data: { payment_id: pid, method: payment.method, is_refund: amount < 0, ...approver },
      },
      { transaction: t },
    );

    return { invoice_id: iid, payment_id: pid, amount, is_voided: false, total_paid: after, approved_by: adminName };
  });
};
