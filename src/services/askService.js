// Ask GearGrid: a shop's questions, answered by hand in the super admin console and paid for with
// monthly credits.
//
// Money-like rules, so they hold even with two people pressing at once:
//   • the balance is the sum of an append-only ledger, never a stored number
//   • every change to a shop's credits or a question's status happens in a transaction that has
//     locked that shop's ASK_SHOPS row first
//   • sending reserves, answering charges, declining or cancelling first gives the credits back
//   • a question belongs to the month it was sent in (the shop's time zone), with no carry-over
//   • the monthly allowance is written the first time a month is touched, so no timer job is needed
//
// The shop is always the one in the login. Nothing here takes a shop from a request body.
import { Op, Transaction } from "sequelize";
import { getMasterModels } from "../models/master/index.js";
import { getTenantConnection } from "../config/database.js";
import { initTenantModels } from "../models/index.js";
import { DEFAULT_ASK_CREDITS } from "../config/planCatalog.js";
import { getTenantPlan } from "./planService.js";
import { createNotification } from "./notificationService.js";
import AppError from "../utils/AppError.js";

const SETTINGS_KEY = "ask_settings";
export const DEFAULT_TIMEZONE = "Asia/Colombo";
export const MAX_QUESTION = 1000;
export const MAX_ANSWER = 4000;
const MAX_WAITING = 30;
const UPGRADE = "upgrade";

/** The starting kinds of question. Their names are translated in the app unless renamed here. */
export const DEFAULT_KINDS = [
  { id: "how_to", name_en: "", name_si: "", cost: 20, active: true },
  { id: "check", name_en: "", name_si: "", cost: 50, active: true },
  { id: "report", name_en: "", name_si: "", cost: 150, active: true },
  { id: "job", name_en: "", name_si: "", cost: 250, active: true },
  { id: "fault", name_en: "", name_si: "", cost: 0, active: true },
];
const BUILT_IN = new Set(DEFAULT_KINDS.map((k) => k.id));

const parse = (v) => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
};

/** Plain text only: control characters go, line breaks stay. */
export const cleanText = (value, max) =>
  String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, max);

/** "YYYY-MM" of a moment in a time zone. */
export const monthIn = (timeZone, now = new Date()) => {
  const format = (tz) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit" }).format(now);
  try {
    return format(timeZone || DEFAULT_TIMEZONE).slice(0, 7);
  } catch {
    return format(DEFAULT_TIMEZONE).slice(0, 7);
  }
};

const shopModels = async (tenant) =>
  initTenantModels(await getTenantConnection(tenant.db_name, tenant.db_user, tenant.encrypted_db_pass, tenant.db_host));

/** Everything about one shop that the rules need. Found from the database name in the login. */
export const shopByDb = async (dbName) => {
  const { Tenant } = getMasterModels();
  const tenant = dbName ? await Tenant.findOne({ where: { db_name: dbName } }) : null;
  if (!tenant) throw new AppError("Shop not found.", 404);
  return tenant;
};

const shopById = async (tenantId) => {
  const { Tenant } = getMasterModels();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw new AppError("Tenant not found.", 404);
  return tenant;
};

const timezoneOf = async (tenant) => {
  try {
    const models = await shopModels(tenant);
    const config = await models.TenantConfig.findOne({ attributes: ["timezone"], order: [["updatedAt", "DESC"]] });
    return config?.timezone || DEFAULT_TIMEZONE;
  } catch {
    return DEFAULT_TIMEZONE;
  }
};

/** null when the plan can't be read: the allowance already written then stays as it is. */
const allowanceOf = async (tenant) => {
  const plan = await getTenantPlan(tenant.db_name);
  return plan ? (plan.credits ?? DEFAULT_ASK_CREDITS) : null;
};

export const isShopAdmin = async (models, userId) => {
  const user = await models.User.findByPk(userId, {
    include: [{ model: models.Role, attributes: ["role_name", "hierarchy_level"], through: { attributes: [] } }],
  });
  return Boolean(
    user?.Roles?.some((r) => Number(r.hierarchy_level) >= 100 || ["admin", "owner", "superadmin", "super_admin"].includes(String(r.role_name || "").toLowerCase().trim())),
  );
};

