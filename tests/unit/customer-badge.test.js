import { describe, expect, it } from "vitest";
import { DEFAULT_TIER_SETTINGS, buildBadgeFigures } from "../../src/modules/tiers/settings.js";
import { computeFixedRawLevel, pointsFor } from "../../src/modules/tiers/engine.js";

const level = (paid, visits) =>
  computeFixedRawLevel(
    { metricValue: pointsFor(paid, visits, DEFAULT_TIER_SETTINGS.points), billCount: visits },
    DEFAULT_TIER_SETTINGS,
  );

describe("customer points", () => {
  it.each([
    // paid, visits, points, level (1 Key, 2 Regular, 3 Occasional, 4 New)
    [4800, 6, 108, 2], // comes often, pays little
    [4000, 6, 100, 2],
    [3999.99, 6, 99, 3],
    [30000, 1, 310, 2], // one huge bill is not a Key customer
    [30000, 2, 320, 2],
    [22000, 3, 250, 1],
    [21900, 3, 249, 2],
    [1000, 1, 20, 3],
    [999, 1, 19, 4],
    [0, 0, 0, 4],
    [-500, 0, 0, 4],
  ])("Rs %s over %s visits = %s points, level %s", (paid, visits, points, expected) => {
    expect(pointsFor(paid, visits, DEFAULT_TIER_SETTINGS.points)).toBe(points);
    expect(level(paid, visits)).toBe(expected);
  });

  it("tells a real 5 stars from the 5 every new customer starts with", () => {
    expect(buildBadgeFigures({ rating: 5, rating_count: 0 }).is_rated).toBe(false);
    expect(buildBadgeFigures({ rating: 5, rating_count: 2 }).is_rated).toBe(true);
    expect(buildBadgeFigures({ rating: 3, rating_count: null }).is_rated).toBe(true);
  });

  it("warns about damage from the second bill on", () => {
    expect(buildBadgeFigures({ damage_bills: 1 }).damage_warning).toBe(false);
    expect(buildBadgeFigures({ damage_bills: 2 }).damage_warning).toBe(true);
  });
});
