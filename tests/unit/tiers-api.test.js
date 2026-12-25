import express from "express";
import request from "supertest";
import { QueryTypes } from "sequelize";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PAID_TIER_SETTINGS } from "../helpers/paidTierSettings.js";

const state = vi.hoisted(() => ({
  models: {},
  isAdmin: true,
  permissions: new Set(["*"]),
}));

vi.mock("../../src/config/database.js", async (importOriginal) => ({
  ...(await importOriginal()),
  getCachedTenantConnection: () => ({}),
}));

vi.mock("../../src/models/index.js", () => ({
  initTenantModels: () => state.models,
}));

vi.mock("../../src/middlewares/authMiddleware.js", () => ({
  protect: (req, _res, next) => {
    req.user = { tenantDbName: "geargrid_test_shop", userId: 1 };
    next();
  },
  requirePermission:
    (...actions) =>
    (_req, res, next) => {
      if (state.permissions.has("*") || actions.some((a) => state.permissions.has(a))) {
        return next();
      }
      return res.status(403).json({ status: "fail", message: `Missing ${actions.join(", ")}` });
    },
}));

vi.mock("../../src/services/accrualService.js", async (importOriginal) => ({
  ...(await importOriginal()),
  freshAccruals: (_req, _res, next) => next(),
  ensureFreshAccruals: vi.fn().mockResolvedValue(null),
  refreshAccruals: vi.fn().mockResolvedValue(null),
}));

vi.mock("../../src/services/customerBriefService.js", async (importOriginal) => ({
  ...(await importOriginal()),
  touchCustomerBrief: vi.fn().mockResolvedValue(1),
}));

const { default: errorHandler } = await import("../../src/middlewares/errorHandler.js");
const { default: customerTierRoutes } = await import("../../src/routes/customerTierRoutes.js");
const { default: customerRoutes } = await import("../../src/routes/customerRoutes.js");
const { PAID_TIER_SETTINGS } = await import("../../src/modules/tiers/settings.js");
const { topicsForPath } = await import("../../src/middlewares/dataChangeNotifier.js");
const { WIDGET_CATALOG, DEFAULT_LAYOUT } = await import("../../src/services/dashboardService.js");
const { BRIEF_FIELD_KEYS, DEFAULT_BRIEF_PROFILES } = await import("../../src/config/briefFields.js");
const { applyProfileToBrief, buildBriefs } = await import("../../src/services/customerBriefService.js");

