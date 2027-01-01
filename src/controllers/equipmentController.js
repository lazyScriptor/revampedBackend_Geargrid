import * as equipmentService from "../services/equipmentService.js";
import { addMachines } from "../services/equipmentAddService.js";
import { roomLeft } from "../services/planService.js";
import * as equipmentNumbers from "../services/equipmentNumberService.js";
import { getCachedTenantConnection } from "../config/database.js";
import { initTenantModels } from "../models/index.js";
import { requirePermission } from "../middlewares/authMiddleware.js";
import catchAsync from "../utils/catchAsync.js";

const getModels = (req) => {
  const connection = getCachedTenantConnection(req.user.tenantDbName);
  return initTenantModels(connection);
};

export const createEquipment = catchAsync(async (req, res, next) => {
  const machines = await addMachines(getModels(req), req.body);
  res.status(201).json({ status: "success", data: { equipment: machines[0], machines } });
});

export const getNextEquipment = catchAsync(async (req, res) => {
  const models = getModels(req);
  const [data, room] = await Promise.all([
    equipmentNumbers.getNextEquipment(models, { likeId: req.query.like_id }),
    roomLeft(models, req.user.tenantDbName, "max_equipment"),
  ]);
  res.status(200).json({ status: "success", data: { ...data, room } });
});

export const bulkSaveEquipment = catchAsync(async (req, res) => {
  const data = await equipmentNumbers.bulkSaveEquipment(getModels(req), req.body?.rows);
  res.status(200).json({ status: "success", data });
});

export const saveEquipmentSheet = catchAsync(async (req, res) => {
  const data = await equipmentNumbers.saveEquipmentSheet(getModels(req), req.body);
  res.status(200).json({ status: "success", data });
});

export const importEquipmentSave = catchAsync(async (req, res, next) => {
  if (Array.isArray(req.body?.newCategories) && req.body.newCategories.length > 0) {
    let permErr = null;
    await new Promise((resolve) => {
      requirePermission("category:create")(req, res, (err) => {
        permErr = err || null;
        resolve();
      });
    });
    if (permErr) return next(permErr);
  }
  const data = await equipmentNumbers.importEquipmentRows(getModels(req), req.body, {
    userId: req.user?.userId,
  });
  res.status(200).json({ status: "success", data });
});

export const getEquipment = catchAsync(async (req, res, next) => {
  // Pass req.query directly to the service to handle search/filters/pagination
  const result = await equipmentService.getAllEquipment(
    getModels(req),
    req.query,
  );
  res.status(200).json({ status: "success", data: result });
});

export const getSingleEquipment = catchAsync(async (req, res, next) => {
  const equipment = await equipmentService.getEquipmentById(
    getModels(req),
    req.params.id,
  );
  res.status(200).json({ status: "success", data: { equipment } });
});

export const updateEquipment = catchAsync(async (req, res, next) => {
  const updatedEquipment = await equipmentService.updateEquipment(
    getModels(req),
    req.params.id,
    req.body,
  );
  res
    .status(200)
    .json({ status: "success", data: { equipment: updatedEquipment } });
});

export const changeStatus = catchAsync(async (req, res, next) => {
  const { status } = req.body;
  const updatedEquipment = await equipmentService.updateEquipmentStatus(
    getModels(req),
    req.params.id,
    status,
  );
  res
    .status(200)
    .json({ status: "success", data: { equipment: updatedEquipment } });
});
export const deleteEquipment = catchAsync(async (req, res, next) => {
  const result = await equipmentService.deleteEquipment(getModels(req), req.params.id);

  res.status(200).json({
    status: "success",
    message: "Equipment successfully deleted.",
    data: result,
  });
});

export const bulkUpdateEquipment = catchAsync(async (req, res, next) => {
  const result = await equipmentService.bulkUpdateEquipment(
    getModels(req),
    req.body,
  );
  res.status(200).json({
    status: "success",
    message: `Successfully updated ${result.updatedCount} equipment records.`,
    data: result,
  });
});

export const getEquipmentStats = catchAsync(async (req, res, next) => {
  const stats = await equipmentService.getEquipmentStats(getModels(req));
  res.status(200).json({ status: "success", data: stats });
});


export const convertNamesToSinhala = catchAsync(async (req, res, next) => {
  const result = await equipmentService.convertEquipmentNamesToSinhala(getModels(req), {
    ids: req.body?.ids,
    overwrite: Boolean(req.body?.overwrite),
  });
  res.status(200).json({ status: "success", data: result });
});
