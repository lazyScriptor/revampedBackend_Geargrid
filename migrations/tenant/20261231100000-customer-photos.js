// CUSTOMER_PHOTOS: ID cards and other photos of a customer. PHOTO_REQUESTS learns to ask the phone for
// them too, not only for machines. Safe to run twice; new shops get the tables from model sync first.
import { DataTypes } from "sequelize";
import { addColumnIfMissing, addIndexIfMissing, hasColumn, tableExists } from "../lib/schemaGuards.js";

export const up = async ({ context: qi }) => {
  if (!(await tableExists(qi, "CUSTOMER_PHOTOS"))) {
    await qi.createTable(
      "CUSTOMER_PHOTOS",
      {
        photo_id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
        customer_id: { type: DataTypes.INTEGER, allowNull: true },
        request_id: { type: DataTypes.INTEGER, allowNull: true },
        kind: { type: DataTypes.ENUM("id_front", "id_back", "other"), allowNull: false, defaultValue: "other" },
        storage_key: { type: DataTypes.STRING(255), allowNull: false },
        bytes: { type: DataTypes.INTEGER, allowNull: false },
        sha256: { type: DataTypes.CHAR(64), allowNull: false },
        taken_by_user_id: { type: DataTypes.INTEGER, allowNull: false },
        createdAt: { type: DataTypes.DATE, allowNull: false },
        updatedAt: { type: DataTypes.DATE, allowNull: false },
      },
      { charset: "utf8mb4", collate: "utf8mb4_unicode_ci" },
    );
  }
  await addIndexIfMissing(qi, "CUSTOMER_PHOTOS", ["customer_id", "kind"], { name: "idx_customer_photos_customer" });
  await addIndexIfMissing(qi, "CUSTOMER_PHOTOS", ["request_id"], { name: "idx_customer_photos_request" });
  await addIndexIfMissing(qi, "CUSTOMER_PHOTOS", ["sha256"], { name: "idx_customer_photos_sha" });

  await addColumnIfMissing(qi, "PHOTO_REQUESTS", "kind", { type: DataTypes.STRING(12), allowNull: false, defaultValue: "equipment" });
  await addColumnIfMissing(qi, "PHOTO_REQUESTS", "customer_id", { type: DataTypes.INTEGER, allowNull: true });
  await addColumnIfMissing(qi, "PHOTO_REQUESTS", "label", { type: DataTypes.STRING(120), allowNull: true });
  // Raw, because changeColumn would drop and rebuild the foreign key.
  await qi.sequelize.query("ALTER TABLE `PHOTO_REQUESTS` MODIFY `equipment_id` INT NULL");
};

export const down = async ({ context: qi }) => {
  await qi.sequelize.query("DELETE FROM `PHOTO_REQUESTS` WHERE `equipment_id` IS NULL");
  // equipment_id stays nullable: the older code never writes it empty.
  for (const column of ["kind", "customer_id", "label"]) if (await hasColumn(qi, "PHOTO_REQUESTS", column)) await qi.removeColumn("PHOTO_REQUESTS", column);
  if (await tableExists(qi, "CUSTOMER_PHOTOS")) await qi.dropTable("CUSTOMER_PHOTOS");
};