const buildMockModels = () => {
  const configRow = {
    shop_name: "Test Shop",
    timezone: "Asia/Colombo",
    custom_settings: {
      customer_tiers: {
        ...structuredClone(PAID_TIER_SETTINGS),
        suggestion: {
          created_at: "2026-12-01T00:00:00.000Z",
          reason_code: "tier1_too_few",
          proposed_tiers: PAID_TIER_SETTINGS.tiers.map((t) =>
            t.level === 1 ? { ...t, min_amount: 350000 } : t,
          ),
          before_counts: { 1: 1, 2: 5, 3: 10, 4: 14 },
          after_counts: { 1: 3, 2: 6, 3: 9, 4: 12 },
          moved_count: 5,
        },
      },
    },
    update: vi.fn(async (patch) => {
      configRow.custom_settings = patch.custom_settings;
      return configRow;
    }),
  };

  const custRow = {
    customer_id: 21,
    customer_type: "Individual",
    first_name: "Customer",
    last_name: "21",
    company_name: null,
    phone_number: "+94770000021",
    status: "Active",
    rating: 4.5,
    tier_level: 2,
    tier_auto_level: 2,
    tier_override_level: null,
    tier_override_reason: null,
    tier_override_until: null,
    tier_override_by: null,
    tier_since: "2026-10-01T00:00:00.000Z",
    tier_metric_value: 150000,
    tier_bill_count: 3,
    tier_evaluated_at: "2026-12-01T00:00:00.000Z",
    tier_below_since: null,
    is_walk_in: false,
    customer_delete_status: false,
    toJSON() {
      const copy = { ...this };
      delete copy.toJSON;
      delete copy.update;
      return copy;
    },
    update: vi.fn(async (patch) => {
      Object.assign(custRow, patch);
      return custRow;
    }),
  };

  const settingsHistoryRows = [
    {
      history_id: 9,
      previous_settings: structuredClone(PAID_TIER_SETTINGS),
      new_settings: { ...structuredClone(PAID_TIER_SETTINGS), downgrade_grace_days: 45 },
      source: "manual",
      customers_moved: 2,
      changed_by: 1,
      createdAt: "2026-12-10T00:00:00.000Z",
      toJSON() {
        return { ...this };
      },
    },
  ];

  const bulkJobs = [];

  return {
    configRow,
    custRow,
    sequelize: {
      constructor: { QueryTypes },
      literal: (s) => s,
      config: { database: "geargrid_test_shop" },
      query: vi.fn(async (sql) => {
        if (String(sql).includes("GROUP BY c.tier_level")) {
          return [
            { tier_level: 1, customer_count: 3, paid_total: 1800000, billed_total: 1900000, owed_total: 10000 },
            { tier_level: 2, customer_count: 5, paid_total: 750000, billed_total: 800000, owed_total: 5000 },
            { tier_level: null, customer_count: 1, paid_total: 0, billed_total: 0, owed_total: 0 },
          ];
        }
        return [
          {
            ...custRow.toJSON(),
            bill_count: 3,
            billed_total: 150000,
            paid_total: 150000,
            total_owed: 0,
            oldest_unpaid_issued_at: null,
            last_payment_at: "2026-11-20T00:00:00.000Z",
          },
        ];
      }),
    },
    User: {
      findByPk: vi.fn(async () => ({
        user_id: 1,
        is_active: true,
        Roles: state.isAdmin
          ? [{ role_id: 1, role_name: "Administrator", hierarchy_level: 100, is_active: true }]
          : [{ role_id: 2, role_name: "Cashier", hierarchy_level: 10, is_active: true }],
      })),
    },
    Role: {},
    TenantConfig: {
      findOne: vi.fn(async () => configRow),
    },
    BulkJob: {
      create: vi.fn(async (row) => {
        const job = {
          ...row,
          job_id: bulkJobs.length + 1,
          status: "queued",
          save: vi.fn(async () => job),
          toJSON: () => {
            const { save, toJSON, ...rest } = job;
            return rest;
          },
        };
        bulkJobs.push(job);
        return job.toJSON();
      }),
      update: vi.fn(async (patch, { where }) => {
        const found = bulkJobs.find((b) => b.job_id === Number(where?.job_id));
        if (found) Object.assign(found, patch);
        return [found ? 1 : 0];
      }),
      findByPk: vi.fn(async (id) => bulkJobs.find((b) => b.job_id === Number(id)) || null),
    },
    Customer: {
      count: vi.fn(async () => 1),
      findOne: vi.fn(async () => custRow),
      findAll: vi.fn(async () => [custRow]),
      findAndCountAll: vi.fn(async () => ({ count: 1, rows: [custRow] })),
      update: vi.fn(async (patch) => {
        Object.assign(custRow, patch);
        return [1];
      }),
    },
    CustomerPhone: { findAll: vi.fn(async () => []) },
    Invoice: { findAll: vi.fn(async () => []) },
    InvoiceReview: { findAll: vi.fn(async () => []) },
    CallNote: { findAll: vi.fn(async () => []) },
    Notification: { create: vi.fn(async () => ({})) },
    CustomerTierHistory: {
      findAll: vi.fn(async () => [
        {
          history_id: 1,
          customer_id: 21,
          from_level: 3,
          to_level: 2,
          reason: "auto_up",
          metric_value: 150000,
          createdAt: "2026-10-01T00:00:00.000Z",
          toJSON() {
            return { ...this };
          },
        },
      ]),
      bulkCreate: vi.fn(async (rows) => rows),
    },
    CustomerTierSettingsHistory: {
      findAll: vi.fn(async () => settingsHistoryRows),
      findByPk: vi.fn(async (id) => settingsHistoryRows.find((r) => r.history_id === Number(id)) || null),
      create: vi.fn(async (row) => ({ ...row, history_id: 10 })),
      update: vi.fn(async () => [1]),
    },
  };
};

