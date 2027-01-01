// Rental day maths shared by dispatch, returns and the live "charges so far" (mirrored by the
// frontend `lineCost.ts`). Date-only parts are timezone-safe; moments use the shop's time (Sri Lanka).
const DAY_MS = 24 * 60 * 60 * 1000;
const ymdParts = (v) => {
  const m = String(v ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const utcDay = ([y, m, d]) => Date.UTC(y, m - 1, d);
export const wholeDaysBetween = (from, to) => {
  const a = ymdParts(from);
  const b = ymdParts(to);
  return a && b ? Math.round((utcDay(b) - utcDay(a)) / DAY_MS) : 0;
};
/** Days past the due date (0 when on time). */
export const lateDays = (expected, actual) => Math.max(0, wholeDaysBetween(expected, actual));

// ── The pricing rule (one place) ────────────────────────────────────────────────────────────────
// The base price pays for the whole minimum period (e.g. Rs. 250 for up to 5 days). Every day after
// that period costs the extra daily rate. Both are per unit. A 1-day machine is the same rule with a
// 1-day period, so "Rs. 50 a day" = base 50, period 1, extra 50.
const minDaysOf = (line) => Math.max(1, parseInt(line?.locked_minimum_days, 10) || 1);

/** Charge for `days` out: (base + days past the period × extra rate) × qty. */
export const periodCharge = ({ base, minDays, rate, days, qty }) => {
  const d = Math.max(1, Number(days) || 1);
  const extra = Math.max(0, d - Math.max(1, Number(minDays) || 1));
  return ((Number(base) || 0) + extra * (Number(rate) || 0)) * (Number(qty) || 0);
};

/** Days the dispatch price was worked out for (out date to due date, at least 1). */
export const contractDays = (line) => Math.max(1, wholeDaysBetween(line.borrow_date, line.expected_return_date));

/**
 * Chargeable late days for a line with a due date: days past the due date, but never days still
 * inside the paid minimum period. A 5-day scaffold due back tomorrow and returned on day 3 owes
 * nothing extra; returned on day 7 it owes 2 days. For 1-day machines this is plain days late.
 */
export const chargeableLateDays = (line, actual) => {
  const insidePeriod = Math.max(0, minDaysOf(line) - contractDays(line));
  return Math.max(0, lateDays(line.expected_return_date, actual) - insidePeriod);
};
/**
 * A machine back before its return date, in a shop that charges only the days used: what comes off
 * each unit. The price is worked out again for the days it was really out, so a first price that
 * covers a period (Rs. 600 for 3 days) stays whole. Days are counted as for a line with no return
 * date (past 24 hours plus the grace is the next day) and are never more than the days agreed.
 */
export const earlyReturnCredit = (line, outAt, returnAt, returnYmd) => {
  const none = { agreed_days: 0, used_days: 0, credit: 0 };
  if (isOpenEndedLine(line)) return none;
  const agreed = contractDays(line);
  // A bare past day is read as midnight UTC: no time is known, so count by the calendar.
  const back = new Date(returnAt).getTime();
  const timed = Number.isFinite(back) && back % DAY_MS !== 0;
  const out = timed ? elapsedRentalDays(outAt, returnAt, graceMinutesOf(line)) : Math.max(1, wholeDaysBetween(line.borrow_date, returnYmd));
  const used = Math.min(agreed, out);
  const rate = { base: line.locked_base_price, minDays: line.locked_minimum_days, rate: line.locked_extra_daily_rate, qty: 1 };
  const credit = periodCharge({ ...rate, days: agreed }) - periodCharge({ ...rate, days: used });
  return { agreed_days: agreed, used_days: used, credit: Math.max(0, Math.round(credit * 100) / 100) };
};
/**
 * A line has a due date only when return tracking is on (`track_overdue` true/1). A line saved
 * without one keeps `expected_return_date = borrow_date` only because the column is required, so that
 * stored date must never be shown or compared as a due date. Missing field = tracked (column default).
 */
export const hasDueDate = (line) => {
  const v = line?.track_overdue;
  return !(v === false || v === 0 || v === "0");
};
/** The due date to show or compare (yyyy-mm-dd), or null when the line has none. */
export const dueDateOf = (line) => {
  if (!hasDueDate(line)) return null;
  const p = ymdParts(line?.expected_return_date);
  return p ? p.map((n, i) => String(n).padStart(i === 0 ? 4 : 2, "0")).join("-") : null;
};
/**
 * No return date was given at dispatch: the line was saved with a due date equal to the out date and
 * return tracking off. (A tracked line whose late fees were waived keeps its real due date, so it is not this.)
 */
export const isOpenEndedLine = (line) => {
  const tracked = !(line.track_overdue === false || line.track_overdue === 0 || line.track_overdue === "0");
  const due = ymdParts(line.expected_return_date);
  const out = ymdParts(line.borrow_date);
  return !tracked && !!due && !!out && due.join("-") === out.join("-");
};
const SHOP_TZ = "Asia/Colombo";
export const dayInShopTz = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: SHOP_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
/**
 * A date as typed or sent. A bare day ("2027-01-02") is a day in the shop, not midnight in London:
 * read as UTC it is 05:30 here, so before 05:30 "today" looked like the future and returns were
 * refused. Today therefore means this moment; earlier days keep their usual reading.
 */
export const shopMoment = (value, now = new Date()) =>
  typeof value === "string" && value.trim() === dayInShopTz(now) ? new Date(now) : new Date(value);

const clockInShopTz = (d) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: SHOP_TZ, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(d);

/** The moment a line went out: the bill's time, moved to the line's out date when that is a different day. */
export const lineOutMoment = (line, issuedAt) => {
  const out = ymdParts(line.borrow_date);
  if (!out) return issuedAt ? new Date(issuedAt) : null;
  const day = `${String(out[0]).padStart(4, "0")}-${String(out[1]).padStart(2, "0")}-${String(out[2]).padStart(2, "0")}`;
  const issued = issuedAt ? new Date(issuedAt) : null;
  if (!issued || Number.isNaN(issued.getTime())) return new Date(`${day}T00:00:00+05:30`);
  return dayInShopTz(issued) === day ? issued : new Date(`${day}T${clockInShopTz(issued)}+05:30`);
};

/** When a machine came back: the time sent with it, never later than now (shop clocks drift). */
export const returnMoment = (sent, fallback, now = new Date()) => {
  const at = sent ? new Date(sent) : null;
  if (!at || Number.isNaN(at.getTime())) return fallback;
  return at.getTime() > now.getTime() ? now : at;
};

/** Longest return grace a shop can set (minutes). */
export const MAX_DAY_GRACE_MINUTES = 720;
/** A line's locked grace in minutes (0 when the line predates the setting). */
export const graceMinutesOf = (line) => {
  const n = Math.floor(Number(line?.locked_day_grace_minutes));
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_DAY_GRACE_MINUTES) : 0;
};

/**
 * Rental days are elapsed time, rounded up: anything past 24 hours (plus the return grace) is the
 * next day. With no grace 29 hours = 2 days; with 2 hours' grace 25.5 h = 1 day, 26.5 h = 2 days,
 * 10 days + 1 h = 10 days. Never less than 1. The grace only moves where each day rolls over; it does
 * not make a day longer (a 10-day rental is still 10 days).
 */
export const elapsedRentalDays = (outAt, returnAt, graceMinutes = 0) => {
  const ms = new Date(returnAt).getTime() - new Date(outAt).getTime();
  if (!Number.isFinite(ms)) return 1;
  const grace = Math.max(0, Number(graceMinutes) || 0) * 60 * 1000;
  return Math.max(1, Math.ceil((ms - grace) / DAY_MS));
};

/** Days charged beyond what the locked price already covers, for an open-ended line. */
export const openEndedExtraDays = (line, outAt, returnAt) =>
  Math.max(0, elapsedRentalDays(outAt, returnAt, graceMinutesOf(line)) - minDaysOf(line));
