import express from 'express';
import {
  createCustomer,
  getCustomers,
  getSingleCustomer,
  getCustomerInvoices,
  updateCustomer,
  deleteCustomer,
  getParentCustomerOptions,
  bulkUpdateCustomers,
  getCustomerStats,
  setCustomerTierOverride,
  clearCustomerTierOverride,
  getCustomerTierHistory,
} from '../controllers/customerController.js';
import { protect, requirePermission } from '../middlewares/authMiddleware.js';
import { freshAccruals } from "../services/accrualService.js";
import catchAsync from "../utils/catchAsync.js";
import { getCachedTenantConnection } from "../config/database.js";
import { initTenantModels } from "../models/index.js";
import { getCallToday, getNewBillRisk } from "../services/customerRiskService.js";
import * as settlementController from '../controllers/customerSettlementController.js';
import { settlementIdempotency } from '../middlewares/settlementIdempotency.js';

const router = express.Router();

// Secure all customer routes
router.use(protect);
// Totals include the running charges of machines still out; bring them up to date first.
router.use(freshAccruals);

// GET /api/customers?search=John&page=1
// POST /api/customers
router.route('/')
  .get(requirePermission("customer:view"), getCustomers)
  .post(requirePermission("customer:create"), createCustomer);

// Aggregated live KPIs for customer dashboard
router.get(
  '/stats',
  requirePermission("customer:view"),
  getCustomerStats,
);

// Lookup for the "parent customer" dropdown — must be declared BEFORE /:id
// so Express doesn't treat "parents" as an id.
router.get(
  '/parents',
  requirePermission("customer:view"),
  getParentCustomerOptions,
);

// Bulk update customers (MUST be before /:id)
router.patch(
  '/bulk',
  requirePermission("customer:bulk_edit", "customer:edit"),
  bulkUpdateCustomers,
);

const modelsOf = (req) => initTenantModels(getCachedTenantConnection(req.user.tenantDbName));

// Who to call today: late money and machines past their return day (MUST be before /:id)
router.get(
  "/call-today",
  requirePermission("customer:view"),
  catchAsync(async (req, res) => {
    res.status(200).json({ status: "success", data: await getCallToday(modelsOf(req)) });
  }),
);

// Green, yellow or red for a new bill; ?for= is the person they rent on behalf of
router.get(
  "/:id/risk",
  requirePermission("customer:view", "invoice:create"),
  catchAsync(async (req, res) => {
    const data = await getNewBillRisk(modelsOf(req), { customerId: req.params.id, forCustomerId: req.query.for });
    res.status(200).json({ status: "success", data });
  }),
);

// Customer-scoped invoice history and live stats (Total, Active, Completed)
router.get(
  '/:id/invoices',
  requirePermission("customer:view"),
  getCustomerInvoices,
);

// Customer settlement (Release 4 Slice 3)
router.get(
  '/:id/settlement/overview',
  requirePermission("customer:view", "invoice:view"),
  settlementController.getOverview,
);
router.get(
  '/:id/open-bills',
  requirePermission("customer:view", "invoice:view"),
  settlementController.getOpenBills,
);
router.post(
  '/:id/settlement/preview',
  requirePermission("invoice:action:process_return", "invoice:action:add_payment"),
  settlementController.preview,
);
router.post(
  '/:id/settlement',
  requirePermission("invoice:action:process_return", "invoice:action:add_payment"),
  settlementIdempotency({ scope: (req) => `POST:/api/customers/${req.params.id}/settlement` }),
  settlementController.save,
);
router.post(
  '/:id/settlement/complete-bills',
  requirePermission("invoice:action:process_return"),
  settlementController.completeBills,
);

// Customer Tiers: manual override & history
router.get(
  '/:id/tier-history',
  requirePermission("customer:view"),
  getCustomerTierHistory,
);
router.put(
  '/:id/tier-override',
  requirePermission("customer:tier_override"),
  setCustomerTierOverride,
);
router.delete(
  '/:id/tier-override',
  requirePermission("customer:tier_override"),
  clearCustomerTierOverride,
);

// GET    /api/customers/5
// PUT    /api/customers/5  (full update, kept for backwards compat)
// PATCH  /api/customers/5  (partial update, used by the React form)
// DELETE /api/customers/5  (soft delete)
router.route('/:id')
  .get(requirePermission("customer:view"), getSingleCustomer)
  .put(requirePermission("customer:edit"), updateCustomer)
  .patch(requirePermission("customer:edit"), updateCustomer)
  .delete(requirePermission("customer:edit"), deleteCustomer);

export default router;