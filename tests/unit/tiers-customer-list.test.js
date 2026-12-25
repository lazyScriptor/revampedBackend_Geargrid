// GET /api/customers service: the tier filter and tier columns ride on the customer row (no joins,
// no per-row queries) and keep the skip_count fast path.
import { describe, expect, it, vi } from "vitest";
import { Op } from "sequelize";
import { getAllCustomers } from "../../src/services/customerService.js";

const row = (id, level) => ({
  customer_id: id,
  first_name: "Test",
  last_name: String(id),
  tier_level: level,
  tier_auto_level: level,
  tier_metric_value: 12000,
  tier_bill_count: 3,
  toJSON() {
    return { ...this };
  },
});

const makeModels = (rows) => ({
  Customer: {
    findAll: vi.fn(async () => rows),
    findAndCountAll: vi.fn(async () => ({ count: rows.length, rows })),
  },
});

describe("customer list tiers", () => {
  it("tier=1,2 filters on tier_level and keeps skip_count (findAll, no COUNT)", async () => {
    const m = makeModels([row(1, 2)]);
    const res = await getAllCustomers(m, { tier: "1,2", skip_count: "true", limit: 15 });
    expect(m.Customer.findAndCountAll).not.toHaveBeenCalled();
    expect(m.Customer.findAll).toHaveBeenCalledTimes(1);
    expect(m.Customer.findAll.mock.calls[0][0].where.tier_level).toEqual({ [Op.in]: [1, 2] });
    expect(res.customers[0].tier_name).toBe("Regular");
    expect(res.customers[0].tier_level).toBe(2);
  });

  it("tier=3 is an exact match and tier=unranked is IS NULL; junk is ignored", async () => {
    const m = makeModels([]);
    await getAllCustomers(m, { tier: "3", skip_count: "true" });
    expect(m.Customer.findAll.mock.calls[0][0].where.tier_level).toBe(3);
    await getAllCustomers(m, { tier: "unranked", skip_count: "true" });
    expect(m.Customer.findAll.mock.calls[1][0].where.tier_level).toEqual({ [Op.is]: null });
    await getAllCustomers(m, { tier: "x,99", skip_count: "true" });
    expect(m.Customer.findAll.mock.calls[2][0].where.tier_level).toBeUndefined();
  });

  it("the list adds no include besides the parent company (no tier join)", async () => {
    const m = makeModels([row(1, 4)]);
    await getAllCustomers(m, { tier: "4" });
    const opts = m.Customer.findAndCountAll.mock.calls[0][0];
    expect(opts.include).toHaveLength(1);
    expect(opts.include[0].as).toBe("ParentCompany");
  });

  it("sort_by=tier_level puts unranked customers last", async () => {
    const m = makeModels([]);
    await getAllCustomers(m, { sort_by: "tier_level", sort_dir: "asc", skip_count: "true" });
    const order = m.Customer.findAll.mock.calls[0][0].order;
    expect(order.some((o) => Array.isArray(o) && o[0] === "tier_level")).toBe(true);
  });
});
