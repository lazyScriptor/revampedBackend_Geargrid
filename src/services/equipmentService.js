import { Op } from "sequelize";
import AppError from "../utils/AppError.js";
import { translateNamesToSinhala } from "./equipmentTranslateService.js";

export const updateEquipment = async (models, id, data) => {
  const equipment = await models.Equipment.findByPk(id);
  if (!equipment) throw new AppError("Equipment not found.", 404);

  const serial = data.serial_number === undefined ? null : String(data.serial_number ?? "").trim();
  if (serial !== null) {
    if (!serial) throw new AppError("Enter a number.", 400, "number_required");
    const owner = await models.Equipment.findOne({ where: { serial_number: serial, equipment_id: { [Op.ne]: id } }, attributes: ["equipment_name", "is_archived"] });
    if (owner) {
      throw Object.assign(new AppError(`The number ${serial} is already used by "${owner.equipment_name}".`, 409, "number_taken"), {
        data: { name: owner.equipment_name, removed: Boolean(owner.is_archived) },
      });
    }
    data.serial_number = serial;
  }
  // One numbered machine is exactly one: fifty scaffoldings can't quietly become one.
  const total = data.total_owned_qty === undefined ? Number(equipment.total_owned_qty) : Number.parseInt(data.total_owned_qty, 10);
  if (data.is_bulk_item === false && total > 1) throw new AppError(`There are ${total} of these, so they stay counted together.`, 400, "many_together");

  // 1. Strip out fields that should NEVER be edited from this form
  // (These are strictly managed by the POS Invoice system and Maintenance Defect Logs)
  delete data.rented_qty;
  delete data.defective_qty;
  delete data.available_qty;

  // 2. If they are changing the Total Owned Qty, safely recalculate Available Qty
  if (data.total_owned_qty !== undefined) {
    const newTotal = parseInt(data.total_owned_qty);

    // Safety check: You can't say you own 5 drills if 6 are currently rented out!
    if (!(newTotal >= Math.max(1, equipment.rented_qty + equipment.defective_qty))) {
      throw Object.assign(
        new AppError(`Cannot lower total to ${newTotal}. There are already ${equipment.rented_qty} rented and ${equipment.defective_qty} defective.`, 400, "qty_below_out"),
        { data: { out: equipment.rented_qty, broken: equipment.defective_qty } },
      );
    }

    data.total_owned_qty = newTotal;
    // Strictly enforce the golden formula
    data.available_qty =
      newTotal - equipment.rented_qty - equipment.defective_qty;
  }

  await equipment.update(data);
  return equipment;
};

export const getAllEquipment = async (models, queryParams) => {
  // 1. Setup Pagination (Defaults to page 1, 20 items per page)
  const page = parseInt(queryParams.page) || 1;
  const limit = parseInt(queryParams.limit) || 20;
  const offset = (page - 1) * limit;

  // 2. Setup Dynamic Filtering
  const whereClause = { is_archived: false };

  if (queryParams.status) whereClause.status = queryParams.status;
  if (queryParams.category_id) {
    // Picking a family (Grinders) also shows the machines in its sizes/types.
    const kids = await models.EquipmentCategory.findAll({
      where: { parent_id: queryParams.category_id },
      attributes: ["category_id"],
      raw: true,
    });
    whereClause.category_id = kids.length ? [Number(queryParams.category_id), ...kids.map((k) => k.category_id)] : queryParams.category_id;
  }
  if (queryParams.warehouse_id)
    whereClause.warehouse_id = queryParams.warehouse_id;

  if (queryParams.availability === "in_stock") {
    whereClause.available_qty = { [Op.gt]: 0 };
  } else if (queryParams.availability === "rented") {
    whereClause.rented_qty = { [Op.gt]: 0 };
  } else if (queryParams.availability === "in_repair") {
    whereClause.defective_qty = { [Op.gt]: 0 };
  }

  // 3. Setup Searching (Search by name OR serial number)
  if (queryParams.search) {
    whereClause[Op.or] = [
      { equipment_name: { [Op.like]: `%${queryParams.search}%` } },
      { equipment_name_si: { [Op.like]: `%${queryParams.search}%` } },
      { serial_number: { [Op.like]: `%${queryParams.search}%` } },
    ];
  }

  // 4. Execute the Query with 'findAndCountAll' for pagination metadata
  const { count, rows } = await models.Equipment.findAndCountAll({
    where: whereClause,
    limit,
    offset,
    // Newest first. equipment_id breaks ties: a bulk import stamps every row with the same
    // createdAt, and MySQL orders tied rows arbitrarily per query — so OFFSET paging returned
    // the same machines on several pages and skipped others.
    order: [
      ["createdAt", "DESC"],
      ["equipment_id", "DESC"],
    ],
    include: [
      { model: models.EquipmentCategory, attributes: ["category_name"] },
      { model: models.Warehouse, attributes: ["location_name"] },
    ],
  });

  return {
    total: count,
    totalItems: count,
    totalPages: Math.ceil(count / limit),
    currentPage: page,
    equipment: rows,
  };
};

