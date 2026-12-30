import { Op } from "sequelize";
import {
  customerSearchOrder,
  findCustomerIdsBySearch,
} from "../utils/customerSearch.js";
import AppError from "../utils/AppError.js";
import { cleanNic, findCustomerByNic } from "../utils/nic.js";
import { attachPhotos } from "./customerPhotoService.js";
import { extractCustomerPhoneEntries, syncCustomerPhones } from "./customerPhoneService.js";
import { notifyEvent } from "./pushEventService.js";
import {
  decorateCustomerWithTier,
  evaluateCustomers,
  getTierSettings,
  resolveTierMeta,
  scheduleCustomerTierEvaluation,
} from "../modules/tiers/index.js";

const formatCustomerLabel = (c) => {
  if (!c) return "Customer";
  if (c.customer_type === "Business" && c.company_name) return c.company_name;
  return `${c.first_name || ""} ${c.last_name || ""}`.trim() || c.nic_number || "Customer";
};

const runInTransaction = async (models, fn) => {
  if (models?.sequelize?.transaction) {
    return await models.sequelize.transaction(fn);
  }
  return await fn(undefined);
};

/** One ID, one customer: the old and the new NIC of the same person count as the same. */
const refuseUsedNic = async (models, nic, excludeId = null) => {
  const used = nic ? await findCustomerByNic(models, nic, { excludeId }) : null;
  if (!used) return;
  throw Object.assign(new AppError(`This ID already belongs to ${formatCustomerLabel(used)}.`, 409, "duplicate_nic"), {
    data: { customer_id: used.customer_id, name: formatCustomerLabel(used), removed: Boolean(used.customer_delete_status) },
  });
};

export const createCustomer = async (models, { photo_ids: photoIds, ...data }, userId = null) => {
  // 1. The same ID is never added twice
  if (data.nic_number) {
    data.nic_number = cleanNic(data.nic_number);
    await refuseUsedNic(models, data.nic_number);
  }

  // 2. Hierarchical Validation: parent can be any active customer (Individual
  //    or Business). The rental shop sometimes registers family members where
  //    a son/daughter rents on behalf of a parent who isn't a company.
  if (data.parent_customer_id) {
    const parent = await models.Customer.findByPk(data.parent_customer_id);
    if (!parent || parent.customer_delete_status) {
      throw new AppError("The selected parent customer is invalid.", 400);
    }
    if (parent.status === "Blacklisted") {
      throw new AppError(
        "Cannot link to a blacklisted parent customer.",
        400,
      );
    }
  }

  // 3. Create the customer and sync normalised phone index in one transaction
  const sourceContactId = data.source_contact_id ? Number(data.source_contact_id) : null;
  const createPayload = {
    ...data,
    ...(sourceContactId ? { source_contact_id: sourceContactId } : {}),
    brief_changed_at: new Date(),
  };

  return await runInTransaction(models, async (t) => {
    const opts = t ? { transaction: t } : {};
    const customer = await models.Customer.create(createPayload, opts);
    await syncCustomerPhones(models, customer, opts);
    await attachPhotos(models, { customerId: customer.customer_id, photoIds, userId, transaction: t });

    if (sourceContactId && models.PhoneContact) {
      const sourceContact = models.PhoneContact.findByPk
        ? await models.PhoneContact.findByPk(sourceContactId, opts)
        : null;
      const numbers = new Set(
        extractCustomerPhoneEntries(customer.phone_number).map((e) => e.phone_e164),
      );
      if (sourceContact?.phone_e164) numbers.add(sourceContact.phone_e164);

      const orConditions = [{ contact_id: sourceContactId }];
      if (sourceContact?.operator_device_id && sourceContact?.device_contact_key) {
        orConditions.push({
          operator_device_id: sourceContact.operator_device_id,
          device_contact_key: sourceContact.device_contact_key,
        });
      }
      if (numbers.size > 0) {
        orConditions.push({ phone_e164: { [Op.in]: [...numbers] } });
      }

      if (models.PhoneContact.update) {
        await models.PhoneContact.update(
          { linked_customer_id: customer.customer_id },
          { where: { [Op.or]: orConditions }, ...opts },
        );
      }
    }

    scheduleCustomerTierEvaluation(models, customer.customer_id, { transaction: t });
    return customer;
  });
};

