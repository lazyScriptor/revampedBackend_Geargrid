// The one answer to "how much did customers pay us?". The dashboard, Accounting and the
// notifications page all read it, so the same dates always give the same number.
//
//   in         = every payment that still stands, by the day it was paid
//   given_back = refunds
//   received   = in − given_back
//
// Hardware items on a bill are not rental money: their part of a payment is left out here and counted
// on its own (hardwareItemsService.js).
//
// Cancelled (voided) payments never count. A payment counts on its own day, whichever day its bill
// was written: a payment in December on a November bill is December money.
import { Op, fn, literal } from "sequelize";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const getMoneyReceived = async (models, start, end) => {
  const sum = (sign) =>
    models.Payment.findOne({
      attributes: [[fn("COALESCE", fn("SUM", literal("payment_amount - hardware_amount")), 0), "total"]],
      where: { is_voided: false, payment_amount: sign, payment_date: { [Op.between]: [start, end] } },
      raw: true,
    });
  const [positive, negative] = await Promise.all([sum({ [Op.gt]: 0 }), sum({ [Op.lt]: 0 })]);
  const moneyIn = round2(positive?.total);
  const givenBack = round2(Math.abs(Number(negative?.total) || 0));
  return { in: moneyIn, given_back: givenBack, received: round2(moneyIn - givenBack) };
};
