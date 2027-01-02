import { describe, it, expect, vi, beforeEach } from "vitest";

const master = vi.hoisted(() => ({ config: null, tenant: null, upsert: vi.fn(), fail: false }));
vi.mock("../../src/models/master/index.js", () => ({
  getMasterModels: () => ({
    PlatformConfig: {
      findByPk: async () => {
        if (master.fail) throw new Error("master down");
        return master.config ? { config_value: master.config } : null;
      },
      upsert: async (row) => {
        master.upsert(row);
        master.config = row.config_value;
      },
    },
    Tenant: { findOne: async () => master.tenant },
  }),
}));
vi.mock("../../src/config/database.js", () => ({ getCachedTenantConnection: () => ({}), masterSequelize: {}, getTenantConnection: async () => ({}) }));
const usage = vi.hoisted(() => ({ machines: 0, users: 0, locations: 0, prints: 0, paid: 0 }));
vi.mock("../../src/models/index.js", () => ({
  initTenantModels: () => ({
    Equipment: { count: async () => usage.machines },
    User: { count: async () => usage.users },
    Warehouse: { count: async () => usage.locations },
    Payment: { count: async ({ where }) => (where.invoice_id === 7 && where.is_voided === false ? usage.paid : 0) },
    InvoicePrintLog: { count: async ({ where }) => (where.invoice_id === 7 ? usage.prints : 0) },
  }),
}));

import { DEFAULT_PLANS, FEATURE_KEYS, effectivePlan, normalizeOverrides, normalizePlans } from "../../src/config/planCatalog.js";
import { capImportedMachines, clearPlanCache, getPlansForEditor, getTenantPlan, savePlans } from "../../src/services/planService.js";
import { readFileSync, readdirSync } from "node:fs";
import { enforceLimit, refuseDamagedWithoutMaintenance, refuseOffBillParts, refuseOffSettlementParts, refuseOnceLocked, refuseSettlementUndo, requireFeature } from "../../src/middlewares/planMiddleware.js";

const run = async (mw, req) => {
  const next = vi.fn();
  await mw({ user: { tenantDbName: "shop" }, ...req }, {}, next);
  return next.mock.calls[0]?.[0];
};

beforeEach(() => {
  clearPlanCache();
  master.config = null;
  master.tenant = { tier: "Basic", feature_flags: {} };
  master.fail = false;
  master.upsert.mockClear();
  Object.assign(usage, { machines: 0, users: 0, locations: 0, prints: 0, paid: 0 });
});

describe("monthly credits in a plan", () => {
  it("each tier has its own amount, and a shop can have another", () => {
    const plans = normalizePlans({ Basic: { credits: 500 }, Pro: { credits: -1 }, Enterprise: { credits: 0 } });
    expect([plans.Basic.credits, plans.Pro.credits, plans.Enterprise.credits]).toEqual([500, 1000, 0]);
    expect(effectivePlan(plans, "Basic", { credits: 2500 }).credits).toBe(2500);
    expect(effectivePlan(plans, "Basic", { credits: "x" }).credits).toBe(500);
    expect(normalizeOverrides({ credits: 0 }).credits).toBe(0);
  });
});

