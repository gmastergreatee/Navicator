import { connectTarget, sleep } from "./ssms-harness.mjs";
const cdp = await connectTarget();
const pos = await cdp.evalJs(`(() => {
  const t = Array.from(document.querySelectorAll('.nv-tab'))[2];
  const r = t.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: t.textContent.trim() };
})()`);
console.log("clicking:", JSON.stringify(pos));
await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", buttons: 1, clickCount: 1 });
await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", buttons: 0, clickCount: 1 });
await sleep(800);
const after = await cdp.evalJs(`(() => ({
  activeTabs: Array.from(document.querySelectorAll('.nv-tab.active')).map(t => t.textContent.trim()),
  boxes: Array.from(document.querySelectorAll('.nv-editor-workspace .monaco-editor')).map(b => {
    const r = b.getBoundingClientRect();
    return { panel: b.closest('.nv-panel')?.getAttribute('data-panel-id') ?? 'TOP', w: Math.round(r.width), h: Math.round(r.height) };
  }),
  resultsPane: document.querySelectorAll('.nv-results-pane').length,
}))()`);
console.log("after:", JSON.stringify(after, null, 1));
cdp.ws.close();