export const getEquipmentById = async (models, equipmentId) => {
  const equipment = await models.Equipment.findByPk(equipmentId, {
    include: [
      {
        model: models.EquipmentCategory,
        attributes: ["category_id", "category_name"],
      },
      {
        model: models.Warehouse,
        attributes: ["warehouse_id", "location_name"],
      },
    ],
  });

  if (!equipment) throw new AppError("Equipment not found.", 404);
  return equipment;
};

export const updateEquipmentStatus = async (models, equipmentId, newStatus) => {
  const validStatuses = ["Available", "Rented", "Maintenance", "Retired"];
  if (!validStatuses.includes(newStatus)) {
    throw new AppError(
      `Invalid status. Must be one of: ${validStatuses.join(", ")}`,
      400,
    );
  }

  const equipment = await getEquipmentById(models, equipmentId);
  equipment.status = newStatus;
  await equipment.save();
  return equipment;
};

export const deleteEquipment = async (models, id, { transaction } = {}) => {
  const equipment = await models.Equipment.findByPk(id, { transaction });

  if (!equipment) {
    throw new AppError("Equipment not found.", 404);
  }

  if (Number(equipment.rented_qty) > 0) {
    throw new AppError(
      `Cannot delete equipment "${equipment.equipment_name}". ${equipment.rented_qty} units are currently checked out on active rental contracts.`,
      400,
    );
  }

  // Anything with history stays in the database so old invoices keep their machine's name.
  const [lines, defects] = await Promise.all([
    models.InvoiceLine.count({ where: { equipment_id: id }, transaction }),
    models.DefectLog.count({ where: { equipment_id: id }, transaction }),
  ]);
  if (lines + defects > 0) {
    await equipment.update({ is_archived: true, archived_at: new Date() }, { transaction });
    return { archived: true };
  }
  await models.PhotoRequest.destroy({ where: { equipment_id: id }, transaction });
  await equipment.destroy({ transaction });
  return { archived: false };
};

