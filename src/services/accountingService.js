import { Op, QueryTypes, fn, literal } from "sequelize";
import {
  findCustomerIdsBySearch,
  idsForSqlIn,
  isWholeNumber,
} from "../utils/customerSearch.js";
import { parseTenantDayRange } from "../utils/dateRange.js";
import { liveTotalOf, rentalLiveTotalExpr } from "../utils/invoiceBalance.js";
import { getMoneyReceived } from "./moneyReceivedService.js";

// ============================================================================
// HELPER: Build a Sequelize WHERE clause from common filter params
// ============================================================================
const buildDateFilter = (field, dateFrom, dateTo) => {
  if (dateFrom && dateTo) return { [field]: { [Op.between]: [dateFrom, dateTo] } };
  if (dateFrom) return { [field]: { [Op.gte]: dateFrom } };
  if (dateTo) return { [field]: { [Op.lte]: dateTo } };
  return {};
};

// Convert YYYY-MM-DD bound strings on a query into tenant-local Date instants
// (start-of-day / end-of-day in tenant tz). Returns null for missing bounds so
// callers can apply one-sided filters. Mutates a shallow copy of the query.
const normalizeDateRange = (query = {}) => {
  if (!query.dateFrom && !query.dateTo) {
    return { ...query, dateFrom: null, dateTo: null };
  }
  const { start, end } = parseTenantDayRange(
    query.dateFrom || null,
    query.dateTo || null,
    query.tenantTz,
  );
  return {
    ...query,
    dateFrom: query.dateFrom ? start : null,
    dateTo: query.dateTo ? end : null,
  };
};

const buildAmountFilter = (field, minAmount, maxAmount) => {
  const clause = {};
  if (minAmount !== undefined && minAmount !== null && minAmount !== "") {
    clause[Op.gte] = parseFloat(minAmount);
  }
  if (maxAmount !== undefined && maxAmount !== null && maxAmount !== "") {
    clause[Op.lte] = parseFloat(maxAmount);
  }
  return Object.keys(clause).length > 0 ? { [field]: clause } : {};
};

/** Rental money of one payment: without the part that paid for hardware items. */
const rentalPart = (p) => Math.round(((Number(p.payment_amount) || 0) - (Number(p.hardware_amount) || 0)) * 100) / 100;
const RENTAL_PART = "(`Payment`.`payment_amount` - `Payment`.`hardware_amount`)";

const parsePagination = (query) => {
  const page = Math.max(1, parseInt(query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(query.pageSize) || 25));
  return { page, pageSize, offset: (page - 1) * pageSize };
};

const parseSorting = (query, allowedFields, defaultField = "createdAt", defaultOrder = "DESC") => {
  const field = allowedFields.includes(query.sortField) ? query.sortField : defaultField;
  const order = ["ASC", "DESC"].includes((query.sortOrder || "").toUpperCase())
    ? query.sortOrder.toUpperCase()
    : defaultOrder;
  return [[field, order]];
};