export const getAllCustomers = async (models, queryParams, { lang = "en" } = {}) => {
  const page = parseInt(queryParams.page) || 1;
  const limit = parseInt(queryParams.limit) || 20;
  const offset = (page - 1) * limit;

  // 1. Base query: Hide soft-deleted customers and the built-in walk-in customer
  const whereClause = {
    customer_delete_status: false,
    is_walk_in: { [Op.not]: true },
  };

  // 2. Dynamic Search (name, customer ID, NIC, phone number)
  if (queryParams.search) {
    whereClause.customer_id = {
      [Op.in]: await findCustomerIdsBySearch(models, queryParams.search),
    };
  }

  // 2b. Exact-match filters for the table UI
  // Accepts: customer_type=Individual|Business, status=Active|Blacklisted,
  //          id_retained=true|false (drives the "IDs in vault" chip),
  //          tier=1|1,2|unranked
  if (queryParams.customer_type) {
    whereClause.customer_type = queryParams.customer_type;
  }
  if (queryParams.status) {
    whereClause.status = queryParams.status;
  }
  if (typeof queryParams.id_retained !== "undefined" && queryParams.id_retained !== "") {
    whereClause.is_id_retained_currently =
      queryParams.id_retained === "true" || queryParams.id_retained === true;
  }
  if (typeof queryParams.has_parent !== "undefined" && queryParams.has_parent !== "") {
    const wantsParent = queryParams.has_parent === "true" || queryParams.has_parent === true;
    whereClause.parent_customer_id = wantsParent ? { [Op.ne]: null } : { [Op.is]: null };
  }
  if (queryParams.tier !== undefined && queryParams.tier !== null && String(queryParams.tier).trim() !== "") {
    const rawTier = String(queryParams.tier).trim().toLowerCase();
    if (rawTier === "unranked") {
      whereClause.tier_level = { [Op.is]: null };
    } else {
      const levels = rawTier
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 6);
      if (levels.length === 1) {
        whereClause.tier_level = levels[0];
      } else if (levels.length > 1) {
        whereClause.tier_level = { [Op.in]: levels };
      }
    }
  }

  const sortDir = String(queryParams.sort_dir || "asc").toLowerCase() === "desc" ? "DESC" : "ASC";
  const orderClause = queryParams.search
    ? customerSearchOrder(queryParams.search)
    : queryParams.sort_by === "tier_level" && models.sequelize?.literal
      ? [
          [models.sequelize.literal("CASE WHEN `Customer`.`tier_level` IS NULL THEN 1 ELSE 0 END"), "ASC"],
          ["tier_level", sortDir],
          ["customer_id", "DESC"],
        ]
      : queryParams.sort_by === "tier_level"
        ? [["tier_level", sortDir], ["customer_id", "DESC"]]
        : [
            ["createdAt", "DESC"],
            ["customer_id", "DESC"],
          ];

  const tierSettingsPromise = getTierSettings(models);

  // 2c. Fast-path: When skip_count is true (e.g. for POS live search / autocompletes),
  // skip the expensive SELECT count(*) table scan completely
  if (queryParams.skip_count === "true" || queryParams.skip_count === true) {
    const [rows, tierSettings] = await Promise.all([
      models.Customer.findAll({
        where: whereClause,
        include: [
          {
            model: models.Customer,
            as: "ParentCompany",
            attributes: ["customer_id", "company_name"],
          },
        ],
        limit,
        offset,
        // customer_id breaks createdAt ties (bulk imports) so OFFSET paging is stable
        order: orderClause,
      }),
      tierSettingsPromise,
    ]);

    return {
      totalItems: rows.length,
      totalPages: 1,
      currentPage: page,
      customers: rows.map((r) => decorateCustomerWithTier(r, tierSettings, { lang })),
    };
  }

  // 3. Execute Query with Relational Includes
  const [{ count, rows }, tierSettings] = await Promise.all([
    models.Customer.findAndCountAll({
      where: whereClause,
      include: [
        {
          model: models.Customer,
          as: "ParentCompany", // Pulls the parent company data for the frontend badge
          attributes: ["customer_id", "company_name"],
        },
      ],
      limit,
      offset,
      order: orderClause,
    }),
    tierSettingsPromise,
  ]);

  return {
    totalItems: count,
    totalPages: Math.ceil(count / limit),
    currentPage: page,
    customers: rows.map((r) => decorateCustomerWithTier(r, tierSettings, { lang })),
  };
};

