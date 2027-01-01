import express from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import * as superAdminController from "../controllers/superAdminController.js";
import * as i18nController from "../controllers/i18nController.js";
import * as rentalDayController from "../controllers/superAdminRentalDayController.js";
import * as askController from "../controllers/superAdminAskController.js";
import {
  protectSuperAdmin,
  logAuditAction,
} from "../middlewares/superAdminAuth.js";

const LOGO_DIR = "uploads/logos";
fs.mkdirSync(LOGO_DIR, { recursive: true });

const logoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, LOGO_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      const safe = `${req.params.id}-${Date.now()}${ext || ".png"}`;
      cb(null, safe);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (_req, file, cb) => {
    if (/^image\/(png|jpeg|jpg|gif|webp|svg\+xml)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error("Only image files are allowed."));
  },
});

const router = express.Router();

router.post("/login", superAdminController.login);

router.use(protectSuperAdmin);

router.get("/verify", superAdminController.verifyAuth);
router.post("/logout", superAdminController.logout);

// Dashboard
router.get("/dashboard", superAdminController.getDashboard);

// Tenant Management
router.post(
  "/tenants",
  logAuditAction("TENANT_CREATED"),
  superAdminController.createTenant,
);
router.get("/payment-notice", superAdminController.getPaymentNotice);
router.put("/payment-notice", logAuditAction("PAYMENT_NOTICE_UPDATED"), superAdminController.savePaymentNotice);
router.get("/plans", superAdminController.getPlans);
router.put("/plans", logAuditAction("PLANS_UPDATED"), superAdminController.savePlans);
router.get("/tenants/:id/plan", superAdminController.getTenantPlan);
router.get("/tenants/:id/rental-day", rentalDayController.getRentalDay);
router.put("/tenants/:id/rental-day", logAuditAction("TENANT_RENTAL_DAY_UPDATED"), rentalDayController.saveRentalDay);
router.get("/tenants", superAdminController.getAllTenants);
router.get("/tenants/:id", superAdminController.getTenantDetails);
router.patch(
  "/tenants/:id",
  logAuditAction("TENANT_UPDATED"),
  superAdminController.updateTenant,
);
router.post(
  "/tenants/:id/logo",
  logAuditAction("TENANT_LOGO_UPLOADED"),
  logoUpload.single("logo"),
  superAdminController.uploadTenantLogo,
);
router.post(
  "/tenants/:id/suspend",
  logAuditAction("TENANT_SUSPENDED"),
  superAdminController.suspendTenant,
);
router.post(
  "/tenants/:id/activate",
  logAuditAction("TENANT_ACTIVATED"),
  superAdminController.activateTenant,
);
router.post(
  "/tenants/:id/mark-overdue",
  logAuditAction("TENANT_MARKED_OVERDUE"),
  superAdminController.markTenantOverdue,
);
router.post(
  "/tenants/:id/impersonate",
  logAuditAction("IMPERSONATION_STARTED"),
  superAdminController.impersonate,
);

// Payment / Billing
router.get("/tenants/:id/payments", superAdminController.getPaymentHistory);
router.post(
  "/tenants/:id/payments",
  logAuditAction("PAYMENT_RECORDED"),
  superAdminController.recordPayment,
);

// Tenant Users — full CRUD
router.get("/tenants/:id/roles", superAdminController.getTenantRoles);
router.get("/tenants/:id/users", superAdminController.getTenantUsers);
router.post(
  "/tenants/:id/users",
  logAuditAction("TENANT_USER_CREATED"),
  superAdminController.createTenantUser,
);
router.post(
  "/tenants/:id/users/:userId/reset-code",
  logAuditAction("TENANT_USER_RESET_CODE_CREATED"),
  superAdminController.createTenantUserResetCode,
);
router.patch(
  "/tenants/:id/users/:userId",
  logAuditAction("TENANT_USER_UPDATED"),
  superAdminController.updateTenantUser,
);
router.delete(
  "/tenants/:id/users/:userId",
  logAuditAction("TENANT_USER_DELETED"),
  superAdminController.deleteTenantUser,
);

// Global CORS Management
router.get("/cors", superAdminController.getGlobalCors);
router.patch(
  "/cors",
  logAuditAction("CORS_UPDATED"),
  superAdminController.updateGlobalCors,
);

// Ask GearGrid: shops' questions and their help credits. The service writes the audit log, because
// it knows which shop a question belongs to.
router.get("/ask/waiting", askController.waiting);
router.get("/ask/questions", askController.list);
router.post("/ask/questions/:id/answer", askController.answer);
router.post("/ask/questions/:id/decline", askController.decline);
router.get("/ask/settings", askController.getSettings);
router.put("/ask/settings", askController.saveSettings);
router.get("/tenants/:id/credits", askController.credits);
router.post("/tenants/:id/credits", askController.grant);

// Audit Log
router.get("/audit-log", superAdminController.getAuditLog);

// Contact Inquiries
router.get("/inquiries", superAdminController.listInquiries);
router.get("/inquiries/stats", superAdminController.getInquiryStats);
router.get("/inquiries/:id", superAdminController.getInquiry);
router.patch(
  "/inquiries/:id",
  logAuditAction("INQUIRY_UPDATED"),
  superAdminController.updateInquiry,
);
router.delete(
  "/inquiries/:id",
  logAuditAction("INQUIRY_DELETED"),
  superAdminController.deleteInquiry,
);

// Localization — translation packs + per-tenant default language
router.get("/i18n/packs", i18nController.adminListPacks);
router.get("/i18n/packs/:lang", i18nController.adminGetPack);
router.put(
  "/i18n/packs/:lang",
  logAuditAction("TRANSLATION_PACK_UPDATED"),
  i18nController.adminUpsertPack,
);
router.patch(
  "/i18n/packs/:lang/active",
  logAuditAction("TRANSLATION_PACK_TOGGLED"),
  i18nController.adminSetActive,
);
router.patch(
  "/tenants/:id/language",
  logAuditAction("TENANT_LANGUAGE_UPDATED"),
  superAdminController.updateTenantLanguage,
);

export default router;
