import { describe, expect, it } from "vitest";
import { payDay, planState } from "../../src/services/paymentPlanService.js";
import { normalizeRiskSettings, standingOf } from "../../src/services/customerRiskService.js";

const S = normalizeRiskSettings({});
const weekly = { amount: 5000, every: "week", first_on: "2027-01-08" };
const state = (paid, today, owes = 20000 - paid) => planState(weekly, paid, owes, today);

describe("a plan to pay in parts", () => {
  it("knows each payment day, also at the end of short months", () => {
    expect([0, 1, 2].map((n) => payDay("2027-01-08", "week", n))).toEqual(["2027-01-08", "2027-01-15", "2027-01-22"]);
    expect(payDay("2027-01-08", "two_weeks", 1)).toBe("2027-01-22");
    expect([0, 1, 2, 12].map((n) => payDay("2027-01-31", "month", n))).toEqual(["2027-01-31", "2027-02-28", "2027-03-31", "2028-01-31"]);
  });
  it("is kept before the day, asks on the day, and is missed the day after", () => {
    expect(state(0, "2027-01-05")).toEqual({ state: "ok", on: "2027-01-08", to_pay: 5000 });
    expect(state(0, "2027-01-08")).toEqual({ state: "today", on: "2027-01-08", to_pay: 5000 });
    expect(state(0, "2027-01-09")).toEqual({ state: "missed", on: "2027-01-08", to_pay: 5000 });
  });
  it("a payment moves it to the next day; paying ahead covers more days", () => {
    expect(state(5000, "2027-01-08")).toMatchObject({ state: "ok", on: "2027-01-15" });
    expect(state(10000, "2027-01-08")).toMatchObject({ state: "ok", on: "2027-01-22" });
  });
  it("a small payment does not keep it, and only the rest is asked for", () => {
    expect(state(100, "2027-01-09")).toEqual({ state: "missed", on: "2027-01-08", to_pay: 4900 });
    expect(state(2000, "2027-01-05")).toMatchObject({ state: "ok", to_pay: 3000 });
  });
  it("never asks for more than is owed, and adds up missed days", () => {
    expect(state(15000, "2027-01-29", 3000)).toMatchObject({ state: "today", to_pay: 3000 });
    expect(state(0, "2027-01-16").to_pay).toBe(10000);
  });
});

describe("the colour of someone paying in parts", () => {
  const back = (invoice_id, returned_on, total = 20000) => ({ invoice_id, total, paid: 0, out_since: null, returned_on, issued_on: returned_on });
  const look = (planned, bills, extra = {}) =>
    standingOf({ bills, paidBefore: 0, billCount: 1, plan: planned && { plan_id: 1, invoice_ids: [1], state: planned }, ...extra }, S, "2027-03-01");
  const old = back(1, "2027-01-01");
  it("is red after 30 days without a plan, yellow while the plan is kept, red when it is missed", () => {
    expect(look(null, [old])).toMatchObject({ level: "red", reason: "days", plan: null });
    for (const s of ["ok", "today"]) expect(look(s, [old])).toMatchObject({ level: "yellow", reason: "plan" });
    expect(look("missed", [old])).toMatchObject({ level: "red", reason: "plan_missed" });
  });
  it("another old bill, or a blocked customer, is still red", () => {
    expect(look("ok", [old, back(2, "2027-01-20")])).toMatchObject({ level: "red", reason: "days" });
    expect(look("ok", [old], { blocked: true })).toMatchObject({ level: "red", reason: "blocked" });
  });
  it("does not make a green customer yellow", () => {
    expect(look("ok", [back(1, "2027-02-27", 1000)])).toMatchObject({ level: "green" });
  });
});
