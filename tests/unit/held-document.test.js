import { describe, it, expect, vi } from "vitest";
import { Sequelize } from "sequelize";
import InvoiceFactory, { HELD_DOCUMENT_TYPES } from "../../src/models/Invoice.js";
import {
  createDispatchInvoice,
  toggleVaultStatus,
  completeInvoice,
} from "../../src/services/invoiceService.js";

function makeDispatchModels() {
  const created = [];
  const equipment = {
    equipment_id: 10,
    equipment_name: "Concrete Mixer",
    available_qty: 5,
    rented_qty: 0,
    update: vi.fn(async function (fields) {
      Object.assign(this, fields);
      return this;
    }),
  };
  const models = {
    sequelize: {
      transaction: vi.fn(async (cb) => cb({ LOCK: { UPDATE: "UPDATE" } })),
    },
    Invoice: {
      create: vi.fn(async (fields) => {
        const rec = { invoice_id: 100 + created.length + 1, ...fields };
        created.push(rec);
        return rec;
      }),
      findByPk: vi.fn(async () => null),
      findAll: vi.fn(async () => []),
    },
    InvoiceLine: {
      bulkCreate: vi.fn(async (rows) => rows),
      findAll: vi.fn(async () => []),
    },
    Equipment: {
      findByPk: vi.fn(async () => equipment),
    },
    Payment: {
      create: vi.fn(async (p) => p),
    },
    InvoiceTrace: {
      create: vi.fn(async (tr) => tr),
    },
    _created: created,
  };
  return models;
}

const sampleItem = () => ({
  equipment_id: 10,
  borrow_date: "2026-12-18",
  expected_return_date: "2026-12-20",
  locked_base_price: 1500,
  locked_minimum_days: 1,
  locked_extra_daily_rate: 1500,
  borrow_quantity: 1,
});

describe("held_document_type and document_returned_at", () => {
  it("accepts nic, driving_licence, passport on bill create and sets id_card_status = 1", async () => {
    for (const docType of HELD_DOCUMENT_TYPES) {
      const models = makeDispatchModels();
      const inv = await createDispatchInvoice(
        models,
        {
          customer_id: 7,
          items: [sampleItem()],
          fees: { transport: 0, discount: 0, advance: 0 },
          held_document_type: docType,
        },
        1,
      );
      expect(inv.held_document_type).toBe(docType);
      expect(inv.id_card_status).toBe(1);
      expect(inv.document_returned_at).toBeNull();
    }
  });

  it("sets id_card_status = 0 and held_document_type = null when nothing is kept", async () => {
    const models = makeDispatchModels();
    const inv = await createDispatchInvoice(
      models,
      {
        customer_id: 7,
        items: [sampleItem()],
        fees: { transport: 0, discount: 0, advance: 0 },
        held_document_type: null,
      },
      1,
    );
    expect(inv.held_document_type).toBeNull();
    expect(inv.id_card_status).toBe(0);
    expect(inv.document_returned_at).toBeNull();
  });

  it("rejects unknown held_document_type values on bill create", async () => {
    const models = makeDispatchModels();
    await expect(
      createDispatchInvoice(
        models,
        {
          customer_id: 7,
          items: [sampleItem()],
          fees: { transport: 0, discount: 0, advance: 0 },
          held_document_type: "student_card",
        },
        1,
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("toggleVaultStatus records document_returned_at when giving back and clears it on re-retain", async () => {
    const customer = {
      is_id_retained_currently: true,
      update: vi.fn(async function (f) {
        Object.assign(this, f);
        return this;
      }),
    };
    const invoice = {
      invoice_id: 55,
      customer_id: 7,
      id_card_status: 1,
      held_document_type: "driving_licence",
      document_returned_at: null,
      Customer: customer,
      update: vi.fn(async function (f) {
        Object.assign(this, f);
        return this;
      }),
    };
    const models = {
      sequelize: { transaction: vi.fn(async (cb) => cb({})) },
      Invoice: { findByPk: vi.fn(async () => invoice) },
      InvoiceTrace: { create: vi.fn(async () => ({})) },
    };

    const released = await toggleVaultStatus(models, 55, 2);
    expect(released.id_card_status).toBe(0);
    expect(released.is_id_retained_currently).toBe(false);
    expect(released.held_document_type).toBe("driving_licence");
    expect(released.document_returned_at).toBeTruthy();
    expect(invoice.document_returned_at).toBeInstanceOf(Date);

    const retainedAgain = await toggleVaultStatus(models, 55, 2);
    expect(retainedAgain.id_card_status).toBe(1);
    expect(retainedAgain.is_id_retained_currently).toBe(true);
    expect(retainedAgain.document_returned_at).toBeNull();
    expect(invoice.document_returned_at).toBeNull();
  });

  it("completeInvoice sets document_returned_at when release_id_card is true", async () => {
    const inv = {
      invoice_id: 88,
      customer_id: 7,
      total_amount: 3000,
      status: "PendingPayment",
      id_card_status: 1,
      held_document_type: "passport",
      document_returned_at: null,
      update: vi.fn(async function (f) {
        Object.assign(this, f);
        return this;
      }),
    };
    const models = {
      sequelize: { transaction: vi.fn(async (cb) => cb({ LOCK: { UPDATE: "UPDATE" } })) },
      Invoice: { findByPk: vi.fn(async () => inv) },
      InvoiceLine: {
        findAll: vi.fn(async () => [
          { borrow_quantity: 1, good_returned_qty: 1, defective_returned_qty: 0 },
        ]),
      },
      Payment: { sum: vi.fn(async () => 3000) },
      Customer: { update: vi.fn(async () => {}) },
      InvoiceTrace: { create: vi.fn(async () => {}) },
    };

    await completeInvoice(models, 88, { release_id_card: true }, 3);
    expect(inv.id_card_status).toBe(0);
    expect(inv.document_returned_at).toBeInstanceOf(Date);
  });

  it("Invoice Sequelize model validate.isIn enforces allowed held_document_type values", async () => {
    const seq = new Sequelize("mysql://localhost/dummy", { logging: false });
    const Invoice = InvoiceFactory(seq);

    for (const valid of [...HELD_DOCUMENT_TYPES, null]) {
      const inst = Invoice.build({
        customer_id: 1,
        number_of_days_of_the_bill: 1,
        held_document_type: valid,
      });
      await expect(inst.validate()).resolves.toBeTruthy();
    }

    const bad = Invoice.build({
      customer_id: 1,
      number_of_days_of_the_bill: 1,
      held_document_type: "library_card",
    });
    await expect(bad.validate()).rejects.toThrow();
  });
});
