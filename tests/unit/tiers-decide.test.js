import { describe, expect, it } from "vitest";
import { PAID_TIER_SETTINGS } from "../helpers/paidTierSettings.js";
import {
  computeFixedRawLevel,
  computeRankAssignments,
  decideTier,
  qualifiesForFixedTier,
} from "../../src/modules/tiers/engine.js";

const T0 = new Date("2026-12-01T08:00:00.000Z");
const plusDays = (base, days) => new Date(base.getTime() + days * 24 * 60 * 60 * 1000);

const baseInput = (overrides = {}) => ({
  customer_id: 1,
  status: "Active",
  metricValue: 0,
  billCount: 0,
  totalOwed: 0,
  daysSincePayment: null,
  prev: {
    tier_level: null,
    tier_auto_level: null,
    tier_override_level: null,
    tier_override_reason: null,
    tier_override_until: null,
    tier_override_by: null,
    tier_since: null,
    tier_below_since: null,
  },
  ...overrides,
  prev: {
    tier_level: null,
    tier_auto_level: null,
    tier_override_level: null,
    tier_override_reason: null,
    tier_override_until: null,
    tier_override_by: null,
    tier_since: null,
    tier_below_since: null,
    ...(overrides.prev || {}),
  },
});

describe("tiers decision engine (pure rules)", () => {
  it("1. qualifies exact boundary on min_amount for Key tier (fixed mode)", () => {
    const res = decideTier(baseInput({ metricValue: 500000, billCount: 1 }), PAID_TIER_SETTINGS, T0);
    expect(res.tier_level).toBe(1);
    expect(res.tier_auto_level).toBe(1);
  });

  it("2. qualifies on min_bills when combine is 'either'", () => {
    const res = decideTier(baseInput({ metricValue: 500, billCount: 5 }), PAID_TIER_SETTINGS, T0);
    expect(res.tier_level).toBe(2);
  });

  it("3. requires both metricValue and billCount when combine is 'both'", () => {
    const settings = {
      ...PAID_TIER_SETTINGS,
      tiers: PAID_TIER_SETTINGS.tiers.map((t) => (t.level === 2 ? { ...t, combine: "both" } : t)),
    };
    const highSpendLowBills = decideTier(baseInput({ metricValue: 12000, billCount: 2 }), settings, T0);
    expect(highSpendLowBills.tier_level).toBe(3);

    const bothMet = decideTier(baseInput({ metricValue: 12000, billCount: 5 }), settings, T0);
    expect(bothMet.tier_level).toBe(2);
  });

  it("4. assigns New (catch-all level 4) when activity is 0", () => {
    const res = decideTier(baseInput({ metricValue: 0, billCount: 0 }), PAID_TIER_SETTINGS, T0);
    expect(res.tier_level).toBe(4);
    expect(res.isRealUpgrade).toBe(false);
  });

  it("5. LKR 9,999.99 is Occasional (3) but exactly LKR 10,000 is Regular (2)", () => {
    expect(decideTier(baseInput({ metricValue: 9999.99, billCount: 1 }), PAID_TIER_SETTINGS, T0).tier_level).toBe(3);
    expect(decideTier(baseInput({ metricValue: 10000, billCount: 1 }), PAID_TIER_SETTINGS, T0).tier_level).toBe(2);
    expect(decideTier(baseInput({ metricValue: 24999.99, billCount: 1 }), PAID_TIER_SETTINGS, T0).tier_level).toBe(2);
    expect(decideTier(baseInput({ metricValue: 25000, billCount: 1 }), PAID_TIER_SETTINGS, T0).tier_level).toBe(1);
    expect(decideTier(baseInput({ metricValue: 1999.99, billCount: 1 }), PAID_TIER_SETTINGS, T0).tier_level).toBe(4);
    expect(decideTier(baseInput({ metricValue: 2000, billCount: 1 }), PAID_TIER_SETTINGS, T0).tier_level).toBe(3);
  });

  it("6. assigns Regular (level 2) for LKR 10,000 or 5 bills, but not 4 bills", () => {
    expect(decideTier(baseInput({ metricValue: 10000, billCount: 1 }), PAID_TIER_SETTINGS, T0).tier_level).toBe(2);
    expect(decideTier(baseInput({ metricValue: 500, billCount: 5 }), PAID_TIER_SETTINGS, T0).tier_level).toBe(2);
    expect(decideTier(baseInput({ metricValue: 500, billCount: 4 }), PAID_TIER_SETTINGS, T0).tier_level).toBe(4);
  });

  it("7. non-last tier with min_amount=0 and min_bills=2 does NOT match 0-bill customers", () => {
    const t = { level: 2, min_amount: 0, min_bills: 2, combine: "either" };
    expect(qualifiesForFixedTier(t, 0, 0, false)).toBe(false);
    expect(qualifiesForFixedTier(t, 0, 2, false)).toBe(true);
  });

  it("8. initial backfill (prev.tier_level === null) marks isRealUpgrade=false even when Tier 1", () => {
    const res = decideTier(baseInput({ metricValue: 800000, billCount: 8 }), PAID_TIER_SETTINGS, T0);
    expect(res.tier_level).toBe(1);
    expect(res.levelChanged).toBe(true);
    expect(res.shouldWriteHistory).toBe(true);
    expect(res.isRealUpgrade).toBe(false);
  });

  it("9. subsequent upgrade from Tier 3 to Tier 1 marks isRealUpgrade=true", () => {
    const res = decideTier(
      baseInput({
        metricValue: 600000,
        billCount: 6,
        prev: { tier_level: 3, tier_auto_level: 3, tier_since: plusDays(T0, -20) },
      }),
      PAID_TIER_SETTINGS,
      T0,
    );
    expect(res.tier_level).toBe(1);
    expect(res.historyReason).toBe("auto_up");
    expect(res.isRealUpgrade).toBe(true);
    expect(res.tier_since.getTime()).toBe(T0.getTime());
  });

  it("10. upgrades happen immediately (never wait for grace days)", () => {
    const res = decideTier(
      baseInput({
        metricValue: 12000,
        billCount: 3,
        prev: { tier_level: 4, tier_auto_level: 4, tier_since: plusDays(T0, -2) },
      }),
      PAID_TIER_SETTINGS,
      T0,
    );
    expect(res.tier_level).toBe(2);
    expect(res.tier_auto_level).toBe(2);
    expect(res.tier_below_since).toBeNull();
  });

  it("11. downgrade starts grace clock on day 0 and holds previous auto tier", () => {
    const res = decideTier(
      baseInput({
        metricValue: 2000,
        billCount: 0,
        prev: { tier_level: 1, tier_auto_level: 1, tier_since: plusDays(T0, -60), tier_below_since: null },
      }),
      PAID_TIER_SETTINGS,
      T0,
    );
    expect(res.tier_level).toBe(1);
    expect(res.tier_auto_level).toBe(1);
    expect(res.tier_below_since.getTime()).toBe(T0.getTime());
    expect(res.levelChanged).toBe(false);
  });

  it("12. downgrade stays held during grace at day 15 and day 29", () => {
    const d15 = decideTier(
      baseInput({
        metricValue: 2000,
        billCount: 0,
        prev: { tier_level: 1, tier_auto_level: 1, tier_since: plusDays(T0, -60), tier_below_since: T0 },
      }),
      PAID_TIER_SETTINGS,
      plusDays(T0, 15),
    );
    expect(d15.tier_level).toBe(1);

    const d29 = decideTier(
      baseInput({
        metricValue: 2000,
        billCount: 0,
        prev: { tier_level: 1, tier_auto_level: 1, tier_since: plusDays(T0, -60), tier_below_since: T0 },
      }),
      PAID_TIER_SETTINGS,
      plusDays(T0, 29),
    );
    expect(d29.tier_level).toBe(1);
    expect(d29.tier_below_since.getTime()).toBe(T0.getTime());
  });

  it("13. downgrade triggers once grace days (30) have elapsed", () => {
    const d30 = decideTier(
      baseInput({
        metricValue: 500,
        billCount: 0,
        prev: { tier_level: 1, tier_auto_level: 1, tier_since: plusDays(T0, -60), tier_below_since: T0 },
      }),
      PAID_TIER_SETTINGS,
      plusDays(T0, 30),
    );
    expect(d30.tier_level).toBe(4);
    expect(d30.tier_auto_level).toBe(4);
    expect(d30.tier_below_since).toBeNull();
    expect(d30.historyReason).toBe("auto_down");
    expect(d30.levelChanged).toBe(true);
  });

  it("14. recovering above threshold before day 30 clears tier_below_since cleanly", () => {
    const recovered = decideTier(
      baseInput({
        metricValue: 520000,
        billCount: 5,
        prev: { tier_level: 1, tier_auto_level: 1, tier_since: plusDays(T0, -60), tier_below_since: T0 },
      }),
      PAID_TIER_SETTINGS,
      plusDays(T0, 20),
    );
    expect(recovered.tier_level).toBe(1);
    expect(recovered.tier_below_since).toBeNull();
    expect(recovered.levelChanged).toBe(false);
  });

  it("15. downgrade_grace_days = 0 drops immediately without hold", () => {
    const settings = { ...PAID_TIER_SETTINGS, downgrade_grace_days: 0 };
    const res = decideTier(
      baseInput({
        metricValue: 0,
        billCount: 0,
        prev: { tier_level: 2, tier_auto_level: 2, tier_since: plusDays(T0, -10) },
      }),
      settings,
      T0,
    );
    expect(res.tier_level).toBe(4);
    expect(res.tier_below_since).toBeNull();
  });

  it("16. ignoreGrace=true (settings_changed / preview) skips grace and applies new threshold immediately", () => {
    const res = decideTier(
      baseInput({
        metricValue: 500,
        billCount: 0,
        prev: { tier_level: 1, tier_auto_level: 1, tier_since: plusDays(T0, -10) },
      }),
      PAID_TIER_SETTINGS,
      T0,
      { ignoreGrace: true, reasonContext: "settings_changed" },
    );
    expect(res.tier_level).toBe(4);
    expect(res.historyReason).toBe("settings_changed");
  });

  it("17. manual override without expiry pins tier even when activity is 0", () => {
    const res = decideTier(
      baseInput({
        metricValue: 0,
        billCount: 0,
        prev: {
          tier_level: 4,
          tier_auto_level: 4,
          tier_override_level: 1,
          tier_override_reason: "VIP partner",
          tier_override_until: null,
          tier_override_by: 9,
        },
      }),
      PAID_TIER_SETTINGS,
      T0,
      { reasonContext: "manual_override" },
    );
    expect(res.tier_level).toBe(1);
    expect(res.tier_override_level).toBe(1);
    expect(res.historyReason).toBe("manual_override");
  });

  it("18. manual override stays active on exact expiry date (today === until in shop TZ)", () => {
    // 2026-12-17 18:00 UTC = 2026-12-17 23:30 Asia/Colombo
    const sameShopDay = new Date("2026-12-17T18:00:00.000Z");
    const res = decideTier(
      baseInput({
        metricValue: 0,
        prev: {
          tier_level: 1,
          tier_auto_level: 4,
          tier_override_level: 1,
          tier_override_reason: "Promo pin",
          tier_override_until: "2026-12-17",
          tier_override_by: 1,
        },
      }),
      PAID_TIER_SETTINGS,
      sameShopDay,
    );
    expect(res.tier_level).toBe(1);
    expect(res.overrideExpired).toBe(false);
    expect(res.tier_override_level).toBe(1);
  });

  it("19. expired manual override clears override columns and emits override_expired", () => {
    // 2026-12-17 18:35 UTC = 2026-12-18 00:05 Asia/Colombo
    const nextShopDay = new Date("2026-12-17T18:35:00.000Z");
    const res = decideTier(
      baseInput({
        metricValue: 15000,
        billCount: 2,
        prev: {
          tier_level: 1,
          tier_auto_level: 2,
          tier_override_level: 1,
          tier_override_reason: "Promo pin",
          tier_override_until: "2026-12-17",
          tier_override_by: 1,
        },
      }),
      PAID_TIER_SETTINGS,
      nextShopDay,
    );
    expect(res.overrideExpired).toBe(true);
    expect(res.tier_override_level).toBeNull();
    expect(res.tier_override_reason).toBeNull();
    expect(res.tier_level).toBe(2);
    expect(res.historyReason).toBe("override_expired");
  });

  it("20. unpaid cap triggers when totalOwed > max_owed", () => {
    const res = decideTier(
      baseInput({
        metricValue: 900000,
        billCount: 8,
        totalOwed: 50001,
        daysSincePayment: 5,
        prev: { tier_level: 1, tier_auto_level: 1 },
      }),
      PAID_TIER_SETTINGS,
      T0,
    );
    expect(res.tier_auto_level).toBe(1);
    expect(res.tier_level).toBe(3);
    expect(res.historyReason).toBe("unpaid_cap");
  });

  it("21. unpaid cap does NOT trigger when totalOwed === max_owed and recent payment", () => {
    const res = decideTier(
      baseInput({
        metricValue: 900000,
        billCount: 8,
        totalOwed: 50000,
        daysSincePayment: 29,
        prev: { tier_level: 1, tier_auto_level: 1 },
      }),
      PAID_TIER_SETTINGS,
      T0,
    );
    expect(res.tier_level).toBe(1);
  });

  it("22. unpaid cap triggers when owes > 0 and daysSincePayment >= 30", () => {
    const res = decideTier(
      baseInput({
        metricValue: 600000,
        billCount: 5,
        totalOwed: 1000,
        daysSincePayment: 30,
        prev: { tier_level: 1, tier_auto_level: 1 },
      }),
      PAID_TIER_SETTINGS,
      T0,
    );
    expect(res.tier_level).toBe(3);
    expect(res.historyReason).toBe("unpaid_cap");
  });

  it("23. unpaid cap does NOT cap a customer who owes 0 even if last payment was 90 days ago", () => {
    const res = decideTier(
      baseInput({
        metricValue: 600000,
        billCount: 5,
        totalOwed: 0,
        daysSincePayment: 90,
        prev: { tier_level: 1, tier_auto_level: 1 },
      }),
      PAID_TIER_SETTINGS,
      T0,
    );
    expect(res.tier_level).toBe(1);
  });

  it("24. unpaid cap never upgrades a customer already below cap_at_level (stays Tier 4)", () => {
    const res = decideTier(
      baseInput({
        metricValue: 0,
        billCount: 0,
        totalOwed: 90000,
        daysSincePayment: 45,
        prev: { tier_level: 4, tier_auto_level: 4 },
      }),
      PAID_TIER_SETTINGS,
      T0,
    );
    expect(res.tier_level).toBe(4);
    expect(res.activeRule).toBe("auto");
  });

  it("25. manual override beats unpaid cap", () => {
    const res = decideTier(
      baseInput({
        metricValue: 800000,
        totalOwed: 120000,
        daysSincePayment: 60,
        prev: {
          tier_level: 1,
          tier_auto_level: 1,
          tier_override_level: 1,
          tier_override_reason: "Government department PO pending",
        },
      }),
      PAID_TIER_SETTINGS,
      T0,
    );
    expect(res.tier_level).toBe(1);
    expect(res.activeRule).toBe("manual_override");
  });

  it("26. Blacklisted beats manual override and unpaid cap", () => {
    const res = decideTier(
      baseInput({
        status: "Blacklisted",
        metricValue: 900000,
        billCount: 10,
        prev: {
          tier_level: 1,
          tier_auto_level: 1,
          tier_override_level: 1,
          tier_override_reason: "Old VIP",
        },
      }),
      PAID_TIER_SETTINGS,
      T0,
    );
    expect(res.tier_level).toBe(4);
    expect(res.activeRule).toBe("blacklisted");
    expect(res.historyReason).toBe("blacklisted");
  });

  it("27. restoring from Blacklisted back to Active returns customer to auto/override tier", () => {
    const res = decideTier(
      baseInput({
        status: "Active",
        metricValue: 600000,
        billCount: 5,
        prev: {
          tier_level: 4,
          tier_auto_level: 1,
          tier_since: plusDays(T0, -5),
        },
      }),
      PAID_TIER_SETTINGS,
      T0,
    );
    expect(res.tier_level).toBe(1);
    expect(res.historyReason).toBe("auto_up");
    expect(res.isRealUpgrade).toBe(true);
  });

  it("28. rank mode assigns [5%, 15%, 30%, 50%] percentiles across 20 customers", () => {
    const settings = {
      ...PAID_TIER_SETTINGS,
      line_mode: "rank",
      rank_shares: [5, 15, 30, 50],
      tiers: [
        { ...PAID_TIER_SETTINGS.tiers[0], min_amount: 10000, min_bills: null },
        { ...PAID_TIER_SETTINGS.tiers[1], min_amount: 5000, min_bills: null },
        { ...PAID_TIER_SETTINGS.tiers[2], min_amount: 1000, min_bills: null },
        { ...PAID_TIER_SETTINGS.tiers[3], min_amount: 0, min_bills: null },
      ],
    };
    const figures = Array.from({ length: 20 }, (_, i) => ({
      customer_id: i + 1,
      metricValue: (20 - i) * 10000,
      billCount: 2,
    }));
    const map = computeRankAssignments(figures, settings);
    // bounds: lvl1 <= 1, lvl2 <= 4, lvl3 <= 10, rest lvl4
    expect(map.get(1)).toBe(1);
    expect([map.get(2), map.get(3), map.get(4)]).toEqual([2, 2, 2]);
    expect(map.get(5)).toBe(3);
    expect(map.get(10)).toBe(3);
    expect(map.get(11)).toBe(4);
    expect(map.get(20)).toBe(4);
  });

  it("29. rank mode competition-rank ties give equal amounts the same better tier", () => {
    const settings = {
      ...PAID_TIER_SETTINGS,
      line_mode: "rank",
      rank_shares: [10, 20, 30, 40],
      tiers: [
        { ...PAID_TIER_SETTINGS.tiers[0], min_amount: 10000, min_bills: null },
        { ...PAID_TIER_SETTINGS.tiers[1], min_amount: 5000, min_bills: null },
        { ...PAID_TIER_SETTINGS.tiers[2], min_amount: 1000, min_bills: null },
        { ...PAID_TIER_SETTINGS.tiers[3], min_amount: 0, min_bills: null },
      ],
    };
    const figures = Array.from({ length: 10 }, (_, i) => ({
      customer_id: i + 1,
      // Top 2 customers both paid 50,000 -> both rank #1 -> both get Tier 1!
      metricValue: i < 2 ? 50000 : (10 - i) * 2000,
      billCount: 1,
    }));
    const map = computeRankAssignments(figures, settings);
    expect(map.get(1)).toBe(1);
    expect(map.get(2)).toBe(1);
  });

  it("30. rank mode enforces min_amount floor so low-spend customers cannot win Tier 1", () => {
    const settings = {
      ...PAID_TIER_SETTINGS,
      line_mode: "rank",
      rank_shares: [25, 25, 25, 25],
      tiers: [
        { ...PAID_TIER_SETTINGS.tiers[0], min_amount: 25000, min_bills: null },
        { ...PAID_TIER_SETTINGS.tiers[1], min_amount: 10000, min_bills: null },
        { ...PAID_TIER_SETTINGS.tiers[2], min_amount: 2000, min_bills: null },
        { ...PAID_TIER_SETTINGS.tiers[3], min_amount: 0, min_bills: null },
      ],
    };
    const figures = [
      { customer_id: 1, metricValue: 500, billCount: 1 },
      { customer_id: 2, metricValue: 400, billCount: 1 },
      { customer_id: 3, metricValue: 300, billCount: 1 },
      { customer_id: 4, metricValue: 100, billCount: 1 },
    ];
    const map = computeRankAssignments(figures, settings);
    expect(map.get(1)).toBe(4);
    expect(map.get(2)).toBe(4);
  });

  it("31. steady auto tier writes no history row and keeps original tier_since", () => {
    const oldSince = plusDays(T0, -90);
    const res = decideTier(
      baseInput({
        metricValue: 550000,
        billCount: 6,
        prev: { tier_level: 1, tier_auto_level: 1, tier_since: oldSince },
      }),
      PAID_TIER_SETTINGS,
      T0,
    );
    expect(res.levelChanged).toBe(false);
    expect(res.shouldWriteHistory).toBe(false);
    expect(res.tier_since.getTime()).toBe(oldSince.getTime());
    expect(computeFixedRawLevel({ metricValue: 550000, billCount: 6 }, PAID_TIER_SETTINGS)).toBe(1);
  });
});
