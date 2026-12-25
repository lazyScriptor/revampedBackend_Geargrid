// Customer Tiers on real MySQL: idempotent migration (run twice), 40 synthetic customers,
// fixed & rank evaluations, fake-clock window & 30-day downgrade grace, previewTiers parity,
// monthly balance check, coalesced post-commit scheduler, and initial backfill push suppression.
// Skipped unless GG_TEST_MYSQL_URL is set.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PAID_TIER_SETTINGS } from "../helpers/paidTierSettings.js";
import { DB_URL, openTestDb } from "./mysqlTestDb.js";

const mockNotifyEvent = vi.fn().mockResolvedValue({ sent: 1, reached: 1 });
const mockTouchBrief = vi.fn().mockResolvedValue(0);

vi.mock("../../src/services/pushEventService.js", async () => {
  const actual = await vi.importActual("../../src/services/pushEventService.js");
  return {
    ...actual,
    notifyEvent: (...args) => mockNotifyEvent(...args),
  };
});

vi.mock("../../src/services/customerBriefService.js", async () => {
  const actual = await vi.importActual("../../src/services/customerBriefService.js");
  return {
    ...actual,
    touchCustomerBrief: (...args) => mockTouchBrief(...args),
  };
});

const { initTenantModels } = await import("../../src/models/index.js");
const { up: tiersMigration } = await import("../../migrations/tenant/20261217000100-customer-tiers.js");
const {
  evaluateCustomers,
  previewTiers,
  runMonthlyTierCheck,
  scheduleCustomerTierEvaluation,
  flushScheduledTierEvaluations,
  clearScheduledTierEvaluations,
} = await import("../../src/modules/tiers/index.js");

const T_BASE = new Date("2026-12-01T10:00:00.000Z");
const daysAgo = (n) => new Date(T_BASE.getTime() - n * 24 * 60 * 60 * 1000);
const daysAhead = (n) => new Date(T_BASE.getTime() + n * 24 * 60 * 60 * 1000);

