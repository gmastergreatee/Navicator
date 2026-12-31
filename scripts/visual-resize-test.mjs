/**
 * Visual test of the results-pane split handle: maximize (drag up), collapse
 * (drag down), resize back both ways, double-click reset. Real CDP mouse
 * input; screenshot + full-picture inspection at every stage.
 */
import { writeFileSync } from "node:fs";
import { connectTarget, sleep } from "./ssms-harness.mjs";

const cdp = await connectTarget();
const A = (name) => `docs/screenshots/audit/${name}.png`;

const shot = async (name) => {
  const r = await cdp.send("Page.captureScreenshot", { format: "png" });
  writeFileSync(A(name), Buffer.from(r.data, "base64"));
  console.log(`screenshot: ${A(name)}`);
};

const geom = async () =>
  cdp.evalJs(`(() => {
    const h = document.querySelector('.nv-split-handle');
    const pane = document.querySelector('.nv-results-pane');
    const ws = document.querySelector('.nv-editor-workspace');
    const ed = document.querySelector('.nv-editor-workspace .monaco-editor');
    return {
      handleExists: !!h,
      handle: h ? (() => { const r = h.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })() : null,
      pane: pane ? (() => { const r = pane.getBoundingClientRect(); return { y: r.y, h: r.height }; })() : null,
      editor: ed ? (() => { const r = ed.getBoundingClientRect(); return { y: r.y, h: r.height }; })() : null,
      ws: ws ? (() => { const r = ws.getBoundingClientRect(); return { y: r.y, h: r.height }; })() : null,
      saved: localStorage.getItem('nv.editor.resultsH'),
    };
  })()`);

const drag = async (x, y, dy, steps = 14) => {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: y + (dy * i) / steps, button: "left", buttons: 1 });
    await sleep(30);
  }
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y: y + dy, button: "left", buttons: 0, clickCount: 1 });
  await sleep(150);
};

// 0. Make sure the results pane exists (run SELECT 1 if empty).
const g0 = await geom();
if (g0.handleExists === false) {
  console.log("no split handle — running SELECT 1 to create results");
  const box = await cdp.evalJs(`(() => {
    const el = document.querySelector('.nv-editor-workspace .monaco-editor');
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 60) };
  })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(200);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
  await cdp.send("Input.insertText", { text: "SELECT 1" });
  await sleep(150);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "F5", code: "F5", windowsVirtualKeyCode: 116, nativeVirtualKeyCode: 116 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "F5", code: "F5", windowsVirtualKeyCode: 116, nativeVirtualKeyCode: 116 });
  const t0 = Date.now();
  for (;;) {
    const busy = await cdp.evalJs(`!!document.querySelector('.nv-run-progress')`);
    if (!busy) break;
    if (Date.now() - t0 > 25000) break;
    await sleep(250);
  }
  await shot("resize-0-baseline");
}

// 1. Baseline geometry.
const base = await geom();
console.log("baseline:", JSON.stringify(base));
if (base.handle === null) throw new Error("no handle at baseline");
const hx = base.handle.x + base.handle.w / 2;
const hy = base.handle.y + base.handle.h / 2;

// 2. MAXIMIZE: drag the handle up by (pane height + handle) so the pane fills
//    everything above it — editor crushed to 0. Then a second, even bigger drag.
await drag(hx, hy, -(base.pane.h + 40));
const g1 = await geom();
console.log("after maximize drag 1:", JSON.stringify(g1));
await shot("resize-1-maximized");

// 3. Even more: drag up past the top edge (does the pane overflow the window?).
await drag(hx, g1.handle.y + g1.handle.h / 2, -(g1.pane.h));
const g2 = await geom();
console.log("after maximize drag 2:", JSON.stringify(g2));
await shot("resize-2-maximized-2");

// 4. COLLAPSE: drag down to min.
await drag(hx, g2.handle.y + g2.handle.h / 2, g2.pane.h + 60);
const g3 = await geom();
console.log("after collapse drag:", JSON.stringify(g3));
await shot("resize-3-collapsed");

// 5. Can the user still resize from collapsed? Drag up 200px.
await drag(hx, g3.handle.y + g3.handle.h / 2, -200);
const g4 = await geom();
console.log("after resize-back-up:", JSON.stringify(g4));
await shot("resize-4-resized-back");

// 6. Double-click reset (back to natural flex sizing). A real dblclick is
//    clickCount 1 then clickCount 2 — one release tagged 2 is not enough.
const dh = g4.handle.y + g4.handle.h / 2;
await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hx, y: dh, button: "left", buttons: 1, clickCount: 1 });
await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hx, y: dh, button: "left", buttons: 0, clickCount: 1 });
await sleep(80);
await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hx, y: dh, button: "left", buttons: 1, clickCount: 2 });
await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hx, y: dh, button: "left", buttons: 0, clickCount: 2 });
await sleep(250);
const g5 = await geom();
console.log("after double-click reset:", JSON.stringify(g5));
await shot("resize-5-reset");

console.log("done");