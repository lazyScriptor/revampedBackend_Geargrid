import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import authRoutes from "./routes/authRoutes.js";
import userRoutes from "./routes/userRoutes.js";
import roleRoutes from "./routes/roleRoutes.js";
import permissionRoutes from "./routes/permissionRoutes.js";
import warehouseRoutes from "./routes/warehouseRoutes.js";
import categoryRoutes from "./routes/categoryRoutes.js";
import equipmentRoutes from "./routes/equipmentRoutes.js";
import customerRoutes from "./routes/customerRoutes.js";
import tenantConfigRoutes from "./routes/tenantConfigRoutes.js";
import defectLogRoutes from "./routes/defectLogRoutes.js";
import bulkEquipmentRoutes from "./routes/bulkEquipmentRoutes.js";
import invoiceRoutes from "./routes/invoiceRoutes.js";
import contactRoutes from "./routes/contactRoutes.js";
import errorHandler from "./middlewares/errorHandler.js";
import AppError from "./utils/AppError.js";
import bulkCustomerRoutes from "./routes/bulkCustomerRoutes.js";
import bulkInvoiceRoutes from "./routes/bulkInvoiceRoutes.js";
import reportRoutes from "./routes/reportRoutes.js";
import expenseRoutes from "./routes/expenseRoutes.js";
import superAdminRoutes from "./routes/superAdminRoutes.js";
import permissionManagementRoutes from "./routes/permissionManagementRoutes.js";
import accountingRoutes from "./routes/accountingRoutes.js";
import dashboardRoutes from "./routes/dashboardRoutes.js";
import notificationRoutes from "./routes/notificationRoutes.js";
import bulkJobRoutes from "./routes/bulkJobRoutes.js";
import meRoutes from "./routes/meRoutes.js";
import i18nRoutes from "./routes/i18nRoutes.js";
import signatureRoutes from "./routes/signatureRoutes.js";
import deviceRoutes from "./routes/deviceRoutes.js";
import deviceAppRoutes from "./routes/deviceAppRoutes.js";
import phoneContactRoutes from "./routes/phoneContactRoutes.js";
import phoneAssistantRoutes from "./routes/phoneAssistantRoutes.js";
import callRoutes from "./routes/callRoutes.js";
import followUpRoutes from "./routes/followUpRoutes.js";
import whatsappRoutes from "./routes/whatsappRoutes.js";
import cashLockerRoutes from "./routes/cashLockerRoutes.js";
import { retailRoutes, approvalRoutes } from "./modules/retail/index.js";
import activityRoutes from "./routes/activityRoutes.js";
import settlementRoutes from "./routes/settlementRoutes.js";
import customerTierRoutes from "./routes/customerTierRoutes.js";
import askRoutes from "./routes/askRoutes.js";
import { corsOrigins } from "./config/cors-config.js";
import { dataChangeNotifier } from "./middlewares/dataChangeNotifier.js";

const app = express();

app.set("trust proxy", 1);

// Dynamic CORS — origins list is mutated at runtime by Super Admin console
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (corsOrigins.includes(origin)) return callback(null, true);
      callback(new Error(`CORS: origin "${origin}" is not allowed.`));
    },
    credentials: true,
    // Browsers ask "may I?" before each save. Without this they ask again every 5 seconds, which
    // doubles the wait on a phone line.
    maxAge: 2 * 60 * 60,
  }),
);

// Large limit so base64 logos/CSV imports go through (default 100kb is too small)
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ limit: "10mb", extended: true }));
app.use(cookieParser());
// After a successful save, tell the shop's open screens which data changed (see the middleware).
app.use("/api", dataChangeNotifier);

// Serve uploaded files (tenant logos, etc.)
app.use("/uploads", express.static("uploads"));

// Routes
app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/roles", roleRoutes);
app.use("/api/permissions", permissionRoutes);
app.use("/api/warehouses", warehouseRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/equipment", equipmentRoutes);
app.use("/api/customers", customerRoutes);
app.use("/api/config", tenantConfigRoutes);
app.use("/api/defects", defectLogRoutes);
app.use("/api/invoices", invoiceRoutes);
app.use("/api/equipment/bulk", bulkEquipmentRoutes);
app.use("/api/customers/bulk", bulkCustomerRoutes);
app.use("/api/invoices/bulk", bulkInvoiceRoutes);
app.use("/api/contact", contactRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/expenses", expenseRoutes);
app.use("/api/super-admin", superAdminRoutes);
app.use("/api/permission-management", permissionManagementRoutes);
app.use("/api/accounting", accountingRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/bulk-jobs", bulkJobRoutes);
app.use("/api/me", meRoutes);
app.use("/api/i18n", i18nRoutes);
// Signature capture — public endpoints under /api/signatures/public/* skip
// auth; invoice-scoped and config-scoped signature endpoints live in their
// respective routers (invoiceRoutes, meRoutes, tenantConfigRoutes).
app.use("/api/signatures", signatureRoutes);
app.use("/api/whatsapp", whatsappRoutes);
app.use("/api/locker", cashLockerRoutes);
app.use("/api/phone-contacts", phoneContactRoutes);
app.use("/api/phone-assistant", phoneAssistantRoutes);
app.use("/api/calls", callRoutes);
app.use("/api/follow-ups", followUpRoutes);
app.use("/api/retail", retailRoutes);
app.use("/api/approvals", approvalRoutes);
app.use("/api/activity", activityRoutes);
app.use("/api/settlements", settlementRoutes);
app.use("/api/customer-tiers", customerTierRoutes);
app.use("/api/ask", askRoutes);

// Paired-PWA device pairing + pending-request discovery. All endpoints under
// /api/public/devices/* are UN-AUTHENTICATED — the device_id or short pairing
// code is the authorization. Claim/list/unpair stay under /api/me (authed).
app.use("/api/public/devices", deviceRoutes);

// Native Phone Assistant endpoints behind bearer device_token authentication.
app.use("/api/device", deviceAppRoutes);

app.use((req, res, next) => {
  next(new AppError(`Can't find ${req.originalUrl} on this server!`, 404));
});

app.use(errorHandler);

export default app;
