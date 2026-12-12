// Finds every permission code written as a string anywhere in a source tree.
// A "code" looks like `invoice:view`, `invoice:delete:any` or the legacy `inventory_permission`.
// Strings that look the same but are not permissions (socket events, node: imports) are listed in
// NOT_PERMISSIONS so a new unknown code fails the completeness test instead of slipping through.
import fs from "node:fs";
import path from "node:path";

export const NOT_PERMISSIONS = new Set([
  "approval:decided", "approval:requested", "call:ended", "call:incoming", "auth:unauthorized", "data:changed",
  "device:pending", "notification:new", "photo:captured", "pos:open_customer", "signature:cancelled",
  "signature:captured", "active_months:6", "node:crypto", "node:fs", "node:path", "node:url", "node:os",
  "node:child_process", "node:http", "node:https", "node:stream", "node:util", "node:zlib", "node:buffer",
]);

const CODE = /(["'`])([a-z][a-z0-9_]*(?::[a-z0-9_]+)+|inventory_permission)\1/g;

export const scanCodes = (dir, { exts, skip = [] }) => {
  const found = new Map();
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) {
        if (["node_modules", "dist", "__tests__", "tests", "migrations", "scripts", "i18n"].includes(f.name)) continue;
        walk(p);
      } else if (exts.some((e) => f.name.endsWith(e)) && !/\.test\./.test(f.name) && !skip.some((s) => p.includes(s))) {
        for (const m of fs.readFileSync(p, "utf8").matchAll(CODE)) {
          if (NOT_PERMISSIONS.has(m[2])) continue;
          if (!found.has(m[2])) found.set(m[2], new Set());
          found.get(m[2]).add(path.relative(dir, p));
        }
      }
    }
  };
  walk(dir);
  return found;
};