// ── settings: kinds of question and what they cost ──────────────────────────
export const getSettings = async () => {
  const { PlatformConfig } = getMasterModels();
  const row = await PlatformConfig.findByPk(SETTINGS_KEY);
  const stored = row ? parse(row.config_value) : null;
  return { version: stored?.version ?? 0, kinds: stored?.kinds?.length ? stored.kinds : DEFAULT_KINDS };
};

export const saveSettings = async ({ kinds, version } = {}, superAdminId = null) => {
  const current = await getSettings();
  if (Number(version) !== current.version) throw new AppError("These prices were changed by someone else. Reload and try again.", 409);
  if (!Array.isArray(kinds) || !kinds.length || kinds.length > 12) throw new AppError("Keep between 1 and 12 kinds of question.", 400);
  const seen = new Set();
  const clean = kinds.map((k, i) => {
    const id = /^[a-z0-9_]{2,40}$/.test(k?.id ?? "") && k.id !== UPGRADE ? k.id : `kind_${Date.now()}_${i}`;
    const name_en = cleanText(k?.name_en, 60);
    const name_si = cleanText(k?.name_si, 60);
    const cost = Number(k?.cost);
    if (seen.has(id)) throw new AppError("Two kinds have the same id.", 400);
    seen.add(id);
    if (!Number.isInteger(cost) || cost < 0 || cost > 100000) throw new AppError("A cost must be a whole number from 0.", 400);
    if (!BUILT_IN.has(id) && !(name_en && name_si)) throw new AppError("A new kind needs a name in English and in Sinhala.", 400);
    return { id, name_en, name_si, cost, active: k?.active !== false };
  });
  const { PlatformConfig } = getMasterModels();
  const value = { version: current.version + 1, kinds: clean };
  await PlatformConfig.upsert({ config_key: SETTINGS_KEY, config_value: value, updatedAt: new Date() });
  await audit(superAdminId, "ASK_PRICES_UPDATED", null, { kinds: clean.map(({ id, cost, active }) => ({ id, cost, active })) });
  return value;
};

// ── the ledger ──────────────────────────────────────────────────────────────
/** Runs `work` with the shop's row locked: one change to a shop's credits at a time. */
const withShopLock = async (tenantId, work) => {
  const { sequelize, AskShop } = getMasterModels();
  // Made outside the transaction: creating it inside would let two first sends deadlock.
  await AskShop.findOrCreate({ where: { tenant_id: tenantId } }).catch(async (err) => {
    if (!(await AskShop.findByPk(tenantId))) throw err;
  });
  return sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, async (transaction) => {
    const shop = await AskShop.findByPk(tenantId, { transaction, lock: transaction.LOCK.UPDATE });
    return work(transaction, shop);
  });
};

const sumOf = async (where, transaction) => {
  const { AskCreditEntry } = getMasterModels();
  return Number((await AskCreditEntry.sum("amount", { where, transaction })) || 0);
};

/** Writes this month's allowance, or the difference when the plan's amount has changed since. */
const ensureAllowance = async (transaction, tenantId, month, allowance) => {
  if (allowance === null) return;
  const given = await sumOf({ tenant_id: tenantId, month, type: "allowance" }, transaction);
  if (given === allowance) return;
  const { AskCreditEntry } = getMasterModels();
  await AskCreditEntry.create({ tenant_id: tenantId, month, type: "allowance", amount: allowance - given }, { transaction });
};

const balanceOf = async (transaction, tenantId, month) => {
  const { AskCreditEntry, AskQuestion } = getMasterModels();
  const rows = await AskCreditEntry.findAll({ where: { tenant_id: tenantId, month }, attributes: ["type", "amount"], transaction, raw: true });
  const total = (type) => rows.filter((r) => r.type === type).reduce((s, r) => s + Number(r.amount), 0);
  const sum = rows.reduce((s, r) => s + Number(r.amount), 0);
  const held = Number((await AskQuestion.sum("cost", { where: { tenant_id: tenantId, month, status: "waiting" }, transaction })) || 0);
  const used = Number((await AskQuestion.sum("cost", { where: { tenant_id: tenantId, month, status: "answered" }, transaction })) || 0);
  return { month, allowance: total("allowance"), extra: total("grant"), held, used, left: Math.max(0, sum), sum };
};

