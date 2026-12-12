import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PERMISSION_CATALOG, PERMISSION_GROUPS, PERMISSION_PRESETS, presetCodes, permissionRows, describePermission, groupsInUse,
} from "../../src/config/permissionCatalog.js";
import { scanCodes } from "../helpers/permissionScan.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const backendSrc = path.resolve(here, "../../src");
const known = new Set(PERMISSION_CATALOG.map((p) => p.code));

// The app lives in a sibling repo. Point GG_FRONTEND_DIR at its checkout (or keep the two side by
// side as revampedFrontend) to include its checks too.
const frontendDir = [process.env.GG_FRONTEND_DIR, path.resolve(here, "../../../revampedFrontend")]
  .filter(Boolean)
  .find((d) => fs.existsSync(path.join(d, "src")));

describe("permission catalogue", () => {
  it("lists every code the server checks", () => {
    const found = scanCodes(backendSrc, { exts: [".js"], skip: ["permissionCatalog.js", "seedTranslationPacks"] });
    const missing = [...found.keys()].filter((c) => !known.has(c));
    expect(missing, `add these to src/config/permissionCatalog.js: ${missing.join(", ")}`).toEqual([]);
  });

  it.skipIf(!frontendDir)("lists every code the app checks", () => {
    const found = scanCodes(path.join(frontendDir, "src"), { exts: [".ts", ".tsx"], skip: ["routeTree.gen"] });
    const missing = [...found.keys()].filter((c) => !known.has(c));
    expect(missing, `add these to src/config/permissionCatalog.js: ${missing.join(", ")}`).toEqual([]);
  });

  it("has no duplicate codes, every group exists, every row is complete", () => {
    expect(known.size).toBe(PERMISSION_CATALOG.length);
    const groups = new Set(PERMISSION_GROUPS.map((g) => g.key));
    for (const p of PERMISSION_CATALOG) {
      expect(groups.has(p.group), p.code).toBe(true);
      for (const f of ["en", "si", "den", "dsi"]) expect(String(p[f] || "").trim().length, `${p.code}.${f}`).toBeGreaterThan(2);
      expect(p.code.length).toBeLessThanOrEqual(100);
    }
  });

  it("covers the three codes the server checked but new shops never received", () => {
    for (const c of ["dashboard:manage_templates", "invoice:signature:request", "invoice:signature:view"]) expect(known.has(c)).toBe(true);
  });

  it("presets only use real codes", () => {
    for (const preset of PERMISSION_PRESETS) {
      const codes = presetCodes(preset);
      expect(codes.length, preset.key).toBeGreaterThan(0);
      expect(codes.filter((c) => !known.has(c)), preset.key).toEqual([]);
    }
  });

  it("builds PERMISSIONs rows with the group name and the English description", () => {
    const rows = permissionRows();
    expect(rows).toHaveLength(PERMISSION_CATALOG.length);
    const row = rows.find((r) => r.permission_code === "calls:listen");
    expect(row.module_name).toBe("Collections & calls");
    expect(row.description).toMatch(/recorded/i);
  });

  it("keeps unknown codes visible under Other", () => {
    const d = describePermission({ permission_id: 7, permission_code: "mystery:thing", description: "old text" });
    expect(d.group).toBe("other");
    expect(d.description_en).toBe("old text");
    expect(groupsInUse(new Set(["other", "bills"])).map((g) => g.key)).toEqual(["bills", "other"]);
  });

  it("flags money, delete, back-dating, recordings and cost views as risky", () => {
    const risky = new Set(PERMISSION_CATALOG.filter((p) => p.risk).map((p) => p.code));
    for (const c of ["invoice:delete:any", "invoice:field:edit_discount", "retail:backdate", "calls:listen", "retail:cost_view", "role:assign_permission", "inventory_permission"]) {
      expect(risky.has(c), c).toBe(true);
    }
  });
});
