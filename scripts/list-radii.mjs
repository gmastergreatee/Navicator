/** List every border-radius with the nearest preceding rule-opening line as context. */
import fs from "node:fs";

const lines = fs.readFileSync("src/App.css", "utf8").split(/\r?\n/);
let context = "(file top)";
lines.forEach((line, i) => {
  const trimmed = line.trim();
  if (trimmed.includes("border-radius")) {
    console.log(`${i + 1}: [${context}]  =>  ${trimmed}`);
  }
  if (/\{$/.test(trimmed) && !trimmed.includes("{ ") && !trimmed.startsWith("//") && !trimmed.startsWith("*")) {
    context = trimmed.replace(/\{$/, "").trim();
  }
});
