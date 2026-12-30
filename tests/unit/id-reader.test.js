import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askGemini, lanes, resetGemini } from "../../src/services/geminiClient.js";
import { cleanAnswer, getReader, nicBirthday, readId, saveReader } from "../../src/services/idReaderService.js";

const good = (o = {}) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: "hm" }, { text: JSON.stringify({ first_name: "ANN", ...o }) }] } }] }));
const bad = (status, details = []) => new Response(JSON.stringify({ error: { details } }), { status });
const keyOf = (call) => call[1].headers["x-goog-api-key"];
const never = (_u, { signal }) => new Promise((_r, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
const shop = (saved = {}) => {
  const config = { custom_settings: { other: 1, id_reader: saved }, update: vi.fn(async (p) => Object.assign(config, p)) };
  return { config, TenantConfig: { findOne: async () => config }, CustomerPhoto: { findAll: vi.fn(async () => []) } };
};

beforeEach(() => {
  resetGemini();
  vi.stubEnv("GEMINI_API_KEYS", "a, b,c");
  vi.stubEnv("GEMINI_MODELS", "m1,m2");
  vi.stubEnv("GEMINI_BILLING", "");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("asking Gemini", () => {
  it("takes turns with the keys", () => {
    expect([lanes(), lanes(), lanes(), lanes()].map((l) => l[0].key)).toEqual(["a", "b", "c", "a"]);
    expect(lanes().map((l) => l.model)).toEqual(["m1", "m1", "m1", "m2", "m2", "m2"]);
  });

  it("goes to the next key at once when one is used up, and leaves that one alone until it may be used", async () => {
    const f = vi.fn(async (_u, o) => (o.headers["x-goog-api-key"] === "a" ? bad(429, [{ retryDelay: "3600s" }]) : good()));
    vi.stubGlobal("fetch", f);
    expect(await askGemini({})).toEqual({ first_name: "ANN" });
    expect(f.mock.calls.map(keyOf)).toEqual(["a", "b"]);
    expect(lanes().some((l) => l.key === "a" && l.model === "m1")).toBe(false);
    expect(lanes(Date.now() + 3_700_000).some((l) => l.key === "a" && l.model === "m1")).toBe(true);
  });

  it("asks a second key when the first is slow; the first answer wins and the other is stopped", async () => {
    let stopped = false;
    vi.stubGlobal("fetch", vi.fn((u, o) => (o.headers["x-goog-api-key"] === "a" ? never(u, o).catch((e) => { stopped = true; throw e; }) : Promise.resolve(good()))));
    expect(await askGemini({}, { nextAfter: 20 })).toEqual({ first_name: "ANN" });
    await new Promise((r) => setTimeout(r, 5));
    expect(stopped).toBe(true);
    expect(lanes()[0].key).not.toBe("a");
  });

  it("gives up in time, when all fail, and when no key is left", async () => {
    vi.stubGlobal("fetch", vi.fn(never));
    await expect(askGemini({}, { nextAfter: 5, giveUpAfter: 40 })).rejects.toThrow("in time");
    resetGemini();
    vi.stubGlobal("fetch", vi.fn(async () => bad(429, [{ retryDelay: "60s" }])));
    await expect(askGemini({})).rejects.toThrow("429");
    expect(fetch).toHaveBeenCalledTimes(6);
    await expect(askGemini({})).rejects.toThrow("No Gemini key");
  });
});

describe("what goes into the form", () => {
  it("knows the birthday inside a NIC", () => {
    expect(nicBirthday("198534000937")).toBe("1985-12-05");
    expect(nicBirthday("853400937V")).toBe("1985-12-05");
    expect(nicBirthday("856110001V")).toBe("1985-04-20"); // a woman: 500 more
    expect(nicBirthday("859990001V")).toBeNull();
    expect(nicBirthday("N7654321")).toBeNull();
  });
  it("cleans the answer, leaves out a number that cannot be an ID, and doubts one that disagrees", () => {
    expect(cleanAnswer({ id_number: "85 3400937 v", date_of_birth: "1985-12-05", first_name: "ANN MARY", last_name: "de Silva", address: " 12,\n Lake <b>Road " })).toEqual({
      nic_number: "853400937V", first_name: "Ann Mary", last_name: "de Silva", address_line1: "12, Lake b Road", number_doubtful: false,
    });
    expect(cleanAnswer({ id_number: "B12345", first_name: null })).toMatchObject({ nic_number: "", first_name: "" });
    expect(cleanAnswer({ id_number: "853400937V", date_of_birth: "1985-12-06" }).number_doubtful).toBe(true);
    expect(cleanAnswer({ id_number: "N7654321", date_of_birth: "1978-08-11" })).toMatchObject({ nic_number: "N7654321", number_doubtful: false });
  });
});

describe("the switch", () => {
  it("is off at first, and other settings stay", async () => {
    const m = shop();
    expect((await getReader(m)).mode).toBe("off");
    expect((await saveReader(m, { mode: "test" })).mode).toBe("test");
    expect(m.config.custom_settings).toEqual({ other: 1, id_reader: { mode: "test" } });
    await expect(readId(shop(), { sample: 0 })).rejects.toMatchObject({ code: "reader_off" });
  });
  it("a customer's card never leaves the shop without a paid key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => good()));
    await expect(saveReader(shop(), { mode: "on" })).rejects.toMatchObject({ code: "needs_billing" });
    const m = shop({ mode: "on" }); // billing was turned off again
    await expect(readId(m, { photoIds: [1], userId: 1 })).rejects.toMatchObject({ code: "samples_only" });
    expect(fetch).not.toHaveBeenCalled();
    expect(await readId(m, { sample: 1, userId: 1 })).toMatchObject({ first_name: "Ann" });
    expect(JSON.parse(fetch.mock.calls[0][1].body).contents[0].parts).toHaveLength(3);
  });
  it("says so when nothing could be read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => good({ first_name: "" })));
    await expect(readId(shop({ mode: "test" }), { sample: 0 })).rejects.toMatchObject({ code: "not_read" });
    vi.stubEnv("GEMINI_API_KEYS", "");
    expect(await getReader(shop({ mode: "test" }))).toEqual({ mode: "off", has_key: false, can_read_customers: false });
  });
});
