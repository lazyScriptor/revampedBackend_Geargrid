// Ask GearGrid against a real MySQL: the credit rules only mean something with real row locks.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

const shops = vi.hoisted(() => new Map());
vi.mock("../../src/config/database.js", () => ({
  masterSequelize: {},
  getTenantConnection: async (dbName) => shops.get(dbName),
  getCachedTenantConnection: (dbName) => shops.get(dbName),
}));

import { initMasterModels } from "../../src/models/master/index.js";
import { initTenantModels } from "../../src/models/index.js";
import { clearPlanCache } from "../../src/services/planService.js";
import * as ask from "../../src/services/askService.js";
import askRoutes from "../../src/routes/askRoutes.js";
import errorHandler from "../../src/middlewares/errorHandler.js";
import * as migration from "../../migrations/master/20270102000100-ask-geargrid.js";

process.env.JWT_SECRET ||= "ask-test-secret";

describe.skipIf(!DB_URL)("Ask GearGrid", () => {
  let master, models, ownerConn, otherConn;
  const owner = { db_name: "ask_shop_one" };
  const other = { db_name: "ask_shop_two" };
  const users = {};
  let keys = 0;
  const key = () => `test-key-${++keys}-${Date.now()}`;

  /** An empty database, whatever an earlier run left in it. */
  const freshDb = async (suffix) => {
    const conn = await openTestDb(suffix);
    const name = conn.getDatabaseName();
    await conn.query(`DROP DATABASE \`${name}\``);
    await conn.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4`);
    await conn.close();
    return openTestDb(suffix);
  };

  const addShop = async (shop, id, conn) => {
    shops.set(shop.db_name, conn);
    const t = initTenantModels(conn);
    await conn.sync();
    const admin = await t.Role.create({ role_name: "Admin", hierarchy_level: 100 });
    const cashier = await t.Role.create({ role_name: "Cashier", hierarchy_level: 10 });
    const make = async (name, role) => {
      const user = await t.User.create({ username: name, email: `${name}@example.test`, password_hash: "x", first_name: name, last_name: "T", nic_no: name, language: "en" });
      await user.addRole(role);
      return user.user_id;
    };
    users[id] = { admin: await make(`${id}_admin`, admin), staff: await make(`${id}_staff`, cashier), staff2: await make(`${id}_staff2`, cashier) };
    await models.Tenant.create({ tenant_id: id, db_name: shop.db_name, db_user: "u", encrypted_db_pass: "p", display_name: `Shop ${id}`, tier: "Basic", default_language: "en", feature_flags: {} });
  };

  beforeAll(async () => {
    master = await freshDb("ask_master");
    models = initMasterModels(master);
    // The shop tables the console and the plan read, then this feature's own from its migration.
    for (const m of [models.Tenant, models.PlatformConfig, models.SuperAdmin, models.AuditLog]) await m.sync();
    await models.SuperAdmin.create({ super_admin_id: 1, email: "console@example.test", password_hash: "x", display_name: "Console" });
    await migration.up({ context: master.getQueryInterface() });
    ownerConn = await freshDb("ask_shop1");
    otherConn = await freshDb("ask_shop2");
    await addShop(owner, "one", ownerConn);
    await addShop(other, "two", otherConn);
  }, 120000);

  afterAll(async () => {
    await Promise.all([master, ownerConn, otherConn].map((c) => c?.close()));
  });

  beforeEach(async () => {
    for (const m of [models.AskCreditEntry, models.AskQuestion, models.AskShop, models.PlatformConfig]) await m.destroy({ where: {} });
    await models.Tenant.update({ feature_flags: {}, tier: "Basic" }, { where: {} });
    clearPlanCache();
  });

  const mine = (more = {}) => ({ dbName: owner.db_name, userId: users.one.admin, key: key(), ...more });
  const question = (kind = "check", more = {}) => ({ input: { kind, body: "Why is my stock wrong?" }, ...more });
  const balance = async (now) => (await ask.getShopAsk({ dbName: owner.db_name, userId: users.one.admin, now })).balance;
  const setCredits = async (credits) => {
    await models.Tenant.update({ feature_flags: { plan_overrides: { credits } } }, { where: { tenant_id: "one" } });
    clearPlanCache();
  };

  it("starts each month with the plan's credits, and reserves on send", async () => {
    expect(await balance()).toMatchObject({ allowance: 1000, left: 1000, held: 0, used: 0 });
    const sent = await ask.sendQuestion(mine(question("check")));
    expect(sent.question).toMatchObject({ status: "waiting", cost: 50 });
    expect(sent.balance).toMatchObject({ left: 950, held: 50, used: 0 });
  });

  it("charges on answer, and the price on the question survives a price change", async () => {
    const { question: q } = await ask.sendQuestion(mine(question("report")));
    const settings = await ask.getSettings();
    await ask.saveSettings({ version: settings.version, kinds: settings.kinds.map((k) => ({ ...k, cost: 999 })) }, 1);
    await ask.answerQuestion({ superAdminId: 1, questionId: q.id, answer: "Here it is." });
    expect(await balance()).toMatchObject({ left: 850, held: 0, used: 150 });
    const types = (await models.AskCreditEntry.findAll({ order: [["entry_id", "ASC"]], raw: true })).map((e) => [e.type, e.amount]);
    expect(types).toEqual([["allowance", 1000], ["reserve", -150], ["charge", 0]]);
    await expect(ask.declineQuestion({ superAdminId: 1, questionId: q.id })).rejects.toThrow("already finished");
    // The shop hears about it through its own bell.
    const notices = await initTenantModels(ownerConn).Notification.findAll({ raw: true });
    expect(notices.at(-1)).toMatchObject({ user_id: users.one.admin, category: "ask_geargrid" });
    expect(await models.AuditLog.count({ where: { action: "ASK_ANSWERED", target_tenant_id: "one" } })).toBe(1);
  });

  it("gives the credits back on decline and on cancel", async () => {
    const a = await ask.sendQuestion(mine(question("job")));
    const b = await ask.sendQuestion(mine(question("check")));
    await ask.declineQuestion({ superAdminId: 1, questionId: a.question.id, reason: "Not something we can do." });
    await ask.cancelQuestion({ dbName: owner.db_name, userId: users.one.admin, questionId: b.question.id });
    expect(await balance()).toMatchObject({ left: 1000, held: 0, used: 0 });
    await expect(ask.cancelQuestion({ dbName: owner.db_name, userId: users.one.admin, questionId: a.question.id })).rejects.toThrow("already finished");
  });

  it("two sends at once can't spend the same credits", async () => {
    await setCredits(60);
    const results = await Promise.allSettled([
      ask.sendQuestion(mine(question("check"))),
      ask.sendQuestion(mine(question("check", { userId: users.one.staff }))),
      ask.sendQuestion(mine(question("check", { userId: users.one.staff2 }))),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected").reason.code).toBe("not_enough_credits");
    expect(await balance()).toMatchObject({ left: 10, held: 50 });
    // Free kinds still go with nothing left to pay with.
    await expect(ask.sendQuestion(mine(question("fault")))).resolves.toMatchObject({ question: { cost: 0 } });
  });

  it("a double press sends once", async () => {
    const same = mine(question("check"));
    const [a, b] = await Promise.all([ask.sendQuestion(same), ask.sendQuestion(same)]);
    expect(a.question.id).toBe(b.question.id);
    expect([a.repeated, b.repeated].sort()).toEqual([false, true]);
    expect(await models.AskQuestion.count()).toBe(1);
    expect(await balance()).toMatchObject({ left: 950 });
  });

  it("the month turns at midnight in the shop's time, and nothing carries over", async () => {
    const lastMinute = new Date("2027-01-31T18:29:00Z"); // 23:59 on 31 January in Colombo
    const firstMinute = new Date("2027-01-31T18:31:00Z"); // 00:01 on 1 February
    expect(ask.monthIn("Asia/Colombo", lastMinute)).toBe("2027-01");
    expect(ask.monthIn("Asia/Colombo", firstMinute)).toBe("2027-02");
    const january = await ask.sendQuestion(mine(question("job", { now: lastMinute })));
    expect(january.balance).toMatchObject({ month: "2027-01", left: 750 });
    expect(await balance(firstMinute)).toMatchObject({ month: "2027-02", left: 1000, held: 0 });
    // Turned down in February, the credits go back to January, where they came from.
    await ask.declineQuestion({ superAdminId: 1, questionId: january.question.id });
    expect(await balance(firstMinute)).toMatchObject({ left: 1000 });
    expect(await balance(lastMinute)).toMatchObject({ month: "2027-01", left: 1000 });
  });

  it("a changed monthly amount and extra credits both show in the ledger", async () => {
    await ask.sendQuestion(mine(question("report")));
    await setCredits(2000);
    expect(await balance()).toMatchObject({ allowance: 2000, left: 1850 });
    await ask.grantCredits({ superAdminId: 1, tenantId: "one", amount: 100, reason: "Sorry for the delay" });
    expect(await balance()).toMatchObject({ extra: 100, left: 1950 });
    const view = await ask.creditsForShop({ tenantId: "one" });
    expect(view.history.map((h) => h.type)).toEqual(["grant", "allowance", "reserve", "allowance"]);
    await expect(ask.grantCredits({ superAdminId: 1, tenantId: "one", amount: 5, reason: " " })).rejects.toThrow("why");
  });

  it("GearGrid's own questions inside a shop cost nothing, and don't clear the shop's new mark", async () => {
    const { question: q } = await ask.sendQuestion(mine(question("job", { support: true })));
    expect(q.cost).toBe(0);
    expect(await models.AskCreditEntry.count({ where: { type: "reserve" } })).toBe(0);
    await ask.answerQuestion({ superAdminId: 1, questionId: q.id, answer: "Done" });
    await ask.markSeen({ dbName: owner.db_name, userId: users.one.admin, support: true });
    expect((await ask.getShopAsk({ dbName: owner.db_name, userId: users.one.admin })).unread).toBe(1);
    await ask.markSeen({ dbName: owner.db_name, userId: users.one.admin });
    expect((await ask.getShopAsk({ dbName: owner.db_name, userId: users.one.admin })).unread).toBe(0);
  });

  it("one free follow-up on an answered question", async () => {
    const { question: q } = await ask.sendQuestion(mine(question("check")));
    const follow = () => ask.sendFollowUp(mine({ questionId: q.id, input: { body: "And the drills?" } }));
    await expect(follow()).rejects.toThrow("answered question");
    await ask.answerQuestion({ superAdminId: 1, questionId: q.id, answer: "Count them." });
    const first = await follow();
    expect(first.question).toMatchObject({ cost: 0, follow_up_of: q.id, kind: "check" });
    await expect(follow()).rejects.toThrow("already used");
    const console = await ask.listForConsole({ filter: "waiting" });
    expect(console.questions[0].parent).toEqual({ body: "Why is my stock wrong?", answer: "Count them." });
  });

  it("asks for an upgrade once while one is open", async () => {
    const first = await ask.requestUpgrade({ dbName: owner.db_name, userId: users.one.admin, input: { topic: "cash_locker" } });
    const second = await ask.requestUpgrade({ dbName: owner.db_name, userId: users.one.admin, input: { topic: "maintenance" } });
    expect(first.already).toBe(false);
    expect(second).toMatchObject({ already: true, question: { id: first.question.id, cost: 0 } });
    expect((await ask.listForConsole({ filter: "upgrades" })).total).toBe(1);
    await expect(ask.requestUpgrade({ dbName: owner.db_name, userId: users.one.staff })).rejects.toThrow("admin");
  });

  describe("over HTTP", () => {
    const app = express();
    app.use(express.json());
    app.use("/api/ask", askRoutes);
    app.use(errorHandler);
    const as = (shop, userId) => {
      const token = jwt.sign({ userId, tenantDbName: shop.db_name }, process.env.JWT_SECRET);
      const auth = (r) => r.set("Authorization", `Bearer ${token}`);
      return {
        list: () => auth(request(app).get("/api/ask")),
        post: (url, body = {}) => auth(request(app).post(`/api/ask${url}`)).set("Idempotency-Key", key()).send(body),
        put: (url, body) => auth(request(app).put(`/api/ask${url}`)).send(body),
      };
    };
    const body = { kind: "check", body: "A question" };

    it("one shop can't see or touch another's questions, whatever the body says", async () => {
      const sent = await as(owner, users.one.admin).post("/questions", { ...body, tenant_id: "two" });
      expect(sent.status).toBe(201);
      const id = sent.body.data.question.id;
      expect((await as(other, users.two.admin).list()).body.data.questions).toEqual([]);
      expect((await as(other, users.two.admin).post(`/questions/${id}/cancel`)).status).toBe(404);
      await ask.answerQuestion({ superAdminId: 1, questionId: id, answer: "Yes" });
      expect((await as(other, users.two.admin).post(`/questions/${id}/follow-up`, { body: "Peek" })).status).toBe(404);
      expect((await models.AskQuestion.findByPk(id)).tenant_id).toBe("one");
    });

    it("staff see their own, the admin sees all and can stop staff asking", async () => {
      await as(owner, users.one.admin).post("/questions", body);
      await as(owner, users.one.staff).post("/questions", body);
      expect((await as(owner, users.one.staff).list()).body.data.questions).toHaveLength(1);
      expect((await as(owner, users.one.admin).list()).body.data.questions).toHaveLength(2);
      expect((await as(owner, users.one.staff).put("/staff", { staff_can_ask: false })).status).toBe(403);
      expect((await as(owner, users.one.admin).put("/staff", { staff_can_ask: false })).status).toBe(200);
      expect((await as(owner, users.one.staff).post("/questions", body)).status).toBe(403);
      expect((await as(owner, users.one.staff).list()).body.data.can_ask).toBe(false);
      expect((await as(owner, users.one.admin).post("/questions", body)).status).toBe(201);
    });

    it("a plan without it refuses a question, and a changed price is said out loud", async () => {
      const stale = await as(owner, users.one.admin).post("/questions", { ...body, expected_cost: 5 });
      expect([stale.status, stale.body.code]).toEqual([409, "price_changed"]);
      await models.Tenant.update({ feature_flags: { plan_overrides: { features: { ask_geargrid: false } } } }, { where: { tenant_id: "one" } });
      clearPlanCache();
      expect((await as(owner, users.one.admin).post("/questions", body)).status).toBe(403);
      expect((await as(owner, users.one.admin).list()).body.data.enabled).toBe(false);
    });
  });

  it("the migration can be undone and run again", async () => {
    const qi = master.getQueryInterface();
    await migration.down({ context: qi });
    expect(await qi.showAllTables()).not.toContain("ASK_QUESTIONS");
    await migration.up({ context: qi });
    await migration.up({ context: qi });
    expect(await qi.showAllTables()).toContain("ASK_CREDIT_LEDGER");
  });
});