const publicBalance = ({ sum, ...b }) => b;

const currentBalance = async (tenant, now) => {
  const [timezone, allowance] = await Promise.all([timezoneOf(tenant), allowanceOf(tenant)]);
  const month = monthIn(timezone, now);
  return withShopLock(tenant.tenant_id, async (transaction) => {
    await ensureAllowance(transaction, tenant.tenant_id, month, allowance);
    return publicBalance(await balanceOf(transaction, tenant.tenant_id, month));
  });
};

// ── what a shop sees ────────────────────────────────────────────────────────
const shopView = (q) => ({
  id: q.question_id,
  kind: q.kind,
  kind_name_en: q.kind_name_en,
  kind_name_si: q.kind_name_si,
  topic: q.topic,
  body: q.body,
  cost: q.cost,
  status: q.status,
  answer: q.answer,
  answered_at: q.answered_at,
  asked_at: q.createdAt,
  asked_by: q.user_name,
  user_id: q.user_id,
  follow_up_of: q.follow_up_of,
});

const unreadWhere = (tenantId, userId) => ({
  tenant_id: tenantId,
  user_id: userId,
  status: { [Op.in]: ["answered", "declined"] },
  seen_at: null,
});

export const getShopAsk = async ({ dbName, userId, support = false, enabled = true, now = new Date() }) => {
  const tenant = await shopByDb(dbName);
  const models = await shopModels(tenant);
  const { AskQuestion, AskShop } = getMasterModels();
  const admin = await isShopAdmin(models, userId);
  const [settings, shop, balance, rows, unread, upgrade] = await Promise.all([
    getSettings(),
    AskShop.findByPk(tenant.tenant_id),
    currentBalance(tenant, now),
    AskQuestion.findAll({
      where: { tenant_id: tenant.tenant_id, ...(admin ? {} : { user_id: userId }) },
      order: [["createdAt", "DESC"], ["question_id", "DESC"]],
      limit: 50,
    }),
    AskQuestion.count({ where: unreadWhere(tenant.tenant_id, userId) }),
    AskQuestion.count({ where: { tenant_id: tenant.tenant_id, kind: UPGRADE, status: "waiting" } }),
  ]);
  const staffCanAsk = shop ? Boolean(shop.staff_can_ask) : true;
  // A follow-up that was turned down or taken back doesn't use up the one free one.
  const followed = new Set(
    (await AskQuestion.findAll({
      where: { tenant_id: tenant.tenant_id, follow_up_of: { [Op.in]: rows.map((r) => r.question_id) }, status: { [Op.in]: ["waiting", "answered"] } },
      attributes: ["follow_up_of"],
      raw: true,
    })).map((r) => r.follow_up_of),
  );
  return {
    enabled,
    is_admin: admin,
    support,
    staff_can_ask: staffCanAsk,
    can_ask: enabled && (admin || staffCanAsk),
    balance,
    kinds: settings.kinds.filter((k) => k.active).map(({ active, ...k }) => k),
    questions: rows.map((r) => ({
      ...shopView(r),
      mine: r.user_id === userId,
      unread: r.user_id === userId && !r.seen_at && ["answered", "declined"].includes(r.status),
      can_follow_up: r.status === "answered" && !r.follow_up_of && r.kind !== UPGRADE && !followed.has(r.question_id) && (admin || r.user_id === userId),
    })),
    unread,
    upgrade_pending: upgrade > 0,
  };
};

export const markSeen = async ({ dbName, userId, support = false }) => {
  // GearGrid looking around must not clear the shop's own "new answer" mark.
  if (support) return { seen: 0 };
  const tenant = await shopByDb(dbName);
  const { AskQuestion } = getMasterModels();
  const [seen] = await AskQuestion.update({ seen_at: new Date() }, { where: unreadWhere(tenant.tenant_id, userId) });
  return { seen };
};

