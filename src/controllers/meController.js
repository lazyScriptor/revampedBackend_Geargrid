import * as meService from "../services/meService.js";
import { getCachedTenantConnection } from "../config/database.js";
import { initTenantModels } from "../models/index.js";
import catchAsync from "../utils/catchAsync.js";
import { countUsage, getTenantPlan } from "../services/planService.js";
import { getTenantNotice } from "../services/paymentNoticeService.js";
import { isShopAdmin } from "../services/askService.js";

const getModels = (req) => {
  const connection = getCachedTenantConnection(req.user.tenantDbName);
  return initTenantModels(connection);
};

export const getProfile = catchAsync(async (req, res) => {
  const profile = await meService.getMyProfile(getModels(req), req.user.userId);
  res.status(200).json({ status: "success", data: { profile } });
});

// What this shop's plan includes. Null plan: it couldn't be read, and the app then hides nothing.
export const getPlan = catchAsync(async (req, res) => {
  const plan = await getTenantPlan(req.user.tenantDbName);
  const [usage, notice, top_admin] = await Promise.all([
    plan ? countUsage(getModels(req)) : null,
    getTenantNotice(req.user.tenantDbName),
    // Only the shop's top admin is shown the screens their plan doesn't have.
    isShopAdmin(getModels(req), req.user.userId).catch(() => false),
  ]);
  res.status(200).json({ status: "success", data: { plan, usage, notice, top_admin } });
});

export const updateProfile = catchAsync(async (req, res) => {
  const profile = await meService.updateMyProfile(
    getModels(req),
    req.user.userId,
    req.body || {},
  );
  res.status(200).json({ status: "success", data: { profile } });
});

export const updatePreferences = catchAsync(async (req, res) => {
  const profile = await meService.updateMyPreferences(
    getModels(req),
    req.user.userId,
    req.body || {},
  );
  res.status(200).json({ status: "success", data: { profile } });
});

export const changePassword = catchAsync(async (req, res) => {
  const result = await meService.changeMyPassword(
    getModels(req),
    req.user.userId,
    req.body || {},
  );
  res.status(200).json({ status: "success", data: result });
});

export const uploadAvatar = catchAsync(async (req, res) => {
  const profile = await meService.setMyAvatar(
    getModels(req),
    req.user.userId,
    req.file,
  );
  res.status(200).json({ status: "success", data: { profile } });
});

export const deleteAvatar = catchAsync(async (req, res) => {
  const profile = await meService.removeMyAvatar(
    getModels(req),
    req.user.userId,
  );
  res.status(200).json({ status: "success", data: { profile } });
});

export const getActivity = catchAsync(async (req, res) => {
  const data = await meService.getMyActivity(
    getModels(req),
    req.user.userId,
    { limit: req.query.limit },
  );
  res.status(200).json({ status: "success", data });
});

export const getRecentWork = catchAsync(async (req, res) => {
  const data = await meService.getMyRecentWork(
    getModels(req),
    req.user.userId,
    { limit: req.query.limit },
  );
  res.status(200).json({ status: "success", data });
});

export const getUiPreferences = catchAsync(async (req, res) => {
  const data = await meService.getMyUiPreferences(getModels(req), req.user.userId);
  res.status(200).json({ status: "success", data });
});

export const putUiPreference = catchAsync(async (req, res) => {
  const data = await meService.setMyUiPreference(
    getModels(req),
    req.user.userId,
    req.params.key,
    req.body?.value,
  );
  res.status(200).json({ status: "success", data });
});
