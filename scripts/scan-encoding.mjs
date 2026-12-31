/** Scan modified/untracked source files for double-encoded mojibake. */
import fs from "node:fs";
import { execSync } from "node:child_process";

const files = execSync("git status --porcelain", { encoding: "utf8" })
  .split(/\r?\n/)
  .filter((l) => l.trim())
  .map((l) => l.slice(3).replace(/"/g, ""))
  .filter((f) => /\.(ts|tsx|css|mjs|rs|md|json)$/.test(f) && fs.existsSync(f));

let bad = 0;
for (const f of files) {
  const t = fs.readFileSync(f, "utf8");
  const suspects = [];
  if (/\u00e2\u20ac|\u00c3\u00a2|\u00e2\u0080|\ufffd/.test(t)) suspects.push("mojibake/FFFD");
  if (t.charCodeAt(0) === 0xfeff) suspects.push("BOM");
  if (suspects.length) { console.log("SUSPECT:", f, suspects.join(",")); bad++; }
}
console.log("scanned", files.length, "files; suspects:", bad);