export const setStaffCanAsk = async ({ dbName, userId, allowed }) => {
  const tenant = await shopByDb(dbName);
  if (!(await isShopAdmin(await shopModels(tenant), userId))) throw new AppError("Only the shop's admin can change this.", 403);
  if (typeof allowed !== "boolean") throw new AppError("Say yes or no.", 400);
  const { AskShop } = getMasterModels();
  await AskShop.upsert({ tenant_id: tenant.tenant_id, staff_can_ask: allowed });
  return { staff_can_ask: allowed };
};

const cleanKey = (key) => {
  const value = String(key ?? "").trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(value)) throw new AppError("Please try sending again.", 400);
  return value;
};

const personName = async (models, userId) => {
  const user = await models.User.findByPk(userId);
  return (`${user?.first_name ?? ""} ${user?.last_name ?? ""}`.trim() || user?.username || `#${userId}`).slice(0, 120);
};

const topicOf = (topic) => (/^[a-z_]{2,40}$/.test(topic ?? "") ? topic : null);
const screenOf = (screen) => (String(screen ?? "").startsWith("/") ? cleanText(screen, 200) : null);

/** Shared by a question and a follow-up: lock, refuse a repeat, check, write, reserve. */
const create = async ({ tenant, userId, admin, support, key, now, build }) => {
  const [timezone, allowance, models] = await Promise.all([timezoneOf(tenant), allowanceOf(tenant), shopModels(tenant)]);
  const userName = await personName(models, userId);
  const month = monthIn(timezone, now);
  const tenantId = tenant.tenant_id;
  return withShopLock(tenantId, async (transaction, shop) => {
    const { AskQuestion, AskCreditEntry } = getMasterModels();
    const repeat = await AskQuestion.findOne({ where: { tenant_id: tenantId, idempotency_key: key }, transaction });
    await ensureAllowance(transaction, tenantId, month, allowance);
    if (repeat) {
      if (repeat.user_id !== userId) throw new AppError("Please try sending again.", 409);
      return { question: shopView(repeat), balance: publicBalance(await balanceOf(transaction, tenantId, month)), repeated: true };
    }
    if (!admin && !shop.staff_can_ask) throw new AppError("Your shop's admin has turned off asking for staff.", 403);
    const waiting = await AskQuestion.count({ where: { tenant_id: tenantId, status: "waiting" }, transaction });
    if (waiting >= MAX_WAITING) throw new AppError("Many questions are still waiting. Please wait for an answer first.", 429);

    const fields = await build(transaction);
    const cost = support ? 0 : fields.cost;
    const balance = await balanceOf(transaction, tenantId, month);
    if (cost > 0 && balance.sum < cost) {
      throw Object.assign(new AppError("Not enough credits left this month.", 409), { code: "not_enough_credits" });
    }
    const question = await AskQuestion.create(
      { ...fields, cost, tenant_id: tenantId, user_id: userId, user_name: userName, month, by_support: support, idempotency_key: key, createdAt: now },
      { transaction },
    );
    if (cost > 0) {
      await AskCreditEntry.create({ tenant_id: tenantId, month, type: "reserve", amount: -cost, question_id: question.question_id }, { transaction });
    }
    return { question: shopView(question), balance: publicBalance(await balanceOf(transaction, tenantId, month)), repeated: false };
  });
};

