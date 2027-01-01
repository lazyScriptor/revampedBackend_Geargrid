/** Money was taken on the bill, or the customer holds it on paper: its amounts are only added to from here. */
export const isMoneyLocked = async (models, invoiceId, options = {}) => {
  const id = Number(invoiceId);
  if (models.Payment?.count && (await models.Payment.count({ where: { invoice_id: id, is_voided: false }, ...options }))) return true;
  return Boolean(models.InvoicePrintLog?.count && (await models.InvoicePrintLog.count({ where: { invoice_id: id }, ...options })));
};
