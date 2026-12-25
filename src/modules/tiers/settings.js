import { z } from "zod";
import { dayInShopTz } from "../../utils/rentalDays.js";
import { parseJsonField } from "../../utils/jsonFields.js";

export const SHOP_TIMEZONE = "Asia/Colombo";

export const CUSTOMER_TIER_ATTRIBUTES = [
  "tier_level",
  "tier_auto_level",
  "tier_override_level",
  "tier_override_reason",
  "tier_override_until",
  "tier_override_by",
  "tier_since",
  "tier_metric_value",
  "tier_bill_count",
  "tier_evaluated_at",
  "tier_below_since",
];

/** Badge figures kept on CUSTOMERS by the same evaluation. */
export const CUSTOMER_BADGE_ATTRIBUTES = [
  "lifetime_paid",
  "lifetime_visits",
  "returned_owed",
  "damage_bills",
  "rating_count",
];

/** Bills with broken machines in the window before the badge warns staff. */
export const DAMAGE_WARNING_BILLS = 2;

export const ALLOWED_TIER_COLORS = [
  "amber",
  "brand",
  "info",
  "success",
  "warning",
  "danger",
  "neutral",
];

export const ALLOWED_TIER_ICONS = [
  "star",
  "check",
  "dot",
  "seed",
  "crown",
  "shield",
  "bolt",
  "repeat",
  "user",
];

export const DEFAULT_TIER_SETTINGS = {
  enabled: true,
  line_mode: "fixed",
  rank_shares: [5, 15, 30, 50],
  monthly_check: true,
  // Points = money received / rupees_per_point + visits x points_per_visit. A visit is a day with
  // at least one fully paid bill. With this metric, min_amount is in points and min_bills in visits.
  metric: "points",
  points: { rupees_per_point: 100, points_per_visit: 10 },
  window_days: 180,
  tiers: [
    {
      level: 1,
      key: "key",
      name: { en: "Key", si: "ප්‍රධාන" },
      color: "amber",
      icon: "crown",
      min_amount: 250,
      min_bills: 3,
      combine: "both",
    },
    {
      level: 2,
      key: "regular",
      name: { en: "Regular", si: "නිතිපතා" },
      color: "success",
      icon: "repeat",
      min_amount: 100,
      min_bills: null,
      combine: "either",
    },
    {
      level: 3,
      key: "occasional",
      name: { en: "Occasional", si: "ඉඳහිට" },
      color: "info",
      icon: "user",
      min_amount: 20,
      min_bills: null,
      combine: "either",
    },
    {
      level: 4,
      key: "new",
      name: { en: "New", si: "නව" },
      color: "neutral",
      icon: "seed",
      min_amount: 0,
      min_bills: null,
      combine: "either",
    },
  ],
  downgrade_grace_days: 30,
  unpaid_cap: {
    enabled: true,
    max_owed: 50000,
    max_days_since_payment: 30,
    cap_at_level: 3,
  },
  blacklisted_level: 4,
  show_on: {
    pos: true,
    customer_list: true,
    invoices: true,
    call_popup: true,
    reports: true,
    dashboard: true,
  },
};

const sanitizeKey = (raw, fallback) => {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
};

const TierRowInputSchema = z.object({
  level: z.coerce.number().int().min(1).max(6),
  key: z.string().trim().max(40).optional(),
  name: z.object({
    en: z.string().trim().min(1, "English tier name is required").max(40),
    si: z.string().trim().max(60).optional().default(""),
  }),
  color: z.enum(["amber", "brand", "info", "success", "warning", "danger", "neutral"]).default("neutral"),
  icon: z.enum(["star", "check", "dot", "seed", "crown", "shield", "bolt", "repeat", "user"]).default("dot"),
  min_amount: z.coerce.number().min(0).default(0),
  min_bills: z.preprocess(
    (v) => (v === "" || v === undefined ? null : v),
    z.coerce.number().int().min(1).max(10000).nullable(),
  ),
  combine: z.enum(["either", "both"]).default("either"),
});

