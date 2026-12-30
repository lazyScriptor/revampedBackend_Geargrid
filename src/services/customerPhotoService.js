import crypto from "node:crypto";
import path from "node:path";
import { Op } from "sequelize";
import AppError from "../utils/AppError.js";
import { emitToTenant, emitToUser } from "../sockets/emitters.js";
import { createLocalStorageDriver } from "./storage/localDriver.js";
import { PHOTO_REQUEST_TTL_MS, findDeviceRequest, findOwnRequest, requestView, resolveDevice, validateImageBuffer } from "./equipmentPhotoService.js";

// Photos of a customer. ID cards are private, so the files live OUTSIDE the backend folder: /uploads is
// open to anyone with the link, and a deploy removes folders it does not know.

export const MAX_EXTRA_PHOTOS = 10;
const UNUSED_AFTER_MS = 24 * 60 * 60 * 1000;
const TYPES = { webp: "image/webp", jpg: "image/jpeg", png: "image/png" };

const storage = () => createLocalStorageDriver({ baseDir: process.env.CUSTOMER_PHOTOS_DIR || path.resolve(process.cwd(), "..", "geargrid-customer-photos") });

const nameOf = (c) => (c.customer_type === "Business" && c.company_name ? c.company_name : `${c.first_name || ""} ${c.last_name || ""}`.trim());
const view = (p) => ({ photo_id: p.photo_id, kind: p.kind, customer_id: p.customer_id, taken_at: p.createdAt });

const activeCustomer = async (models, customerId) => {
  const customer = await models.Customer.findOne({ where: { customer_id: Number(customerId) || 0, customer_delete_status: { [Op.not]: true }, is_walk_in: { [Op.not]: true } } });
  if (!customer) throw new AppError("Customer not found.", 404);
  return customer;
};

/** Photos taken for a customer who was never saved. */
const dropUnused = async (models) => {
  const rows = await models.CustomerPhoto.findAll({ where: { customer_id: null, createdAt: { [Op.lt]: new Date(Date.now() - UNUSED_AFTER_MS) } }, limit: 50 });
  for (const row of rows) {
    await row.destroy();
    await storage().deleteObject({ key: row.storage_key }).catch(() => {});
  }
};

/** A new ID replaces the shown one; the old photos stay with the customer's other photos. */
const keepOldIdAsOther = (models, customerId, exceptIds, transaction) =>
  models.CustomerPhoto.update(
    { kind: "other" },
    { where: { customer_id: customerId, kind: { [Op.in]: ["id_front", "id_back"] }, photo_id: { [Op.notIn]: exceptIds.length ? exceptIds : [0] } }, transaction },
  );

/**
 * Saves the photos of one go: the sides of an ID, or any number of others.
 * files: [{ kind, buffer }]. Without customerId they wait until the customer is saved (attachPhotos).
 */
export const savePhotos = async (models, { tenantDbName, customerId = null, requestId = null, userId, files }) => {
  if (!files?.length) throw new AppError("No photo was received. Please try again.", 400);
  if (customerId) await activeCustomer(models, customerId);
  const shots = files.map((f) => ({ ...f, type: validateImageBuffer(f.buffer), sha256: crypto.createHash("sha256").update(f.buffer).digest("hex") }));
  const sides = shots.filter((s) => s.kind !== "other");
  if (sides.length > 1 && sides[0].sha256 === sides[1].sha256) throw new AppError("The front and the back are the same photo.", 400, "same_photo");

  // The very same ID photo on another customer means the same card is being used twice.
  if (sides.length) {
    const used = await models.CustomerPhoto.findOne({
      where: { sha256: { [Op.in]: sides.map((s) => s.sha256) }, customer_id: customerId ? { [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: customerId }] } : { [Op.ne]: null } },
    });
    const owner = used && (await models.Customer.findByPk(used.customer_id));
    if (owner) throw Object.assign(new AppError(`This ID photo belongs to ${nameOf(owner)}.`, 409, "duplicate_photo"), { data: { customer_id: owner.customer_id, name: nameOf(owner) } });
  }

  const store = storage();
  const folder = String(tenantDbName || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
  const written = [];
  try {
    for (const s of shots) {
      const key = `${folder}/${crypto.randomUUID()}.${s.type}`;
      await store.putObject({ key, buffer: s.buffer });
      written.push(key);
    }
    const rows = await models.sequelize.transaction(async (transaction) => {
      const made = [];
      for (const [i, s] of shots.entries()) {
        made.push(await models.CustomerPhoto.create({ customer_id: customerId, request_id: requestId, kind: s.kind, storage_key: written[i], bytes: s.buffer.length, sha256: s.sha256, taken_by_user_id: userId }, { transaction }));
      }
      if (customerId && sides.length) await keepOldIdAsOther(models, customerId, made.map((r) => r.photo_id), transaction);
      return made;
    });
    void dropUnused(models).catch(() => {});
    if (customerId) emitToTenant(tenantDbName, "data:changed", { topics: ["customers"], customer_id: customerId, by: userId, at: Date.now() });
    return rows.map(view);
  } catch (err) {
    await Promise.all(written.map((key) => store.deleteObject({ key }).catch(() => {})));
    throw err;
  }
};