// ============================================================================
// 1. FILTERED INVOICES
// ============================================================================
export const getFilteredInvoices = async (models, query) => {
  query = normalizeDateRange(query);
  const { page, pageSize, offset } = parsePagination(query);
  const order = parseSorting(query, [
    "invoice_id", "issued_date", "total_amount", "sub_total", "status",
  ], "issued_date", "DESC");

  const where = {
    ...buildDateFilter("issued_date", query.dateFrom, query.dateTo),
  };
  // Amount filter on the live total (billed + charges so far), the figure the list shows.
  const amountParts = [];
  const minA = parseFloat(query.minAmount);
  const maxA = parseFloat(query.maxAmount);
  if (Number.isFinite(minA)) amountParts.push(literal(`${rentalLiveTotalExpr("Invoice")} >= ${minA}`));
  if (Number.isFinite(maxA)) amountParts.push(literal(`${rentalLiveTotalExpr("Invoice")} <= ${maxA}`));
  if (amountParts.length) where[Op.and] = amountParts;

  if (query.status) {
    const statuses = Array.isArray(query.status) ? query.status : query.status.split(",");
    where.status = { [Op.in]: statuses };
  }

  if (query.customer_id) {
    where.customer_id = query.customer_id;
  }

  // Search by customer (name, ID, NIC, phone) or invoice ID
  if (query.search) {
    where[Op.or] = [
      { customer_id: { [Op.in]: await findCustomerIdsBySearch(models, query.search) } },
    ];
    if (isWholeNumber(query.search)) {
      where[Op.or].push({ invoice_id: parseInt(query.search) });
    }
  }

  const { count, rows } = await models.Invoice.findAndCountAll({
    where,
    include: [
      {
        model: models.Customer,
        attributes: ["customer_id", "first_name", "last_name", "company_name", "customer_type", "phone_number"],
      },
      {
        model: models.Payment,
        attributes: ["payment_id", "invoice_id", "payment_amount", "hardware_amount", "payment_date", "method", "is_voided"],
        // Read apart: joined in, a bill with three payments used three places of the page, so pages
        // came up short and a bill at the edge showed only part of what was paid.
        separate: true,
      },
      {
        model: models.User,
        attributes: ["user_id", "username"],
      },
    ],
    limit: pageSize,
    offset,
    order,
    distinct: true,
    subQuery: false,
  });

  // Compute derived fields
  const invoices = rows.map((inv) => {
    const json = inv.toJSON();
    // Voided payments never count, the same as the summary below and the rest of accounting.
    const payments = (json.Payments || []).filter((p) => !p.is_voided);
    const totalPaid = Math.round(payments.reduce((s, p) => s + rentalPart(p), 0) * 100) / 100;
    const rentalTotal = Math.round((parseFloat(json.total_amount || 0) - (Number(json.hardware_total) || 0)) * 100) / 100;
    return {
      ...json,
      total_amount: rentalTotal,
      total_paid: totalPaid,
      // `total_amount` here is the live total (billed + charges so far) without the hardware items.
      outstanding: Math.round((rentalTotal - totalPaid) * 100) / 100,
      payment_count: payments.length,
    };
  });

  // Database-wide summary aggregates across ALL matching invoices (independent of pagination limit/offset)
  // Totals use the same live total as the rows (billed + charges so far for machines still out), so
  // the cards and the table agree. `accrued_charges` is the part of the total that is charges so far.
  let summary = {
    total_amount: 0,
    total_paid: 0,
    outstanding: 0,
    accrued_charges: 0,
  };

  if (count > 0) {
    const matchingInvoices = await models.Invoice.findAll({
      where,
      attributes: ["invoice_id", "total_amount", "accrued_charges", "hardware_total"],
      include: query.search
        ? [
            {
              model: models.Customer,
              attributes: [],
            },
          ]
        : [],
      raw: true,
    });

    const seenIds = new Set();
    const uniqueMatching = [];
    for (const inv of matchingInvoices) {
      if (!seenIds.has(inv.invoice_id)) {
        seenIds.add(inv.invoice_id);
        uniqueMatching.push(inv);
      }
    }

    const rentalOf = (inv) => liveTotalOf(inv) - (Number(inv.hardware_total) || 0);
    const accruedSum = uniqueMatching.reduce((acc, inv) => acc + (parseFloat(inv.accrued_charges) || 0), 0);
    const totalAmountSum = uniqueMatching.reduce((acc, inv) => acc + rentalOf(inv), 0);
    const invoiceIds = uniqueMatching.map((inv) => inv.invoice_id);

    const paidByInvoice = new Map();
    if (invoiceIds.length > 0) {
      const paidRows = await models.Payment.findAll({
        where: {
          invoice_id: { [Op.in]: invoiceIds },
          is_voided: false,
        },
        attributes: ["invoice_id", [fn("SUM", literal("payment_amount - hardware_amount")), "sum_paid"]],
        group: ["invoice_id"],
        raw: true,
      });
      for (const r of paidRows) paidByInvoice.set(Number(r.invoice_id), parseFloat(r.sum_paid) || 0);
    }
    const paidOn = (inv) => paidByInvoice.get(Number(inv.invoice_id)) || 0;
    const totalPaidSum = uniqueMatching.reduce((acc, inv) => acc + paidOn(inv), 0);
    // A bill paid too much does not make another bill owe less, the same as everywhere else.
    const outstandingSum = uniqueMatching.reduce((acc, inv) => acc + Math.max(0, rentalOf(inv) - paidOn(inv)), 0);

    summary = {
      total_amount: Math.round(totalAmountSum * 100) / 100,
      total_paid: Math.round(totalPaidSum * 100) / 100,
      outstanding: Math.round(outstandingSum * 100) / 100,
      accrued_charges: Math.round(accruedSum * 100) / 100,
    };
  }

  // `total_paid` is what these bills were paid, on any day. What the shop received in the same dates
  // is another number (older bills are paid too), so it is sent beside it. It is a whole-shop number:
  // left out while the list is narrowed to some bills.
  const narrowed = Boolean(query.status || query.customer_id || query.search || amountParts.length);
  summary.received = narrowed
    ? null
    : (await getMoneyReceived(models, query.dateFrom || new Date(0), query.dateTo || new Date("9999-12-31T00:00:00Z"))).received;

  return { rows: invoices, totalCount: count, summary };
};

