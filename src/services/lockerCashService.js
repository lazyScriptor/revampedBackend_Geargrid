// The locker's big buttons: who took cash out of the drawer, who brought it back, and what the
// shop paid for from it.
//   • person  — OUT adds to what they owe, IN takes it off. Never an expense.
//   • place   — home / bank. Cash moves, nobody owes anything.
//   • expense — OUT is a normal expense paid from the locker. There is no IN.
//   • other   — OUT is an expense ("Other"), IN is loose cash put into the drawer.
import { Op } from "sequelize";
import AppError from "../utils/AppError.js";
import { auditExpense, createExpense } from "./expenseService.js";

export const TILE_KINDS = ["person", "place", "expense"];
/** Staff may cancel their own entry this long after making it; the owner may always cancel. */
export const STAFF_CANCEL_MS = 10 * 60 * 1000;
const MAX_AMOUNT = 100_000_000;
const MAX_PHOTO_CHARS = 200_000; // ~150 KB; the app sends a 360 px picture (~25 KB)
const PHOTO = /^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+/]+=*$/;

const BUILT_IN = [
  { system_key: "home", kind: "place", icon: "home" },
  { system_key: "bank", kind: "place", icon: "bank" },
  { system_key: "diesel", kind: "expense", icon: "diesel" },
  { system_key: "tea", kind: "expense", icon: "tea" },
  { system_key: "repair", kind: "expense", icon: "repair" },
  { system_key: "other", kind: "other", icon: "other" },
];
const CATEGORY = { diesel: "Fuel & Transport", tea: "Operational", repair: "Repair", other: "Other" };
const LABEL = { diesel: "Diesel", tea: "Tea", repair: "Repair", other: "Other" }; // for the expense list
const ICON = { place: "home", expense: "bill" };
const KIND_ORDER = { person: 0, place: 1, expense: 2, other: 3 };

const round = (n) => Math.round(Number(n) * 100) / 100;

// ─── buttons ─────────────────────────────────────────────────────────────────

const ensureBuiltIn = async (models) => {
  if (await models.LockerTile.count()) return;
  // Screens opening at once all get here: the unique system_key keeps one of each, and MySQL may
  // stop one of them with a deadlock, which is safe to try again.
  for (let attempt = 1; ; attempt++) {
    try {
      await models.LockerTile.bulkCreate(
        BUILT_IN.map((t, i) => ({ ...t, sort_order: i })),
        { ignoreDuplicates: true },
      );
      return;
    } catch (err) {
      if (attempt >= 4 || err?.parent?.code !== "ER_LOCK_DEADLOCK") throw err;
    }
  }
};

/** { tile_id: what they owe }. Negative = the shop owes them. */
export const balances = async (models) => {
  const rows = await models.LockerCashMove.findAll({
    where: { cancelled_at: null },
    attributes: ["tile_id", "direction", [models.sequelize.fn("SUM", models.sequelize.col("amount")), "total"]],
    group: ["tile_id", "direction"],
    raw: true,
  });
  const out = {};
  for (const r of rows) out[r.tile_id] = round((out[r.tile_id] || 0) + (r.direction === "OUT" ? 1 : -1) * Number(r.total));
  return out;
};

/** Debts are only sent to people who manage the locker. */
export const listTiles = async (models, { canManage = false } = {}) => {
  await ensureBuiltIn(models);
  const [tiles, owed] = await Promise.all([
    models.LockerTile.findAll({ attributes: { exclude: ["createdAt", "updatedAt"] } }),
    canManage ? balances(models) : null,
  ]);
  return tiles
    .map((t) => {
      const tile = t.toJSON();
      return canManage && tile.kind === "person" ? { ...tile, balance: owed[tile.tile_id] || 0 } : tile;
    })
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.sort_order - b.sort_order || a.tile_id - b.tile_id);
};

const cleanTile = (payload) => {
  const out = {};
  if (payload.name !== undefined) {
    const name = String(payload.name ?? "").trim();
    if (!name || name.length > 40) throw new AppError("Enter a name of up to 40 letters.", 400);
    out.name = name;
  }
  if (payload.photo !== undefined) {
    if (payload.photo !== null && (typeof payload.photo !== "string" || payload.photo.length > MAX_PHOTO_CHARS || !PHOTO.test(payload.photo))) {
      throw new AppError("This photo cannot be used. Choose another one.", 400);
    }
    out.photo = payload.photo;
  }
  if (payload.is_hidden !== undefined) out.is_hidden = payload.is_hidden === true;
  return out;
};

export const createTile = async (models, payload = {}) => {
  if (!TILE_KINDS.includes(payload.kind)) throw new AppError(`Choose one of: ${TILE_KINDS.join(", ")}.`, 400);
  if (!payload.name) throw new AppError("Enter a name of up to 40 letters.", 400);
  await ensureBuiltIn(models);
  const last = (await models.LockerTile.max("sort_order")) || 0;
  return models.LockerTile.create({ ...cleanTile(payload), kind: payload.kind, icon: ICON[payload.kind] || null, sort_order: last + 1 });
};

/** The kind is fixed once made: changing it would turn past debts into expenses or back. */
export const updateTile = async (models, tileId, payload = {}) => {
  const tile = await models.LockerTile.findByPk(tileId);
  if (!tile) throw new AppError("Button not found.", 404);
  return tile.update(cleanTile(payload));
};

