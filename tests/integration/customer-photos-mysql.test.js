// ID photos, other photos and "one ID, one customer", on a REAL MySQL; skipped unless GG_TEST_MYSQL_URL is set.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

const ctx = {};
vi.mock("../../src/services/pushEventService.js", async (original) => ({ ...(await original()), notifyEvent: vi.fn(async () => {}) }));
vi.mock("../../src/services/deviceService.js", async (original) => ({ ...(await original()), getDeviceStatus: async () => ({ paired: true, tenant_db_name: "geargrid_demo", operator: { user_id: ctx.userId } }) }));
vi.mock("../../src/config/database.js", async (original) => ({ ...(await original()), getCachedTenantConnection: () => ctx.sequelize }));

const { initTenantModels } = await import("../../src/models/index.js");
const customers = await import("../../src/services/customerService.js");
const svc = await import("../../src/services/customerPhotoService.js");
const equipmentPhotos = await import("../../src/services/equipmentPhotoService.js");
const { matchStoredNics } = await import("../../src/utils/nic.js");
const migration = await import("../../migrations/tenant/20261231100000-customer-photos.js");

const T = 60000;
const jpg = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`photo ${n} of a card`)]);
const id = (n) => [{ kind: "id_front", buffer: jpg(`${n}f`) }, { kind: "id_back", buffer: jpg(`${n}b`) }];