// ============================================================================
// 2. FILTERED PAYMENTS
// ============================================================================
export const getFilteredPayments = async (models, query) => {
  query = normalizeDateRange(query);
  const { page, pageSize, offset } = parsePagination(query);
  const order = parseSorting(query, [
    "payment_id", "payment_date", "payment_amount", "method",
  ], "payment_date", "DESC");

  const where = {
    is_voided: false,
    // A payment that only paid for hardware is not rental money.
    [Op.and]: [literal(`${RENTAL_PART} <> 0`)],
    ...buildDateFilter("payment_date", query.dateFrom, query.dateTo),
    ...buildAmountFilter("payment_amount", query.minAmount, query.maxAmount),
  };

  if (query.method) {
    const methods = Array.isArray(query.method) ? query.method : query.method.split(",");
    where.method = { [Op.in]: methods };
  }

  if (query.invoice_id) {
    where.invoice_id = query.invoice_id;
  }

  // Build include with optional customer filter
  const invoiceInclude = {
    model: models.Invoice,
    attributes: ["invoice_id", "customer_id", "total_amount", "hardware_total", "accrued_charges", "status", "issued_date"],
    include: [
      {
        model: models.Customer,
        attributes: ["customer_id", "first_name", "last_name", "company_name", "customer_type"],
      },
    ],
  };

  if (query.customer_id) {
    invoiceInclude.where = { customer_id: query.customer_id };
  }

  if (query.search) {
    invoiceInclude.include[0].where = {
      customer_id: { [Op.in]: await findCustomerIdsBySearch(models, query.search) },
    };
  }

  const [{ count, rows }, amounts] = await Promise.all([
    models.Payment.findAndCountAll({
      where,
      include: [
        invoiceInclude,
        { model: models.User, attributes: ["user_id", "username"], required: false },
      ],
      limit: pageSize,
      offset,
      order,
      distinct: true,
      subQuery: false,
    }),
    // Every matching payment, not only this page.
    models.Payment.findAll({ where, attributes: ["payment_amount", "hardware_amount"], include: [invoiceInclude], subQuery: false }),
  ]);

  const cents = amounts.map((p) => Math.round(rentalPart(p) * 100));
  const moneyIn = cents.reduce((s, c) => s + Math.max(0, c), 0) / 100;
  const givenBack = -cents.reduce((s, c) => s + Math.min(0, c), 0) / 100;
  const summary = { in: moneyIn, given_back: givenBack, received: Math.round((moneyIn - givenBack) * 100) / 100 };

  const rentalRows = rows.map((row) => {
    const json = typeof row.toJSON === "function" ? row.toJSON() : row;
    return { ...json, payment_amount: rentalPart(json), hardware_amount: Number(json.hardware_amount) || 0 };
  });
  return { rows: rentalRows, totalCount: count, summary };
};

