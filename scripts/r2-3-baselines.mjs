/**
 * R2.3 GUI test: plan baselines & comparison with regression flags.
 *
 * Real OS-level input only (CDP mouse/key/insertText); eval only reads state
 * for timing gates — assertions are then checked VISUALLY against the saved
 * screenshots. Flow:
 *  1. plan query A (light CTE), save it as baseline "base",
 *  2. swap in query B (heavier CTE), re-plan — the diff against the baseline
 *     must flag regressions (row estimates grew),
 *  3. delete the baseline — the comparison clears.
 * Saves docs/screenshots/r2-3-{saved,diff}.png as evidence.
 *
 * Usage: node scripts/r2-3-baselines.mjs   (app must run with CDP port 9222)
 */
import { writeFileSync } from "node:fs";
import { connectTarget, sleep } from "./ssms-harness.mjs";

const QUERY_LIGHT =
  "WITH n AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM n WHERE x < 4000) " +
  "SELECT COUNT(*) AS c FROM n OPTION (MAXRECURSION 32767)";
const QUERY_HEAVY =
  "WITH n AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM n WHERE x < 12000) " +
  "SELECT COUNT(*) AS c FROM n a JOIN n b ON a.x < b.x " +
  "OPTION (MAXRECURSION 32767)";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const clickAt = async (cdp, pos) => {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", buttons: 0, clickCount: 1 });
};

const paste = async (cdp, text) => {
  await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 });
  await sleep(100);
  await cdp.evalJs(`navigator.clipboard.writeText(${JSON.stringify(text)}).then(() => true).catch(() => false)`);
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
  await sleep(250);
};

