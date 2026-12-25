import { DEFAULT_TIER_SETTINGS } from "../../src/modules/tiers/settings.js";

/** The money-only lines (25,000 / 10,000 or 5 bills / 2,000): still a choice in Settings. */
const LINES = [
  { min_amount: 25000, min_bills: null },
  { min_amount: 10000, min_bills: 5 },
  { min_amount: 2000, min_bills: null },
  { min_amount: 0, min_bills: null },
];
export const PAID_TIER_SETTINGS = {
  ...DEFAULT_TIER_SETTINGS,
  metric: "paid",
  tiers: DEFAULT_TIER_SETTINGS.tiers.map((t, i) => ({ ...t, ...LINES[i], combine: "either" })),
};
