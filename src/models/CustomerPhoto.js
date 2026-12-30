import { DataTypes } from "sequelize";

// Every photo of a customer: the two sides of an ID and anything else (vehicle, the person, a letter).
// The files are private: they are read through /api/customers/photos/:id/file, never from /uploads.
export default (sequelize) =>
  sequelize.define(
    "CustomerPhoto",
    {
      photo_id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      // Empty while the customer is still being added; filled when they are saved.
      customer_id: { type: DataTypes.INTEGER, allowNull: true },
      request_id: { type: DataTypes.INTEGER, allowNull: true },
      kind: { type: DataTypes.ENUM("id_front", "id_back", "other"), allowNull: false, defaultValue: "other" },
      storage_key: { type: DataTypes.STRING(255), allowNull: false },
      bytes: { type: DataTypes.INTEGER, allowNull: false },
      sha256: { type: DataTypes.CHAR(64), allowNull: false },
      taken_by_user_id: { type: DataTypes.INTEGER, allowNull: false },
    },
    {
      tableName: "CUSTOMER_PHOTOS",
      timestamps: true,
      indexes: [{ fields: ["customer_id", "kind"] }, { fields: ["request_id"] }, { fields: ["sha256"] }],
    },
  );