// ============================================================================
// 3. FILTERED EXPENSES (Enhanced)
// ============================================================================
export const getFilteredExpenses = async (models, query) => {
  query = normalizeDateRange(query);
  const { page, pageSize, offset } = parsePagination(query);
  const order = parseSorting(query, [
    "expense_id", "date", "amount", "category",
  ], "date", "DESC");

  const where = {
    ...buildDateFilter("date", query.dateFrom, query.dateTo),
    ...buildAmountFilter("amount", query.minAmount, query.maxAmount),
  };

  if (query.category) {
    const cats = Array.isArray(query.category) ? query.category : query.category.split(",");
    where.category = { [Op.in]: cats };
  }

  if (query.warehouse_id) {
    where.warehouse_id = query.warehouse_id;
  }

  if (query.recorded_by) {
    where.recorded_by_user_id = query.recorded_by;
  }

  if (query.search) {
    where.description = { [Op.like]: `%${query.search}%` };
  }

  const { count, rows } = await models.Expense.findAndCountAll({
    where,
    include: [
      {
        model: models.User,
        attributes: ["user_id", "username"],
      },
      {
        model: models.Warehouse,
        attributes: ["warehouse_id", "location_name"],
      },
    ],
    limit: pageSize,
    offset,
    order,
    distinct: true,
  });

  return { rows, totalCount: count };
};

// ============================================================================
// 4. TRANSACTION JOURNAL (Unified income/expense chronological view)
// ============================================================================
export const getTransactionJournal = async (models, query) => {
  query = normalizeDateRange(query);
  const { page, pageSize, offset } = parsePagination(query);
  const sequelize = models.sequelize;

  // Build date and amount WHERE fragments for raw SQL
  let dateClause = "";
  let amountClause = "";
  const replacements = {};

  if (query.dateFrom) {
    dateClause += " AND date >= :dateFrom";
    replacements.dateFrom = query.dateFrom;
  }
  if (query.dateTo) {
    dateClause += " AND date <= :dateTo";
    replacements.dateTo = query.dateTo;
  }
  if (query.minAmount) {
    amountClause += " AND amount >= :minAmount";
    replacements.minAmount = parseFloat(query.minAmount);
  }
  if (query.maxAmount) {
    amountClause += " AND amount <= :maxAmount";
    replacements.maxAmount = parseFloat(query.maxAmount);
  }

  let typeClause = "";
  if (query.type === "income") {
    typeClause = " AND type = 'income'";
  } else if (query.type === "expense") {
    typeClause = " AND type = 'expense'";
  } else if (query.type === "refund") {
    typeClause = " AND type = 'refund'";
  }

  // UNION query: payments as income, expenses as outflow
  const countSql = `
    SELECT COUNT(*) as total FROM (
      SELECT p.payment_id as id, p.payment_date as date,
             CASE WHEN (p.payment_amount - p.hardware_amount) < 0 THEN 'refund' ELSE 'income' END as type,
             ABS((p.payment_amount - p.hardware_amount)) as amount
      FROM PAYMENTS p
      WHERE p.is_voided = 0 AND (p.payment_amount - p.hardware_amount) <> 0 ${dateClause.replace(/\bdate\b/g, "p.payment_date")} ${amountClause.replace(/\bamount\b/g, "ABS((p.payment_amount - p.hardware_amount))")}

      UNION ALL

      SELECT e.expense_id as id, e.date as date, 'expense' as type,
             e.amount as amount
      FROM EXPENSES e
      WHERE 1=1 ${dateClause.replace(/\bdate\b/g, "e.date")} ${amountClause.replace(/\bamount\b/g, "e.amount")}
    ) as journal WHERE 1=1 ${typeClause}
  `;

  const dataSql = `
    SELECT * FROM (
      SELECT
        p.payment_id as id,
        p.payment_date as date,
        CASE WHEN (p.payment_amount - p.hardware_amount) < 0 THEN 'refund' ELSE 'income' END as type,
        CONCAT(CASE WHEN (p.payment_amount - p.hardware_amount) < 0 THEN 'Refund for Invoice #' ELSE 'Payment for Invoice #' END, p.invoice_id) as description,
        CONCAT('INV-', p.invoice_id) as reference,
        p.method as category,
        ABS((p.payment_amount - p.hardware_amount)) as amount,
        (p.payment_amount - p.hardware_amount) as signed_amount,
        p.invoice_id as ref_id
      FROM PAYMENTS p
      WHERE p.is_voided = 0 AND (p.payment_amount - p.hardware_amount) <> 0 ${dateClause.replace(/\bdate\b/g, "p.payment_date")} ${amountClause.replace(/\bamount\b/g, "ABS((p.payment_amount - p.hardware_amount))")}

      UNION ALL

      SELECT
        e.expense_id as id,
        e.date as date,
        'expense' as type,
        COALESCE(e.description, 'Expense') as description,
        CONCAT('EXP-', e.expense_id) as reference,
        e.category as category,
        e.amount as amount,
        -e.amount as signed_amount,
        NULL as ref_id
      FROM EXPENSES e
      WHERE 1=1 ${dateClause.replace(/\bdate\b/g, "e.date")} ${amountClause.replace(/\bamount\b/g, "e.amount")}
    ) as journal
    WHERE 1=1 ${typeClause}
    ORDER BY date DESC, id DESC
    LIMIT :limit OFFSET :offset
  `;

  const countResult = await sequelize.query(countSql, {
    replacements,
    type: QueryTypes.SELECT,
  });
  const total = countResult?.[0]?.total || 0;

  const rows = await sequelize.query(dataSql, {
    replacements: { ...replacements, limit: pageSize, offset },
    type: QueryTypes.SELECT,
  });

  return { rows, totalCount: parseInt(total) || 0 };
};

