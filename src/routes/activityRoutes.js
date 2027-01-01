import { requireFeature } from "../middlewares/planMiddleware.js";
import express from "express";
import * as activityController from "../controllers/activityController.js";
import { protect, requirePermission } from "../middlewares/authMiddleware.js";

const router = express.Router();

router.use(protect);

// Settings — any signed-in staff can read reasons & review tags for POS/return dialogs;
// only config managers can update thresholds, reasons, tags, or role visibility.
router.get("/settings", activityController.getActivitySettings);
// The rest is the Activity page. The reasons above are used by every bill, and one bill's own history
// belongs to the bill. (The phone app has its own routes.)
const activityOn = requireFeature("activity");
const listOn = (req, res, next) => (req.query.invoice_id ? next() : activityOn(req, res, next));
router.put("/settings", activityOn, requirePermission("config:manage"), activityController.updateActivitySettings);

router.get("/saved-filters", activityOn, requirePermission("activity:view"), activityController.listSavedFilters);
router.post("/saved-filters", activityOn, requirePermission("activity:view"), activityController.createSavedFilter);
router.delete("/saved-filters/:id", activityOn, requirePermission("activity:view"), activityController.deleteSavedFilter);
router.get("/counts", requireFeature("activity", "activity.counts"), requirePermission("activity:view"), activityController.getTodayCounts);
router.get("/summary", activityOn, requirePermission("activity:view"), activityController.getActivitySummary);
router.get("/export", activityOn, requirePermission("activity:view"), activityController.exportActivity);
router.post("/read", activityOn, requirePermission("activity:view"), activityController.markRead);
router.get("/", listOn, requirePermission("activity:view"), activityController.listActivity);

router.post("/:id/check", requirePermission("activity:check"), activityController.checkEvent);
router.delete("/:id/check", requirePermission("activity:check"), activityController.uncheckEvent);
router.get("/:id/comments", requirePermission("activity:view"), activityController.listComments);
router.post("/:id/comments", requirePermission("activity:view"), activityController.addComment);

export default router;
