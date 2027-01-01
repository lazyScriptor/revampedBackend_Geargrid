// A role's own dashboard: its cards are the only ones that role has. Against a real database.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initTenantModels } from "../../src/models/index.js";
import { WIDGET_CATALOG, getConfig, syncPreferences } from "../../src/services/dashboardService.js";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

const LAYOUT = [
  { i: "open_money", x: 0, y: 0, w: 2, h: 6 },
  { i: "open_returns", x: 2, y: 0, w: 2, h: 6 },
  { i: "revenue_kpi", x: 0, y: 6, w: 1, h: 1 },
];
const CARDS = LAYOUT.map((l) => l.i).sort();

describe.skipIf(!DB_URL)("a role's dashboard", () => {
  let sequelize, m;
  const who = {};
  const config = (name) => getConfig(m, who[name].user_id, "Asia/Colombo");
  const cards = async (name) => (await config(name)).widgetCatalog.map((c) => c.widget_key).sort();
  const everything = WIDGET_CATALOG.map((c) => c.widget_key).sort();

  beforeAll(async () => {
    sequelize = await openTestDb("role_dashboard");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 1");
    const role = (role_name, hierarchy_level) => m.Role.create({ role_name, hierarchy_level, is_active: true });
    const [admin, cashier, manager] = [await role("Admin", 100), await role("Cashier", 20), await role("Manager", 50)];
    const person = async (name, ...roles) => {
      who[name] = await m.User.create({ username: name, email: `${name}@x.test`, password_hash: "x", first_name: name, last_name: "T" });
      await who[name].setRoles(roles);
    };
    await person("cashier", cashier);
    await person("owner", admin);
    await person("ownerToo", admin, cashier);
    await person("manager", manager);
    await person("both", manager, cashier);
    await m.DashboardTemplate.create({ template_name: "Cashier", role_id: cashier.role_id, layout_json: LAYOUT });
  }, 90000);
  afterAll(async () => sequelize?.close());

  it("the cashier starts with it and is offered nothing else", async () => {
    expect(await config("cashier")).toMatchObject({ source: "role_template", layout: LAYOUT });
    expect(await cards("cashier")).toEqual(CARDS);
  });

  it("their own order is kept, and a card from before is not offered again", async () => {
    const own = [LAYOUT[1], LAYOUT[0], { i: "revenue_trend_chart", x: 0, y: 9, w: 2, h: 2 }];
    await syncPreferences(m, who.cashier.user_id, { layout: own, filters: { period: 7 } });
    expect((await config("cashier")).source).toBe("user");
    expect(await cards("cashier")).toEqual(CARDS);
  });

  it("owners, and roles without one, keep every card", async () => {
    for (const name of ["owner", "ownerToo", "manager", "both"]) expect(await cards(name)).toEqual(everything);
  });

  it("switched off: every card is back", async () => {
    await m.DashboardTemplate.update({ is_active: false }, { where: {} });
    expect(await cards("cashier")).toEqual(everything);
  });
});
