import { Op } from "sequelize";
import { dayInShopTz } from "../../utils/rentalDays.js";
import {
  SHOP_TIMEZONE,
  readTierConfigRecord,
} from "./settings.js";
import { fetchCustomerTierFigures, previewTiers, round2 } from "./engine.js";

const roundTo = (n, step) => Math.max(0, Math.round((Number(n) || 0) / step) * step);

const detectUnbalanceReason = (countsByLevel, total, tiers, lastSavedCounts) => {
  if (total < 10) return null;

  const tier1Count = Number(countsByLevel[1] || 0);
  if (total >= 20 && tier1Count < 3) {
    return {
      code: "tier1_too_few",
      params: { count: tier1Count, total },
      message: `Only ${tier1Count} customers sit in Tier 1 out of ${total}.`,
    };
  }

  if (tier1Count / total > 0.1) {
    const pct = Math.round((tier1Count / total) * 100);
    return {
      code: "tier1_too_many",
      params: { count: tier1Count, total, pct },
      message: `${pct}% of customers (${tier1Count}/${total}) sit in Tier 1.`,
    };
  }

  for (const t of tiers) {
    const cnt = Number(countsByLevel[t.level] || 0);
    if (cnt / total > 0.7) {
      const pct = Math.round((cnt / total) * 100);
      return {
        code: "single_tier_crowded",
        params: { level: t.level, name: t.name.en, count: cnt, total, pct },
        message: `${pct}% of customers (${cnt}/${total}) sit in ${t.name.en}.`,
      };
    }
  }

  if (lastSavedCounts && typeof lastSavedCounts === "object") {
    for (const t of tiers) {
      const prev = Number(lastSavedCounts[String(t.level)] || 0);
      const curr = Number(countsByLevel[t.level] || 0);
      if (prev >= 5 && Math.abs(curr - prev) / prev > 0.5) {
        return {
          code: "tier_shift_over_50pct",
          params: { level: t.level, name: t.name.en, prev, curr },
          message: `${t.name.en} shifted from ${prev} to ${curr} customers since last save.`,
        };
      }
    }
  }

  return null;
};

const proposePercentileLines = (figures, settings) => {
  const sortedTiers = [...(settings.tiers || [])].sort((a, b) => a.level - b.level);
  const shares = settings.rank_shares || [];
  const step = settings.metric === "points" ? 10 : 1000;
  const metricsDesc = figures
    .map((f) => Math.max(0, Number(f.metricValue || 0)))
    .sort((a, b) => b - a);
  const total = metricsDesc.length;

  let cumPct = 0;
  let prevCap = Infinity;
  return sortedTiers.map((tier, idx) => {
    if (idx === sortedTiers.length - 1) {
      return { ...tier, min_amount: 0, min_bills: null };
    }
    cumPct += Number(shares[idx] || 0);
    const cutoffIdx = Math.max(0, Math.min(total - 1, Math.round((cumPct / 100) * total) - 1));
    let proposed = roundTo(metricsDesc[cutoffIdx] ?? 0, step);
    if (proposed > prevCap) proposed = prevCap;
    if (proposed < step && idx === 0 && metricsDesc[0] >= step) {
      proposed = roundTo(metricsDesc[0], step);
    }
    prevCap = proposed;
    return {
      ...tier,
      min_amount: proposed,
    };
  });
};

export const countCurrentLevels = (figures, settings) => {
  const counts = {};
  for (const t of settings.tiers || []) counts[t.level] = 0;
  const maxLevel = (settings.tiers || []).length || 4;
  for (const f of figures) {
    const lvl = f.tier_level != null ? Number(f.tier_level) : maxLevel;
    counts[lvl] = (counts[lvl] || 0) + 1;
  }
  return counts;
};

export const runMonthlyTierCheck = async (models, { now = new Date() } = {}) => {
  const rec = await readTierConfigRecord(models);
  const { config, customSettings, rawTiersBlock, settings, lastSavedCounts } = rec;

  if (!config || !settings.enabled || settings.line_mode !== "fixed" || !settings.monthly_check) {
    return { checked: false, suggested: false, skipped: "disabled_or_not_fixed" };
  }

  const figures = await fetchCustomerTierFigures(models, "all", { now, settings });
  const total = figures.length;
  const beforeCounts = countCurrentLevels(figures, settings);
  const reason = detectUnbalanceReason(beforeCounts, total, settings.tiers, lastSavedCounts);

  if (!reason) {
    if (rawTiersBlock?.suggestion) {
      await config.update({
        custom_settings: {
          ...customSettings,
          customer_tiers: {
            ...rawTiersBlock,
            suggestion: null,
          },
        },
      });
    }
    return { checked: true, suggested: false, total };
  }

  const proposedTiers = proposePercentileLines(figures, settings);
  const sameAsCurrent = proposedTiers.every(
    (p, idx) => Number(p.min_amount) === Number(settings.tiers[idx]?.min_amount),
  );
  if (sameAsCurrent) {
    return { checked: true, suggested: false, total, reason: "already_at_proposed" };
  }

  const draft = { ...settings, tiers: proposedTiers };
  const preview = await previewTiers(models, draft, { now });
  const afterCounts = {};
  for (const bucket of preview.tiers || []) {
    afterCounts[bucket.level] = bucket.customer_count;
  }

  const suggestion = {
    created_at: now.toISOString(),
    reason_code: reason.code,
    reason_params: reason.params,
    reason_message: reason.message,
    total_customers: total,
    proposed_tiers: proposedTiers,
    before_counts: beforeCounts,
    after_counts: afterCounts,
    moved_count: preview.moved_count,
  };

  await config.update({
    custom_settings: {
      ...customSettings,
      customer_tiers: {
        ...rawTiersBlock,
        suggestion,
      },
    },
  });

  return { checked: true, suggested: true, suggestion };
};

export const buildDailySummaryTierNote = async (models, { now = new Date(), timezone = SHOP_TIMEZONE } = {}) => {
  try {
    const rec = await readTierConfigRecord(models);
    if (!rec?.settings?.enabled) return null;

    const parts = [];
    if (rec.suggestion) {
      parts.push("tier line suggestion ready");
    }

    if (models?.CustomerTierHistory?.findAll) {
      const todayYmd = dayInShopTz(now, timezone);
      const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const rows = await models.CustomerTierHistory.findAll({
        where: {
          createdAt: { [Op.gte]: since },
          from_level: { [Op.in]: [1, 2] },
        },
        attributes: ["from_level", "to_level"],
        raw: true,
      });
      const drops = (rows || []).filter(
        (r) => r.from_level != null && Number(r.to_level) > Number(r.from_level),
      ).length;
      if (drops > 0) {
        parts.push(`${drops} key/regular tier ${drops === 1 ? "drop" : "drops"} (${todayYmd})`);
      }
    }

    return parts.length > 0 ? parts.join(" · ") : null;
  } catch {
    return null;
  }
};

export const computeTierDistributionStats = (rows, settings) => {
  const counts = countCurrentLevels(rows, settings);
  const total = rows.length || 1;
  return Object.fromEntries(
    Object.entries(counts).map(([lvl, c]) => [lvl, { count: c, pct: round2((c / total) * 100) }]),
  );
};