const TierSettingsInputSchema = z
  .object({
    enabled: z.boolean().default(true),
    line_mode: z.enum(["fixed", "rank"]).default("fixed"),
    rank_shares: z.array(z.coerce.number().min(0).max(100)).min(2).max(6),
    monthly_check: z.boolean().default(true),
    metric: z.enum(["points", "paid", "billed"]).default("points"),
    points: z
      .object({
        rupees_per_point: z.coerce.number().min(1).max(1000000).default(100),
        points_per_visit: z.coerce.number().min(0).max(100000).default(10),
      })
      .default({ ...DEFAULT_TIER_SETTINGS.points }),
    window_days: z.coerce
      .number()
      .int()
      .refine((v) => v === 0 || (v >= 30 && v <= 3650), "Window must be 0 (all time) or 30 to 3650 days.")
      .default(180),
    tiers: z.array(TierRowInputSchema).min(2).max(6),
    downgrade_grace_days: z.coerce.number().int().min(0).max(120).default(30),
    unpaid_cap: z.object({
      enabled: z.boolean().default(true),
      max_owed: z.coerce.number().min(0).default(50000),
      max_days_since_payment: z.coerce.number().int().min(0).max(3650).default(30),
      cap_at_level: z.coerce.number().int().min(1).max(6),
    }),
    blacklisted_level: z.coerce.number().int().min(1).max(6),
    show_on: z
      .object({
        pos: z.boolean().default(true),
        customer_list: z.boolean().default(true),
        invoices: z.boolean().default(true),
        call_popup: z.boolean().default(true),
        reports: z.boolean().default(true),
        dashboard: z.boolean().default(true),
      })
      .default({ ...DEFAULT_TIER_SETTINGS.show_on }),
  })
  .superRefine((val, ctx) => {
    const sorted = [...val.tiers].sort((a, b) => a.level - b.level);
    for (let i = 0; i < sorted.length; i += 1) {
      if (sorted[i].level !== i + 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tiers"],
          message: `Tier levels must be contiguous 1..${sorted.length}.`,
        });
        break;
      }
      if (i > 0 && Number(sorted[i].min_amount) > Number(sorted[i - 1].min_amount)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tiers", i, "min_amount"],
          message: `Tier ${sorted[i].level} min_amount cannot exceed Tier ${sorted[i - 1].level} min_amount.`,
        });
      }
    }

    const last = sorted[sorted.length - 1];
    if (last) {
      if (Number(last.min_amount) !== 0 || last.min_bills !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tiers", sorted.length - 1],
          message: "The lowest tier must be a catch-all with min_amount 0 and no min_bills.",
        });
      }
    }

    if (val.rank_shares.length !== sorted.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["rank_shares"],
        message: "rank_shares must have one entry per tier.",
      });
    } else {
      const sum = val.rank_shares.reduce((acc, s) => acc + Number(s || 0), 0);
      if (Math.abs(sum - 100) > 0.01) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["rank_shares"],
          message: `rank_shares must add up to 100% (currently ${Math.round(sum * 100) / 100}%).`,
        });
      }
    }

    const maxLevel = sorted.length;
    if (val.unpaid_cap.cap_at_level > maxLevel) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["unpaid_cap", "cap_at_level"],
        message: `cap_at_level must be between 1 and ${maxLevel}.`,
      });
    }
    if (val.blacklisted_level > maxLevel) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["blacklisted_level"],
        message: `blacklisted_level must be between 1 and ${maxLevel}.`,
      });
    }
  });

export const stripTierMetadata = (raw) => {
  if (!raw || typeof raw !== "object") return {};
  const { suggestion, last_saved_counts, ...clean } = raw;
  return clean;
};

export const normalizeValidatedTierSettings = (parsed) => {
  const tiers = [...parsed.tiers]
    .sort((a, b) => a.level - b.level)
    .map((t, idx) => ({
      level: idx + 1,
      key: sanitizeKey(t.key || t.name.en, `tier_${idx + 1}`),
      name: {
        en: t.name.en.trim(),
        si: (t.name.si || "").trim() || t.name.en.trim(),
      },
      color: t.color,
      icon: t.icon,
      min_amount: Number(t.min_amount) || 0,
      min_bills: t.min_bills == null ? null : Number(t.min_bills),
      combine: t.combine || "either",
    }));

  return {
    enabled: Boolean(parsed.enabled),
    line_mode: parsed.line_mode,
    rank_shares: parsed.rank_shares.map((n) => Math.round(Number(n) * 100) / 100),
    monthly_check: Boolean(parsed.monthly_check),
    metric: parsed.metric,
    points: {
      rupees_per_point: Number(parsed.points.rupees_per_point),
      points_per_visit: Number(parsed.points.points_per_visit),
    },
    window_days: Number(parsed.window_days),
    tiers,
    downgrade_grace_days: Number(parsed.downgrade_grace_days),
    unpaid_cap: {
      enabled: Boolean(parsed.unpaid_cap.enabled),
      max_owed: Number(parsed.unpaid_cap.max_owed) || 0,
      max_days_since_payment: Number(parsed.unpaid_cap.max_days_since_payment) || 0,
      cap_at_level: Number(parsed.unpaid_cap.cap_at_level),
    },
    blacklisted_level: Number(parsed.blacklisted_level),
    show_on: {
      pos: Boolean(parsed.show_on?.pos ?? true),
      customer_list: Boolean(parsed.show_on?.customer_list ?? true),
      invoices: Boolean(parsed.show_on?.invoices ?? true),
      call_popup: Boolean(parsed.show_on?.call_popup ?? true),
      reports: Boolean(parsed.show_on?.reports ?? true),
      dashboard: Boolean(parsed.show_on?.dashboard ?? true),
    },
  };
};

