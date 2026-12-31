/**
 * Squarish-style sweep: every rounded corner in App.css becomes square,
 * except intentional circles (50% dots/swatches) and pills (999px step
 * numbers / review counts). Sets the --nv-radius token to 0 and rewrites
 * explicit 3/4/6/8/10/12px radii to 0.
 */
import fs from "node:fs";

const path = "src/App.css";
let text = fs.readFileSync(path, "utf8");

// 1) Token: 6px -> 0 (all var(--nv-radius) consumers become square at once).
const before = text;
text = text.replace(
  /--nv-radius: 6px;/,
  "/* Squarish design: every corner is square; circles/pills opt in explicitly. */\n  --nv-radius: 0;"
);
if (text === before) throw new Error("token not found");

// 2) Explicit px radii -> 0 (keep 50% and 999px).
let count = 0;
text = text.replace(/border-radius: (3|4|6|8|10|12)px;/g, () => {
  count++;
  return "border-radius: 0;";
});

fs.writeFileSync(path, text);
console.log(`token squared; ${count} explicit radii squared.`);

// Sanity: report what remains rounded.
const leftovers = [...text.matchAll(/border-radius: ([^;]+);/g)].map((m) => m[1]);
const tally = {};
for (const v of leftovers) tally[v] = (tally[v] || 0) + 1;
console.log("remaining radius values:", JSON.stringify(tally));