export const getCustomerById = async (models, customerId, { lang = "en" } = {}) => {
  // Fetch a single customer with their full CRM context
  const [customer, tierSettings] = await Promise.all([
    models.Customer.findOne({
      where: {
        customer_id: customerId,
        customer_delete_status: false,
      },
      include: [
        {
          model: models.Customer,
          as: "ParentCompany",
          attributes: [
            "customer_id",
            "company_name",
            "first_name",
            "last_name",
            "phone_number",
          ],
        },
        {
          model: models.Customer,
          as: "Workers", // If this is a business, who are their workers?
          attributes: [
            "customer_id",
            "first_name",
            "last_name",
            "phone_number",
            "status",
          ],
        },
        {
          model: models.Invoice,
          required: false, // Invoice has a default scope (hides deleted) — never turn this into an INNER JOIN
          attributes: ["invoice_id", "total_amount", "accrued_charges", "status", "issued_date"],
          limit: 5, // Top 5 recent invoices for the POS Snapshot widget
          order: [["issued_date", "DESC"]],
        },
      ],
    }),
    getTierSettings(models),
  ]);

  if (!customer) throw new AppError("Customer not found.", 404);
  return decorateCustomerWithTier(customer, tierSettings, { lang });
};

// Retrieve complete invoice history & stats for a specific customer
export const getCustomerInvoices = async (models, customerId) => {
  const invoices = await models.Invoice.findAll({
    where: {
      [Op.or]: [
        { customer_id: customerId },
        { borrowed_on_behalf_of_customer_id: customerId },
      ],
    },
    include: [
      {
        model: models.InvoiceLine,
        include: [
          {
            model: models.Equipment,
            attributes: ["equipment_id", "equipment_name", "is_bulk_item"],
          },
        ],
      },
      {
        model: models.Payment,
        attributes: ["payment_id", "payment_amount", "payment_date", "method"],
        where: { is_voided: false },
        required: false,
      },
      {
        model: models.Customer,
        attributes: [
          "customer_id",
          "first_name",
          "last_name",
          "company_name",
          "phone_number",
          "nic_number",
          "customer_type",
        ],
      },
      {
        model: models.InvoiceTrace,
        attributes: [
          "trace_id",
          "event_category",
          "event_action",
          "comments",
          "createdAt",
        ],
        required: false,
      },
    ],
    order: [["issued_date", "DESC"]],
  });

  const total = invoices.length;
  let active = 0;
  let completed = 0;

  for (const inv of invoices) {
    if (inv.status === "Active") active++;
    else if (inv.status === "Completed") completed++;
  }

  return {
    invoices,
    stats: {
      total,
      active,
      completed,
    },
  };
};

export const updateCustomer = async (models, customerId, updateData, actorUserId = null) => {
  // We use the basic findByPk here to avoid pulling in all the relations just to update
  const customer = await models.Customer.findByPk(customerId);
  if (!customer || customer.customer_delete_status) {
    throw new AppError("Customer not found.", 404);
  }
  const previousStatus = customer.status;

  // If they are updating the NIC, ensure it doesn't belong to someone else
  if (updateData.nic_number && updateData.nic_number !== customer.nic_number) {
    updateData = { ...updateData, nic_number: cleanNic(updateData.nic_number) };
    await refuseUsedNic(models, updateData.nic_number, customer.customer_id);
  }

  await runInTransaction(models, async (t) => {
    const opts = t ? { transaction: t } : {};
    await customer.update({ ...updateData, brief_changed_at: new Date() }, opts);
    if ("phone_number" in updateData || "customer_delete_status" in updateData) {
      await syncCustomerPhones(models, customer, opts);
    }
    scheduleCustomerTierEvaluation(models, customer.customer_id, { transaction: t });
  });

  if (previousStatus !== "Blacklisted" && updateData.status === "Blacklisted") {
    const label = formatCustomerLabel({ ...customer.toJSON?.(), ...updateData });
    void notifyEvent(models, "customer_blacklisted", {
      actorUserId,
      customerName: label,
      vars: { customer: label, reason: "", staff: "" },
      title: `Customer blacklisted: ${label}`,
      body: `${label}${customer.phone_number ? ` · ${customer.phone_number}` : ""} was marked Blacklisted.`,
      data: { type: "customer_blacklisted", customer_id: String(customerId) },
      link: "/customers",
    });
  }

  // Return the updated customer with full relational data
  return await getCustomerById(models, customerId);
};