/**
 * Validates and normalizes draft tier settings. Throws ZodError (caller translates to 400).
 */
export const validateTierSettings = (rawInput) => {
  const cleaned = stripTierMetadata(rawInput);
  const parsed = TierSettingsInputSchema.parse(cleaned);
  return normalizeValidatedTierSettings(parsed);
};

export const mergeTierSettings = (raw = {}) => {
  const clean = stripTierMetadata(parseJsonField(raw, {}));
  const candidate = {
    ...DEFAULT_TIER_SETTINGS,
    ...clean,
    rank_shares: Array.isArray(clean.rank_shares) && clean.rank_shares.length
      ? clean.rank_shares
      : DEFAULT_TIER_SETTINGS.rank_shares,
    tiers: Array.isArray(clean.tiers) && clean.tiers.length
      ? clean.tiers
      : DEFAULT_TIER_SETTINGS.tiers,
    points: { ...DEFAULT_TIER_SETTINGS.points, ...(clean.points || {}) },
    unpaid_cap: {
      ...DEFAULT_TIER_SETTINGS.unpaid_cap,
      ...(clean.unpaid_cap || {}),
    },
    show_on: {
      ...DEFAULT_TIER_SETTINGS.show_on,
      ...(clean.show_on || {}),
    },
  };

  const result = TierSettingsInputSchema.safeParse(candidate);
  if (result.success) {
    return normalizeValidatedTierSettings(result.data);
  }
  return structuredClone(DEFAULT_TIER_SETTINGS);
};

export const readTierConfigRecord = async (models) => {
  if (!models?.TenantConfig?.findOne) {
    return {
      config: null,
      customSettings: {},
      rawTiersBlock: {},
      settings: structuredClone(DEFAULT_TIER_SETTINGS),
      suggestion: null,
      lastSavedCounts: null,
      timezone: SHOP_TIMEZONE,
    };
  }
  const config = await models.TenantConfig.findOne();
  const customSettings = parseJsonField(config?.custom_settings, {});
  const rawTiersBlock = parseJsonField(customSettings?.customer_tiers, {});
  return {
    config,
    customSettings,
    rawTiersBlock,
    settings: mergeTierSettings(rawTiersBlock),
    suggestion: rawTiersBlock?.suggestion || null,
    lastSavedCounts: rawTiersBlock?.last_saved_counts || null,
    timezone: config?.timezone || SHOP_TIMEZONE,
  };
};

export const getTierSettings = async (models) => {
  const rec = await readTierConfigRecord(models);
  return rec.settings;
};

export const localizedTierName = (tierDef, lang = "en") => {
  if (!tierDef?.name) return "";
  const base = String(lang || "en").toLowerCase().split("-")[0];
  if (base === "si" && tierDef.name.si) return tierDef.name.si;
  return tierDef.name.en || tierDef.name.si || "";
};

export const resolveTierMeta = (settings, level, lang = "en") => {
  if (!settings?.enabled || level == null) return null;
  const num = Number(level);
  const found = (settings.tiers || []).find((t) => Number(t.level) === num);
  if (!found) return null;
  return {
    level: Number(found.level),
    key: found.key,
    name: localizedTierName(found, lang),
    name_en: found.name?.en || "",
    name_si: found.name?.si || found.name?.en || "",
    color: found.color,
    icon: found.icon,
  };
};

export const isOverrideActiveOnDay = (row, todayYmd) => {
  if (!row || row.tier_override_level == null) return false;
  if (!row.tier_override_until) return true;
  return String(row.tier_override_until).slice(0, 10) >= todayYmd;
};

export const computeNextTierHint = (settings, currentLevel, metricValue, billCount, lang = "en") => {
  if (!settings?.enabled || currentLevel == null || Number(currentLevel) <= 1) return null;
  if (settings.line_mode !== "fixed") return null;
  const targetLevel = Number(currentLevel) - 1;
  const target = (settings.tiers || []).find((t) => Number(t.level) === targetLevel);
  if (!target) return null;
  const metric = Number(metricValue || 0);
  const bills = Number(billCount || 0);
  const amountNeeded = Math.max(0, Math.round((Number(target.min_amount || 0) - metric) * 100) / 100);
  const billsNeeded =
    target.min_bills != null ? Math.max(0, Number(target.min_bills) - bills) : null;
  return {
    level: target.level,
    key: target.key,
    name: localizedTierName(target, lang),
    name_en: target.name?.en || "",
    name_si: target.name?.si || target.name?.en || "",
    color: target.color,
    min_amount: Number(target.min_amount || 0),
    min_bills: target.min_bills,
    combine: target.combine || "either",
    amount_needed: amountNeeded,
    bills_needed: billsNeeded,
  };
};

