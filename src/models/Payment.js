import { DataTypes } from "sequelize";

export default (sequelize) => {
  const Payment = sequelize.define(
    "Payment",
    {
      payment_id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      invoice_id: { type: DataTypes.INTEGER, allowNull: false },
      payment_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
      payment_date: { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
      entered_at: { type: DataTypes.DATE, allowNull: true, defaultValue: DataTypes.NOW },
      method: { type: DataTypes.STRING(50), allowNull: false },
      // Who took the money (cashier accountability)
      received_by_user_id: { type: DataTypes.INTEGER, allowNull: true },
      // Set when the parent invoice is deleted: excluded from revenue but kept for reconciliation.
      is_voided: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      voided_at: { type: DataTypes.DATE, allowNull: true },
      // Set only when this one payment was cancelled by staff (null when voided with a deleted bill).
      voided_by_user_id: { type: DataTypes.INTEGER, allowNull: true },
      // The advance taken when the invoice was written (the cash locker holds cash advances until the invoice is completed).
      is_advance: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      settlement_id: { type: DataTypes.INTEGER, allowNull: true },
    },
    {
      tableName: "PAYMENTS",
      timestamps: false,
      // NOTE: deliberately NO defaultScope here — a scope `where` makes every `include: Payment`
      // an INNER JOIN and hides invoices with no payments. Voided payments belong
      // to deleted invoices or were cancelled one by one: every sum must filter is_voided explicitly.
    },
  );
  return Payment;
};