export const sendQuestion = async ({ dbName, userId, support = false, key, input = {}, now = new Date() }) => {
  const tenant = await shopByDb(dbName);
  const body = cleanText(input.body, MAX_QUESTION);
  if (body.length < 3) throw new AppError("Write your question first.", 400);
  const kind = (await getSettings()).kinds.find((k) => k.id === input.kind && k.active);
  if (!kind) throw new AppError("Choose a kind of question.", 400);
  // The price shown is the price paid: a change since the box was opened is said out loud.
  if (!support && input.expected_cost !== undefined && Number(input.expected_cost) !== kind.cost) {
    throw Object.assign(new AppError("The price has changed. Check it and send again.", 409), { code: "price_changed" });
  }
  const admin = await isShopAdmin(await shopModels(tenant), userId);
  return create({
    tenant, userId, admin, support, now, key: cleanKey(key),
    build: () => ({
      kind: kind.id,
      kind_name_en: kind.name_en || null,
      kind_name_si: kind.name_si || null,
      topic: topicOf(input.topic),
      screen: screenOf(input.screen),
      body,
      cost: kind.cost,
    }),
  });
};

export const sendFollowUp = async ({ dbName, userId, support = false, key, questionId, input = {}, now = new Date() }) => {
  const tenant = await shopByDb(dbName);
  const body = cleanText(input.body, MAX_QUESTION);
  if (body.length < 3) throw new AppError("Write your question first.", 400);
  const admin = await isShopAdmin(await shopModels(tenant), userId);
  return create({
    tenant, userId, admin, support, now, key: cleanKey(key),
    build: async (transaction) => {
      const { AskQuestion } = getMasterModels();
      const parent = await AskQuestion.findOne({ where: { question_id: questionId, tenant_id: tenant.tenant_id }, transaction });
      if (!parent || (!admin && parent.user_id !== userId)) throw new AppError("Question not found.", 404);
      if (parent.status !== "answered" || parent.follow_up_of || parent.kind === UPGRADE) {
        throw new AppError("A follow-up can only be asked about an answered question.", 409);
      }
      const used = await AskQuestion.count({ where: { follow_up_of: parent.question_id, status: { [Op.in]: ["waiting", "answered"] } }, transaction });
      if (used) throw new AppError("The free follow-up for this question is already used.", 409);
      return {
        kind: parent.kind, kind_name_en: parent.kind_name_en, kind_name_si: parent.kind_name_si,
        topic: parent.topic, screen: parent.screen, body, cost: 0, follow_up_of: parent.question_id,
      };
    },
  });
};

/** "Get Enterprise": free, and only one open at a time for a shop. */
export const requestUpgrade = async ({ dbName, userId, support = false, input = {}, now = new Date() }) => {
  const tenant = await shopByDb(dbName);
  const models = await shopModels(tenant);
  if (!(await isShopAdmin(models, userId))) throw new AppError("Only the shop's admin can ask for an upgrade.", 403);
  const [timezone, userName] = await Promise.all([timezoneOf(tenant), personName(models, userId)]);
  return withShopLock(tenant.tenant_id, async (transaction) => {
    const { AskQuestion } = getMasterModels();
    const open = await AskQuestion.findOne({ where: { tenant_id: tenant.tenant_id, kind: UPGRADE, status: "waiting" }, transaction });
    if (open) return { question: shopView(open), already: true };
    const question = await AskQuestion.create(
      {
        tenant_id: tenant.tenant_id, user_id: userId, user_name: userName, kind: UPGRADE,
        topic: topicOf(input.topic), screen: screenOf(input.screen), body: "", cost: 0,
        month: monthIn(timezone, now), by_support: support, idempotency_key: `upgrade-${userId}-${now.getTime()}`, createdAt: now,
      },
      { transaction },
    );
    return { question: shopView(question), already: false };
  });
};

// ── finishing a question ────────────────────────────────────────────────────
/** Moves a waiting question on, and its reserved credits with it. */
const finish = async ({ tenantId, questionId, status, changes = {}, ledger }) =>
  withShopLock(tenantId, async (transaction) => {
    const { AskQuestion, AskCreditEntry } = getMasterModels();
    const question = await AskQuestion.findOne({ where: { question_id: questionId, tenant_id: tenantId }, transaction });
    if (!question) throw new AppError("Question not found.", 404);
    if (question.status !== "waiting") throw new AppError("This question is already finished.", 409);
    await question.update({ status, ...changes }, { transaction });
    if (question.cost > 0) {
      await AskCreditEntry.create(
        {
          tenant_id: tenantId, month: question.month, type: ledger, question_id: question.question_id,
          amount: ledger === "release" ? question.cost : 0,
          super_admin_id: changes.answered_by ?? null,
        },
        { transaction },
      );
    }
    return question;
  });

