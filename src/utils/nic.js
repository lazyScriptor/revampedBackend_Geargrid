import { Op, col, fn, where } from "sequelize";

// One person, one ID number. The old NIC (853400937V) and the new one (198534000937) are the same card,
// and people type spaces, dashes or a small "v".

const bare = (raw) => String(raw ?? "").toUpperCase().replace(/[\s.\-/]/g, "");

/** How a number is stored: NICs without spaces and with a capital letter; anything else only trimmed. */
export const cleanNic = (raw) => {
  const v = bare(raw);
  return /^\d{9}[VX]$|^\d{12}$/.test(v) ? v : String(raw ?? "").trim().toUpperCase();
};

/** Every way the same ID can be written, without spaces. */
export const nicVariants = (raw) => {
  const v = bare(raw);
  if (!v) return [];
  const old = /^(\d{9})[VX]?$/.exec(v)?.[1] ?? (/^19\d{5}0\d{4}$/.test(v) ? v.slice(2, 7) + v.slice(8) : null);
  if (!old) return [v];
  return [`19${old.slice(0, 5)}0${old.slice(5)}`, old, `${old}V`, `${old}X`];
};

const nicIn = (variants) => {
  const stored = [" ", "-", ".", "/"].reduce((inner, ch) => fn("REPLACE", inner, ch, ""), col("nic_number"));
  return where(fn("UPPER", stored), { [Op.in]: variants });
};

/** The customer who already has this ID, removed ones too. */
export const findCustomerByNic = async (models, raw, { excludeId = null } = {}) => {
  const variants = nicVariants(raw);
  if (variants.length === 0) return null;
  return models.Customer.findOne({
    where: { [Op.and]: [nicIn(variants), ...(excludeId ? [{ customer_id: { [Op.ne]: excludeId } }] : [])] },
  });
};

/** For imports: write each ID the way it is already stored, so the same person is not added twice. */
export const matchStoredNics = async (models, rows) => {
  const wanted = new Set(rows.flatMap((r) => nicVariants(r.nic_number)));
  const stored = wanted.size ? await models.Customer.findAll({ where: nicIn([...wanted]), attributes: ["nic_number"] }) : [];
  const byVariant = new Map((stored || []).flatMap((c) => nicVariants(c.nic_number).map((v) => [v, c.nic_number])));
  for (const row of rows) {
    const known = nicVariants(row.nic_number).map((v) => byVariant.get(v)).find(Boolean);
    row.nic_number = known ?? cleanNic(row.nic_number);
    for (const v of nicVariants(row.nic_number)) byVariant.set(v, row.nic_number);
  }
  return rows;
};
