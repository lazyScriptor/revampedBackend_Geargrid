import { describe, it, expect, vi, beforeEach } from "vitest";
import jwt from "jsonwebtoken";

vi.mock("../../src/sockets/emitters.js", () => ({ emitToUser: vi.fn(), emitToTenant: vi.fn() }));

import { authenticateSocket } from "../../src/sockets/index.js";
import { createSignatureRequest, rememberTokenShop, shopOfToken, submitSignature } from "../../src/services/signatureService.js";

describe("a live connection's login", () => {
  const KEY = "test-key";
  beforeEach(() => {
    process.env.JWT_SECRET = KEY;
  });
  const good = () => jwt.sign({ userId: 7, tenantDbName: "shop" }, KEY, { expiresIn: "1h" });
  const old = () => jwt.sign({ userId: 7, tenantDbName: "shop" }, KEY, { expiresIn: -10 });
  const connect = (handshake) => {
    const socket = { handshake: { headers: {}, ...handshake } };
    const next = vi.fn();
    authenticateSocket(socket, next);
    return { socket, error: next.mock.calls[0][0], calls: next.mock.calls.length };
  };

  it("is taken from the app or from the cookie, whichever is still good", () => {
    for (const handshake of [
      { auth: { token: good() } },
      { headers: { cookie: `accessToken=${good()}` } },
      { auth: { token: good() }, headers: { cookie: `accessToken=${old()}` } },
      { auth: { token: old() }, headers: { cookie: `accessToken=${good()}` } },
      { auth: { token: good() }, headers: { cookie: "accessToken=%E0%A4%A" } },
    ]) {
      const { socket, error, calls } = connect(handshake);
      expect(error).toBeUndefined();
      expect(calls).toBe(1);
      expect(socket.user).toMatchObject({ userId: 7, tenantDbName: "shop" });
    }
  });

  it("is refused when nothing is good", () => {
    const forged = jwt.sign({ userId: 1, tenantDbName: "shop" }, "another-key");
    for (const handshake of [{}, { auth: { token: old() } }, { auth: { token: forged } }, { auth: { token: { a: 1 } } }]) {
      const { socket, error, calls } = connect(handshake);
      expect(error?.message).toMatch(/Unauthorized/);
      expect(calls).toBe(1);
      expect(socket.user).toBeUndefined();
    }
  });
});

describe("signing links", () => {
  it("remembers which shop a link belongs to for 10 minutes", () => {
    vi.useFakeTimers();
    rememberTokenShop("link-a", "shop_a");
    expect(shopOfToken("link-a")).toBe("shop_a");
    expect(shopOfToken("link-b")).toBeNull();
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(shopOfToken("link-a")).toBeNull();
    vi.useRealTimers();
  });

  it("forgets the oldest links instead of growing without end", () => {
    for (let i = 0; i < 700; i++) rememberTokenShop(`many-${i}`, "shop");
    expect(shopOfToken("many-0")).toBeNull();
    expect(shopOfToken("many-699")).toBe("shop");
  });

  const models = () => {
    const requests = [];
    const row = (data) => {
      const r = { ...data, update: vi.fn(async (p) => Object.assign(r, p)) };
      return r;
    };
    return {
      Invoice: { findByPk: async () => ({ invoice_id: 42 }) },
      SignatureRequest: {
        create: async (p) => {
          const r = row({ request_id: 31, ...p });
          requests.push(r);
          return r;
        },
        findOne: async ({ where }) => requests.find((r) => r.token === where.token) || null,
      },
      InvoiceSignature: { findOne: async () => null, findAll: async () => [], create: async (p) => row({ signature_id: 1, ...p }) },
    };
  };
  const sign = (kb) => ({
    role: "CUSTOMER",
    signatory_name: "A",
    agreed_to_terms: true,
    terms_version: 1,
    image_data_url: `data:image/png;base64,${Buffer.alloc(kb * 1024, 7).toString("base64")}`,
  });
  const ask = (m) => createSignatureRequest(m, { userId: 7, tenantDbName: "vitest_sign_fast" }, 42, { checkpoint: "EQUIPMENT_DISPATCHED", required_roles: ["CUSTOMER"] });

  it("tells the counter the request's number and knows the shop at once", async () => {
    const created = await ask(models());
    expect(created.request_id).toBe(31);
    expect(shopOfToken(created.token)).toBe("vitest_sign_fast");
  });

  it("takes a big picture from an old phone page, and still refuses a huge one", async () => {
    const fs = await import("node:fs/promises");
    const write = vi.spyOn(fs.default, "writeFile").mockResolvedValue();
    const mkdir = vi.spyOn(fs.default, "mkdir").mockResolvedValue();
    const m = models();
    const { token } = await ask(m);
    await expect(submitSignature(m, token, sign(3000), { tenantDbName: "vitest_sign_fast" })).rejects.toMatchObject({ statusCode: 413 });
    await expect(submitSignature(m, token, sign(900), { tenantDbName: "vitest_sign_fast" })).resolves.toMatchObject({ role: "CUSTOMER" });
    expect(write).toHaveBeenCalledTimes(1);
    write.mockRestore();
    mkdir.mockRestore();
  });
});
