// The permissions rebuild on a REAL MySQL: the catalogue sync (run twice), what the migration
// grants, the matrix reply, override precedence, saving a person's overrides, role protections and
// the solo-administrator guard. Skipped unless GG_TEST_MYSQL_URL is set (see mysqlTestDb.js).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { initTenantModels } from "../../src/models/index.js";
import { PERMISSION_CATALOG } from "../../src/config/permissionCatalog.js";
import * as pm from "../../src/services/permissionManagementService.js";
import * as roleService from "../../src/services/roleService.js";
import * as userService from "../../src/services/userService.js";
import { syncPermissionCatalog } from "../../migrations/lib/permissionSync.js";
import { up as catalogueMigration } from "../../migrations/tenant/20261212100000-permission-catalogue.js";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

describe.skipIf(!DB_URL)("permissions on real MySQL", () => {
  let sequelize;
  let m;
  let qi;
  const id = {};
  const pid = (code) => m.Permission.findOne({ where: { permission_code: code } }).then((p) => p.permission_id);
  const mkUser = (name, roles) =>
    m.User.create({ username: name, email: `${name}@x.test`, password_hash: "x", first_name: name, last_name: "T", nic_no: `N-${name}`, is_active: true }).then(async (u) => {
      await u.setRoles(roles);
      return u;
    });
  const withRoles = (userId) =>
    m.User.findByPk(userId, { include: [{ model: m.Role, include: [{ model: m.Permission, through: { attributes: [] } }] }] });

  beforeAll(async () => {
    sequelize = await openTestDb("perms");
    m = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 1");
    qi = sequelize.getQueryInterface();

    // a shop as it was before the rebuild: a few old codes with old text, one code the catalogue lacks
    for (const [code, mod] of [["invoice:view", "Invoices"], ["invoice:edit", "Invoices"], ["customer:view", "Customers"], ["old:thing", "Legacy"]]) {
      await m.Permission.create({ permission_code: code, module_name: mod, description: "old text" });
    }
    id.admin = (await m.Role.create({ role_name: "Admin", hierarchy_level: 100 })).role_id;
    id.cashier = (await m.Role.create({ role_name: "Cashier", hierarchy_level: 10 })).role_id;
    id.editor = (await m.Role.create({ role_name: "Editor", hierarchy_level: 10 })).role_id;
    id.empty = (await m.Role.create({ role_name: "Nobody", hierarchy_level: 10 })).role_id;
    const grant = async (role, codes) => (await m.Role.findByPk(role)).setPermissions(await Promise.all(codes.map(pid)));
    await grant(id.cashier, ["invoice:view", "customer:view"]);
    await grant(id.editor, ["invoice:view", "invoice:edit"]);
    await grant(id.admin, ["invoice:view"]);
  });
  afterAll(async () => {
    await sequelize?.close();
  });

  it("the migration adds every catalogue code, updates the text, and a second run changes nothing", async () => {
    await catalogueMigration({ context: qi });
    const count = async () => (await m.Permission.count());
    const first = await count();
    expect(first).toBe(PERMISSION_CATALOG.length + 1); // + old:thing, kept
    const view = await m.Permission.findOne({ where: { permission_code: "invoice:view" } });
    expect(view.module_name).toBe("Bills & POS");
    expect(view.description).not.toBe("old text");

    const snapshot = async () => JSON.stringify(await sequelize.query("SELECT role_id, permission_id FROM ROLE_PERMISSIONs ORDER BY 1,2", { type: "SELECT" }));
    const before = await snapshot();
    const again = await syncPermissionCatalog(sequelize);
    await catalogueMigration({ context: qi });
    expect(again.inserted).toEqual([]);
    expect(again.updated).toBe(0);
    expect(again.adminGrants).toBe(0);
    expect(await count()).toBe(first);
    expect(await snapshot()).toBe(before);
  });

  it("gives Admin everything, hands the signature codes only to holders of the matching bill codes, and nothing else", async () => {
    const codesOf = async (roleId) => (await (await m.Role.findByPk(roleId)).getPermissions()).map((p) => p.permission_code);
    expect((await codesOf(id.admin)).length).toBe(PERMISSION_CATALOG.length + 1);
    expect((await codesOf(id.cashier)).sort()).toEqual(["customer:view", "invoice:signature:view", "invoice:view"].sort());
    expect((await codesOf(id.editor)).sort()).toEqual(["invoice:edit", "invoice:signature:request", "invoice:signature:view", "invoice:view"].sort());
    expect(await codesOf(id.empty)).toEqual([]);
  });

  it("the matrix reply carries catalogue order, groups, both languages, risk flags, presets and user counts", async () => {
    const u = await mkUser("counted", [id.cashier]);
    const matrix = await pm.getPermissionMatrix(m);
    const orderIdx = (code) => matrix.permissions.findIndex((p) => p.permission_code === code);
    expect(orderIdx("invoice:view")).toBeLessThan(orderIdx("customer:view"));
    const del = matrix.permissions.find((p) => p.permission_code === "invoice:delete:any");
    expect(del).toMatchObject({ group: "bills", risk: true, label_si: expect.any(String), description_en: expect.any(String) });
    const other = matrix.permissions.find((p) => p.permission_code === "old:thing");
    expect(other.group).toBe("other");
    expect(matrix.groups.map((g) => g.key)).toContain("other");
    expect(matrix.roles.find((r) => r.role_id === id.admin).is_admin).toBe(true);
    expect(matrix.roles.find((r) => r.role_id === id.cashier).user_count).toBe(1);
    expect(matrix.presets.map((p) => p.key)).toContain("cashier");
    await u.destroy();
  });

  it("person overrides: allow adds, deny beats the role, follow-the-role removes the override", async () => {
    const u = await mkUser("pat", [id.cashier]);
    const has = async (code) => userService.userHasPermission(m, await withRoles(u.user_id), code);
    const effective = async () => (await pm.getUserEffectivePermissions(m, u.user_id)).map((p) => p.permission_code);
    expect(await has("invoice:view")).toBe(true);
    expect(await has("invoice:edit")).toBe(false);

    await pm.applyUserOverrides(m, u.user_id, [
      { permissionId: await pid("invoice:edit"), grantType: "grant" },
      { permissionId: await pid("invoice:view"), grantType: "revoke" },
    ]);
    expect(await has("invoice:edit")).toBe(true); // allow adds
    expect(await has("invoice:view")).toBe(false); // deny beats the role
    expect(await effective()).toContain("invoice:edit");
    expect(await effective()).not.toContain("invoice:view");

    // a deny wins even when a grant for the same code is later requested through a second role
    await u.setRoles([id.cashier, id.editor]);
    expect(await has("invoice:view")).toBe(false);

    await pm.applyUserOverrides(m, u.user_id, [{ permissionId: await pid("invoice:view"), grantType: null }]);
    expect(await has("invoice:view")).toBe(true); // follows the role again
    expect(await m.UserPermissionOverride.count({ where: { user_id: u.user_id } })).toBe(1);

    // changing a grant to a deny updates the same row
    await pm.applyUserOverrides(m, u.user_id, [{ permissionId: await pid("invoice:edit"), grantType: "revoke" }]);
    expect(await m.UserPermissionOverride.count({ where: { user_id: u.user_id } })).toBe(1);
    expect((await m.UserPermissionOverride.findOne({ where: { user_id: u.user_id } })).grant_type).toBe("revoke");
  });

  it("saving overrides is all or nothing, and bad input is refused", async () => {
    const u = await mkUser("sam", [id.cashier]);
    await expect(
      pm.applyUserOverrides(m, u.user_id, [
        { permissionId: await pid("invoice:edit"), grantType: "grant" },
        { permissionId: 999999, grantType: "grant" },
      ]),
    ).rejects.toThrow(/does not exist/);
    expect(await m.UserPermissionOverride.count({ where: { user_id: u.user_id } })).toBe(0);
    await expect(pm.applyUserOverrides(m, u.user_id, [{ permissionId: await pid("invoice:edit"), grantType: "maybe" }])).rejects.toThrow(/grant/);
    await expect(pm.setUserPermissionOverride(m, u.user_id, await pid("invoice:edit"), "maybe")).rejects.toThrow(/grant/);
  });

  it("a role's permissions can be replaced, but not the Administrator role's", async () => {
    const ids = [await pid("customer:view"), await pid("invoice:view")];
    await roleService.updateRolePermissions(m, id.empty, ids, 100);
    expect((await (await m.Role.findByPk(id.empty)).getPermissions()).length).toBe(2);
    await expect(roleService.updateRolePermissions(m, id.admin, [ids[0]], 100)).rejects.toThrow(/Administrator/);
    await expect(pm.cloneRolePermissions(m, id.cashier, id.admin)).rejects.toThrow(/Administrator/);
    expect((await (await m.Role.findByPk(id.admin)).getPermissions()).length).toBe(PERMISSION_CATALOG.length + 1);
  });

  it("solo-admin guard: the only active administrator cannot be deactivated, a second one can step aside", async () => {
    const a = await mkUser("boss", [id.admin]);
    await expect(userService.deleteUser(m, a.user_id)).rejects.toThrow(/only active administrator/);
    const b = await mkUser("boss2", [id.admin]);
    await userService.deleteUser(m, b.user_id);
    expect((await m.User.findByPk(b.user_id)).is_active).toBe(false);
    await expect(userService.deleteUser(m, a.user_id)).rejects.toThrow(/only active administrator/);
  });
});
