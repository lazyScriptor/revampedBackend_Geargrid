import { describe, expect, it } from "vitest";
import { PAID_TIER_SETTINGS } from "../helpers/paidTierSettings.js";
import {
  buildTierDecoration,
  computeNextTierHint,
  decorateCustomerWithTier,
  mergeTierSettings,
  resolveTierMeta,
  validateTierSettings,
} from "../../src/modules/tiers/settings.js";

describe("customer tier settings & decoration", () => {
  it("validates PAID_TIER_SETTINGS cleanly", () => {
    const validated = validateTierSettings(PAID_TIER_SETTINGS);
    expect(validated.tiers).toHaveLength(4);
    expect(validated.tiers.map((t) => t.level)).toEqual([1, 2, 3, 4]);
    expect(validated.rank_shares).toEqual([5, 15, 30, 50]);
    expect(validated.window_days).toBe(180);
  });

  it("accepts window_days 0 (all time) and 365, rejects 10", () => {
    expect(validateTierSettings({ ...PAID_TIER_SETTINGS, window_days: 0 }).window_days).toBe(0);
    expect(validateTierSettings({ ...PAID_TIER_SETTINGS, window_days: 365 }).window_days).toBe(365);
    expect(() => validateTierSettings({ ...PAID_TIER_SETTINGS, window_days: 10 })).toThrow();
  });

  it("ships the owner-approved points: Rs 100 = 1, a visit = 10, lines 250 with 3 visits / 100 / 20", () => {
    const { metric, points, tiers } = mergeTierSettings({});
    expect(metric).toBe("points");
    expect(points).toEqual({ rupees_per_point: 100, points_per_visit: 10 });
    expect(tiers.map((t) => [t.min_amount, t.min_bills, t.combine])).toEqual([
      [250, 3, "both"],
      [100, null, "either"],
      [20, null, "either"],
      [0, null, "either"],
    ]);
  });

  it("supports 2-tier and 6-tier configurations", () => {
    const two = validateTierSettings({
      ...PAID_TIER_SETTINGS,
      rank_shares: [20, 80],
      tiers: [
        { level: 1, name: { en: "VIP", si: "" }, color: "amber", icon: "star", min_amount: 100000, min_bills: 2, combine: "either" },
        { level: 2, name: { en: "All", si: "" }, color: "neutral", icon: "dot", min_amount: 0, min_bills: null, combine: "either" },
      ],
      unpaid_cap: { enabled: true, max_owed: 50000, max_days_since_payment: 30, cap_at_level: 2 },
      blacklisted_level: 2,
    });
    expect(two.tiers).toHaveLength(2);
    expect(two.tiers[0].name.si).toBe("VIP");

    const six = validateTierSettings({
      ...PAID_TIER_SETTINGS,
      rank_shares: [5, 10, 15, 20, 25, 25],
      tiers: [
        { level: 1, name: { en: "Platinum" }, color: "amber", icon: "crown", min_amount: 1000000, min_bills: 10, combine: "both" },
        { level: 2, name: { en: "Gold" }, color: "warning", icon: "star", min_amount: 500000, min_bills: 5, combine: "either" },
        { level: 3, name: { en: "Silver" }, color: "brand", icon: "check", min_amount: 200000, min_bills: 3, combine: "either" },
        { level: 4, name: { en: "Bronze" }, color: "info", icon: "shield", min_amount: 50000, min_bills: 2, combine: "either" },
        { level: 5, name: { en: "Occasional" }, color: "neutral", icon: "dot", min_amount: 10000, min_bills: null, combine: "either" },
        { level: 6, name: { en: "New" }, color: "success", icon: "seed", min_amount: 0, min_bills: null, combine: "either" },
      ],
      unpaid_cap: { enabled: true, max_owed: 50000, max_days_since_payment: 30, cap_at_level: 5 },
      blacklisted_level: 6,
    });
    expect(six.tiers).toHaveLength(6);
  });

  it("rejects fewer than 2 or more than 6 tiers", () => {
    expect(() =>
      validateTierSettings({
        ...PAID_TIER_SETTINGS,
        rank_shares: [100],
        tiers: [{ level: 1, name: { en: "Only" }, color: "amber", icon: "star", min_amount: 0, min_bills: null }],
        unpaid_cap: { ...PAID_TIER_SETTINGS.unpaid_cap, cap_at_level: 1 },
        blacklisted_level: 1,
      }),
    ).toThrow();
  });

  it("rejects non-contiguous levels and increasing thresholds down the ladder", () => {
    expect(() =>
      validateTierSettings({
        ...PAID_TIER_SETTINGS,
        tiers: PAID_TIER_SETTINGS.tiers.map((t, idx) =>
          idx === 2 ? { ...t, level: 5 } : t,
        ),
      }),
    ).toThrow(/contiguous/i);

    expect(() =>
      validateTierSettings({
        ...PAID_TIER_SETTINGS,
        tiers: PAID_TIER_SETTINGS.tiers.map((t) =>
          t.level === 2 ? { ...t, min_amount: 600000 } : t,
        ),
      }),
    ).toThrow(/min_amount/i);
  });

  it("rejects non-catch-all bottom tier", () => {
    expect(() =>
      validateTierSettings({
        ...PAID_TIER_SETTINGS,
        tiers: PAID_TIER_SETTINGS.tiers.map((t) =>
          t.level === 4 ? { ...t, min_amount: 500 } : t,
        ),
      }),
    ).toThrow(/catch-all/i);

    expect(() =>
      validateTierSettings({
        ...PAID_TIER_SETTINGS,
        tiers: PAID_TIER_SETTINGS.tiers.map((t) =>
          t.level === 4 ? { ...t, min_bills: 1 } : t,
        ),
      }),
    ).toThrow(/catch-all/i);
  });

  it("rejects rank_shares that do not sum to 100 or out-of-range cap/blacklist level", () => {
    expect(() =>
      validateTierSettings({ ...PAID_TIER_SETTINGS, rank_shares: [10, 20, 30, 30] }),
    ).toThrow(/100%/);

    expect(() =>
      validateTierSettings({
        ...PAID_TIER_SETTINGS,
        unpaid_cap: { ...PAID_TIER_SETTINGS.unpaid_cap, cap_at_level: 5 },
      }),
    ).toThrow(/cap_at_level/);

    expect(() =>
      validateTierSettings({ ...PAID_TIER_SETTINGS, blacklisted_level: 6 }),
    ).toThrow(/blacklisted_level/);
  });

  it("resolves English and Sinhala names and strips suggestion metadata cleanly", () => {
    const merged = mergeTierSettings({
      ...PAID_TIER_SETTINGS,
      suggestion: { moved_count: 10 },
      last_saved_counts: { "1": 4 },
    });
    expect(merged.suggestion).toBeUndefined();
    expect(merged.last_saved_counts).toBeUndefined();
    expect(resolveTierMeta(merged, 1, "en")?.name).toBe("Key");
    expect(resolveTierMeta(merged, 1, "si")?.name).toBe("ප්‍රධාන");
  });

  it("decorates customer rows in-memory with next_tier hint, pin status, and disabled state", () => {
    const row = {
      customer_id: 11,
      first_name: "Customer",
      last_name: "Eleven",
      tier_level: 2,
      tier_auto_level: 2,
      tier_override_level: null,
      tier_override_until: null,
      tier_metric_value: 12000,
      tier_bill_count: 4,
      tier_since: "2026-08-12T00:00:00.000Z",
    };

    const decorated = decorateCustomerWithTier(row, PAID_TIER_SETTINGS, {
      lang: "en",
      todayYmd: "2026-12-17",
    });
    expect(decorated.tier_enabled).toBe(true);
    expect(decorated.tier_name).toBe("Regular");
    expect(decorated.tier_color).toBe("success");
    expect(decorated.tier_pinned).toBe(false);
    expect(decorated.next_tier).toMatchObject({
      level: 1,
      name: "Key",
      amount_needed: 13000,
    });

    const disabled = buildTierDecoration(row, { ...PAID_TIER_SETTINGS, enabled: false });
    expect(disabled.tier_enabled).toBe(false);
    expect(disabled.tier_level).toBeNull();
    expect(disabled.tier_name).toBeNull();

    expect(computeNextTierHint(PAID_TIER_SETTINGS, 1, 60000, 6)).toBeNull();
  });
});