export const cancelQuestion = async ({ dbName, userId, questionId }) => {
  const tenant = await shopByDb(dbName);
  const { AskQuestion } = getMasterModels();
  const question = await AskQuestion.findOne({ where: { question_id: questionId, tenant_id: tenant.tenant_id } });
  if (!question || (question.user_id !== userId && !(await isShopAdmin(await shopModels(tenant), userId)))) {
    throw new AppError("Question not found.", 404);
  }
  const done = await finish({ tenantId: tenant.tenant_id, questionId, status: "cancelled", ledger: "release" });
  return { question: shopView(done) };
};

// ── the console ─────────────────────────────────────────────────────────────
const audit = async (superAdminId, action, tenantId, metadata) => {
  try {
    const { AuditLog } = getMasterModels();
    await AuditLog.create({ super_admin_id: superAdminId, action, target_tenant_id: tenantId, metadata });
  } catch (err) {
    console.error("Audit log failed:", err.message);
  }
};

const NOTICE = {
  en: { answered: "GearGrid answered your question", declined: "GearGrid could not take your question" },
  si: { answered: "GearGrid ඔබේ ප්‍රශ්නයට පිළිතුරු දුන්නා", declined: "GearGrid ට ඔබේ ප්‍රශ්නය බාරගත නොහැකි විය" },
};

/** Through the shop's bell and live socket only: nothing goes by SMS, WhatsApp or email. */
const tellShop = async (tenant, question) => {
  try {
    const models = await shopModels(tenant);
    const user = await models.User.findByPk(question.user_id);
    if (!user) return;
    const language = (user.language || tenant.default_language) === "en" ? "en" : "si";
    await createNotification(models, {
      userId: question.user_id,
      type: question.status === "answered" ? "success" : "warning",
      category: "ask_geargrid",
      title: NOTICE[language][question.status],
      message: cleanText(question.answer, 140) || null,
      payload: { question_id: question.question_id },
    });
  } catch (err) {
    console.warn("ask: could not tell the shop", err?.message);
  }
};

const resolveAsConsole = async ({ superAdminId, questionId, status, text }) => {
  const { AskQuestion } = getMasterModels();
  const found = await AskQuestion.findByPk(questionId);
  if (!found) throw new AppError("Question not found.", 404);
  const tenant = await shopById(found.tenant_id);
  const question = await finish({
    tenantId: tenant.tenant_id,
    questionId: found.question_id,
    status,
    ledger: status === "answered" ? "charge" : "release",
    changes: { answer: text || null, answered_by: superAdminId, answered_at: new Date() },
  });
  await audit(superAdminId, status === "answered" ? "ASK_ANSWERED" : "ASK_DECLINED", tenant.tenant_id, { question_id: question.question_id, cost: question.cost });
  await tellShop(tenant, question);
  return { question_id: question.question_id, status };
};

export const answerQuestion = async ({ superAdminId, questionId, answer }) => {
  const text = cleanText(answer, MAX_ANSWER);
  if (!text) throw new AppError("Write an answer first.", 400);
  return resolveAsConsole({ superAdminId, questionId, status: "answered", text });
};

export const declineQuestion = async ({ superAdminId, questionId, reason }) =>
  resolveAsConsole({ superAdminId, questionId, status: "declined", text: cleanText(reason, MAX_ANSWER) });

const FILTERS = {
  waiting: { status: "waiting" },
  answered: { status: "answered", kind: { [Op.ne]: UPGRADE } },
  declined: { status: "declined", kind: { [Op.ne]: UPGRADE } },
  upgrades: { kind: UPGRADE },
};

export const waitingCount = async () => ({ waiting: await getMasterModels().AskQuestion.count({ where: { status: "waiting" } }) });