describe.skipIf(!DB_URL)("customer tiers on real MySQL", () => {
  let sequelize;
  let models;
  let adminUserId;
  const customers = [];

  beforeAll(async () => {
    sequelize = await openTestDb("tiers");
    models = initTenantModels(sequelize);
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 0");
    await sequelize.sync({ force: true });
    await sequelize.query("SET FOREIGN_KEY_CHECKS = 1");

    const adminRole = await models.Role.create({ role_name: "Administrator", hierarchy_level: 100 });
    const staffRole = await models.Role.create({ role_name: "Staff", hierarchy_level: 10 });
    const qi = sequelize.getQueryInterface();
    // Drop tier columns once so the migration itself adds them cleanly, then run migration TWICE.
    await qi.dropTable("CUSTOMER_TIER_SETTINGS_HISTORY").catch(() => {});
    await qi.dropTable("CUSTOMER_TIER_HISTORY").catch(() => {});
    await tiersMigration({ context: qi });
    await tiersMigration({ context: qi });

    const admin = await models.User.create({
      username: "tier_admin",
      email: "tier_admin@synthetic.test",
      password_hash: "x",
      first_name: "Test",
      last_name: "Admin",
      nic_no: "SYNTH-ADM-01",
      is_active: true,
    });
    await admin.setRoles([adminRole.role_id]);
    adminUserId = admin.user_id;

    const overridePerm = await models.Permission.findOne({
      where: { permission_code: "customer:tier_override" },
    });
    expect(overridePerm).toBeTruthy();
    const adminPerms = await adminRole.getPermissions();
    const staffPerms = await staffRole.getPermissions();
    expect(adminPerms.some((p) => p.permission_code === "customer:tier_override")).toBe(true);
    expect(staffPerms.some((p) => p.permission_code === "customer:tier_override")).toBe(false);

    await models.TenantConfig.create({
      business_display_name: "Synthetic Tool Hire",
      timezone: "Asia/Colombo",
      custom_settings: {
        customer_tiers: PAID_TIER_SETTINGS,
      },
    });

    // Seed 40 synthetic active customers + 1 walk-in + 1 soft-deleted
    for (let i = 1; i <= 40; i += 1) {
      const cust = await models.Customer.create({
        customer_type: "Individual",
        nic_number: `SYNTH-NIC-${String(i).padStart(3, "0")}`,
        first_name: "Customer",
        last_name: String(i).padStart(2, "0"),
        phone_number: `+94770000${String(i).padStart(3, "0")}`,
        status: i === 40 ? "Blacklisted" : "Active",
        is_walk_in: false,
        customer_delete_status: false,
      });
      customers.push(cust);

      // Spend tiers:
      // 1..3: Tier 1 (600,000 paid across 5 bills)
      // 4..8: Tier 2 (about 12,000 paid)
      // 9..16: Tier 3 (about 3,000 paid)
      // 17..38: Tier 4 (500 paid)
      // 39: Overdue high spender (650,000 paid + 70,000 owed -> unpaid_cap at level 3)
      // 40: Blacklisted high spender (650,000 paid -> blacklisted_level 4)
      let totalPaidTarget = 500;
      let owedExtra = 0;
      let billCount = 1;

      if (i <= 3 || i === 39 || i === 40) {
        totalPaidTarget = 600000 + i * 1000;
        billCount = 5;
        if (i === 39) owedExtra = 70000;
      } else if (i <= 8) {
        totalPaidTarget = 12000 + i * 100;
        billCount = 2;
      } else if (i <= 16) {
        totalPaidTarget = 3000 + i * 100;
        billCount = 1;
      }

      const perBill = Math.round(totalPaidTarget / billCount);
      for (let b = 0; b < billCount; b += 1) {
        const isLast = b === billCount - 1;
        const paidAmt = isLast ? totalPaidTarget - perBill * (billCount - 1) : perBill;
        const totalAmt = paidAmt + (isLast ? owedExtra : 0);
        const inv = await models.Invoice.create({
          customer_id: cust.customer_id,
          issued_by_user_id: adminUserId,
          number_of_days_of_the_bill: 1,
          issued_date: daysAgo(10 + b),
          sub_total: totalAmt,
          total_amount: totalAmt,
          advance_paid: 0,
          status: owedExtra > 0 && isLast ? "PendingPayment" : "Completed",
          is_deleted: false,
        });
        await models.Payment.create({
          invoice_id: inv.invoice_id,
          payment_amount: paidAmt,
          payment_date: daysAgo(10 + b),
          method: "Cash",
          received_by_user_id: adminUserId,
          is_voided: false,
        });
      }
    }

    // Add a voided payment + deleted invoice for customer 17 (must be ignored by engine)
    const delInv = await models.Invoice.create({
      customer_id: customers[16].customer_id,
      issued_by_user_id: adminUserId,
          number_of_days_of_the_bill: 1,
      issued_date: daysAgo(5),
      sub_total: 900000,
      total_amount: 900000,
      status: "Completed",
      is_deleted: true,
    });
    await models.Payment.create({
      invoice_id: delInv.invoice_id,
      payment_amount: 900000,
      payment_date: daysAgo(5),
      method: "Cash",
      received_by_user_id: adminUserId,
      is_voided: false,
    });
    const activeInv17 = await models.Invoice.findOne({
      where: { customer_id: customers[16].customer_id, is_deleted: false },
    });
    await models.Payment.create({
      invoice_id: activeInv17.invoice_id,
      payment_amount: 900000,
      payment_date: daysAgo(4),
      method: "Cash",
      received_by_user_id: adminUserId,
      is_voided: true,
    });

    // Walk-in & deleted customers must be excluded from evaluation
    await models.Customer.create({
      customer_type: "Individual",
      nic_number: "SYNTH-WALKIN-1",
      first_name: "Walk",
      last_name: "In",
      phone_number: "+94779990001",
      is_walk_in: true,
      customer_delete_status: false,
    });
    await models.Customer.create({
      customer_type: "Individual",
      nic_number: "SYNTH-DEL-1",
      first_name: "Deleted",
      last_name: "User",
      phone_number: "+94779990002",
      is_walk_in: false,
      customer_delete_status: true,
    });
  }, 120000);

  beforeEach(() => {
    mockNotifyEvent.mockClear();
    mockTouchBrief.mockClear();
    clearScheduledTierEvaluations();
  });

  afterAll(async () => {
    clearScheduledTierEvaluations();
    await sequelize?.close();
  });

  it("evaluates all 40 active customers cleanly on initial backfill with 0 tier-up pushes", async () => {
    const res = await evaluateCustomers(models, "all", { now: T_BASE, reasonContext: "auto" });
    expect(res.evaluated).toBe(40);
    expect(res.moved).toBe(40);
    // Refinement #4: ZERO pushes on first backfill from null!
    expect(mockNotifyEvent).not.toHaveBeenCalled();

    const c1 = await models.Customer.findByPk(customers[0].customer_id);
    const c5 = await models.Customer.findByPk(customers[4].customer_id);
    const c10 = await models.Customer.findByPk(customers[9].customer_id);
    const c17 = await models.Customer.findByPk(customers[16].customer_id);
    const c39 = await models.Customer.findByPk(customers[38].customer_id);
    const c40 = await models.Customer.findByPk(customers[39].customer_id);

    expect(c1.tier_level).toBe(1);
    expect(c5.tier_level).toBe(2);
    expect(c10.tier_level).toBe(3);
    expect(c17.tier_level).toBe(4);
    expect(Number(c17.tier_metric_value)).toBe(500);
    expect(c39.tier_level).toBe(3);
    expect(c39.tier_auto_level).toBe(1);
    expect(c40.tier_level).toBe(4);

    // Repeat evaluation with no changes writes 0 history rows and triggers no brief touches
    mockTouchBrief.mockClear();
    const rerun = await evaluateCustomers(models, "all", { now: T_BASE, reasonContext: "auto" });
    expect(rerun.moved).toBe(0);
    expect(rerun.updated).toBe(0);
    expect(mockTouchBrief).not.toHaveBeenCalled();
  });

  it("sends customer_tier_up push when an existing Tier 4 customer earns a real upgrade to Tier 1 or Tier 2", async () => {
    const c18 = customers[17];
    const inv = await models.Invoice.create({
      customer_id: c18.customer_id,
      issued_by_user_id: adminUserId,
          number_of_days_of_the_bill: 1,
      issued_date: daysAgo(1),
      sub_total: 12000,
      total_amount: 12000,
      status: "Completed",
      is_deleted: false,
    });
    await models.Payment.create({
      invoice_id: inv.invoice_id,
      payment_amount: 12000,
      payment_date: daysAgo(1),
      method: "Cash",
      received_by_user_id: adminUserId,
      is_voided: false,
    });

    const res = await evaluateCustomers(models, [c18.customer_id], { now: T_BASE });
    expect(res.moved).toBe(1);
    expect(mockNotifyEvent).toHaveBeenCalledTimes(1);
    expect(mockNotifyEvent.mock.calls[0][1]).toBe("customer_tier_up");

    const updated = await models.Customer.findByPk(c18.customer_id);
    expect(updated.tier_level).toBe(2);
  });

  it("respects fake-clock 180-day window expiry and 30-day downgrade grace", async () => {
    // At +185 days, customer 1's old bills exit the 180-day window -> grace starts at +185d
    const tGraceStart = daysAhead(185);
    await evaluateCustomers(models, [customers[0].customer_id], { now: tGraceStart });
    let c1 = await models.Customer.findByPk(customers[0].customer_id);
    expect(c1.tier_level).toBe(1); // still held during grace
    expect(c1.tier_below_since).toBeTruthy();

    // At +205 days (20 days into 30-day grace), still held
    await evaluateCustomers(models, [customers[0].customer_id], { now: daysAhead(205) });
    c1 = await models.Customer.findByPk(customers[0].customer_id);
    expect(c1.tier_level).toBe(1);

    // At +216 days (31 days after tGraceStart), drops to Tier 4
    await evaluateCustomers(models, [customers[0].customer_id], { now: daysAhead(216) });
    c1 = await models.Customer.findByPk(customers[0].customer_id);
    expect(c1.tier_level).toBe(4);
    expect(c1.tier_below_since).toBeNull();
  });

  it("previewTiers matches real settings_changed recalculation without mutating DB", async () => {
    const draft = {
      ...PAID_TIER_SETTINGS,
      line_mode: "rank",
      rank_shares: [10, 20, 30, 40],
      tiers: PAID_TIER_SETTINGS.tiers.map((t) => ({
        ...t,
        min_amount: t.level === 4 ? 0 : 1000,
        min_bills: null,
      })),
    };

    const beforeC2 = await models.Customer.findByPk(customers[1].customer_id);
    const prevLevelBefore = beforeC2.tier_level;

    const preview = await previewTiers(models, draft, { now: T_BASE });
    expect(preview.total_customers).toBe(40);
    // Dry run did not change DB
    const afterDry = await models.Customer.findByPk(customers[1].customer_id);
    expect(afterDry.tier_level).toBe(prevLevelBefore);

    // Real settings_changed apply produces exact same distribution
    const real = await evaluateCustomers(models, "all", {
      now: T_BASE,
      settings: draft,
      reasonContext: "settings_changed",
    });
    expect(real.moved).toBe(preview.moved_count);
    expect(real.distribution).toEqual(preview.tiers);
  });

  it("runMonthlyTierCheck stores a balanced suggestion when thresholds are skewed", async () => {
    // Restore fixed settings with an unrealistically high Key threshold so most customers sit in bottom tiers
    const skewed = {
      ...PAID_TIER_SETTINGS,
      line_mode: "fixed",
      monthly_check: true,
      tiers: PAID_TIER_SETTINGS.tiers.map((t) =>
        t.level === 1 ? { ...t, min_amount: 9999999, min_bills: null } : t,
      ),
    };
    const cfg = await models.TenantConfig.findOne();
    await cfg.update({ custom_settings: { customer_tiers: skewed } });
    await evaluateCustomers(models, "all", {
      now: T_BASE,
      settings: skewed,
      reasonContext: "settings_changed",
    });

    const monthly = await runMonthlyTierCheck(models, { now: T_BASE });
    expect(monthly.checked).toBe(true);
    expect(monthly.suggested).toBe(true);
    expect(monthly.suggestion.proposed_tiers).toHaveLength(4);
    expect(monthly.suggestion.moved_count).toBeGreaterThanOrEqual(0);
  });

  it("coalesces burst post-commit scheduleCustomerTierEvaluation calls and ignores rolled-back txs", async () => {
    const target = customers[20];
    // Earlier tests left skewed settings in TenantConfig; restore the defaults for this one.
    const cfgReset = await models.TenantConfig.findOne();
    await cfgReset.update({ custom_settings: { customer_tiers: PAID_TIER_SETTINGS } });
    await models.Customer.update({ tier_level: 4, tier_auto_level: 4 }, { where: { customer_id: target.customer_id } });

    // Rolled-back transaction must never enqueue
    await expect(
      sequelize.transaction(async (t) => {
        await models.Invoice.create(
          {
            customer_id: target.customer_id,
            issued_by_user_id: adminUserId,
          number_of_days_of_the_bill: 1,
            issued_date: T_BASE,
            sub_total: 750000,
            total_amount: 750000,
            status: "Completed",
            is_deleted: false,
          },
          { transaction: t },
        );
        scheduleCustomerTierEvaluation(models, target.customer_id, { transaction: t, delayMs: 5000 });
        throw new Error("force rollback");
      }),
    ).rejects.toThrow("force rollback");

    await flushScheduledTierEvaluations();
    let checkTarget = await models.Customer.findByPk(target.customer_id);
    expect(checkTarget.tier_level).toBe(4);

    // Burst of 5 calls after committed save coalesces into 1 evaluation
    const spyUpdate = vi.spyOn(models.Customer, "update");
    await sequelize.transaction(async (t) => {
      const inv = await models.Invoice.create(
        {
          customer_id: target.customer_id,
          issued_by_user_id: adminUserId,
          number_of_days_of_the_bill: 1,
          issued_date: new Date(),
          sub_total: 750000,
          total_amount: 750000,
          status: "Completed",
          is_deleted: false,
        },
        { transaction: t },
      );
      await models.Payment.create(
        {
          invoice_id: inv.invoice_id,
          payment_amount: 750000,
          payment_date: new Date(),
          method: "Cash",
          received_by_user_id: adminUserId,
          is_voided: false,
        },
        { transaction: t },
      );
      for (let k = 0; k < 5; k += 1) {
        scheduleCustomerTierEvaluation(models, target.customer_id, { transaction: t, delayMs: 5000 });
      }
    });

    await flushScheduledTierEvaluations();
    expect(spyUpdate).toHaveBeenCalledTimes(1);
    spyUpdate.mockRestore();

    checkTarget = await models.Customer.findByPk(target.customer_id);
    expect(checkTarget.tier_level).toBe(1);
  });

  it("window edge: a payment exactly 180 days back counts, one second earlier does not; paid vs billed", async () => {
    const cfg = await models.TenantConfig.findOne();
    await cfg.update({ custom_settings: { customer_tiers: PAID_TIER_SETTINGS } });
    const now = new Date("2026-12-17T19:30:00.000Z"); // 01:00 Asia/Colombo on 18 Dec
    const edge = new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000);
    const mk = async (tag, payAt, { paid, billed }) => {
      const c = await models.Customer.create({
        customer_type: "Individual",
        nic_number: `SYNTH-EDGE-${tag}`,
        first_name: "Edge",
        last_name: tag,
        phone_number: `+9477111${tag}`,
        status: "Active",
        is_walk_in: false,
        customer_delete_status: false,
      });
      const inv = await models.Invoice.create({
        customer_id: c.customer_id,
        issued_by_user_id: adminUserId,
        number_of_days_of_the_bill: 1,
        issued_date: payAt,
        sub_total: billed,
        total_amount: billed,
        status: "Active",
        is_deleted: false,
      });
      if (paid > 0) {
        await models.Payment.create({
          invoice_id: inv.invoice_id,
          payment_amount: paid,
          payment_date: payAt,
          method: "Cash",
          received_by_user_id: adminUserId,
          is_voided: false,
        });
      }
      return c;
    };
    const onEdge = await mk("001", edge, { paid: 25000, billed: 25000 });
    const justOut = await mk("002", new Date(edge.getTime() - 1000), { paid: 25000, billed: 25000 });
    const unpaid = await mk("003", new Date(now.getTime() - 86400000), { paid: 0, billed: 30000 });
    const ids = [onEdge, justOut, unpaid].map((c) => c.customer_id);

    await evaluateCustomers(models, ids, { now });
        const lv = async (c) => (await models.Customer.findByPk(c.customer_id)).tier_level;
    expect(await lv(onEdge)).toBe(1);
    expect(await lv(justOut)).toBe(4);
    expect(await lv(unpaid)).toBe(4); // billed 30,000 but paid nothing: not Key on the paid metric

    const billedSettings = { ...PAID_TIER_SETTINGS, metric: "billed" };
    const prev = await previewTiers(models, billedSettings, { now });
    expect(prev.total_customers).toBeGreaterThan(0);
    await evaluateCustomers(models, [unpaid.customer_id], { now, settings: billedSettings, reasonContext: "settings_changed" });
    expect(await lv(unpaid)).toBe(1);
  });
});
