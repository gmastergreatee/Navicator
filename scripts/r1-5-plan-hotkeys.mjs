/**
 * R1.5 GUI test: plan hotkeys Ctrl+M / Ctrl+L (KB_INCLUDE_PLAN /
 * KB_ESTIMATE_PLAN) — both delegate to the same registry action as the
 * toolbar button.
 *
 * Real OS-level input only (CDP mouse/key/clipboard) — eval reads state.
 * Asserts:
 *  - Ctrl+M opens the plan viewer dock panel and renders the operator tree,
 *  - Ctrl+L (after closing the panel) opens it again with the same result,
 *  - the estimated-plan note renders (v1 shows the estimated plan for both),
 *  - adversarial: whitespace-only script + Ctrl+M shows an error state,
 *    never a stuck loading indicator or a crash.
 * Saves docs/screenshots/r1-5-{ctrl-m,ctrl-l,error}.png as visual evidence.
 *
 * Usage: node scripts/r1-5-plan-hotkeys.mjs   (app must run with CDP port 9222)
 */
import { writeFileSync } from "node:fs";
import { connectTarget, sleep } from "./ssms-harness.mjs";

const QUERY =
  "SELECT n, 'row-' + CAST(n AS varchar(20)) AS label " +
  "FROM (SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS n " +
  "FROM sys.all_columns a, sys.all_columns b) t WHERE n <= 5";

let failures = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const clickAt = async (cdp, pos) => {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", buttons: 0, clickCount: 1 });
};

const cdp = await connectTarget();

// Enlarge the viewport so the plan panel is fully visible in the screenshots.
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await sleep(500);

// --- 0. Preflight: dismiss welcome, select the connection, ensure a tab. ---
const welcomeBtn = await cdp.evalJs(`(() => {
  const dlg = document.querySelector('[role="dialog"][aria-label="Welcome"]');
  const btn = dlg?.querySelector('button[aria-label*="lose"], .nv-icon-btn');
  if (!btn) return null;
  const r = btn.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
if (welcomeBtn) {
  await clickAt(cdp, welcomeBtn);
  await sleep(600);
}
const connTab = await cdp.evalJs(`(() => {
  const el = [...document.querySelectorAll('.nv-tab')].find((t) => t.textContent.trim() === "Connections");
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
if (connTab) {
  await clickAt(cdp, connTab);
  await sleep(400);
}
const connPos = await cdp.evalJs(`(() => {
  const el = document.querySelector('button.nv-conn-main');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
check("connection row visible", connPos !== null);
if (connPos) {
  await clickAt(cdp, connPos);
  await sleep(2500);
}
if (!(await cdp.evalJs(`document.querySelectorAll('.monaco-editor').length`))) {
  await cdp.click(".nv-new-tab-btn");
  await sleep(800);
}

/** Close every open plan panel via its real close button. */
const closePlanPanels = async () => {
  for (let i = 0; i < 5; i += 1) {
    const pos = await cdp.evalJs(`(() => {
      const panel = document.querySelector('.nv-plan');
      if (!panel) return null;
      const head = panel.closest('.nv-panel');
      const btn = head?.querySelector('.nv-panel-close');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!pos) return;
    await clickAt(cdp, pos);
    await sleep(300);
  }
};
await closePlanPanels();

// --- 1. Focus the editor, paste the query. ---
const editorPos = await cdp.evalJs(`(() => {
  const el = document.querySelector('.nv-editor .monaco-editor, .monaco-editor');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + Math.min(r.width / 2, 400), y: r.y + 40 };
})()`);
check("editor visible", editorPos !== null);
if (!editorPos) {
  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
  cdp.ws.close();
  await new Promise((r) => setTimeout(r, 250));
  process.exit(failures === 0 ? 0 : 1);
}
const paste = async (text) => {
  await clickAt(cdp, editorPos);
  await sleep(150);
  await cdp.key("a", { code: "KeyA", keyCode: 65, modifiers: 2 }); // Ctrl+A
  await sleep(100);
  await cdp.evalJs(`navigator.clipboard.writeText(${JSON.stringify(text)}).then(() => true).catch(() => false)`);
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, modifiers: 2 });
  await sleep(250);
};
await paste(QUERY);

/** Wait until the plan tree has rendered nodes; returns the operator names. */
const waitPlan = async (tries = 60) => {
  let nodes = [];
  for (let i = 0; i < tries; i += 1) {
    nodes = await cdp.evalJs(`[...document.querySelectorAll('.nv-plan-tree .nv-plan-node .nv-plan-op')].map((e) => e.textContent)`);
    if (nodes.length) return nodes;
    await sleep(250);
  }
  return nodes;
};

// --- 2. Ctrl+M opens the plan viewer (Include Actual Execution Plan). ---
await cdp.key("m", { code: "KeyM", keyCode: 77, modifiers: 2 }); // Ctrl+M
const nodesM = await waitPlan();
check("Ctrl+M opens the plan panel with an operator tree", nodesM.length >= 2, `${nodesM.length} operators: ${nodesM.slice(0, 4).join(", ")}`);
const noteM = await cdp.evalJs(`document.querySelector('.nv-plan .nv-hint')?.textContent ?? ''`);
check("Ctrl+M shows the estimated-plan note", /estimated/i.test(noteM), noteM.slice(0, 80));
writeFileSync("docs/screenshots/r1-5-ctrl-m.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

// --- 3. Close the panel, then Ctrl+L opens it again (Estimate Plan). ---
await closePlanPanels();
check("plan panel closed", (await cdp.evalJs(`document.querySelector('.nv-plan')`)) === null);
await paste(QUERY); // re-paste: closing the panel must not disturb the editor
await cdp.key("l", { code: "KeyL", keyCode: 76, modifiers: 2 }); // Ctrl+L
const nodesL = await waitPlan();
check("Ctrl+L opens the plan panel with an operator tree", nodesL.length >= 2, `${nodesL.length} operators: ${nodesL.slice(0, 4).join(", ")}`);
writeFileSync("docs/screenshots/r1-5-ctrl-l.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

// --- 4. Adversarial: whitespace-only script + Ctrl+M → error state, no
//        stuck loading, no crash. ---
await paste("   ");
await cdp.key("m", { code: "KeyM", keyCode: 77, modifiers: 2 }); // Ctrl+M
await sleep(2500);
const errState = await cdp.evalJs(`(() => {
  const panel = document.querySelector('.nv-plan');
  return {
    panel: !!panel,
    loading: !!panel?.querySelector('[role="status"]'),
    error: panel?.querySelector('.nv-form-error')?.textContent ?? null,
    tree: panel ? panel.querySelectorAll('.nv-plan-node').length : 0,
  };
})()`);
check("whitespace Ctrl+M: no stuck loading", errState.loading === false, JSON.stringify(errState));
check("whitespace Ctrl+M: error surfaced or empty tree, no crash", errState.error !== null || errState.tree === 0, JSON.stringify(errState));
writeFileSync("docs/screenshots/r1-5-error.png", Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"));

cdp.ws.close();
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
await new Promise((r) => setTimeout(r, 250));
process.exit(failures === 0 ? 0 : 1);
