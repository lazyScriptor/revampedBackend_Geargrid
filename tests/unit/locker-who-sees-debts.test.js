import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/services/lockerCashService.js", () => ({ listTiles: vi.fn(async () => []) }));
vi.mock("../../src/config/database.js", () => ({ getCachedTenantConnection: () => ({}), masterSequelize: {} }));
vi.mock("../../src/models/index.js", () => ({ initTenantModels: () => ({}) }));
import * as cash from "../../src/services/lockerCashService.js";
import { listTiles } from "../../src/controllers/cashLockerController.js";

const open = async (permissions) => {
  const res = { status: vi.fn(() => res), json: vi.fn() };
  const req = { user: { userId: 1, tenantDbName: "t" }, effectivePermissions: permissions };
  await listTiles(req, res, (err) => { throw err; });
  await vi.waitFor(() => expect(cash.listTiles).toHaveBeenCalled());
  return cash.listTiles.mock.calls[0][1].canManage;
};

describe("who is sent people's debts", () => {
  beforeEach(() => vi.clearAllMocks());
  it("administrators (wildcard) and locker managers are; counting staff are not", async () => {
    expect(await open(new Set(["*"]))).toBe(true);
    cash.listTiles.mockClear();
    expect(await open(new Set(["locker:manage"]))).toBe(true);
    cash.listTiles.mockClear();
    expect(await open(new Set(["locker:count"]))).toBe(false);
    cash.listTiles.mockClear();
    expect(await open(undefined)).toBe(false);
  });
});
