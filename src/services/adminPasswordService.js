import bcrypt from "bcrypt";
import AppError from "../utils/AppError.js";
import { isUserAdmin } from "./userService.js";

/**
 * "Admin password" gate: one password box, accepted when it is the login password of ANY active
 * administrator of the shop. Used for actions staff may only do with an administrator's say-so.
 *
 * Wrong guesses are counted per staff member and per shop, never per administrator, so nobody can
 * lock an administrator out by typing nonsense. A guess is counted BEFORE it is compared, so many
 * guesses sent at once cannot slip past the limit.
 */
const WINDOW_MS = 10 * 60 * 1000;
const MAX_PER_STAFF = 5;
const MAX_PER_SHOP = 20;

const attempts = new Map();

export const clearAdminPasswordLimiter = () => attempts.clear();

const recent = (key, nowMs) => {
  const list = (attempts.get(key) || []).filter((a) => a.at > nowMs - WINDOW_MS);
  if (list.length) attempts.set(key, list);
  else attempts.delete(key);
  return list;
};

const forget = (key, mark) => {
  const list = (attempts.get(key) || []).filter((a) => a !== mark);
  if (list.length) attempts.set(key, list);
  else attempts.delete(key);
};

/** Resolves to the administrator whose password it is. Never logs or stores the password. */
export const verifyAnyAdminPassword = async (models, password, { userId, shopKey = "", now = new Date() } = {}) => {
  if (typeof password !== "string" || password.length === 0 || password.length > 200) {
    throw new AppError("Enter an administrator's password.", 400, "admin_password_required");
  }

  const nowMs = now.getTime();
  const staffKey = `${shopKey}:u${Number(userId)}`;
  const shopWideKey = `${shopKey}:shop`;
  if (recent(staffKey, nowMs).length >= MAX_PER_STAFF || recent(shopWideKey, nowMs).length >= MAX_PER_SHOP) {
    throw new AppError("Too many wrong passwords. Try again in 10 minutes.", 429, "admin_password_locked");
  }
  const mark = { at: nowMs };
  for (const key of [staffKey, shopWideKey]) attempts.set(key, [...(attempts.get(key) || []), mark]);

  const users = await models.User.findAll({
    where: { is_active: true },
    include: [{ model: models.Role }],
  });
  const admins = users.filter((u) => isUserAdmin(u) && u.password_hash);

  // Every hash is compared, match or not, so the answer's timing says nothing about which one fits.
  let match = null;
  for (const admin of admins) {
    const ok = await bcrypt.compare(password, admin.password_hash);
    if (ok && !match) match = admin;
  }
  if (!match) {
    // 403, not 401: a 401 would sign the staff member out of the app.
    throw new AppError("That is not an administrator's password.", 403, "admin_password_wrong");
  }
  forget(staffKey, mark);
  forget(shopWideKey, mark);
  return match;
};