/**
 * Pure synchronous in-memory decoration of a customer record using columns already
 * loaded from CUSTOMERS plus shop settings. Zero SQL queries or joins.
 */
export const buildTierDecoration = (customerRow, settings, { lang = "en", todayYmd = null } = {}) => {
  if (!customerRow) return null;
  const row = typeof customerRow.toJSON === "function" ? customerRow.toJSON() : customerRow;
  if (!settings?.enabled) {
    return {
      tier_enabled: false,
      tier_level: null,
      tier_key: null,
      tier_name: null,
      tier_name_en: null,
      tier_name_si: null,
      tier_color: null,
      tier_icon: null,
      tier_pinned: false,
      tier_auto_level: row.tier_auto_level ?? null,
      tier_auto_name: null,
      tier_since: row.tier_since ?? null,
      tier_metric_value: row.tier_metric_value != null ? Number(row.tier_metric_value) : null,
      tier_bill_count: row.tier_bill_count != null ? Number(row.tier_bill_count) : null,
      tier_window_days: settings?.window_days ?? 180,
      tier_metric: settings?.metric ?? "points",
      tier_show_on: settings?.show_on ?? DEFAULT_TIER_SETTINGS.show_on,
      next_tier: null,
    };
  }

  const day = todayYmd || dayInShopTz(new Date());
  const level = row.tier_level != null ? Number(row.tier_level) : null;
  const meta = resolveTierMeta(settings, level, lang);
  const autoLevel = row.tier_auto_level != null ? Number(row.tier_auto_level) : null;
  const autoMeta = resolveTierMeta(settings, autoLevel, lang);
  const pinned = isOverrideActiveOnDay(row, day);
  const metricVal = row.tier_metric_value != null ? Number(row.tier_metric_value) : null;
  const billCount = row.tier_bill_count != null ? Number(row.tier_bill_count) : null;

  return {
    tier_enabled: true,
    tier_level: level,
    tier_key: meta?.key ?? null,
    tier_name: meta?.name ?? null,
    tier_name_en: meta?.name_en ?? null,
    tier_name_si: meta?.name_si ?? null,
    tier_color: meta?.color ?? null,
    tier_icon: meta?.icon ?? null,
    tier_pinned: pinned,
    tier_auto_level: autoLevel,
    tier_auto_name: autoMeta?.name ?? null,
    tier_override_level: row.tier_override_level != null ? Number(row.tier_override_level) : null,
    tier_override_reason: row.tier_override_reason ?? null,
    tier_override_until: row.tier_override_until ? String(row.tier_override_until).slice(0, 10) : null,
    tier_since: row.tier_since ?? null,
    tier_metric_value: metricVal,
    tier_bill_count: billCount,
    tier_evaluated_at: row.tier_evaluated_at ?? null,
    tier_below_since: row.tier_below_since ?? null,
    tier_window_days: settings.window_days,
    tier_metric: settings.metric,
    tier_show_on: settings.show_on,
    next_tier: pinned ? null : computeNextTierHint(settings, level, metricVal, billCount, lang),
  };
};

/** Badge figures as numbers. `is_rated` tells a real 5 stars from the 5 every new customer starts with. */
export const buildBadgeFigures = (row) => {
  const num = (v) => (v == null ? null : Number(v));
  const damage = num(row.damage_bills);
  return {
    lifetime_paid: num(row.lifetime_paid),
    lifetime_visits: num(row.lifetime_visits),
    returned_owed: num(row.returned_owed),
    damage_bills: damage,
    damage_warning: (damage || 0) >= DAMAGE_WARNING_BILLS,
    is_rated: Number(row.rating_count || 0) > 0 || (row.rating != null && Number(row.rating) !== 5),
  };
};

export const decorateCustomerWithTier = (customerRow, settings, options = {}) => {
  if (!customerRow) return customerRow;
  const plain = typeof customerRow.toJSON === "function" ? customerRow.toJSON() : { ...customerRow };
  return {
    ...plain,
    ...buildTierDecoration(plain, settings, options),
    ...buildBadgeFigures(plain),
  };
};
