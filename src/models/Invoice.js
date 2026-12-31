import { DataTypes } from "sequelize";
import { parseJsonField } from "../utils/jsonFields.js";
import { returnableBaseQty, returnableQty, returnedTotalOf } from "../utils/saleReturnMath.js";

export const HELD_DOCUMENT_TYPES = ["nic", "driving_licence", "passport"];

export default (sequelize) => {
  const Invoice = sequelize.define(
    "Invoice",
    {
      invoice_id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      customer_id: { type: DataTypes.INTEGER, allowNull: false },
      // Optional secondary attribution: the person physically taking the
      // equipment is `customer_id`; if they are renting it on behalf of a
      // family member / company, that parent customer goes here. Both rows
      // appear in either customer's rental history.
      borrowed_on_behalf_of_customer_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      issued_by_user_id: { type: DataTypes.INTEGER, allowNull: true },
      total_amount: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        defaultValue: 0.0,
      },
      advance_paid: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        defaultValue: 0.0,
      },
      transport_fee: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        defaultValue: 0.0,
      },
      discount_amount: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        defaultValue: 0.0,
      },
      discount_reason_key: { type: DataTypes.STRING(100), allowNull: true },
      discount_reason_note: { type: DataTypes.STRING(500), allowNull: true },
      sub_total: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        defaultValue: 0.0,
      },
      id_card_status: {
        type: DataTypes.TINYINT,
        allowNull: false,
        defaultValue: 0,
      },
      held_document_type: {
        type: DataTypes.STRING(20),
        allowNull: true,
        defaultValue: null,
        validate: {
          isIn: [HELD_DOCUMENT_TYPES],
        },
      },
      document_returned_at: {
        type: DataTypes.DATE,
        allowNull: true,
        defaultValue: null,
      },
      number_of_days_of_the_bill: { type: DataTypes.INTEGER, allowNull: false },
      status: {
        type: DataTypes.STRING(50),
        allowNull: false,
        defaultValue: "Active",
      },
      issued_date: { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
      // Soft delete ("void with a reason"). Deleted invoices are hidden everywhere by the
      // default scope; use Invoice.unscoped() for the delete/restore flow and the deleted report.
      is_deleted: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      // An old cash advance that already went home before the cash locker started: not held in the drawer.
      advance_at_home: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      // Charges so far for machines still out (extra / late days), not yet billed into total_amount.
      // Kept current by services/accrualService.js; becomes 0 once everything is back.
      accrued_charges: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
      // The part of accrued_charges that is rental (days out on lines with no return date); the rest is late fees.
      accrued_rental: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
      accrued_at: { type: DataTypes.DATE, allowNull: true },
      deleted_at: { type: DataTypes.DATE, allowNull: true },
      deleted_by: { type: DataTypes.INTEGER, allowNull: true },
      deleted_by_role: { type: DataTypes.STRING(100), allowNull: true },
      delete_reason: { type: DataTypes.STRING(100), allowNull: true },
      delete_note: { type: DataTypes.STRING(500), allowNull: true },
      delete_flagged: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      restored_at: { type: DataTypes.DATE, allowNull: true },
      restored_by: { type: DataTypes.INTEGER, allowNull: true },
      source_contact_id: { type: DataTypes.INTEGER, allowNull: true },
      contact_reviewed_at: { type: DataTypes.DATE, allowNull: true },
      contact_reviewed_by: { type: DataTypes.INTEGER, allowNull: true },
      // ── Retail POS foundations (R0) ──────────────────────────────────────
      bill_kind: {
        type: DataTypes.ENUM("rental", "sale", "mixed"),
        allowNull: false,
        defaultValue: "rental",
      },
      sale_total: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        defaultValue: 0,
      },
      rental_total: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        defaultValue: 0,
      },
      // Hardware typed on a rental bill: in total_amount, never in the rental accounts (hardwareItemsService.js).
      hardware_total: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
      hardware_items: {
        type: DataTypes.JSON,
        allowNull: true,
        get() {
          return parseJsonField(this.getDataValue("hardware_items"), null);
        },
      },
      job_site: { type: DataTypes.STRING(120), allowNull: true },
      customer_po: { type: DataTypes.STRING(60), allowNull: true },
    },
    {
      tableName: "INVOICES",
      timestamps: false,
      defaultScope: { where: { is_deleted: false } },
      indexes: [
        { fields: ["source_contact_id"], name: "idx_invoices_source_contact_id" },
      ],
    },
  );
  // What the API sends: `total_amount` is what the customer owes for so far (billed + charges so
  // far) and `sub_total` the rental for the days so far, so every screen, balance and report shows
  // the same numbers. The billed figures stay available as `billed_total_amount` / `billed_sub_total`.
  // Services reading `invoice.total_amount` still get the billed value from the database; this only
  // shapes the JSON.
  const round2 = (n) => Math.round(n * 100) / 100;
  Invoice.prototype.toJSON = function toJSON() {
    const plain = this.get({ plain: true });
    if (plain.total_amount !== undefined && plain.accrued_charges !== undefined) {
      const billed = Number(plain.total_amount) || 0;
      plain.billed_total_amount = billed;
      plain.total_amount = round2(billed + (Number(plain.accrued_charges) || 0));
    }
    if (plain.sub_total !== undefined && plain.accrued_rental !== undefined) {
      const billedSub = Number(plain.sub_total) || 0;
      plain.billed_sub_total = billedSub;
      plain.sub_total = round2(billedSub + (Number(plain.accrued_rental) || 0));
    }
    // The cashier named on receipts (the bill read includes the issuing user).
    if (plain.User) {
      const full = [plain.User.first_name, plain.User.last_name].filter(Boolean).join(" ").trim();
      plain.issued_by = { user_id: plain.User.user_id, name: full || plain.User.username || null, username: plain.User.username || null };
    }
    // Value handed back for returned goods so far (sold lines, when they were loaded).
    if (Array.isArray(plain.SaleLines)) {
      plain.returned_total = returnedTotalOf(plain.SaleLines);
      plain.SaleLines = plain.SaleLines.map((l) => ({
        ...l,
        returnable_base_qty: returnableBaseQty(l),
        returnable_qty: returnableQty(l),
      }));
    }
    return plain;
  };

  return Invoice;
};
