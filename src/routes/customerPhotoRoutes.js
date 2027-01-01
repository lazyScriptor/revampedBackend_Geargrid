import express from "express";
import multer from "multer";
import AppError from "../utils/AppError.js";
import catchAsync from "../utils/catchAsync.js";
import { requirePermission } from "../middlewares/authMiddleware.js";
import { requireFeature } from "../middlewares/planMiddleware.js";
import { getCachedTenantConnection } from "../config/database.js";
import { initTenantModels } from "../models/index.js";
import { MAX_IMAGE_BYTES, cancelPhotoRequest } from "../services/equipmentPhotoService.js";
import { getReader, readId, saveReader } from "../services/idReaderService.js";
import * as photos from "../services/customerPhotoService.js";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMAGE_BYTES, files: photos.MAX_EXTRA_PHOTOS } }).fields([
  { name: "front", maxCount: 1 },
  { name: "back", maxCount: 1 },
  { name: "other", maxCount: photos.MAX_EXTRA_PHOTOS },
]);
const KIND = { front: "id_front", back: "id_back", other: "other" };

/** Puts the received photos in req.photoFiles as [{ kind, buffer }]. */
export const receiveCustomerPhotos = (req, res, next) =>
  upload(req, res, (err) => {
    if (err) return next(new AppError(err.code === "LIMIT_FILE_SIZE" ? "The photo is too large." : "The photo could not be received. Please try again.", err.code === "LIMIT_FILE_SIZE" ? 413 : 400));
    req.photoFiles = Object.entries(req.files || {}).flatMap(([field, list]) => list.map((f) => ({ kind: KIND[field], buffer: f.buffer })));
    return next();
  });

// Mounted on /api/customers after `protect`, before the money totals are refreshed: photos do not need them.
const router = express.Router();
const modelsOf = (req) => initTenantModels(getCachedTenantConnection(req.user.tenantDbName));
const ok = (res, data) => res.status(200).json({ status: "success", data });
const photosOn = requireFeature("customers.id_photos");
const readingOn = requireFeature("customers.id_reading");
const canAdd = requirePermission("customer:create", "customer:edit");
const canSee = requirePermission("customer:view");

// Filling the new customer form from the card
router.get("/id-reader", canAdd, catchAsync(async (req, res) => ok(res, await getReader(modelsOf(req)))));
router.put("/id-reader", readingOn, requirePermission("config:manage"), catchAsync(async (req, res) => ok(res, await saveReader(modelsOf(req), req.body))));
router.post("/read-id", readingOn, canAdd, catchAsync(async (req, res) => {
  ok(res, await readId(modelsOf(req), { photoIds: req.body.photo_ids, sample: req.body.sample, userId: req.user.userId }));
}));

router.post("/photo-requests", photosOn, canAdd, catchAsync(async (req, res) => {
  ok(res, await photos.createCustomerPhotoRequest(modelsOf(req), { kind: req.body.kind, customerId: req.body.customer_id, label: req.body.label, userId: req.user.userId }));
}));
router.get("/photo-requests/:token", canAdd, catchAsync(async (req, res) => {
  ok(res, await photos.getCustomerPhotoRequest(modelsOf(req), { token: req.params.token, userId: req.user.userId }));
}));
router.delete("/photo-requests/:token", canAdd, catchAsync(async (req, res) => {
  ok(res, await cancelPhotoRequest(modelsOf(req), { token: req.params.token, userId: req.user.userId }));
}));

const save = catchAsync(async (req, res) => {
  ok(res, { photos: await photos.savePhotos(modelsOf(req), { tenantDbName: req.user.tenantDbName, customerId: Number(req.params.id) || null, userId: req.user.userId, files: req.photoFiles }) });
});
router.post("/photos", photosOn, canAdd, receiveCustomerPhotos, save);
router.post("/:id/photos", photosOn, canAdd, receiveCustomerPhotos, save);
// Photos taken for a "new" customer who turned out to be here already
router.post("/:id/photos/attach", photosOn, canAdd, catchAsync(async (req, res) => {
  await photos.attachPhotos(modelsOf(req), { customerId: Number(req.params.id), photoIds: req.body.photo_ids, userId: req.user.userId });
  ok(res, null);
}));
router.get("/:id/photos", canSee, catchAsync(async (req, res) => ok(res, { photos: await photos.listPhotos(modelsOf(req), req.params.id) })));

router.get("/photos/:photoId/file", canSee, catchAsync(async (req, res, next) => {
  const file = await photos.openPhoto(modelsOf(req), req.params.photoId);
  res.set({ "Content-Type": file.type, "Content-Length": String(file.bytes), "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" });
  file.stream.on("error", next).pipe(res);
}));
router.delete("/photos/:photoId", requirePermission("customer:edit"), catchAsync(async (req, res) => {
  await photos.deletePhoto(modelsOf(req), req.params.photoId);
  ok(res, null);
}));

export default router;