// ============================================================================
// 5. CHART DATA AGGREGATION (For Dashboard/Workstation)
// ============================================================================
export const getChartData = async (models, query) => {
  query = normalizeDateRange(query);
  const sequelize = models.sequelize;
  const replacements = { ...query };
  
  // Build dynamic clauses
  let dateClauseP = "";
  let dateClauseE = "";
  let dateClauseI = "";
  let searchClauseI = "";
  let searchClauseP = "";
  let amountClauseI = "";
  let amountClauseP = "";
  let amountClauseE = "";
  let statusClauseI = "";

  if (query.dateFrom) {
    dateClauseP += " AND p.payment_date >= :dateFrom";
    dateClauseE += " AND e.date >= :dateFrom";
    dateClauseI += " AND i.issued_date >= :dateFrom";
  }
  if (query.dateTo) {
    dateClauseP += " AND p.payment_date <= :dateTo";
    dateClauseE += " AND e.date <= :dateTo";
    dateClauseI += " AND i.issued_date <= :dateTo";
  }

  // Invoice number or matching customer (name, ID, NIC, phone)
  if (query.search) {
    replacements.searchParam = `%${query.search}%`;
    replacements.searchCustomerIds = idsForSqlIn(await findCustomerIdsBySearch(models, query.search));
    searchClauseI = " AND (i.invoice_id LIKE :searchParam OR i.customer_id IN (:searchCustomerIds))";
    searchClauseP = " AND (p.invoice_id LIKE :searchParam OR EXISTS (SELECT 1 FROM INVOICES pi WHERE pi.invoice_id = p.invoice_id AND pi.customer_id IN (:searchCustomerIds)))";
  }

  if (query.minAmount) {
    amountClauseI += ` AND ${rentalLiveTotalExpr()} >= :minAmount`;
    amountClauseP += " AND (p.payment_amount - p.hardware_amount) >= :minAmount";
    amountClauseE += " AND e.amount >= :minAmount";
  }
  if (query.maxAmount) {
    amountClauseI += ` AND ${rentalLiveTotalExpr()} <= :maxAmount`;
    amountClauseP += " AND (p.payment_amount - p.hardware_amount) <= :maxAmount";
    amountClauseE += " AND e.amount <= :maxAmount";
  }

  if (query.status) {
    const statuses = Array.isArray(query.status) ? query.status : query.status.split(",");
    replacements.statusList = statuses;
    statusClauseI = " AND i.status IN (:statusList)";
  }

  // Handle Time Grain for Cash Flow
  let timeFormat = "%Y-%m-%d"; // Daily default
  if (query.timeGrain === "week") timeFormat = "%Y-w%u";
  if (query.timeGrain === "month") timeFormat = "%Y-%m";

  // 1. Cash Flow / Income vs Expense
  const cashFlowSql = `
    SELECT 
      DATE_FORMAT(date, '${timeFormat}') as date, 
      SUM(income) as income, 
      SUM(expense) as expense 
    FROM (
      SELECT p.payment_date as date, (p.payment_amount - p.hardware_amount) as income, 0 as expense
      FROM PAYMENTS p WHERE p.is_voided = 0 AND (p.payment_amount - p.hardware_amount) <> 0 ${dateClauseP} ${searchClauseP} ${amountClauseP}
      UNION ALL
      SELECT e.date as date, 0 as income, e.amount as expense
      FROM EXPENSES e WHERE 1=1 ${dateClauseE} ${amountClauseE}
    ) as flow
    GROUP BY DATE_FORMAT(date, '${timeFormat}')
    ORDER BY date ASC
  `;
  
  // 2. Expenses by Category
  const expenseCatSql = `
    SELECT e.category as name, SUM(e.amount) as value
    FROM EXPENSES e WHERE 1=1 ${dateClauseE} ${amountClauseE}
    GROUP BY e.category
    ORDER BY value DESC
  `;

  // 3. Invoices by Status
  const invoicesByStatusSql = `
    SELECT i.status as name, SUM(${rentalLiveTotalExpr()}) as value, COUNT(*) as count
    FROM INVOICES i WHERE i.is_deleted = 0 ${dateClauseI} ${searchClauseI} ${amountClauseI} ${statusClauseI}
    GROUP BY i.status
  `;

  // 4. Payments by Method
  const paymentsByMethodSql = `
    SELECT p.method as name, SUM((p.payment_amount - p.hardware_amount)) as value
    FROM PAYMENTS p WHERE p.is_voided = 0 AND (p.payment_amount - p.hardware_amount) <> 0 ${dateClauseP} ${searchClauseP} ${amountClauseP}
    GROUP BY p.method
    ORDER BY value DESC
  `;

  const [cashFlow, expensesByCategory, invoicesByStatus, paymentsByMethod] = await Promise.all([
    sequelize.query(cashFlowSql, { replacements, type: QueryTypes.SELECT }),
    sequelize.query(expenseCatSql, { replacements, type: QueryTypes.SELECT }),
    sequelize.query(invoicesByStatusSql, { replacements, type: QueryTypes.SELECT }),
    sequelize.query(paymentsByMethodSql, { replacements, type: QueryTypes.SELECT }),
  ]);

  const formatResults = (rows) => rows.map(r => ({ 
    ...r, 
    value: parseFloat(r.value) || 0, 
    income: parseFloat(r.income) || 0, 
    expense: parseFloat(r.expense) || 0 
  }));

  return {
    cashFlow: formatResults(cashFlow),
    expensesByCategory: formatResults(expensesByCategory),
    invoicesByStatus: formatResults(invoicesByStatus),
    paymentsByMethod: formatResults(paymentsByMethod)
  };
};