describe.skipIf(!DB_URL)("customer photos, real MySQL", () => {
  let m, dir, userId;
  const add = (nic, extra = {}) => customers.createCustomer(m, { nic_number: nic, first_name: "A", last_name: "B", phone_number: "0770000000", ...extra }, userId);
  const save = (files, extra = {}) => svc.savePhotos(m, { tenantDbName: "geargrid_demo", userId, files, ...extra });
  const filesOnDisk = () => (fs.existsSync(path.join(dir, "geargrid_demo")) ? fs.readdirSync(path.join(dir, "geargrid_demo")).length : 0);

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-cust-photos-"));
    process.env.CUSTOMER_PHOTOS_DIR = dir;
    ctx.sequelize = await openTestDb("customer_photos");
    m = initTenantModels(ctx.sequelize);
    await ctx.sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await ctx.sequelize.sync({ force: true });
    const user = await m.User.create({ username: "u", email: "u@x.test", password_hash: "x", first_name: "U", last_name: "U", nic_no: "N", is_active: true });
    userId = ctx.userId = user.user_id;
  }, T);
  afterAll(async () => {
    await ctx.sequelize?.close();
    delete process.env.CUSTOMER_PHOTOS_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the migration brings an old shop to the same tables, and can run twice", async () => {
    await migration.down({ context: ctx.sequelize.getQueryInterface() });
    // As in the shops today: the machine is required and has a foreign key.
    await ctx.sequelize.query("DROP TABLE PHOTO_REQUESTS");
    await ctx.sequelize.query("CREATE TABLE PHOTO_REQUESTS (request_id INT AUTO_INCREMENT PRIMARY KEY, equipment_id INT NOT NULL, token VARCHAR(80) NOT NULL UNIQUE, requested_by_user_id INT NOT NULL, status ENUM('PENDING','COMPLETED','EXPIRED','CANCELLED') NOT NULL DEFAULT 'PENDING', image_url VARCHAR(500), expires_at DATETIME NOT NULL, completed_at DATETIME, createdAt DATETIME NOT NULL, updatedAt DATETIME NOT NULL, FOREIGN KEY (equipment_id) REFERENCES EQUIPMENT (equipment_id) ON UPDATE CASCADE)");
    await migration.up({ context: ctx.sequelize.getQueryInterface() });
    await migration.up({ context: ctx.sequelize.getQueryInterface() });
    expect(await m.CustomerPhoto.count()).toBe(0);
    const [[column]] = await ctx.sequelize.query("SHOW COLUMNS FROM PHOTO_REQUESTS LIKE 'equipment_id'");
    expect(column.Null).toBe("YES");
  }, T);

  it("photos taken before saving become the new customer's", async () => {
    const taken = await save(id(1));
    const c = await add("853400937V", { photo_ids: taken.map((p) => p.photo_id) });
    expect((await svc.listPhotos(m, c.customer_id)).map((p) => p.kind)).toEqual(["id_front", "id_back"]);
    const file = await svc.openPhoto(m, taken[0].photo_id);
    expect(file.type).toBe("image/jpeg");
    const chunks = [];
    for await (const chunk of file.stream) chunks.push(chunk);
    expect(Buffer.concat(chunks).equals(jpg("1f"))).toBe(true);
  }, T);

  it("nobody can claim photos of another customer or another person's shots", async () => {
    const other = await save([{ kind: "other", buffer: jpg("x") }], { userId: userId + 1 });
    const taken = (await m.CustomerPhoto.findAll({ where: { kind: "id_front" } })).map((p) => p.photo_id);
    const c = await add("P1234567", { photo_ids: [...taken, ...other.map((p) => p.photo_id)] });
    expect(await svc.listPhotos(m, c.customer_id)).toEqual([]);
  }, T);

  it("refuses the same ID however it is written, also for a removed customer", async () => {
    for (const nic of ["853400937v", "85 3400937 V", "198534000937"]) await expect(add(nic)).rejects.toMatchObject({ statusCode: 409, code: "duplicate_nic", data: { name: "A B", removed: false } });
    const gone = await add("900000001V");
    await customers.deleteCustomer(m, gone.customer_id);
    await expect(add("199000000001")).rejects.toMatchObject({ data: { removed: true, customer_id: gone.customer_id } });
    expect((await customers.restoreCustomer(m, gone.customer_id)).customer_id).toBe(gone.customer_id);
    await expect(customers.updateCustomer(m, gone.customer_id, { nic_number: "198534000937" })).rejects.toMatchObject({ code: "duplicate_nic" });
    await customers.updateCustomer(m, gone.customer_id, { nic_number: "199000000001" }); // their own, the new way
  }, T);

  it("an import writes a known ID the way it is stored", async () => {
    expect((await matchStoredNics(m, [{ nic_number: "198534000937" }, { nic_number: " 911111111v" }])).map((r) => r.nic_number)).toEqual(["853400937V", "911111111V"]);
  }, T);

  it("refuses the same card photo on someone else, and the same photo for both sides", async () => {
    const c = await add("P7654321");
    const before = filesOnDisk();
    await expect(save(id(1), { customerId: c.customer_id })).rejects.toMatchObject({ code: "duplicate_photo", data: { name: "A B" } });
    await expect(save([{ kind: "id_front", buffer: jpg("s") }, { kind: "id_back", buffer: jpg("s") }])).rejects.toMatchObject({ code: "same_photo" });
    await expect(save([{ kind: "other", buffer: Buffer.from("not a photo at all") }])).rejects.toMatchObject({ statusCode: 415 });
    expect(filesOnDisk()).toBe(before);
  }, T);

  it("a new ID is shown instead of the old one, and the old photos are kept", async () => {
    const c = await add("P1111111");
    await save(id(2), { customerId: c.customer_id });
    await save([{ kind: "id_front", buffer: jpg("passport") }], { customerId: c.customer_id });
    await save([{ kind: "other", buffer: jpg("car") }, { kind: "other", buffer: jpg("face") }], { customerId: c.customer_id });
    const kinds = (await svc.listPhotos(m, c.customer_id)).map((p) => p.kind);
    expect(kinds).toEqual(["id_front", "other", "other", "other", "other"]);
  }, T);

  it("photos handed to someone already here replace their shown ID, also when only the back was taken", async () => {
    const c = await add("P2222222");
    await save(id(20), { customerId: c.customer_id });
    const [back] = await save([{ kind: "id_back", buffer: jpg("only the back") }]);
    await svc.attachPhotos(m, { customerId: c.customer_id, photoIds: [back.photo_id], userId });
    const photos = await svc.listPhotos(m, c.customer_id);
    expect(photos.filter((p) => p.kind !== "other").map((p) => p.photo_id)).toEqual([back.photo_id]);
    expect(photos).toHaveLength(3);
  }, T);

  it("the card reader gets the photos just taken, front first, and only from the person who took them", async () => {
    const taken = await save(id(30));
    const photoIds = taken.map((p) => p.photo_id).reverse();
    const got = await svc.readUnsavedIdPhotos(m, { photoIds, userId });
    expect(got.map((p) => p.buffer.equals(jpg("30f")))).toEqual([true, false]);
    expect(got[0].type).toBe("image/jpeg");
    expect(await svc.readUnsavedIdPhotos(m, { photoIds, userId: userId + 1 })).toEqual([]);
    await add("P3333333", { photo_ids: photoIds });
    expect(await svc.readUnsavedIdPhotos(m, { photoIds, userId })).toEqual([]);
  }, T);

  it("the paired phone sends both sides once; the counter then sees them", async () => {
    await expect(svc.createCustomerPhotoRequest(m, { kind: "id", userId })).rejects.toMatchObject({ code: "no_phone" });
    await m.OperatorDevice.create({ user_id: userId, device_id: "phone-1", device_label: "p" });
    const req = await svc.createCustomerPhotoRequest(m, { kind: "id", label: "New Person", userId });
    const seen = await equipmentPhotos.listPendingPhotoRequestsForDevice(null, "phone-1");
    expect(seen.pending).toMatchObject([{ token: req.token, kind: "id", label: "New Person" }]);
    await expect(equipmentPhotos.submitPhotoFromDevice(null, "phone-1", req.token, jpg("m"))).rejects.toMatchObject({ statusCode: 400 });
    // A refused photo leaves the request open, so the phone can send again.
    await expect(svc.submitCustomerPhotosFromDevice(null, "phone-1", req.token, id(1))).rejects.toMatchObject({ code: "duplicate_photo" });
    const sends = await Promise.allSettled([1, 2].map(() => svc.submitCustomerPhotosFromDevice(null, "phone-1", req.token, id(9))));
    expect(sends.map((s) => s.status).sort()).toEqual(["fulfilled", "rejected"]);
    const done = await svc.getCustomerPhotoRequest(m, { token: req.token, userId });
    expect(done.status).toBe("COMPLETED");
    const c = await add("P9999999", { photo_ids: done.photos.map((p) => p.photo_id) });
    expect((await svc.listPhotos(m, c.customer_id)).length).toBe(2);
  }, T);
});
