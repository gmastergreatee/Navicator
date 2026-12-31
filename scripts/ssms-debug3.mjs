import { connectTarget, sleep } from "./ssms-harness.mjs";
const cdp = await connectTarget();
const tab = await cdp.evalJs(`(() => {
  const tabs = Array.from(document.querySelectorAll('.nv-tab')).map(t => ({
    text: t.textContent.trim(),
    panel: t.closest('.nv-panel')?.getAttribute('data-panel-id') ?? null,
    active: t.className.includes('active'),
  }));
  return tabs;
})()`);
console.log("tabs:", JSON.stringify(tab, null, 1));
const target = await cdp.evalJs(`(() => {
  const t = Array.from(document.querySelectorAll('.nv-tab')).find(
    (t) => t.textContent.trim() === 'Query Editor' && !t.closest('.nv-panel')?.getAttribute('data-panel-id')?.startsWith('mirror'));
  if (!t) return null;
  const r = t.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2, panel: t.closest('.nv-panel')?.getAttribute('data-panel-id') };
})()`);
console.log("target:", JSON.stringify(target));
if (target) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: target.x, y: target.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: target.x, y: target.y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(600);
}
const after = await cdp.evalJs(`(() => ({
  panels: Array.from(document.querySelectorAll('.nv-panel')).map(p => p.getAttribute('data-panel-id')),
  boxes: Array.from(document.querySelectorAll('.nv-editor-workspace .monaco-editor')).map(b => {
    const r = b.getBoundingClientRect();
    return { panel: b.closest('.nv-panel')?.getAttribute('data-panel-id'), w: Math.round(r.width), h: Math.round(r.height) };
  }),
}))()`);
console.log("after:", JSON.stringify(after, null, 1));
cdp.ws.close();