export const bulkUpdateEquipment = async (models, payload) => {
  const { ids, updates } = payload;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new AppError("No equipment IDs provided for bulk update.", 400);
  }

  if (!updates || Object.keys(updates).length === 0) {
    throw new AppError("No update fields provided.", 400);
  }

  return await models.sequelize.transaction(async (t) => {
    const items = await models.Equipment.findAll({
      where: { equipment_id: { [Op.in]: ids } },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (items.length === 0) {
      throw new AppError("No matching equipment records found.", 404);
    }

    const {
      category_id,
      warehouse_id,
      is_bulk_item,
      base_rental_price,
      minimum_rental_days,
      extra_daily_rate,
      price_adjustment,
    } = updates;

    // Validate category if updating
    if (category_id !== undefined && category_id !== null && category_id !== "") {
      const category = await models.EquipmentCategory.findByPk(category_id, { transaction: t });
      if (!category) throw new AppError(`Category ID ${category_id} does not exist.`, 400);
    }

    // Validate warehouse if updating
    if (warehouse_id !== undefined && warehouse_id !== null && warehouse_id !== "") {
      const warehouse = await models.Warehouse.findByPk(warehouse_id, { transaction: t });
      if (!warehouse) throw new AppError(`Warehouse ID ${warehouse_id} does not exist.`, 400);
    }

    const updatedIds = [];

    for (const item of items) {
      const itemPatch = {};

      if (category_id !== undefined && category_id !== "") itemPatch.category_id = Number(category_id);
      if (warehouse_id !== undefined && warehouse_id !== "") itemPatch.warehouse_id = Number(warehouse_id);
      if (is_bulk_item !== undefined) itemPatch.is_bulk_item = Boolean(is_bulk_item);
      if (minimum_rental_days !== undefined && minimum_rental_days !== "") {
        const minDays = parseInt(minimum_rental_days, 10);
        if (minDays > 0) itemPatch.minimum_rental_days = minDays;
      }
      if (base_rental_price !== undefined && base_rental_price !== "") {
        const base = parseFloat(base_rental_price);
        if (!isNaN(base) && base >= 0) itemPatch.base_rental_price = base;
      }
      if (extra_daily_rate !== undefined && extra_daily_rate !== "") {
        const extra = parseFloat(extra_daily_rate);
        if (!isNaN(extra) && extra >= 0) itemPatch.extra_daily_rate = extra;
      }

      // Percentage or fixed price adjustment delta across selected equipment
      if (price_adjustment && typeof price_adjustment.value === "number") {
        const { type, field = "both", value } = price_adjustment;
        const currentBase = parseFloat(item.base_rental_price) || 0;
        const currentExtra = parseFloat(item.extra_daily_rate) || 0;

        if (type === "percentage") {
          const factor = 1 + value / 100;
          if (field === "both" || field === "base") {
            itemPatch.base_rental_price = Math.max(0, Math.round(currentBase * factor * 100) / 100);
          }
          if (field === "both" || field === "extra") {
            itemPatch.extra_daily_rate = Math.max(0, Math.round(currentExtra * factor * 100) / 100);
          }
        } else if (type === "fixed") {
          if (field === "both" || field === "base") {
            itemPatch.base_rental_price = Math.max(0, currentBase + value);
          }
          if (field === "both" || field === "extra") {
            itemPatch.extra_daily_rate = Math.max(0, currentExtra + value);
          }
        }
      }

      if (Object.keys(itemPatch).length > 0) {
        await item.update(itemPatch, { transaction: t });
        updatedIds.push(item.equipment_id);
      }
    }

    return {
      updatedCount: updatedIds.length,
      ids: updatedIds,
    };
  });
};

export const getEquipmentStats = async (models) => {
  const [stats] = await models.Equipment.findAll({
    where: { is_archived: false },
    attributes: [
      [models.sequelize.fn("COUNT", models.sequelize.col("equipment_id")), "totalModels"],
      [models.sequelize.literal(`COALESCE(SUM(total_owned_qty), 0)`), "totalUnitsOwned"],
      [models.sequelize.literal(`COALESCE(SUM(available_qty), 0)`), "availableUnits"],
      [models.sequelize.literal(`COALESCE(SUM(rented_qty), 0)`), "rentedUnits"],
      [models.sequelize.literal(`COALESCE(SUM(defective_qty), 0)`), "maintenanceUnits"],
    ],
    raw: true,
  });

  return {
    totalModels: Number(stats?.totalModels || 0),
    totalUnitsOwned: Number(stats?.totalUnitsOwned || 0),
    availableUnits: Number(stats?.availableUnits || 0),
    rentedUnits: Number(stats?.rentedUnits || 0),
    maintenanceUnits: Number(stats?.maintenanceUnits || 0),
  };
};


/**
 * One-click "convert names to Sinhala". Translates the English name of the given
 * equipment (or every machine still missing a Sinhala name) and saves it.
 * Existing Sinhala names are kept unless `overwrite` is true.
 */
export const convertEquipmentNamesToSinhala = async (models, { ids, overwrite = false } = {}) => {
  const where = { is_archived: false };
  if (Array.isArray(ids) && ids.length > 0) where.equipment_id = { [Op.in]: ids.map(Number) };
  if (!overwrite) {
    where[Op.and] = [
      { [Op.or]: [{ equipment_name_si: null }, { equipment_name_si: "" }] },
    ];
  }
  const rows = await models.Equipment.findAll({
    where,
    attributes: ["equipment_id", "equipment_name"],
  });
  if (rows.length === 0) return { converted: 0, skipped: 0, total: 0 };

  const translated = await translateNamesToSinhala(
    rows.map((r) => ({ id: r.equipment_id, name: r.equipment_name })),
  );

  let converted = 0;
  for (const row of rows) {
    const si = translated.get(row.equipment_id);
    if (si) {
      await models.Equipment.update({ equipment_name_si: si }, { where: { equipment_id: row.equipment_id } });
      converted += 1;
    }
  }
  return { converted, skipped: rows.length - converted, total: rows.length };
};
