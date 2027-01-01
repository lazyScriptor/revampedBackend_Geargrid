import { requireFeature } from "../middlewares/planMiddleware.js";
import express from "express";
import { protect, requirePermission } from "../middlewares/authMiddleware.js";
import { freshAccruals } from "../services/accrualService.js";
import {
  applySuggestion,
  dismissSuggestion,
  getSettings,
  getSummary,
  previewSettings,
  requireAdmin,
  revertSettings,
  updateSettings,
} from "../controllers/customerTierController.js";

const router = express.Router();

router.use(protect);
router.use(requireFeature("customers.levels"));

router.get("/summary", freshAccruals, requirePermission("customer:view"), getSummary);
router.get("/settings", requireAdmin, getSettings);
router.put("/settings", requireAdmin, updateSettings);
router.post("/preview", requireAdmin, previewSettings);
router.post("/suggestion/apply", requireAdmin, applySuggestion);
router.delete("/suggestion", requireAdmin, dismissSuggestion);
router.post("/settings/revert/:historyId", requireAdmin, revertSettings);

export default router;
