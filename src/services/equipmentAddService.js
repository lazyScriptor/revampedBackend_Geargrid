// Adding machines from the form. One machine, one record for many of the same ("50 scaffoldings"), or
// several machines at once that each get their own number ("3 drills": EQ-230, EQ-231, EQ-232).
import AppError from "../utils/AppError.js";
import { formatSerial, nameInFormat, nextSerialValue, parseName, renumberName } from "./equipmentNumberService.js";

export const MAX_COPIES = 50;
const blank = (v) => v === undefined || v === null || String(v).trim() === "";
const money = (v) => Math.round(Number(v) * 100) / 100;
const refuse = (code, message, data) => {
  throw Object.assign(new AppError(message, code === "number_taken" ? 409 : 400, code), data ? { data } : {});
};
const serialKey = (s) => String(s ?? "").trim().toLowerCase();

/** How many machines a request adds to the shop's list (a quantity machine is one). */
export const copiesOf = (body) => Math.max(1, Number.parseInt(body?.copies, 10) || 1);

/** A number belongs to one machine, removed ones included: old bills still show them. */
export const refuseTakenNumber = (serial, owner) =>
  refuse("number_taken", `The number ${serial} is already used by "${owner.equipment_name}".`, { name: owner.equipment_name, removed: Boolean(owner.is_archived) });

/** Price of each day after the paid days when none was given: 250 for 5 days is 50 a day. */
export const usualDayRate = (price, days) => Math.round(price / Math.max(1, days));

const namesFor = (name, nameSi, copies) => {
  if (copies === 1) return [[name, nameSi || null]];
  const parsed = parseName(name);
  const si = parseName(nameSi);
  const first = parsed.number ?? 1;
  return Array.from({ length: copies }, (_, i) => {
    const n = first + i;
    return [renumberName(parsed, n), !nameSi ? null : si.before !== null ? renumberName(si, n) : nameInFormat(parsed, nameSi, n)];
  });
};

/** Saves all of them or none. Without a number the next free ones are used, so two counters can't clash. */
export const addMachines = async (models, body) => {
  const copies = copiesOf(body);
  const bulk = body.is_bulk_item === true;
  if (copies > MAX_COPIES || (bulk && copies > 1)) refuse("qty_invalid", `Add at most ${MAX_COPIES} machines at a time.`);

  const name = String(body.equipment_name ?? "").trim();
  if (name.length < 2) refuse("name_required", "Enter a name.");
  const price = Number(body.base_rental_price);
  if (blank(body.base_rental_price) || !Number.isFinite(price) || price < 0) refuse("price_required", "Enter a price.");
  const qty = blank(body.total_owned_qty) ? 1 : Number(body.total_owned_qty);
  if (!Number.isInteger(qty) || qty < 1) refuse("qty_invalid", "Enter how many there are.");
  const days = Math.max(1, Number.parseInt(body.minimum_rental_days, 10) || 1);
  const rate = blank(body.extra_daily_rate) ? usualDayRate(price, days) : Number(body.extra_daily_rate);
  if (!Number.isFinite(rate) || rate < 0) refuse("price_required", "Enter a price.");

  return models.sequelize.transaction(async (transaction) => {
    const [category, places, everyone] = await Promise.all([
      blank(body.category_id) ? null : models.EquipmentCategory.findByPk(body.category_id, { transaction }),
      models.Warehouse.findAll({ attributes: ["warehouse_id"], raw: true, transaction }),
      models.Equipment.findAll({ attributes: ["equipment_id", "serial_number", "equipment_name", "is_archived"], raw: true, transaction, lock: transaction?.LOCK?.UPDATE }),
    ]);
    if (!category) refuse("category_required", "Choose a category.");
    const place = Number(body.warehouse_id) || (places.length === 1 ? Number(places[0].warehouse_id) : 0);
    if (!places.some((p) => Number(p.warehouse_id) === place)) refuse("warehouse_required", "Choose a location.");

    const owners = new Map(everyone.map((m) => [serialKey(m.serial_number), m]));
    const given = blank(body.serial_number) ? null : String(body.serial_number).trim();
    if (given && owners.has(serialKey(given))) refuseTakenNumber(given, owners.get(serialKey(given)));
    let next = nextSerialValue([...everyone.map((m) => m.serial_number), given]);

    const machines = [];
    for (const [i, [equipment_name, equipment_name_si]] of namesFor(name, String(body.equipment_name_si ?? "").trim(), copies).entries()) {
      machines.push(
        await models.Equipment.create(
          {
            equipment_name,
            equipment_name_si,
            serial_number: i === 0 && given ? given : formatSerial(next++),
            category_id: Number(body.category_id),
            warehouse_id: place,
            base_rental_price: money(price),
            extra_daily_rate: money(rate),
            minimum_rental_days: days,
            purchase_cost: blank(body.purchase_cost) ? null : money(body.purchase_cost),
            warranty_period_months: blank(body.warranty_period_months) ? null : Number(body.warranty_period_months),
            end_of_warranty_date: blank(body.end_of_warranty_date) ? null : body.end_of_warranty_date,
            ...(blank(body.image_url) ? {} : { image_url: body.image_url }),
            is_bulk_item: bulk || qty > 1,
            total_owned_qty: qty,
            available_qty: qty,
            rented_qty: 0,
            defective_qty: 0,
          },
          { transaction },
        ),
      );
    }
    return machines;
  });
};