/** The photos taken while adding a customer become theirs. Only the person who took them can use them. */
export const attachPhotos = async (models, { customerId, photoIds, userId, transaction }) => {
  const ids = [...new Set((Array.isArray(photoIds) ? photoIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 50);
  if (!ids.length || !models.CustomerPhoto) return;
  await models.CustomerPhoto.update({ customer_id: customerId }, { where: { photo_id: { [Op.in]: ids }, customer_id: null, taken_by_user_id: userId }, transaction });
  const newId = await models.CustomerPhoto.count({ where: { photo_id: { [Op.in]: ids }, customer_id: customerId, kind: { [Op.in]: ["id_front", "id_back"] } }, transaction });
  if (newId) await keepOldIdAsOther(models, customerId, ids, transaction);
};

const ORDER = { id_front: 0, id_back: 1, other: 2 };
export const listPhotos = async (models, customerId) =>
  (await models.CustomerPhoto.findAll({ where: { customer_id: Number(customerId) || 0 }, order: [["photo_id", "DESC"]], limit: 200 }))
    .sort((a, b) => ORDER[a.kind] - ORDER[b.kind])
    .map(view);

export const openPhoto = async (models, photoId) => {
  const row = await models.CustomerPhoto.findByPk(Number(photoId) || 0);
  if (!row) throw new AppError("Photo not found.", 404);
  return { type: TYPES[row.storage_key.split(".").pop()] || "application/octet-stream", bytes: row.bytes, stream: await storage().getReadStream({ key: row.storage_key }) };
};

/** The ID photos just taken for a customer who is not saved yet; only for the person who took them. */
export const readUnsavedIdPhotos = async (models, { photoIds, userId }) => {
  const ids = (Array.isArray(photoIds) ? photoIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 4);
  if (!ids.length) return [];
  const rows = await models.CustomerPhoto.findAll({ where: { photo_id: { [Op.in]: ids }, customer_id: null, taken_by_user_id: userId, kind: { [Op.in]: ["id_front", "id_back"] } }, limit: 2 });
  rows.sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
  return Promise.all(rows.map(async (row) => {
    const chunks = [];
    for await (const chunk of await storage().getReadStream({ key: row.storage_key })) chunks.push(chunk);
    return { type: TYPES[row.storage_key.split(".").pop()] || "image/jpeg", buffer: Buffer.concat(chunks) };
  }));
};

export const deletePhoto = async (models, photoId) => {
  const row = await models.CustomerPhoto.findByPk(Number(photoId) || 0);
  if (!row) return;
  await row.destroy();
  await storage().deleteObject({ key: row.storage_key }).catch(() => {});
};

// ── Asking the paired phone ─────────────────────────────────────────────

const fullView = async (models, row) => {
  const shown = requestView(row);
  if (shown.status !== "COMPLETED") return shown;
  return { ...shown, photos: (await models.CustomerPhoto.findAll({ where: { request_id: row.request_id }, order: [["photo_id", "ASC"]] })).map(view) };
};

export const createCustomerPhotoRequest = async (models, { kind, customerId = null, label = null, userId }) => {
  if (!["id", "extra"].includes(kind)) throw new AppError("Unknown photo type.", 400);
  const customer = customerId ? await activeCustomer(models, customerId) : null;
  if (!(await models.OperatorDevice.count({ where: { user_id: userId } }))) throw new AppError("No phone is paired to your account.", 409, "no_phone");
  await models.PhotoRequest.update({ status: "CANCELLED" }, { where: { requested_by_user_id: userId, status: "PENDING" } });
  const row = await models.PhotoRequest.create({
    kind,
    customer_id: customer?.customer_id ?? null,
    label: (customer ? nameOf(customer) : String(label || "").trim()).slice(0, 120) || null,
    token: crypto.randomBytes(24).toString("base64url"),
    requested_by_user_id: userId,
    expires_at: new Date(Date.now() + PHOTO_REQUEST_TTL_MS),
  });
  return requestView(row);
};

export const getCustomerPhotoRequest = async (models, { token, userId }) => fullView(models, await findOwnRequest(models, token, userId));

export const submitCustomerPhotosFromDevice = async (masterModels, deviceId, token, files) => {
  const { status, models } = await resolveDevice(masterModels, deviceId);
  const userId = status.operator.user_id;
  const row = await findDeviceRequest(models, userId, token);
  if (row.kind === "equipment") throw new AppError("This photo request is for a machine.", 400);
  if (row.status === "CANCELLED") throw new AppError("The counter cancelled this photo request.", 410);
  if (row.status === "EXPIRED") throw new AppError("This photo request has expired.", 410);
  // Take it first, so pressing Send twice cannot save the photos twice.
  const [taken] = await models.PhotoRequest.update({ status: "COMPLETED" }, { where: { request_id: row.request_id, status: "PENDING" } });
  if (!taken) throw new AppError("The photos were already sent.", 409, "already_sent");
  try {
    await savePhotos(models, { tenantDbName: status.tenant_db_name, customerId: row.customer_id, requestId: row.request_id, userId, files });
  } catch (err) {
    await models.PhotoRequest.update({ status: "PENDING" }, { where: { request_id: row.request_id } });
    throw err;
  }
  await models.PhotoRequest.update({ completed_at: new Date() }, { where: { request_id: row.request_id } });
  emitToUser(status.tenant_db_name, userId, "photo:captured", { token: row.token, kind: row.kind });
  return { status: "COMPLETED" };
};
