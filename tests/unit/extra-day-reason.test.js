import { describe, it, expect } from "vitest";
import { mergeReasonList } from "../../src/services/activitySettingsService.js";
import { DEFAULT_REASONS, REQUIRED_REASON_KEYS } from "../../src/config/activityDefaults.js";

const D = DEFAULT_REASONS.discount;
const R = REQUIRED_REASON_KEYS.discount;
const keys = (l) => l.map((i) => i.key);

describe("extra_day_counted discount reason", () => {
  it("is a default with en and si labels", () => {
    const r = D.find((x) => x.key === "extra_day_counted");
    expect(r.label_en).toBe("Extra day counted");
    expect(r.label_si).toBe("අමතරව දිනයක් ගණන් විය");
  });
  it("is merged into a saved list that lacks it, before other", () => {
    const saved = [{ key: "regular_customer", label_en: "Regular", label_si: "x" }, { key: "other", label_en: "Other" }];
    const out = mergeReasonList(saved, D, R);
    expect(keys(out)).toEqual(["regular_customer", "extra_day_counted", "other"]);
  });
  it("is kept when an admin saves a list without it", () => {
    const once = mergeReasonList([{ key: "a", label_en: "A" }], D, R);
    expect(keys(mergeReasonList(once.filter((i) => i.key !== "extra_day_counted"), D, R))).toContain("extra_day_counted");
  });
  it("stays switched off if the admin turned it off", () => {
    const saved = [{ key: "extra_day_counted", label_en: "E", active: false }];
    expect(mergeReasonList(saved, D, R).find((i) => i.key === "extra_day_counted").active).toBe(false);
  });
});
