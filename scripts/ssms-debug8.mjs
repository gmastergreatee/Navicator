import { connectTarget, sleep } from "./ssms-harness.mjs";
const cdp = await connectTarget();
const probe = await cdp.evalJs(`(() => {
  const boxes = Array.from(document.querySelectorAll('.nv-editor-workspace .monaco-editor')).map((b, i) => {
    const r = b.getBoundingClientRect();
    const cx = r.x + r.width / 2;
    const cy = r.y + Math.min(r.height / 2, 80);
    const hit = document.elementFromPoint(cx, cy);
    return { i, panel: b.closest('.nv-panel')?.getAttribute('data-panel-id'), x: Math.round(cx), y: Math.round(cy),
             hit: hit ? (hit.className?.baseVal ?? hit.className ?? hit.tagName).toString().slice(0, 50) : null,
             inMonaco: !!(hit && b.contains(hit)) };
  });
  return boxes;
})()`);
console.log(JSON.stringify(probe, null, 1));
// click each candidate and report focus
for (const b of probe.filter((x) => x.inMonaco)) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: b.x, y: b.y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x, y: b.y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(200);
  const f = await cdp.evalJs(`(() => {
    const ae = document.activeElement;
    return { tag: ae?.tagName, inMonaco: !!ae?.closest('.monaco-editor'), panel: ae?.closest('.nv-panel')?.getAttribute('data-panel-id') ?? null };
  })()`);
  console.log(`box ${b.i} (${b.panel}) ->`, JSON.stringify(f));
}
cdp.ws.close();
