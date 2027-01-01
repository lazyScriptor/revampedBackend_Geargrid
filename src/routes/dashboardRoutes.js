import { Router } from "express";
import { protect, requirePermission } from "../middlewares/authMiddleware.js";
import { requireFeature } from "../middlewares/planMiddleware.js";
import * as dashboardController from "../controllers/dashboardController.js";
import { freshAccruals } from "../services/accrualService.js";

const router = Router();

router.use(protect);
// Totals include the running charges of machines still out; bring them up to date first.
router.use(freshAccruals);

// User-facing dashboard endpoints
router.get("/config",               dashboardController.getConfig);
router.patch("/preferences",        dashboardController.syncPreferences);
router.delete("/preferences",       dashboardController.deletePreference);
router.get("/kpis",                 dashboardController.getKPIs);
router.get("/utilization-sparkline", requireFeature("dashboard.utilization_sparkline"), dashboardController.getUtilizationSparkline);
router.get("/returns-today", requireFeature("dashboard.returns_today"), dashboardController.getReturnsDueToday);
router.get("/maintenance-queue", requireFeature("dashboard.maintenance_queue"), dashboardController.getMaintenanceQueue);
router.get("/equipment-insights", requireFeature("dashboard.category_revenue", "dashboard.top_earning_machines", "dashboard.idle_machines"), requirePermission("inventory_permission"), dashboardController.getEquipmentInsights);
router.get(
  "/open-invoices",
  (req, res, next) => requireFeature(req.query.view === "money" ? "dashboard.open_money" : "dashboard.open_returns")(req, res, next),
  (req, res, next) =>
    req.query.view === "money"
      ? requirePermission("invoice:view", "inventory_permission")(req, res, next)
      : next(),
  dashboardController.getOpenInvoices,
);

// Admin template management
router.get("/templates",            requirePermission("dashboard:manage_templates"), dashboardController.listTemplates);
router.post("/templates",           requirePermission("dashboard:manage_templates"), dashboardController.upsertTemplate);
router.patch("/templates",          requirePermission("dashboard:manage_templates"), dashboardController.upsertTemplate);
router.delete("/templates/:id",     requirePermission("dashboard:manage_templates"), dashboardController.deleteTemplate);

export default router;