// ─── cash out / in ───────────────────────────────────────────────────────────

export const recordMove = async (models, { tile_id, direction, amount, note, userId }) => {
  if (direction !== "OUT" && direction !== "IN") throw new AppError("Choose out or in.", 400);
  const value = round(amount);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_AMOUNT) throw new AppError("Enter an amount greater than 0.", 400);
  if (!(await models.CashLockerCount.count())) throw new AppError("The cash locker has not been started yet. Ask the owner to start it.", 409);
  const tile = await models.LockerTile.findByPk(tile_id);
  if (!tile || tile.is_hidden) throw new AppError("Button not found.", 404);
  if (tile.kind === "expense" && direction === "IN") throw new AppError("A shop cost cannot come back in. Cancel the entry and enter the right amount.", 400);
  const text = note ? String(note).trim().slice(0, 200) || null : null;

  return models.sequelize.transaction(async (transaction) => {
    let expense_id = null;
    if (direction === "OUT" && (tile.kind === "expense" || tile.kind === "other")) {
      const expense = await createExpense(
        models,
        { amount: value, category: CATEGORY[tile.system_key] || "Operational", description: describe(tile, text), paid_from_locker: true },
        userId,
        { transaction },
      );
      expense_id = expense.expense_id;
    }
    return models.LockerCashMove.create({ tile_id: tile.tile_id, direction, amount: value, note: text, expense_id, recorded_by_user_id: userId }, { transaction });
  });
};

/** "Diesel", "Tea: for the plumbers"; "Other" is dropped when there is a note that says more. */
const describe = (tile, note) => {
  const label = tile.name || (tile.system_key === "other" && note ? null : LABEL[tile.system_key]);
  return [label, note].filter(Boolean).join(": ");
};

const staffCanCancel = (move, { userId, lastCountAt, now }) => {
  const at = new Date(move.createdAt).getTime();
  return move.recorded_by_user_id === userId && now - at <= STAFF_CANCEL_MS && (!lastCountAt || at > new Date(lastCountAt).getTime());
};

/** Keeps the entry, crossed out. Its expense (if any) is removed the normal way, with its audit copy. */
export const cancelMove = async (models, { moveId, userId, canManage = false, now = Date.now() }) => {
  const last = await models.CashLockerCount.findOne({ order: [["counted_at", "DESC"], ["count_id", "DESC"]], attributes: ["counted_at"] });
  return models.sequelize.transaction(async (transaction) => {
    const move = await models.LockerCashMove.findByPk(moveId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!move) throw new AppError("Entry not found.", 404);
    if (move.cancelled_at) return move;
    if (!canManage && !staffCanCancel(move, { userId, lastCountAt: last?.counted_at, now })) {
      throw new AppError("Only the owner can cancel this entry now.", 403);
    }
    if (move.expense_id) {
      const expense = await models.Expense.findByPk(move.expense_id, { transaction, lock: transaction.LOCK.UPDATE });
      if (expense) {
        await auditExpense(models, expense.expense_id, "DELETED", userId, expense.toJSON(), transaction);
        await expense.destroy({ transaction });
      }
    }
    return move.update({ cancelled_at: new Date(now), cancelled_by_user_id: userId }, { transaction });
  });
};

/** One button's entries, newest first (owner). */
export const listTileMoves = async (models, { tileId, limit = 100 }) => {
  const rows = await models.LockerCashMove.findAll({
    where: { tile_id: tileId },
    order: [["createdAt", "DESC"], ["move_id", "DESC"]],
    limit: Math.min(300, Math.max(1, Number(limit) || 100)),
    include: [{ model: models.User, as: "RecordedBy", attributes: ["user_id", "first_name", "last_name"], required: false }],
  });
  return rows;
};

/**
 * Entries since the last count for the drawer's list. Only moves without an expense change the
 * drawer here: an expense is already counted from its own row (`byExpense` just adds the button).
 */
export const loadMoves = async (models, since, { userId = null, canManage = false, now = Date.now() } = {}) => {
  const moves = (await models.LockerCashMove.findAll({ where: { createdAt: { [Op.gt]: since } } })).map((m) => m.toJSON());
  const canCancel = (m) => !m.cancelled_at && (canManage || staffCanCancel(m, { userId, lastCountAt: since, now }));
  return {
    byExpense: Object.fromEntries(
      moves.filter((m) => m.expense_id && !m.cancelled_at).map((m) => [m.expense_id, { move_id: m.move_id, tile_id: m.tile_id, note: m.note, can_cancel: canCancel(m) }]),
    ),
    rows: moves
      .filter((m) => !m.expense_id || m.cancelled_at)
      .map((m) => ({
        id: `m${m.move_id}`,
        type: m.direction === "IN" ? "cash_in" : "cash_out",
        at: m.createdAt,
        amount: (m.direction === "IN" ? 1 : -1) * round(m.amount),
        method: "Cash",
        in_drawer: !m.cancelled_at,
        cancelled: !!m.cancelled_at,
        move_id: m.move_id,
        tile_id: m.tile_id,
        note: m.note,
        can_cancel: canCancel(m),
        recorded_by_user_id: m.recorded_by_user_id,
      })),
  };
};