export const listForConsole = async ({ filter = "waiting", page = 1 } = {}) => {
  const { AskQuestion, Tenant } = getMasterModels();
  const where = FILTERS[filter] ?? FILTERS.waiting;
  const limit = 30;
  const at = Math.max(1, parseInt(page, 10) || 1);
  const { count, rows } = await AskQuestion.findAndCountAll({
    where,
    // The one waiting longest is answered first; everything else shows newest first.
    order: [["createdAt", filter === "waiting" ? "ASC" : "DESC"], ["question_id", "ASC"]],
    limit,
    offset: (at - 1) * limit,
  });
  const tenants = await Tenant.findAll({ where: { tenant_id: { [Op.in]: rows.map((r) => r.tenant_id) } }, attributes: ["tenant_id", "display_name", "db_name", "tier"], raw: true });
  const byId = new Map(tenants.map((t) => [t.tenant_id, t]));
  const parents = await AskQuestion.findAll({ where: { question_id: { [Op.in]: rows.map((r) => r.follow_up_of).filter(Boolean) } } });
  const parentById = new Map(parents.map((p) => [p.question_id, p]));
  return {
    total: count,
    page: at,
    pages: Math.max(1, Math.ceil(count / limit)),
    questions: rows.map((q) => {
      const shop = byId.get(q.tenant_id);
      const parent = parentById.get(q.follow_up_of);
      return {
        ...shopView(q),
        tenant_id: q.tenant_id,
        shop: shop?.display_name || shop?.db_name || "?",
        tier: shop?.tier ?? null,
        screen: q.screen,
        by_support: Boolean(q.by_support),
        month: q.month,
        parent: parent ? { body: parent.body, answer: parent.answer } : null,
      };
    }),
  };
};

export const creditsForShop = async ({ tenantId, now = new Date() }) => {
  const tenant = await shopById(tenantId);
  const balance = await currentBalance(tenant, now);
  const { AskCreditEntry, AskQuestion } = getMasterModels();
  const history = await AskCreditEntry.findAll({ where: { tenant_id: tenant.tenant_id }, order: [["entry_id", "DESC"]], limit: 100, raw: true });
  const questions = await AskQuestion.findAll({ where: { question_id: { [Op.in]: history.map((h) => h.question_id).filter(Boolean) } }, attributes: ["question_id", "kind", "user_name", "cost"], raw: true });
  const byId = new Map(questions.map((q) => [q.question_id, q]));
  return {
    shop: tenant.display_name || tenant.db_name,
    balance,
    history: history.map((h) => ({
      id: h.entry_id, month: h.month, type: h.type, amount: h.amount, reason: h.reason, at: h.createdAt,
      question_id: h.question_id,
      kind: byId.get(h.question_id)?.kind ?? null,
      by: byId.get(h.question_id)?.user_name ?? null,
      cost: byId.get(h.question_id)?.cost ?? null,
    })),
  };
};

/** Extra credits for this month only: they don't carry over either. */
export const grantCredits = async ({ superAdminId, tenantId, amount, reason, now = new Date() }) => {
  const tenant = await shopById(tenantId);
  const n = Number(amount);
  if (!Number.isInteger(n) || n < 1 || n > 100000) throw new AppError("Give a whole number of credits from 1.", 400);
  const why = cleanText(reason, 200);
  if (!why) throw new AppError("Say why you are giving them.", 400);
  const [timezone, allowance] = await Promise.all([timezoneOf(tenant), allowanceOf(tenant)]);
  const month = monthIn(timezone, now);
  const balance = await withShopLock(tenant.tenant_id, async (transaction) => {
    await ensureAllowance(transaction, tenant.tenant_id, month, allowance);
    const { AskCreditEntry } = getMasterModels();
    await AskCreditEntry.create({ tenant_id: tenant.tenant_id, month, type: "grant", amount: n, reason: why, super_admin_id: superAdminId }, { transaction });
    return publicBalance(await balanceOf(transaction, tenant.tenant_id, month));
  });
  await audit(superAdminId, "ASK_CREDITS_GIVEN", tenant.tenant_id, { amount: n, reason: why });
  return { balance };
};