describe("customer tiers API, brief field, widget catalog & notifier", () => {
  const app = express();
  app.use(express.json());
  app.use("/api/customer-tiers", customerTierRoutes);
  app.use("/api/customers", customerRoutes);
  app.use(errorHandler);

  beforeEach(() => {
    state.isAdmin = true;
    state.permissions = new Set(["*"]);
    state.models = buildMockModels();
  });

  it("blocks non-admin from tier settings, preview, suggestion apply, and revert", async () => {
    state.isAdmin = false;
    state.permissions = new Set(["customer:view"]);

    expect((await request(app).get("/api/customer-tiers/settings")).status).toBe(403);
    expect((await request(app).put("/api/customer-tiers/settings").send(PAID_TIER_SETTINGS)).status).toBe(403);
    expect((await request(app).post("/api/customer-tiers/preview").send(PAID_TIER_SETTINGS)).status).toBe(403);
    expect((await request(app).post("/api/customer-tiers/suggestion/apply")).status).toBe(403);
    expect((await request(app).post("/api/customer-tiers/settings/revert/9")).status).toBe(403);

    // Summary is readable by staff with customer:view
    const sumRes = await request(app).get("/api/customer-tiers/summary");
    expect(sumRes.status).toBe(200);
    expect(sumRes.body.data.total_customers).toBe(9);
    expect(sumRes.body.data.unranked_count).toBe(1);
    expect(sumRes.body.data.tiers[0]).toMatchObject({ level: 1, name: "Key", customer_count: 3 });
  });

  it("returns settings, validates preview, saves settings + recalculates, applies suggestion & reverts", async () => {
    const getRes = await request(app).get("/api/customer-tiers/settings");
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.settings.tiers).toHaveLength(4);
    expect(getRes.body.data.suggestion.reason_code).toBe("tier1_too_few");
    expect(getRes.body.data.history).toHaveLength(1);

    // Invalid rank_shares -> 400
    const badRes = await request(app)
      .put("/api/customer-tiers/settings")
      .send({ ...PAID_TIER_SETTINGS, rank_shares: [10, 10, 10, 10] });
    expect(badRes.status).toBe(400);

    // Preview succeeds without modifying TenantConfig
    const prevRes = await request(app)
      .post("/api/customer-tiers/preview")
      .send({
        ...PAID_TIER_SETTINGS,
        tiers: PAID_TIER_SETTINGS.tiers.map((t) =>
          t.level === 1 ? { ...t, min_amount: 100000, min_bills: null } : t,
        ),
      });
    expect(prevRes.status).toBe(200);
    expect(prevRes.body.data.moved_count).toBe(1);

    // Put settings -> clears suggestion, records history, runs inline job for small shop
    const putRes = await request(app)
      .put("/api/customer-tiers/settings")
      .send({ ...PAID_TIER_SETTINGS, downgrade_grace_days: 45 });
    expect(putRes.status).toBe(200);
    expect(putRes.body.data.settings.downgrade_grace_days).toBe(45);
    expect(putRes.body.data.job.status).toBe("completed");
    expect(putRes.body.data.job.progress).toBe(100);
    expect(state.models.CustomerTierSettingsHistory.create).toHaveBeenCalled();

    // Revert back to history id 9
    const revRes = await request(app).post("/api/customer-tiers/settings/revert/9");
    expect(revRes.status).toBe(200);
    expect(revRes.body.data.settings.downgrade_grace_days).toBe(30);
  });

  it("enforces customer:tier_override on PUT/DELETE /api/customers/:id/tier-override and returns history", async () => {
    state.permissions = new Set(["customer:view"]);
    const denied = await request(app)
      .put("/api/customers/21/tier-override")
      .send({ level: 1, reason: "Key partner" });
    expect(denied.status).toBe(403);

    state.permissions = new Set(["customer:view", "customer:tier_override"]);
    const setRes = await request(app)
      .put("/api/customers/21/tier-override")
      .send({ level: 1, reason: "Key partner", until: "2027-01-31" });
    expect(setRes.status).toBe(200);
    expect(setRes.body.data.customer.tier_level).toBe(1);
    expect(setRes.body.data.customer.tier_pinned).toBe(true);
    expect(setRes.body.data.customer.tier_override_reason).toBe("Key partner");

    const clrRes = await request(app).delete("/api/customers/21/tier-override");
    expect(clrRes.status).toBe(200);
    expect(clrRes.body.data.customer.tier_override_level).toBeNull();

    const histRes = await request(app).get("/api/customers/21/tier-history");
    expect(histRes.status).toBe(200);
    expect(histRes.body.data.history[0]).toMatchObject({
      from_level: 3,
      to_level: 2,
      from_name: "Occasional",
      to_name: "Regular",
    });
  });

  it("registers revenue_by_tier ONLY in WIDGET_CATALOG (never in DEFAULT_LAYOUT)", () => {
    const widget = WIDGET_CATALOG.find((w) => w.widget_key === "revenue_by_tier");
    expect(widget).toBeTruthy();
    expect(widget.required_permission).toBe("customer:view");
    expect(DEFAULT_LAYOUT.some((l) => l.i === "revenue_by_tier")).toBe(false);
  });

  it("excludes /customer-tiers/preview from websocket dataChangeNotifier", () => {
    expect(topicsForPath("/api/customer-tiers/preview")).toBeNull();
    expect(topicsForPath("/api/customer-tiers/settings")).toEqual({
      topics: ["customers", "dashboard"],
    });
  });

  it("exposes 'tier' in BRIEF_FIELD_KEYS and includes/filters tier fields cleanly in briefs", async () => {
    expect(BRIEF_FIELD_KEYS).toContain("tier");
    expect(DEFAULT_BRIEF_PROFILES.find((p) => p.id === "counter")?.fields).toContain("tier");

    const rawBriefs = await buildBriefs(state.models, [21], { lang: "si" });
    expect(rawBriefs).toHaveLength(1);
    expect(rawBriefs[0]).toMatchObject({
      tier_level: 2,
      tier_name: "නිතිපතා",
      tier_color: "success",
      tier_pinned: false,
    });

    const filteredOut = applyProfileToBrief(rawBriefs[0], {
      id: "limited",
      fields: ["name", "rating"],
      amounts: "hidden",
    });
    expect(filteredOut.tier_level).toBeUndefined();
    expect(filteredOut.tier_name).toBeUndefined();

    const included = applyProfileToBrief(rawBriefs[0], {
      id: "counter",
      fields: ["name", "rating", "tier"],
      amounts: "hidden",
    });
    expect(included.tier_level).toBe(2);
    expect(included.tier_name).toBe("නිතිපතා");
  });
});
