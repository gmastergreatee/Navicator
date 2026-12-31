/**
 * Diagnose why resize drags after maximize do nothing: what element is
 * actually at the handle's coordinates, and does a real pointer sequence
 * move the pane when dragged from the CURRENT handle position?
 */
import { connectTarget, sleep } from "./ssms-harness.mjs";

const cdp = await connectTarget();

const g = await cdp.evalJs(`(() => {
  const h = document.querySelector('.nv-split-handle');
  const pane = document.querySelector('.nv-results-pane');
  const r = h ? h.getBoundingClientRect() : null;
  const cx = r ? r.x + r.width / 2 : 0;
  const cy = r ? r.y + r.height / 2 : 0;
  const at = document.elementFromPoint(cx, cy);
  return {
    rect: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null,
    center: { cx, cy },
    atPoint: at ? { cls: at.className && at.className.toString().slice(0, 60), tag: at.tagName } : null,
    atPointIsHandle: at === h,
    saved: localStorage.getItem('nv.editor.resultsH'),
    paneRect: pane ? (() => { const q = pane.getBoundingClientRect(); return { y: q.y, h: q.height }; })() : null,
    viewport: { w: innerWidth, h: innerHeight },
  };
})()`);
console.log("geom:", JSON.stringify(g, null, 2));

if (g.rect) {
  // Real pointer sequence from the CURRENT handle center, drag DOWN 120px.
  const { cx, cy } = g.center;
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", buttons: 1, clickCount: 1 });
  for (let i = 1; i <= 8; i++) {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy + (120 * i) / 8, button: "left", buttons: 1 });
    await sleep(30);
  }
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy + 120, button: "left", buttons: 0, clickCount: 1 });
  await sleep(200);
  const after = await cdp.evalJs(`localStorage.getItem('nv.editor.resultsH')`);
  console.log("after down-120 drag, saved:", after, "(was", g.saved + ")");
}
