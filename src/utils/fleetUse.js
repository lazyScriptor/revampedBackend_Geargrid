import { parseJsonField } from "./jsonFields.js";

/**
 * How many units were in use on each day, from bill lines and their recorded handovers.
 *
 *   past day = units out at any time that day (the day a unit came back still counts)
 *   today    = units that are out right now
 *
 * A line keeps only its latest return date, so for lines that came back in parts the day of each
 * part is read from the RETURN_PROCESSED traces. A late machine is still out, so it still counts.
 * One unit can go out twice in a day: a day is capped at what the shop owns of that machine.
 *
 * `days` is oldest first and ends with today, as YYYY-MM-DD.
 */
export const unitsInUsePerDay = (lines, traces, days, toYmd) => {
  const parts = new Map(); // line_id -> [{ day, qty }]
  for (const trace of traces) {
    const returned = parseJsonField(trace.state_payload)?.lines_returned;
    if (!Array.isArray(returned)) continue;
    for (const r of returned) {
      const qty = (Number(r.good_qty) || 0) + (Number(r.defective_qty) || 0);
      if (qty <= 0) continue;
      const day = r.actual_return_date || toYmd(new Date(r.actual_return_at || trace.occurred_at));
      const key = Number(r.line_id);
      if (!parts.has(key)) parts.set(key, []);
      parts.get(key).push({ day: String(day).slice(0, 10), qty });
    }
  }

  const today = days[days.length - 1];
  return days.map((day) => {
    const perMachine = new Map();
    for (const line of lines) {
      if (line.borrow_date > day) continue;
      const back = Math.min(line.borrow_quantity, (Number(line.good_returned_qty) || 0) + (Number(line.defective_returned_qty) || 0));
      let used = line.borrow_quantity - back;
      if (day !== today && back > 0) {
        // No handover can be later than the line's latest return date (typed late, chosen earlier).
        const latest = line.actual_return_date || line.borrow_date;
        let known = 0;
        for (const p of parts.get(Number(line.line_id)) || []) {
          const qty = Math.min(p.qty, back - known);
          known += qty;
          if ((p.day > latest ? latest : p.day) >= day) used += qty;
        }
        if (latest >= day) used += back - known;
      }
      const machine = perMachine.get(line.equipment_id) || { used: 0, owned: Number(line.total_owned_qty) || 0 };
      machine.used += used;
      perMachine.set(line.equipment_id, machine);
    }
    let rented = 0;
    for (const { used, owned } of perMachine.values()) rented += Math.min(used, owned);
    return { date: day, rented };
  });
};
