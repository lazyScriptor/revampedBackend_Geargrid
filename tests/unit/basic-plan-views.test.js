// What a smaller plan sees: its own dashboard cards, today's two counts, and a quieter bell.
import { beforeEach, describe, expect, it, vi } from "vitest";

const plan = vi.hoisted(() => ({ features: {} }));
vi.mock("../../src/services/planService.js", () => ({ getTenantPlan: async () => ({ features: plan.features }) }));
vi.mock("../../src/sockets/emitters.js", () => ({ emitToUser: vi.fn() }));
vi.mock("../../src/services/reportService.js", () => ({
  getDashboardKPIs: async () => ({
    totalRevenue: 100, grossRevenue: 110, totalRefunds: 10, totalExpenses: 30, capitalPurchases: 5, depreciation: 1, netProfit: 69,
    expensesEntered: true, outstandingDebt: 40, outstandingBilled: 30, outstandingRunning: 10, revenueTrend: [], expenseTrend: [],
  }),
}));

import { DEFAULT_PLANS, FEATURE_KEYS, normalizePlans } from "../../src/config/planCatalog.js";
import { DEFAULT_LAYOUT, WIDGET_CATALOG, getConfig, getKPIs } from "../../src/services/dashboardService.js";
import { createNotification } from "../../src/services/notificationService.js";

let pref = null;
const models = {
  sequelize: { config: { database: "shop" } },
  User: { findByPk: async () => null },
  UserDashboardPreference: { findOne: async () => pref },
  Invoice: { count: async () => 2 },
  Notification: { create: vi.fn(async (row) => row) },
};
const keys = (c) => c.widgetCatalog.map((w) => w.widget_key).sort();

beforeEach(() => {
  plan.features = DEFAULT_PLANS.Basic.features;
  pref = null;
  models.Notification.create.mockClear();
});

describe("dashboard cards", () => {
  it("has a console switch for every card, and none for a card that is gone", () => {
    const switches = FEATURE_KEYS.filter((k) => k.startsWith("dashboard.")).sort();
    expect(switches).toEqual(WIDGET_CATALOG.map((w) => `dashboard.${w.widget_key}`).sort());
  });

  it("gives Basic two charts and two cards, also when the saved plans are older than the switches", async () => {
    plan.features = normalizePlans({ Basic: { features: { messages: true } } }).Basic.features;
    const config = await getConfig(models, 1, "Asia/Colombo");
    expect(keys(config)).toEqual(["expense_trend_chart", "outstanding_debt_kpi", "returns_today", "revenue_trend_chart"]);
    expect(config.layout.map((l) => [l.i, l.x, l.y])).toEqual([
      ["revenue_trend_chart", 0, 0], ["expense_trend_chart", 2, 0], ["outstanding_debt_kpi", 0, 3], ["returns_today", 2, 3],
    ]);
  });

  it("leaves a shop with everything as it was", async () => {
    plan.features = DEFAULT_PLANS.Enterprise.features;
    const config = await getConfig(models, 1, "Asia/Colombo");
    expect(config.widgetCatalog).toHaveLength(WIDGET_CATALOG.length);
    expect(config.layout).toBe(DEFAULT_LAYOUT);
  });

  it("starts afresh when most of a person's saved cards are gone", async () => {
    pref = { custom_layout_json: [{ i: "idle_machines", x: 0, y: 0, w: 6, h: 4 }] };
    expect((await getConfig(models, 1, "Asia/Colombo")).source).toBe("default");
    pref = { custom_layout_json: DEFAULT_LAYOUT };
    expect((await getConfig(models, 1, "Asia/Colombo")).layout).toHaveLength(4);
    pref = { custom_layout_json: [{ i: "idle_machines" }, { i: "returns_today" }] };
    expect((await getConfig(models, 1, "Asia/Colombo")).source).toBe("user");
  });

  it("sends no number of a card that is off", async () => {
    const basic = await getKPIs(models);
    expect(basic).toMatchObject({ totalRevenue: 100, outstandingDebt: 40, expenseTrend: [] });
    for (const k of ["netProfit", "totalExpenses", "depreciation", "activeRentalsCount"]) expect(basic).not.toHaveProperty(k);
    plan.features = DEFAULT_PLANS.Enterprise.features;
    expect(await getKPIs(models)).toMatchObject({ netProfit: 69, activeRentalsCount: 2, expenseTrend: [] });
  });
});

describe("the bell without Activity", () => {
  const send = (category) => createNotification(models, { userId: 1, title: "x", category });

  it("keeps what happened in the shop out, and still tells a shop its own answers and jobs", async () => {
    plan.features = normalizePlans({ Basic: { features: { activity: false } } }).Basic.features;
    expect(await send("discount")).toBeNull();
    expect(await send("invoice")).toBeNull();
    expect(await send("ask_geargrid")).toMatchObject({ title: "x" });
    expect(await send("data_arena")).toMatchObject({ title: "x" });
    expect(models.Notification.create).toHaveBeenCalledTimes(2);
  });

  it("tells a shop with Activity everything", async () => {
    plan.features = DEFAULT_PLANS.Enterprise.features;
    expect(await send("discount")).toMatchObject({ title: "x" });
  });
});
