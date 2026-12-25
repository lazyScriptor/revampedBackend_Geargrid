import { DataTypes } from "sequelize";

// One big button on the locker's cash screen: a person who takes and returns cash, a place the
// cash goes to (home, bank), or a shop cost paid from the drawer (diesel, tea).
export default (sequelize) =>
  sequelize.define(
    "LockerTile",
    {
      tile_id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      // Built-in buttons: the app shows their name in the user's language until someone renames them.
      system_key: { type: DataTypes.STRING(20), allowNull: true },
      kind: { type: DataTypes.STRING(10), allowNull: false }, // person | place | expense | other
      name: { type: DataTypes.STRING(40), allowNull: true },
      icon: { type: DataTypes.STRING(20), allowNull: true },
      photo: { type: DataTypes.TEXT("medium"), allowNull: true }, // small data: URL, kept private in the shop's database
      sort_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      is_hidden: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    },
    {
      tableName: "LOCKER_TILES",
      timestamps: true,
      indexes: [{ name: "uq_locker_tile_system_key", unique: true, fields: ["system_key"] }],
    },
  );
