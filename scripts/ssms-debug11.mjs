import { connectTarget, sleep } from "./ssms-harness.mjs";
const cdp = await connectTarget();

async function clickAt(x, y) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
}

async function focusEditor() {
  const cands = await cdp.evalJs(`(() =>
    Array.from(document.querySelectorAll('.nv-editor-workspace .monaco-editor'))
      .map((el) => { const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 60), area: r.width * r.height }; })
      .filter((o) => o.area > 8000)
      .sort((a, b) => b.area - a.area))()`);
  console.log("candidates:", JSON.stringify(cands));
  for (const c of cands) {
    await clickAt(c.x, c.y);
    await sleep(150);
    const focused = await cdp.evalJs(`!!document.activeElement?.closest('.monaco-editor')`);
    const p = await cdp.evalJs(`document.activeElement?.closest('.nv-panel')?.getAttribute('data-panel-id') ?? null`);
    console.log("click ->", JSON.stringify({ focused, p }));
    if (focused && p) return p;
  }
  throw new Error("no focusable editor box");
}

async function replaceSql(sql) {
  const panel = await focusEditor();
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
  await cdp.send("Input.insertText", { text: sql });
  await sleep(150);
  return panel;
}

async function clickRunBtn(panel) {
  const box = await cdp.evalJs(`(() => {
    const b = document.querySelector('.nv-panel[data-panel-id="${panel}"] .nv-run-btn');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!box) throw new Error(`no run button in ${panel}`);
  await clickAt(box.x, box.y);
}

async function waitRunDone(maxMs = 30000) {
  const t0 = Date.now();
  for (;;) {
    const busy = await cdp.evalJs(`!!document.querySelector('.nv-run-progress')`);
    if (!busy) return true;
    if (Date.now() - t0 > maxMs) return false;
    await sleep(250);
  }
}

const P = (panel) => `.nv-panel[data-panel-id="${panel}"]`;
async function readRun(panel) {
  return cdp.evalJs(`(() => {
    const pane = document.querySelector('${P(panel)} .nv-results-pane');
    if (!pane) return { pane: false };
    const tabs = Array.from(pane.querySelectorAll('.nv-results-tab')).map((t) => t.textContent.trim());
    const msgs = Array.from(pane.querySelectorAll('.nv-msg-line')).map((m) => m.textContent.trim());
    const rows = Array.from(pane.querySelectorAll('.nv-grid-row')).slice(0, 5).map((r) =>
      Array.from(r.querySelectorAll('.nv-grid-td')).map((td) => td.textContent.trim()));
    return { pane: true, tabs, msgs, rows };
  })()`);
}

// ── Test 1: GO script via RUN BUTTON (statementLine=null → all batches) ──
const panel = await replaceSql("SELECT 'batch1' AS b;\nGO\nSELECT 'batch2' AS b;");
console.log("panel:", panel);
await clickRunBtn(panel);
await waitRunDone();
console.log("=== GO via run button ===");
console.log(JSON.stringify(await readRun(panel), null, 1));

// ── Test 2: CREATE PROC + EXEC via RUN BUTTON ──
await replaceSql("CREATE PROC #ssms_p AS SELECT 1 AS x;\nGO\nEXEC #ssms_p;");
await clickRunBtn(panel);
await waitRunDone();
console.log("=== CREATE PROC + EXEC via run button ===");
console.log(JSON.stringify(await readRun(panel), null, 1));

// ── Test 3: same via F5 (statement-at-caret) for comparison ──
await replaceSql("CREATE PROC #ssms_q AS SELECT 2 AS x;\nGO\nEXEC #ssms_q;");
await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "F5", code: "F5", windowsVirtualKeyCode: 116, nativeVirtualKeyCode: 116 });
await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "F5", code: "F5", windowsVirtualKeyCode: 116, nativeVirtualKeyCode: 116 });
await waitRunDone();
console.log("=== CREATE PROC + EXEC via F5 ===");
console.log(JSON.stringify(await readRun(panel), null, 1));

cdp.ws.close();
