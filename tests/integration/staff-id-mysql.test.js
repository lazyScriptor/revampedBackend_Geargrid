// Staff with and without an ID number, against a real database.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ logins: [] }));
vi.mock("../../src/config/database.js", () => ({ masterSequelize: { query: async () => [{ tenant_id: "t1" }] } }));
vi.mock("../../src/models/master/index.js", () => ({
  initMasterModels: () => ({
    GlobalUser: {
      findOne: async ({ where }) => h.logins.find((l) => Object.entries(where).every(([k, v]) => l[k] === v)) ?? null,
      create: async (row) => h.logins.push(row),
      update: vi.fn(async (values, { where }) => Object.assign(h.logins.find((l) => l.email === where.email) ?? {}, values)),
    },
  }),
}));

const { initTenantModels } = await import("../../src/models/index.js");
const { createTechnician, createUser, updateUser } = await import("../../src/services/userService.js");
const { up: migrate } = await import("../../migrations/tenant/20270102000100-staff-id-optional.js");
const { DB_URL, openTestDb } = await import("./mysqlTestDb.js");

describe.skipIf(!DB_URL)("staff ID numbers", () => {
  let sequelize, m;
  let n = 0;
  const person = (nic_no) => ({ email: `p${++n}@x.test`, username: `p${n}`, password: "test-pass-1", first_name: "P", last_name: "T", nic_no });
  const add = (nic_no) => createUser(m, "db", person(nic_no));
  const saved = async (id) => (await m.User.findByPk(id, { raw: true })).nic_no;

  beforeAll(async () => {
    sequelize = await openTestDb("staff_id");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 1");
  }, 90000);
  beforeEach(async () => {
    await m.User.destroy({ where: {} });
    h.logins.length = 0;
  });
  afterAll(async () => sequelize?.close());

  it("any number of people can have none", async () => {
    const people = [await add(""), await add("  "), await add(undefined), await add(null), await createTechnician(m, "db", person(""))];
    for (const p of people) expect(await saved(p.user_id)).toBeNull();
  });

  it("a real number still belongs to one person, whatever the spaces or capitals", async () => {
    const first = await add(" 851234567V ");
    expect(await saved(first.user_id)).toBe("851234567V");
    await expect(add("851234567v")).rejects.toMatchObject({ statusCode: 400, message: "NIC number already registered." });
    expect(h.logins).toHaveLength(1);
  });

  it("a number can be taken off, changed and kept", async () => {
    await add("");
    const a = await add("111111111V");
    const b = await add("222222222V");
    await updateUser(m, a.user_id, { nic_no: "111111111V", first_name: "Same" });
    expect(await saved(a.user_id)).toBe("111111111V");
    await updateUser(m, a.user_id, { nic_no: "" });
    expect(await saved(a.user_id)).toBeNull();
    await updateUser(m, b.user_id, { first_name: "New" });
    expect(await saved(b.user_id)).toBe("222222222V");
    await updateUser(m, b.user_id, { nic_no: "111111111V" }); // free again
    expect(await saved(b.user_id)).toBe("111111111V");
  });

  it("changing to someone else's number is refused before the login is touched", async () => {
    await add("111111111V");
    const b = await add("222222222V");
    await expect(updateUser(m, b.user_id, { nic_no: "111111111V", email: "new@x.test" })).rejects.toMatchObject({ statusCode: 400 });
    expect(h.logins.some((l) => l.email === "new@x.test")).toBe(false);
  });

  it("the migration empties the old blanks, keeps the numbers and can run twice", async () => {
    const qi = sequelize.getQueryInterface();
    const a = await add("333333333V");
    const b = await add("");
    const indexes = (await qi.showIndex("USERS")).length;
    await sequelize.query("UPDATE USERS SET nic_no = '' WHERE user_id = ?", { replacements: [b.user_id] });
    await sequelize.query("ALTER TABLE USERS MODIFY nic_no VARCHAR(20) NOT NULL");
    await migrate({ context: qi });
    await migrate({ context: qi });
    expect((await qi.describeTable("USERS")).nic_no).toMatchObject({ allowNull: true, type: "VARCHAR(20)" });
    expect((await qi.showIndex("USERS")).length).toBe(indexes);
    expect([await saved(a.user_id), await saved(b.user_id)]).toEqual(["333333333V", null]);
    await expect(sequelize.query("UPDATE USERS SET nic_no = '333333333V' WHERE user_id = ?", { replacements: [b.user_id] })).rejects.toBeTruthy();
    await add("");
  });
});
