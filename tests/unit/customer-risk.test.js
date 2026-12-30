import { describe, expect, it } from "vitest";
import { billStanding, callSteps, creditLimit, normalizeRiskSettings, standingOf, updateRiskSettings } from "../../src/services/customerRiskService.js";

const today = "2026-12-31";
const S = normalizeRiskSettings({});
const ago = (n) => new Date(Date.UTC(2026, 11, 31) - n * 86400000).toISOString().slice(0, 10);
const out = (days, total, paid, extra = {}) => ({ invoice_id: 1, total, paid, out_since: ago(days), planned_days: 0, issued_on: ago(days), ...extra });
const back = (days, total, paid) => ({ invoice_id: 2, total, paid, out_since: null, returned_on: ago(days), issued_on: ago(days + 5) });
const level = (bills, paidBefore = 0) => standingOf({ bills, paidBefore, billCount: 1 }, S, today).level;

describe("unpaid days", () => {
  it("counts every day out when nothing was paid", () => {
    expect(billStanding(out(20, 20000, 0), today)).toMatchObject({ unpaidDays: 20, owes: 20000, due: 20000 });
  });
  it("counts only the days not covered by what was paid", () => {
    expect(billStanding(out(40, 40000, 35000), today).unpaidDays).toBe(5);
    expect(billStanding(out(40, 40000, 40000), today)).toMatchObject({ unpaidDays: 0, due: 0 });
  });
  it("does not count days of a planned hire that have not come yet", () => {
    // 30 days agreed and billed at once, 5 days gone, nothing paid.
    expect(billStanding(out(5, 30000, 0, { planned_days: 30 }), today)).toMatchObject({ unpaidDays: 5, due: 5000, owes: 30000 });
    // First 7 days paid: nothing is late.
    expect(billStanding(out(5, 30000, 7000, { planned_days: 30 }), today)).toMatchObject({ unpaidDays: 0, due: 0 });
  });
  it("counts from the day the machine came back once it is back", () => {
    expect(billStanding(back(16, 1500, 0), today).unpaidDays).toBe(16);
    expect(billStanding(back(16, 1500, 1500), today).unpaidDays).toBe(0);
  });
  it("sees a machine past its return day", () => {
    expect(billStanding(out(10, 1000, 1000, { due_back: ago(3) }), today).lateDays).toBe(3);
  });
});

describe("the colour", () => {
  it("is green, then yellow after 14 days, then red after 30", () => {
    expect(level([back(14, 1000, 0)])).toBe("green");
    expect(level([back(15, 1000, 0)])).toBe("yellow");
    expect(level([back(30, 1000, 0)])).toBe("yellow");
    expect(level([back(31, 1000, 0)])).toBe("red");
  });
  it("stays green for a two-month hire paid every week", () => {
    expect(level([out(60, 60000, 55000)], 55000)).toBe("green");
  });
  it("is yellow over the limit, and the limit follows what they paid before", () => {
    expect([0, 4000, 20000, 60000].map((p) => creditLimit(p, S))).toEqual([2500, 2500, 10000, 15000]);
    expect(level([back(2, 3000, 0)], 4000)).toBe("yellow");
    expect(level([back(2, 6000, 0)], 20000)).toBe("green");
    expect(level([back(2, 18000, 0)], 60000)).toBe("yellow");
  });
  it("is red for a blocked customer, and says when someone is new", () => {
    expect(standingOf({ blocked: true, billCount: 2 }, S, today)).toMatchObject({ level: "red", reason: "blocked" });
    expect(standingOf({ billCount: 0 }, S, today)).toMatchObject({ level: "green", is_new: true, reason: null });
  });
});

describe("the settings", () => {
  const fake = (custom) => {
    const row = { custom_settings: custom, async update(p) { Object.assign(row, p); } };
    return { row, TenantConfig: { findOne: async () => row } };
  };
  it("start with warnings only", () => {
    expect(S).toEqual({ mode: "warn", askReturnDay: true, warnDays: 14, stopDays: 30, limitMin: 2500, limitMax: 15000 });
    expect(normalizeRiskSettings({ mode: "x", warnDays: "9", limitMin: -1 })).toEqual(S);
    expect(callSteps(S)).toEqual([7, 14, 21, 30]);
  });
  it("keep the shop's other settings and refuse nonsense", async () => {
    const m = fake(JSON.stringify({ phone: "011" }));
    await updateRiskSettings(m, { mode: "block" });
    expect(m.row.custom_settings).toEqual({ phone: "011", customer_risk: { ...S, mode: "block" } });
    await expect(updateRiskSettings(m, { mode: "maybe" })).rejects.toThrow(/mode must be/);
    await expect(updateRiskSettings(m, { stopDays: 10 })).rejects.toThrow(/red days/);
    await expect(updateRiskSettings(m, { limitMax: 100 })).rejects.toThrow(/highest limit/);
  });
});