describe("plan rules", () => {
  it("Basic starts small and leaves Accounting and Reports partly on; Enterprise has everything", () => {
    const { Basic, Enterprise } = DEFAULT_PLANS;
    expect(Basic.price).toBe(5900);
    expect(Basic.limits).toEqual({ max_equipment: 200, max_users: 3, max_locations: 1 });
    expect(Basic.features["accounting.invoices"]).toBe(true);
    expect(Basic.features["accounting.journal"]).toBe(false);
    expect(Basic.features.maintenance).toBe(false);
    expect(FEATURE_KEYS.filter((k) => !["retail", "invoices.print_lock"].includes(k) && !k.startsWith("locked.")).every((k) => Enterprise.features[k])).toBe(true);
    // Locked example screens are for plans without the real one.
    expect(FEATURE_KEYS.filter((k) => k.startsWith("locked.")).every((k) => Basic.features[k] && !Enterprise.features[k])).toBe(true);
    expect(Object.values(DEFAULT_PLANS).every((p) => p.features.ask_geargrid && p.credits === 1000)).toBe(true);
    expect(DEFAULT_PLANS.Basic.features.retail).toBe(false);
    expect(DEFAULT_PLANS.Pro.features.retail).toBe(false);
    expect(Enterprise.features.retail).toBe(false);
  });
  it("Workforce can't be on without Maintenance, in a plan or a shop exception", () => {
    const plans = normalizePlans({ Basic: { features: { workforce: true, maintenance: false } } });
    expect(plans.Basic.features.workforce).toBe(false);
    const shop = effectivePlan(normalizePlans({ Pro: {} }), "Pro", { features: { maintenance: false } });
    expect(shop.features.workforce).toBe(false);
  });
  it("cleans submitted plans: unknown keys go, bad limits fall back, blank means unlimited", () => {
    const plans = normalizePlans({ Basic: { price: "abc", features: { evil: true }, limits: { max_users: -4, max_equipment: "", max_locations: 2 } } });
    expect(plans.Basic.features.evil).toBeUndefined();
    expect(plans.Basic.price).toBe(5900);
    expect(plans.Basic.limits).toEqual({ max_users: 3, max_equipment: null, max_locations: 2 });
  });
  it("a shop's exceptions beat its tier, and only real keys count", () => {
    const plans = normalizePlans({});
    const shop = effectivePlan(plans, "Basic", { features: { maintenance: true, nope: true, messages: false }, limits: { max_users: 10, max_equipment: null, max_locations: "x" } });
    expect(shop.features).toMatchObject({ maintenance: true, messages: false });
    expect(shop.features.nope).toBeUndefined();
    expect(shop.limits).toEqual({ max_equipment: null, max_users: 10, max_locations: 1 });
    expect(normalizeOverrides(undefined)).toEqual({ features: {}, limits: {} });
  });
  it("an unknown tier gets Basic, never everything", () => {
    expect(effectivePlan(normalizePlans({}), "Gold", {}).tier).toBe("Basic");
  });
});

describe("saving plans", () => {
  const edited = () => {
    const plans = normalizePlans({});
    plans.Basic.features.maintenance = true;
    return plans;
  };
  it("saves, and shops see it on their next request", async () => {
    expect((await getTenantPlan("shop")).features.maintenance).toBe(false);
    const res = await savePlans({ plans: edited(), version: 0 });
    expect(res.version).toBe(1);
    expect((await getTenantPlan("shop")).features.maintenance).toBe(true);
  });
  it("a save from an out-of-date screen is refused", async () => {
    await savePlans({ plans: edited(), version: 0 });
    await expect(savePlans({ plans: edited(), version: 0 })).rejects.toMatchObject({ statusCode: 409 });
    expect(master.upsert).toHaveBeenCalledTimes(1);
  });
  it("features added after a save start at their default", async () => {
    master.config = { version: 3, plans: { Basic: { features: { maintenance: true } } } };
    const { plans, version } = await getPlansForEditor();
    expect(version).toBe(3);
    expect(plans.Basic.features.maintenance).toBe(true);
    expect(plans.Basic.features["accounting.invoices"]).toBe(true);
    expect(plans.Pro.features.maintenance).toBe(true);
  });
  it("reads JSON stored as text", async () => {
    master.config = JSON.stringify({ version: 2, plans: {} });
    expect((await getPlansForEditor()).version).toBe(2);
  });
});