// Bonus: Soft Delete logic since you have `customer_delete_status` in your schema
export const deleteCustomer = async (models, customerId) => {
  const customer = await models.Customer.findByPk(customerId);
  if (!customer) throw new AppError("Customer not found.", 404);

  if (customer.is_id_retained_currently) {
    throw new AppError("Cannot delete customer. Physical ID card is currently held in the vault.", 400);
  }

  if (models.Invoice) {
    const activeInvoiceCount = await models.Invoice.count({
      where: {
        customer_id: customerId,
        status: { [Op.in]: ["Active", "PendingPayment"] },
      },
    });
    if (activeInvoiceCount > 0) {
      throw new AppError("Cannot delete customer with active rental contracts or outstanding balances.", 400);
    }
  }

  // Soft-delete the record and drop indexed phone lookup rows
  await runInTransaction(models, async (t) => {
    const opts = t ? { transaction: t } : {};
    await customer.update({ customer_delete_status: true, brief_changed_at: new Date() }, opts);
    await syncCustomerPhones(models, customer, opts);
  });
  return true;
};

/** Someone removed before is back: open the same customer again, with their history. */
export const restoreCustomer = async (models, customerId) => {
  const customer = await models.Customer.findByPk(Number(customerId) || 0);
  if (!customer) throw new AppError("Customer not found.", 404);
  await runInTransaction(models, async (t) => {
    const opts = t ? { transaction: t } : {};
    await customer.update({ customer_delete_status: false, brief_changed_at: new Date() }, opts);
    await syncCustomerPhones(models, customer, opts);
  });
  return getCustomerById(models, customer.customer_id);
};

// Lightweight parent-options query, used by the customer form's parent
// dropdown. Excludes self (so a customer can't be their own parent) and
// supports an optional `search` term that matches the same fields the POS
// search uses, so the dropdown can mirror that "type to find" behaviour.
//
// `customer_delete_status` is checked with `Op.not: true` so legacy rows where
// the column is NULL still show up. Blacklisted customers are returned and
// filtered at submit time — hiding them here just confused users who couldn't
// find an account they knew existed.
export const getParentOptions = async (models, { excludeId, search } = {}) => {
  const where = {
    customer_delete_status: { [Op.not]: true },
    is_walk_in: { [Op.not]: true },
  };
  if (excludeId) {
    where.customer_id = { [Op.ne]: excludeId };
  }
  if (search && String(search).trim().length > 0) {
    // Match by name, customer ID, NIC, or phone. excludeId is kept as a separate condition.
    where[Op.and] = [{ customer_id: { [Op.in]: await findCustomerIdsBySearch(models, search) } }];
  }
  return models.Customer.findAll({
    where,
    attributes: [
      "customer_id",
      "customer_type",
      "first_name",
      "last_name",
      "company_name",
      "phone_number",
      "nic_number",
      "status",
    ],
    order: [["createdAt", "DESC"]],
    limit: 50,
  });
};

