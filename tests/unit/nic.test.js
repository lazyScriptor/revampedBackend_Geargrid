import { describe, expect, it } from "vitest";
import { cleanNic, nicVariants } from "../../src/utils/nic.js";

describe("ID numbers", () => {
  it("knows the old and the new NIC of one person", () => {
    expect(nicVariants("853400937v")).toContain("198534000937");
    expect(nicVariants("198534000937")).toContain("853400937V");
    expect(nicVariants("85 3400 937 V")).toEqual(nicVariants("198534000937"));
  });
  it("leaves other papers alone", () => {
    expect(nicVariants("n 123-4567")).toEqual(["N1234567"]);
    expect(nicVariants("200134000937")).toEqual(["200134000937"]);
    expect(nicVariants("  ")).toEqual([]);
  });
  it("stores a NIC one way", () => {
    expect(cleanNic(" 85340 0937v ")).toBe("853400937V");
    expect(cleanNic(" n1234567 ")).toBe("N1234567");
  });
});
