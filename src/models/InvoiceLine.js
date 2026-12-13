import { DataTypes } from "sequelize";

export default (sequelize) => {
  const InvoiceLine = sequelize.define(
    "InvoiceLine",
    {
      line_id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      invoice_id: { type: DataTypes.INTEGER, allowNull: false },
      equipment_id: { type: DataTypes.INTEGER, allowNull: false },
      parent_line_id: { type: DataTypes.INTEGER, allowNull: true },
      borrow_date: { type: DataTypes.DATEONLY, allowNull: false },
      expected_return_date: { type: DataTypes.DATEONLY, allowNull: false },
      actual_return_date: { type: DataTypes.DATEONLY, allowNull: true },
      // Live charges so far while units are still out (see services/accrualService.js).
      accrued_charge: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
      accrued_days: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      days_out: { type: DataTypes.INTEGER, allowNull: true },
      locked_base_price: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
      locked_minimum_days: { type: DataTypes.INTEGER, allowNull: false },
      locked_extra_daily_rate: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
      },
      line_total_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
      borrow_quantity: { type: DataTypes.INTEGER, allowNull: false },
      good_returned_qty: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
      defective_returned_qty: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
      line_status: {
        type: DataTypes.STRING(50),
        allowNull: false,
        defaultValue: "Active",
      },
      track_overdue: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      // Return grace (minutes) in force when the line went out: a day is 24 hours plus this. See utils/rentalDays.js.
      locked_day_grace_minutes: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      settlement_id: { type: DataTypes.INTEGER, allowNull: true },
    },
    {
      tableName: "INVOICE_LINES",
      timestamps: false,
    },
  );
  return InvoiceLine;
};