export const bulkUpdateCustomers = async (models, payload, actorUserId = null) => {
  const { ids, updates } = payload;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new AppError("No customer IDs provided for bulk update.", 400);
  }

  if (!updates || Object.keys(updates).length === 0) {
    throw new AppError("No update fields provided.", 400);
  }

  const newlyBlacklisted = [];

  const result = await models.sequelize.transaction(async (t) => {
    const customers = await models.Customer.findAll({
      where: {
        customer_id: { [Op.in]: ids },
        customer_delete_status: false,
      },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });

    if (customers.length === 0) {
      throw new AppError("No matching active customers found.", 404);
    }

    const {
      status,
      customer_type,
      rating,
      parent_customer_id,
      deposit_balance_adjustment,
    } = updates;

    // Validate parent customer if provided
    if (parent_customer_id) {
      if (ids.map(Number).includes(Number(parent_customer_id))) {
        throw new AppError("A customer cannot be set as their own parent company.", 400);
      }
      const parent = await models.Customer.findByPk(parent_customer_id, { transaction: t });
      if (!parent || parent.customer_delete_status) {
        throw new AppError("Selected parent customer is invalid.", 400);
      }
      if (parent.status === "Blacklisted") {
        throw new AppError("Cannot link to a blacklisted parent customer.", 400);
      }
    }

    const updatedIds = [];

    for (const cust of customers) {
      const custPatch = {};

      if (status !== undefined && ["Active", "Blacklisted"].includes(status)) {
        custPatch.status = status;
      }

      if (customer_type !== undefined && ["Individual", "Business"].includes(customer_type)) {
        custPatch.customer_type = customer_type;
      }

      if (rating !== undefined && rating !== "") {
        const r = parseInt(rating, 10);
        if (r >= 1 && r <= 5) custPatch.rating = r;
      }

      // Link or unlink parent
      if (parent_customer_id !== undefined) {
        custPatch.parent_customer_id =
          parent_customer_id === null || parent_customer_id === "" ? null : Number(parent_customer_id);
      }

      // Deposit balance adjustment
      if (deposit_balance_adjustment && typeof deposit_balance_adjustment.value === "number") {
        const { type, value } = deposit_balance_adjustment;
        const currentDeposit = parseFloat(cust.deposit_balance) || 0;
        if (type === "set") {
          custPatch.deposit_balance = Math.max(0, value);
        } else if (type === "add") {
          custPatch.deposit_balance = Math.max(0, currentDeposit + value);
        }
      }

      if (Object.keys(custPatch).length > 0) {
        const wasBlacklisted = cust.status === "Blacklisted";
        custPatch.brief_changed_at = new Date();
        await cust.update(custPatch, { transaction: t });
        if ("phone_number" in custPatch || "customer_delete_status" in custPatch) {
          await syncCustomerPhones(models, cust, { transaction: t });
        }
        if (!wasBlacklisted && custPatch.status === "Blacklisted") {
          newlyBlacklisted.push({
            customer_id: cust.customer_id,
            label: formatCustomerLabel(cust),
            phone: cust.phone_number || "",
          });
        }
        updatedIds.push(cust.customer_id);
      }
    }

    if (updatedIds.length > 0) {
      scheduleCustomerTierEvaluation(models, updatedIds, { transaction: t });
    }

    return {
      updatedCount: updatedIds.length,
      ids: updatedIds,
    };
  });

  for (const item of newlyBlacklisted) {
    void notifyEvent(models, "customer_blacklisted", {
      actorUserId,
      customerName: item.label,
      vars: { customer: item.label, reason: "", staff: "" },
      title: `Customer blacklisted: ${item.label}`,
      body: `${item.label}${item.phone ? ` · ${item.phone}` : ""} was marked Blacklisted.`,
      data: { type: "customer_blacklisted", customer_id: String(item.customer_id) },
      link: "/customers",
    });
  }

  return result;
};

export const getCustomerStats = async (models) => {
  const [stats] = await models.Customer.findAll({
    attributes: [
      [models.sequelize.fn("COUNT", models.sequelize.col("customer_id")), "totalClients"],
      [models.sequelize.literal(`COALESCE(SUM(CASE WHEN customer_type = 'Business' THEN 1 ELSE 0 END), 0)`), "businessCount"],
      [models.sequelize.literal(`COALESCE(SUM(CASE WHEN customer_type = 'Individual' THEN 1 ELSE 0 END), 0)`), "individualCount"],
      [models.sequelize.literal(`COALESCE(SUM(CASE WHEN is_id_retained_currently = 1 THEN 1 ELSE 0 END), 0)`), "idsInVault"],
      [models.sequelize.literal(`COALESCE(SUM(deposit_balance), 0)`), "totalAdvance"],
      [models.sequelize.literal(`COALESCE(SUM(CASE WHEN parent_customer_id IS NOT NULL THEN 1 ELSE 0 END), 0)`), "linkedToParent"],
    ],
    where: {
      customer_delete_status: false,
      is_walk_in: { [Op.not]: true },
    },
    raw: true,
  });

  return {
    totalClients: Number(stats?.totalClients || 0),
    businessCount: Number(stats?.businessCount || 0),
    individualCount: Number(stats?.individualCount || 0),
    idsInVault: Number(stats?.idsInVault || 0),
    totalAdvance: Number(stats?.totalAdvance || 0),
    linkedToParent: Number(stats?.linkedToParent || 0),
  };
};

