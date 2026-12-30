import { describe, expect, it } from "vitest";
import { getBillPrint, normalizeBillPrint, updateBillDetails, updateBillPrint } from "../../src/services/tenantConfigService.js";

const fakeModels = (initial) => {
  const make = (data) => {
    const r = { ...data, async update(p) { Object.assign(r, p); return r; } };
    return r;
  };
  let row = initial ? make(initial) : null;
  return {
    TenantConfig: { findOne: async () => row, create: async (data) => (row = make(data)) },
    get row() { return row; },
  };
};

const DEFAULTS = { design: "classic", language: "si", paper: "80mm", density: "standard", terms: true, barcode: false, idStatus: false };

describe("how a shop's bills print", () => {
  it("starts as the detailed Sinhala bill with no barcode", async () => {
    expect(await getBillPrint(fakeModels(null))).toEqual({ bill: { phone: "", address: "", email: "" }, print: DEFAULTS });
    expect((await getBillPrint(fakeModels({ custom_settings: null }))).print).toEqual(DEFAULTS);
  });

  it("falls back to the default for anything saved that makes no sense", () => {
    expect(normalizeBillPrint({ design: "fancy", language: 5, barcode: "yes", terms: false })).toEqual({ ...DEFAULTS, terms: false });
    expect(normalizeBillPrint("not json")).toEqual(DEFAULTS);
  });

  it("changes only what was sent and keeps the shop's other settings", async () => {
    const models = fakeModels({ custom_settings: JSON.stringify({ whatsapp: { on: true }, phone: "0112345678" }) });
    const first = await updateBillPrint(models, { design: "clear" });
    expect(first).toEqual({ bill: { phone: "0112345678", address: "", email: "" }, print: { ...DEFAULTS, design: "clear" } });
    await updateBillPrint(models, { barcode: true });
    expect((await getBillPrint(models)).print).toEqual({ ...DEFAULTS, design: "clear", barcode: true });
    expect(models.row.custom_settings.whatsapp).toEqual({ on: true });
  });

  it("saving the shop's phone does not lose the bill choices", async () => {
    const models = fakeModels({ custom_settings: { bill_print: { language: "en" } } });
    await updateBillDetails(models, { phone: "0112345678" });
    expect(await getBillPrint(models)).toMatchObject({ bill: { phone: "0112345678" }, print: { language: "en" } });
  });

  it("refuses values it does not know", async () => {
    const models = fakeModels({ custom_settings: {} });
    await expect(updateBillPrint(models, { design: "fancy" })).rejects.toThrow(/design must be one of/);
    await expect(updateBillPrint(models, { barcode: "yes" })).rejects.toThrow(/true or false/);
    expect(models.row.custom_settings).toEqual({});
  });

  it("creates the settings row for a shop that has none", async () => {
    const models = fakeModels(null);
    expect((await updateBillPrint(models, { language: "en" })).print.language).toBe("en");
    expect(models.row.custom_settings.bill_print.language).toBe("en");
  });
});
