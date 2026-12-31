import { connectTarget } from "./ssms-harness.mjs";
const cdp = await connectTarget();
const info = await cdp.evalJs(`(() => {
  const boxes = Array.from(document.querySelectorAll('.nv-editor-workspace .monaco-editor')).map(b => {
    const r = b.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
             panel: b.closest('.nv-panel')?.getAttribute('data-panel-id'),
             visible: r.width > 0 && r.height > 0 };
  });
  const ae = document.activeElement;
  return {
    boxes,
    active: ae ? { tag: ae.tagName, cls: ae.className?.slice?.(0, 60) ?? null, panel: ae.closest('.nv-panel')?.getAttribute('data-panel-id') ?? null } : null,
    viewport: { w: innerWidth, h: innerHeight },
  };
})()`);
console.log(JSON.stringify(info, null, 1));
// Where does a click at the first box center actually land?
const first = info.boxes[0];
if (first && first.w > 0) {
  const cx = first.x + first.w / 2;
  const cy = first.y + Math.min(first.h / 2, 60);
  const hit = await cdp.evalJs(`(() => {
    const el = document.elementFromPoint(${cx}, ${cy});
    return el ? { tag: el.tagName, cls: (el.className?.baseVal ?? el.className ?? '').toString().slice(0, 60), panel: el.closest('.nv-panel')?.getAttribute('data-panel-id') ?? null } : null;
  })()`);
  console.log("elementFromPoint:", JSON.stringify(hit));
}
cdp.ws.close();