export const setCustomerTierOverride = async (
  models,
  customerId,
  payload = {},
  actorUserId = null,
  { lang = "en" } = {},
) => {
  const cid = Number(customerId);
  if (!Number.isInteger(cid) || cid <= 0) {
    throw new AppError("Invalid customerId.", 400);
  }
  const customer = await models.Customer.findOne({
    where: { customer_id: cid, customer_delete_status: false },
  });
  if (!customer || customer.is_walk_in) {
    throw new AppError("Customer not found.", 404);
  }

  const settings = await getTierSettings(models);
  const maxLevel = (settings.tiers || []).length || 4;
  const level = Number(payload.level);
  if (!Number.isInteger(level) || level < 1 || level > maxLevel) {
    throw new AppError(`Tier level must be between 1 and ${maxLevel}.`, 400);
  }
  const reason = String(payload.reason || "").trim().slice(0, 255);
  if (!reason) {
    throw new AppError("A reason is required to override a customer tier.", 400);
  }
  let until = null;
  if (payload.until !== undefined && payload.until !== null && String(payload.until).trim() !== "") {
    const u = String(payload.until).trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(u)) {
      throw new AppError("Expiry date must use YYYY-MM-DD format.", 400);
    }
    until = u;
  }

  await customer.update({
    tier_override_level: level,
    tier_override_reason: reason,
    tier_override_until: until,
    tier_override_by: actorUserId ?? null,
    brief_changed_at: new Date(),
  });

  await evaluateCustomers(models, [cid], {
    reasonContext: "manual_override",
    changedBy: actorUserId,
    skipAccrualRefresh: true,
    lang,
  });

  return getCustomerById(models, cid, { lang });
};

export const clearCustomerTierOverride = async (
  models,
  customerId,
  actorUserId = null,
  { lang = "en" } = {},
) => {
  const cid = Number(customerId);
  if (!Number.isInteger(cid) || cid <= 0) {
    throw new AppError("Invalid customerId.", 400);
  }
  const customer = await models.Customer.findOne({
    where: { customer_id: cid, customer_delete_status: false },
  });
  if (!customer || customer.is_walk_in) {
    throw new AppError("Customer not found.", 404);
  }

  await customer.update({
    tier_override_level: null,
    tier_override_reason: null,
    tier_override_until: null,
    tier_override_by: null,
    brief_changed_at: new Date(),
  });

  await evaluateCustomers(models, [cid], {
    reasonContext: "override_removed",
    changedBy: actorUserId,
    skipAccrualRefresh: true,
    lang,
  });

  return getCustomerById(models, cid, { lang });
};

export const getCustomerTierHistory = async (models, customerId, { lang = "en" } = {}) => {
  const cid = Number(customerId);
  if (!Number.isInteger(cid) || cid <= 0) {
    throw new AppError("Invalid customerId.", 400);
  }
  const [rows, settings] = await Promise.all([
    models.CustomerTierHistory?.findAll
      ? models.CustomerTierHistory.findAll({
          where: { customer_id: cid },
          include: models.User
            ? [
                {
                  model: models.User,
                  as: "ChangedByUser",
                  attributes: ["user_id", "username", "first_name", "last_name"],
                  required: false,
                },
              ]
            : [],
          order: [
            ["createdAt", "DESC"],
            ["history_id", "DESC"],
          ],
          limit: 50,
        })
      : Promise.resolve([]),
    getTierSettings(models),
  ]);

  return (rows || []).map((r) => {
    const plain = typeof r.toJSON === "function" ? r.toJSON() : { ...r };
    const fromMeta = resolveTierMeta(settings, plain.from_level, lang);
    const toMeta = resolveTierMeta(settings, plain.to_level, lang);
    return {
      ...plain,
      from_name: fromMeta?.name ?? null,
      from_color: fromMeta?.color ?? null,
      to_name: toMeta?.name ?? null,
      to_color: toMeta?.color ?? null,
    };
  });
};

