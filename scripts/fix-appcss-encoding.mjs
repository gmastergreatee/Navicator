/**
 * One-off repair: src/App.css was double-encoded (UTF-8 bytes read as CP1252
 * and re-saved as UTF-8) plus a stray BOM. Flip each maximal run of non-ASCII
 * chars back to CP1252 bytes and decode as UTF-8; runs that fail (genuine
 * single-encoded characters, e.g. the em-dash in the .nv-sidebar-inner
 * comment) are kept as-is. Strips the BOM.
 */
import fs from "node:fs";

const buf0 = fs.readFileSync("src/App.css");
const hadBom = buf0[0] === 0xef && buf0[1] === 0xbb && buf0[2] === 0xbf;
const text = buf0.toString("utf8").replace(/^\uFEFF/, "");
const chars = [...text];

const CP1252_SPECIAL = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85,
  0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a,
  0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92,
  0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
  0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c,
  0x017e: 0x9e, 0x0178: 0x9f,
};

const flipRun = (run) => {
  const bytes = [];
  for (const ch of run) {
    const cp = ch.codePointAt(0);
    const b = cp >= 0xa0 && cp <= 0xff ? cp : CP1252_SPECIAL[cp];
    if (b === undefined) return null;
    bytes.push(b);
  }
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(bytes));
    return decoded.includes("\ufffd") ? null : decoded;
  } catch {
    return null;
  }
};

const out = [];
let i = 0;
let kept = 0;
while (i < chars.length) {
  const cp = chars[i].codePointAt(0);
  if (cp < 128) { out.push(chars[i++]); continue; }
  let j = i;
  while (j < chars.length && chars[j] !== "\n" && chars[j].codePointAt(0) > 127) j++;
  const run = chars.slice(i, j).join("");
  const fixed = flipRun(run);
  if (fixed === null) kept++;
  out.push(fixed ?? run);
  i = j;
}

const result = out.join("");
if (/\ufffd/.test(result)) { console.error("replacement char survived"); process.exit(1); }
fs.writeFileSync("src/App.css", Buffer.from(result, "utf8"));
console.log(`done: BOM stripped=${hadBom}, runs kept as-is=${kept}`);
