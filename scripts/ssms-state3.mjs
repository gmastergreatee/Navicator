import { connectTarget } from "./ssms-harness.mjs";
const cdp = await connectTarget();
const btns = await cdp.evalJs(`Array.from(document.querySelectorAll('.nv-panel[data-panel-id="main:connections"] button')).map((b, i) => ({ i, cls: b.className, text: b.textContent.trim().slice(0, 60), rect: (() => { const r = b.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) }; })() }))`);
console.log(JSON.stringify(btns, null, 1));
cdp.ws.close();
