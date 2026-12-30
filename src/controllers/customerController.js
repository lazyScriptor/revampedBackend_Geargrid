import * as customerService from '../services/customerService.js';
import { getCachedTenantConnection } from '../config/database.js';
import { initTenantModels } from '../models/index.js';
import catchAsync from '../utils/catchAsync.js';

const getModels = (req) => {
  const connection = getCachedTenantConnection(req.user.tenantDbName);
  return initTenantModels(connection);
};

const resolveReqLang = (req) => {
  const raw = String(req.query?.lang || req.headers?.["accept-language"] || "en")
    .trim()
    .toLowerCase();
  return raw.startsWith("si") ? "si" : "en";
};

export const createCustomer = catchAsync(async (req, res, next) => {
  const newCustomer = await customerService.createCustomer(getModels(req), req.body, req.user.userId);
  res.status(201).json({ status: 'success', data: { customer: newCustomer } });
});

export const getCustomers = catchAsync(async (req, res, next) => {
  const result = await customerService.getAllCustomers(getModels(req), req.query, {
    lang: resolveReqLang(req),
  });
  res.status(200).json({ status: 'success', data: result });
});

export const getSingleCustomer = catchAsync(async (req, res, next) => {
  const customer = await customerService.getCustomerById(getModels(req), req.params.id, {
    lang: resolveReqLang(req),
  });
  res.status(200).json({ status: 'success', data: { customer } });
});

export const getCustomerInvoices = catchAsync(async (req, res, next) => {
  const result = await customerService.getCustomerInvoices(getModels(req), req.params.id);
  res.status(200).json({ status: 'success', data: result });
});

export const updateCustomer = catchAsync(async (req, res, next) => {
  const actorUserId = req.user?.userId || req.user?.id || null;
  const updatedCustomer = await customerService.updateCustomer(getModels(req), req.params.id, req.body, actorUserId);
  res.status(200).json({ status: 'success', data: { customer: updatedCustomer } });
});

export const deleteCustomer = catchAsync(async (req, res, next) => {
  await customerService.deleteCustomer(getModels(req), req.params.id);
  res.status(200).json({ status: 'success', message: 'Customer archived.' });
});

// Lightweight list of customers that can act as a parent, used by the
// customer form dropdown. Accepts:
//   ?exclude=<id>  — hide the customer currently being edited
//   ?search=<q>    — fuzzy match across name / company / phone / NIC
export const getParentCustomerOptions = catchAsync(async (req, res, next) => {
  const excludeId = req.query.exclude ? parseInt(req.query.exclude, 10) : null;
  const search = typeof req.query.search === "string" ? req.query.search : "";
  const options = await customerService.getParentOptions(getModels(req), {
    excludeId,
    search,
  });
  res.status(200).json({ status: 'success', data: { options } });
});

export const bulkUpdateCustomers = catchAsync(async (req, res, next) => {
  const actorUserId = req.user?.userId || req.user?.id || null;
  const result = await customerService.bulkUpdateCustomers(
    getModels(req),
    req.body,
    actorUserId,
  );
  res.status(200).json({
    status: 'success',
    message: `Successfully updated ${result.updatedCount} customer records.`,
    data: result,
  });
});

export const getCustomerStats = catchAsync(async (req, res, next) => {
  const stats = await customerService.getCustomerStats(getModels(req));
  res.status(200).json({ status: 'success', data: stats });
});

export const setCustomerTierOverride = catchAsync(async (req, res) => {
  const actorUserId = req.user?.userId || req.user?.id || null;
  const customer = await customerService.setCustomerTierOverride(
    getModels(req),
    req.params.id,
    req.body,
    actorUserId,
    { lang: resolveReqLang(req) },
  );
  res.status(200).json({ status: 'success', data: { customer } });
});

export const clearCustomerTierOverride = catchAsync(async (req, res) => {
  const actorUserId = req.user?.userId || req.user?.id || null;
  const customer = await customerService.clearCustomerTierOverride(
    getModels(req),
    req.params.id,
    actorUserId,
    { lang: resolveReqLang(req) },
  );
  res.status(200).json({ status: 'success', data: { customer } });
});

export const getCustomerTierHistory = catchAsync(async (req, res) => {
  const history = await customerService.getCustomerTierHistory(
    getModels(req),
    req.params.id,
    { lang: resolveReqLang(req) },
  );
  res.status(200).json({ status: 'success', data: { history } });
});