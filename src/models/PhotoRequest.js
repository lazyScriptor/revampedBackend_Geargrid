import { DataTypes } from "sequelize";

// A request from the counter for the paired phone to photograph one machine, or a customer's ID card or
// other photos (kind "id" / "extra"; those photos are in CUSTOMER_PHOTOS).
// Same lifecycle as SignatureRequest: token-authorised, short-lived, closed
// when the photo arrives or the counter cancels.
export default (sequelize) => {
  const PhotoRequest = sequelize.define(
    "PhotoRequest",
    {
      request_id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      equipment_id: { type: DataTypes.INTEGER, allowNull: true },
      kind: { type: DataTypes.STRING(12), allowNull: false, defaultValue: "equipment" },
      customer_id: { type: DataTypes.INTEGER, allowNull: true },
      // Who the photos are of, to show on the phone.
      label: { type: DataTypes.STRING(120), allowNull: true },
      token: { type: DataTypes.STRING(80), allowNull: false, unique: true },
      requested_by_user_id: { type: DataTypes.INTEGER, allowNull: false },
      status: {
        type: DataTypes.ENUM("PENDING", "COMPLETED", "EXPIRED", "CANCELLED"),
        allowNull: false,
        defaultValue: "PENDING",
      },
      image_url: { type: DataTypes.STRING(500), allowNull: true },
      expires_at: { type: DataTypes.DATE, allowNull: false },
      completed_at: { type: DataTypes.DATE, allowNull: true },
    },
    {
      tableName: "PHOTO_REQUESTS",
      timestamps: true,
      indexes: [{ fields: ["requested_by_user_id", "status"] }, { fields: ["expires_at"] }],
    },
  );
  return PhotoRequest;
};
