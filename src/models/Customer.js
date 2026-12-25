import { DataTypes } from "sequelize";

export default (sequelize) => {
  const Customer = sequelize.define(
    "Customer",
    {
      customer_id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      // --- Hierarchical & Business Data ---
      customer_type: {
        type: DataTypes.ENUM("Individual", "Business"),
        defaultValue: "Individual",
        allowNull: false,
      },
      company_name: {
        type: DataTypes.STRING(255),
        allowNull: true, // Only used if customer_type is 'Business'
      },
      parent_customer_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: {
          model: "CUSTOMERS", // Self-referential link
          key: "customer_id",
        },
      },

      // --- Personal Info ---
      nic_number: {
        type: DataTypes.STRING(20),
        allowNull: false,
        unique: true,
      },
      first_name: { type: DataTypes.STRING(100), allowNull: false },
      last_name: { type: DataTypes.STRING(100), allowNull: false },
      phone_number: { type: DataTypes.STRING(50), allowNull: false },
      address_line1: { type: DataTypes.STRING(255) },
      address_line2: { type: DataTypes.STRING(255) },

      // --- CRM & Collateral ---
      // Customer asked not to be messaged on WhatsApp — the hub will not compose for them.
      whatsapp_opt_out: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      is_id_retained_currently: {
        type: DataTypes.BOOLEAN,
        defaultValue: false, // Flips to true when the shop physically holds their NIC
      },
      deposit_balance: {
        type: DataTypes.DECIMAL(10, 2),
        defaultValue: 0.0, // Tracks floating advance cash
      },
      rating: { type: DataTypes.INTEGER, defaultValue: 5 },
      status: {
        type: DataTypes.ENUM("Active", "Blacklisted"),
        defaultValue: "Active", // Allows you to ban a bad contractor
      },
      source_contact_id: { type: DataTypes.INTEGER, allowNull: true },
      brief_changed_at: { type: DataTypes.DATE, allowNull: true },
      customer_delete_status: { type: DataTypes.BOOLEAN, defaultValue: false },
      // ── Retail POS foundations (R0) ──────────────────────────────────────
      is_walk_in: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      price_level: {
        type: DataTypes.ENUM("retail", "contractor", "trade"),
        allowNull: false,
        defaultValue: "retail",
      },
      // ── Customer Tiers (Automation Slice 1) ─────────────────────────────
      tier_level: { type: DataTypes.TINYINT, allowNull: true, defaultValue: null },
      tier_auto_level: { type: DataTypes.TINYINT, allowNull: true, defaultValue: null },
      tier_override_level: { type: DataTypes.TINYINT, allowNull: true, defaultValue: null },
      tier_override_reason: { type: DataTypes.STRING(255), allowNull: true, defaultValue: null },
      tier_override_until: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
      tier_override_by: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
      tier_since: { type: DataTypes.DATE, allowNull: true, defaultValue: null },
      tier_metric_value: { type: DataTypes.DECIMAL(12, 2), allowNull: true, defaultValue: null },
      tier_bill_count: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
      tier_evaluated_at: { type: DataTypes.DATE, allowNull: true, defaultValue: null },
      tier_below_since: { type: DataTypes.DATE, allowNull: true, defaultValue: null },
      // ── Customer badge (written by the tier evaluation) ──────────────────
      lifetime_paid: { type: DataTypes.DECIMAL(14, 2), allowNull: true, defaultValue: null },
      lifetime_visits: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
      returned_owed: { type: DataTypes.DECIMAL(12, 2), allowNull: true, defaultValue: null },
      damage_bills: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
      rating_count: { type: DataTypes.INTEGER, allowNull: true, defaultValue: null },
    },
    {
      tableName: "CUSTOMERS",
      timestamps: true, // CRITICAL FOR REPORTING: Adds createdAt and updatedAt
      indexes: [
        { fields: ["brief_changed_at"], name: "idx_customers_brief_changed_at" },
        { fields: ["tier_level"], name: "idx_customers_tier_level" },
      ],
    },
  );

  // Define the associations right here so Sequelize knows how to join them
  Customer.associate = (models) => {
    // A worker belongs to a parent company
    Customer.belongsTo(models.Customer, {
      as: "ParentCompany",
      foreignKey: "parent_customer_id",
    });
    // A parent company has many workers
    Customer.hasMany(models.Customer, {
      as: "Workers",
      foreignKey: "parent_customer_id",
    });
  };

  return Customer;
};
