import { requireFeature } from "../middlewares/planMiddleware.js";
import express from "express";
import * as tenantConfigController from "../controllers/tenantConfigController.js";
import {
  getConfig,
  updateConfig,
  getBillDetails,
  updateBillDetails,
  getBillPrint,
  updateBillPrint,
} from "../controllers/tenantConfigController.js";
import * as signatureService from "../services/signatureService.js";
import * as collectionsSettingsService from "../services/collectionsSettingsService.js";
import { getRiskSettings, updateRiskSettings } from "../services/customerRiskService.js";
import { getRentalDaySettings } from "../services/rentalDaySettingsService.js";
import catchAsync from "../utils/catchAsync.js";
import { protect, requirePermission } from "../middlewares/authMiddleware.js";
import { registerContract } from "../utils/contractAdapter.js";
import { getCachedTenantConnection } from "../config/database.js";
import { initTenantModels } from "../models/index.js";
import {
  GetRentalTermsContract,
  UpdateRentalTermsContract,
} from "@geargrid/contracts";

const router = express.Router();
router.use(protect);

const resolveTenantModels = (req) =>
  initTenantModels(getCachedTenantConnection(req.user.tenantDbName));

// GET /api/config
// PUT /api/config
router.route("/")
  .get(requirePermission("config:view"), getConfig)
  .put(requirePermission("config:manage"), updateConfig);

// GET /api/config/bill — shop phone / address / email printed on receipts
// PUT /api/config/bill — merges only those fields into custom_settings
router.route("/bill")
  .get(requirePermission("config:view"), getBillDetails)
  .put(requireFeature("settings.bill"), requirePermission("config:manage"), updateBillDetails);

// GET /api/config/bill-print — how this shop's bills print. Any signed-in staff member: it only holds
// what is printed on the customer's paper, and the counter needs it to print.
// PUT /api/config/bill-print — changes the choices that were sent
router.route("/bill-print")
  .get(getBillPrint)
  .put(requireFeature("settings.bill"), requirePermission("config:manage"), updateBillPrint);

// Rental terms — surface read-access to any staff, write-access to config managers.
registerContract(router, GetRentalTermsContract, {
  basePath: "/config",
  middlewares: [requirePermission("config:view")],
  handler: ({ req }) => signatureService.getRentalTerms(resolveTenantModels(req)),
});

registerContract(router, UpdateRentalTermsContract, {
  basePath: "/config",
  middlewares: [requirePermission("config:manage")],
  handler: ({ body, req }) =>
    signatureService.updateRentalTerms(resolveTenantModels(req), body.markdown),
});

router
  .route("/collections")
  .get(
    requirePermission("config:view"),
    catchAsync(async (req, res) => {
      const settings = await collectionsSettingsService.getCollectionsSettings(
        resolveTenantModels(req),
      );
      res.status(200).json({ status: "success", data: settings });
    }),
  )
  .put(
    requirePermission("config:manage"),
    catchAsync(async (req, res) => {
      const settings = await collectionsSettingsService.updateCollectionsSettings(
        resolveTenantModels(req),
        req.body,
      );
      res.status(200).json({ status: "success", data: settings });
    }),
  );

// Who may get a new bill: the colour rules and the return-day question. The counter reads them.
router
  .route("/customer-risk")
  .get(
    catchAsync(async (req, res) => {
      res.status(200).json({ status: "success", data: await getRiskSettings(resolveTenantModels(req)) });
    }),
  )
  .put(
    requireFeature("customers.risk", "invoices.return_day"),
    requirePermission("config:manage"),
    catchAsync(async (req, res) => {
      res.status(200).json({ status: "success", data: await updateRiskSettings(resolveTenantModels(req), req.body) });
    }),
  );

// The length of a rental day is set by the platform owner; a shop only reads it.
router.get(
  "/rental-day",
  requirePermission("config:view"),
  catchAsync(async (req, res) => {
    const settings = await getRentalDaySettings(resolveTenantModels(req));
    res.status(200).json({ status: "success", data: settings });
  }),
);

export default router;