describe("checks on requests", () => {
  it("blocks what the plan leaves out, admins included", async () => {
    expect((await run(requireFeature("maintenance"), {}))?.statusCode).toBe(403);
    expect(await run(requireFeature("accounting.invoices"), {})).toBeUndefined();
  });
  it("Enterprise passes everything", async () => {
    master.tenant = { tier: "Enterprise", feature_flags: "{}" };
    expect(await run(requireFeature("maintenance"), {})).toBeUndefined();
    usage.machines = 100000;
    expect(await run(enforceLimit("max_equipment"), {})).toBeUndefined();
  });
  it("if the plan can't be read the shop keeps working", async () => {
    master.fail = true;
    expect(await run(requireFeature("maintenance"), {})).toBeUndefined();
    master.fail = false;
    clearPlanCache();
    master.tenant = null;
    expect(await run(requireFeature("maintenance"), {})).toBeUndefined();
  });
  it("limits stop adding at the limit, never editing", async () => {
    usage.machines = 199;
    expect(await run(enforceLimit("max_equipment"), {})).toBeUndefined();
    usage.machines = 200;
    expect((await run(enforceLimit("max_equipment"), {}))?.statusCode).toBe(403);
    expect(await run(enforceLimit("max_equipment", () => 0), {})).toBeUndefined();
    expect(await run(enforceLimit("max_equipment", () => -1), {})).toBeUndefined();
  });
  it("a shop's own exception lifts a limit", async () => {
    master.tenant = { tier: "Basic", feature_flags: { plan_overrides: { limits: { max_users: 10 } } } };
    usage.users = 5;
    expect(await run(enforceLimit("max_users"), {})).toBeUndefined();
  });
  it("damaged returns need Maintenance; good returns never do", async () => {
    const damaged = { body: { lines_returned: [{ good_qty: 1, defective_qty: "1" }] } };
    expect((await run(refuseDamagedWithoutMaintenance, damaged))?.statusCode).toBe(403);
    expect(await run(refuseDamagedWithoutMaintenance, { body: { lines_returned: [{ good_qty: 2, defective_qty: 0 }] } })).toBeUndefined();
    master.tenant = { tier: "Pro", feature_flags: {} };
    clearPlanCache();
    expect(await run(refuseDamagedWithoutMaintenance, damaged)).toBeUndefined();
  });
});

describe("imports under the limit", () => {
  it("existing machines still update; new ones stop at the limit", async () => {
    usage.machines = 199;
    const models = {
      Equipment: { count: async () => 199, findAll: async () => [{ serial_number: "EQ-1" }] },
    };
    const { allowed, refused } = await capImportedMachines(models, "shop", [
      { serial_number: "eq-1", equipment_name: "old" },
      { serial_number: "EQ-2", equipment_name: "new one" },
      { serial_number: "EQ-3", equipment_name: "new two" },
    ]);
    expect(allowed.map((r) => r.equipment_name)).toEqual(["old", "new one"]);
    expect(refused.map((r) => r.equipment_name)).toEqual(["new two"]);
  });
});

describe("parts of a bill", () => {
  const off = (...keys) => {
    master.tenant = { tier: "Basic", feature_flags: { plan_overrides: { features: Object.fromEntries(keys.map((k) => [k, false])) } } };
  };
  const full = {
    fees: { discount: 100, transport: 200 }, hardware_items: [{ name: "Nails", amount: 50 }], issued_date: "2026-12-01",
    held_document_type: "nic", borrowed_on_behalf_of_customer_id: 4,
  };
  it("new switches start on in every tier, and a stored plan without them gets them on", () => {
    const added = FEATURE_KEYS.filter((k) => (/^(invoices|customers|settings)\./.test(k) && k !== "invoices.print_lock") || k === "activity");
    expect(added.length).toBeGreaterThan(20);
    const stored = normalizePlans({ Basic: { features: { messages: false } } });
    for (const tier of ["Basic", "Pro", "Enterprise"]) expect(added.filter((k) => !stored[tier].features[k])).toEqual([]);
  });
  it("a bill may use everything that is on", async () => {
    expect(await run(refuseOffBillParts, { body: full })).toBeUndefined();
  });
  it.each([
    ["invoices.discount", { fees: { discount: 100 } }],
    ["invoices.discount", { discount_amount: 5 }],
    ["invoices.transport", { fees: { transport: 200 } }],
    ["invoices.hardware", { hardware_items: [{ name: "Nails", amount: 50 }] }],
    ["invoices.bill_date", { issued_date: "2026-12-01" }],
    ["invoices.on_behalf", { borrowed_on_behalf_of_customer_id: 4 }],
  ])("refuses a new bill using %s when it is off", async (key, body) => {
    off(key);
    expect((await run(refuseOffBillParts, { body }))?.statusCode).toBe(403);
    expect(await run(refuseOffBillParts, { body: { fees: { discount: 0, transport: 0 }, hardware_items: [], held_document_type: null } })).toBeUndefined();
  });
  it("keeps no ID when that is off, even when the bill doesn't say, and still makes the bill", async () => {
    off("invoices.held_id");
    for (const body of [{ held_document_type: "nic" }, {}]) {
      const req = { user: { tenantDbName: "shop" }, body };
      const next = vi.fn();
      await refuseOffBillParts(req, {}, next);
      expect(next.mock.calls[0][0]).toBeUndefined();
      expect(req.body.held_document_type).toBeNull();
    }
  });
  it("refuses a discount while settling when discounts are off", async () => {
    off("invoices.discount");
    expect((await run(refuseOffSettlementParts, { body: { discounts: [{ invoice_id: 1, pct: 10 }] } }))?.statusCode).toBe(403);
    expect(await run(refuseOffSettlementParts, { body: { discounts: [] } })).toBeUndefined();
  });
  it("reading the card goes off with the ID photos", () => {
    expect(effectivePlan(normalizePlans({}), "Basic", { features: { "customers.id_photos": false } }).features["customers.id_reading"]).toBe(false);
  });
  it("every key is checked by the server, or is one that only changes the screen", () => {
    const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? files(`${dir}/${f.name}`) : [`${dir}/${f.name}`]));
    const code = files("src").filter((f) => f.endsWith(".js") && !f.endsWith("planCatalog.js")).map((f) => readFileSync(f, "utf8")).join("\n");
    const screenOnly = ["invoices.price_slip", "settings.festive", "settings.gee", ...FEATURE_KEYS.filter((k) => k.startsWith("locked.")), "dashboard.revenue_by_tier", "dashboard.revenue_kpi", "dashboard.net_profit_kpi", "dashboard.active_rentals_kpi", "dashboard.revenue_trend_chart", "dashboard.expense_trend_chart", "dashboard.outstanding_debt_kpi"];
    expect(FEATURE_KEYS.filter((k) => !code.includes(`"${k}"`) && !screenOnly.includes(k))).toEqual([]);
  });
});