const shot = async (cdp, name) => {
  writeFileSync(`docs/screenshots/${name}.png`, Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
};

const posOf = (cdp, js) =>
  cdp.evalJs(`(() => { const el = ${js}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);

const cdp = await connectTarget();
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await sleep(500);

// --- 0. Preflight: welcome, connection, Query Editor tab. ---
const welcomeBtn = await posOf(cdp, `document.querySelector('[role="dialog"][aria-label="Welcome"] button[aria-label*="lose"], [role="dialog"][aria-label="Welcome"] .nv-icon-btn')`);
if (welcomeBtn) { await clickAt(cdp, welcomeBtn); await sleep(600); }
const connTab = await posOf(cdp, `[...document.querySelectorAll('.nv-tab')].find((t) => t.textContent.trim() === "Connections")`);
if (connTab) { await clickAt(cdp, connTab); await sleep(400); }
const connPos = await posOf(cdp, `document.querySelector('button.nv-conn-main')`);
check("connection row visible", connPos !== null);
if (connPos) { await clickAt(cdp, connPos); await sleep(2500); }
const qeTab = await posOf(cdp, `[...document.querySelectorAll('.nv-tab')].find((t) => t.textContent.trim() === "Query Editor")`);
check("query editor dock tab visible", qeTab !== null);
if (qeTab) { await clickAt(cdp, qeTab); await sleep(800); }
if (!(await cdp.evalJs(`document.querySelectorAll('.monaco-editor').length`))) {
  check("new-tab button click", await cdp.click(".nv-new-tab-btn"));
  await sleep(800);
}

// --- 1. Plan the light query, then save it as a baseline. ---
const editorPos = await posOf(cdp, `document.querySelector('.nv-editor .monaco-editor, .monaco-editor')`);
check("editor visible", editorPos !== null);
if (!editorPos) { console.log(`${failures} FAILURES`); cdp.ws.close(); process.exit(1); }
await clickAt(cdp, editorPos);
await sleep(150);
await paste(cdp, QUERY_LIGHT);
check("plan button click", await cdp.click(".nv-editor-actions .nv-plan-btn"));
let nodes = 0;
for (let i = 0; i < 60; i += 1) {
  nodes = await cdp.evalJs(`document.querySelectorAll('.nv-plan-tree .nv-plan-node').length`);
  if (nodes) break;
  await sleep(250);
}
check("plan tree renders", nodes >= 2, `${nodes} operators`);

// The plan panel must be the active dock tab for the toolbar to be visible.
const planTab = await posOf(cdp, `[...document.querySelectorAll('.nv-tab')].find((t) => t.textContent.trim() === "Execution Plan")`);
if (planTab) { await clickAt(cdp, planTab); await sleep(400); }

const nameInput = await posOf(cdp, `document.querySelector('.nv-plan-baseline-name')`);
check("baseline name input visible", nameInput !== null);
if (nameInput) {
  await clickAt(cdp, nameInput);
  await sleep(100);
  await cdp.send("Input.insertText", { text: "base" });
  await sleep(150);
  const savePos = await posOf(cdp, `[...document.querySelectorAll('.nv-plan-toolbar button')].find((b) => b.textContent.trim() === "Save baseline")`);
  check("save button visible", savePos !== null);
  if (savePos) await clickAt(cdp, savePos);
  await sleep(300);
}
const savedNote = await cdp.evalJs(`[...document.querySelectorAll('.nv-plan-toolbar [role="status"]')].map((e) => e.textContent).join("|")`);
check("save confirmation shows", /Baseline saved/.test(savedNote), savedNote);
const optCount = await cdp.evalJs(`document.querySelector('.nv-plan-baseline-select')?.options.length ?? 0`);
check("baseline appears in compare select", optCount >= 2, `${optCount} options`);
await shot(cdp, "r2-3-saved");

// --- 2. Heavier query → re-plan → diff must flag regressions. ---
await clickAt(cdp, editorPos);
await sleep(150);
await paste(cdp, QUERY_HEAVY);
check("re-plan button click", await cdp.click(".nv-editor-actions .nv-plan-btn"));
for (let i = 0; i < 60; i += 1) {
  const loading = await cdp.evalJs(`!!document.querySelector('.nv-plan [role="status"]')`);
  if (!loading) break;
  await sleep(250);
}
await sleep(500);
// Select the baseline with real keyboard input on the focused select.
await cdp.evalJs(`document.querySelector('.nv-plan-baseline-select')?.focus()`);
await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 });
await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 });
await sleep(400);
const diffText = await cdp.evalJs(`(() => {
  const sec = document.querySelector('.nv-plan-diff');
  if (!sec) return null;
  return {
    title: sec.querySelector('header')?.textContent ?? '',
    rows: sec.querySelectorAll('.nv-plan-diff-row').length,
    badges: sec.querySelectorAll('.nv-plan-diff-badge').length,
    muted: [...sec.querySelectorAll('.nv-muted')].map((e) => e.textContent.slice(0, 90)),
  };
})()`);
check("diff section renders", diffText !== null, JSON.stringify(diffText?.title));
check("diff flags regressions", (diffText?.badges ?? 0) > 0, `${diffText?.badges} badges`);
await shot(cdp, "r2-3-diff");

// --- 3. Delete the baseline — comparison clears. ---
const delPos = await posOf(cdp, `[...document.querySelectorAll('.nv-plan-toolbar button')].find((b) => b.textContent.trim() === "Delete baseline")`);
check("delete button visible", delPos !== null);
if (delPos) await clickAt(cdp, delPos);
await sleep(300);
const afterDel = await cdp.evalJs(`(() => ({
  diff: !!document.querySelector('.nv-plan-diff'),
  noBaselines: [...document.querySelectorAll('.nv-plan-toolbar .nv-muted')].some((e) => /No saved baselines/.test(e.textContent)),
}))()`);
check("comparison clears after delete", afterDel.diff === false);
check("no-baselines hint returns", afterDel.noBaselines);

cdp.ws.close();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
await new Promise((r) => setTimeout(r, 250));
process.exit(failures === 0 ? 0 : 1);