describe("a printed or paid bill is locked on the Basic plan", () => {
  const bill = (id = "7", user = {}) => ({ params: { id }, user: { tenantDbName: "shop", ...user } });
  const tier = (t, features = {}) => {
    clearPlanCache();
    master.tenant = { tier: t, feature_flags: { plan_overrides: { features } } };
  };

  it("is on for Basic only, also when the saved plans are older than the rule", () => {
    const stored = normalizePlans({ Basic: { features: { messages: false } }, Pro: { features: {} }, Enterprise: { features: {} } });
    expect(["Basic", "Pro", "Enterprise"].map((t) => stored[t].features["invoices.print_lock"])).toEqual([true, false, false]);
  });
  it("leaves a bill alone until it is printed, then refuses", async () => {
    expect(await run(refuseOnceLocked, bill())).toBeUndefined();
    usage.prints = 1;
    expect((await run(refuseOnceLocked, bill()))?.statusCode).toBe(403);
    expect(await run(refuseOnceLocked, bill("8"))).toBeUndefined();
  });
  it("locks as soon as money is taken, printed or not", async () => {
    usage.paid = 1;
    expect((await run(refuseOnceLocked, bill()))?.statusCode).toBe(403);
    expect((await run(refuseSettlementUndo, bill()))?.statusCode).toBe(403);
    expect(await run(refuseSettlementUndo, bill("7", { isImpersonation: true }))).toBeUndefined();
    tier("Enterprise");
    expect(await run(refuseOnceLocked, bill())).toBeUndefined();
    expect(await run(refuseSettlementUndo, bill())).toBeUndefined();
  });
  it("doesn't touch other plans, and can be switched per shop", async () => {
    usage.prints = 1;
    for (const t of ["Pro", "Enterprise"]) {
      tier(t);
      expect(await run(refuseOnceLocked, bill())).toBeUndefined();
    }
    tier("Enterprise", { "invoices.print_lock": true });
    expect((await run(refuseOnceLocked, bill()))?.statusCode).toBe(403);
    tier("Basic", { "invoices.print_lock": false });
    expect(await run(refuseOnceLocked, bill())).toBeUndefined();
  });
  it("lets GearGrid support put a mistake right", async () => {
    usage.prints = 1;
    expect(await run(refuseOnceLocked, bill("7", { isImpersonation: true }))).toBeUndefined();
  });
  it("guards deleting a bill and cancelling a payment", () => {
    const routes = readFileSync("src/routes/invoiceRoutes.js", "utf8").split("\n").filter((l) => l.includes("refuseOnceLocked,") && l.startsWith("router."));
    expect(routes.map((l) => l.match(/invoiceController\.(\w+)/)[1])).toEqual(["deleteInvoice", "cancelPayment"]);
  });
});
