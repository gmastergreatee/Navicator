import { connectTarget, sleep } from "./ssms-harness.mjs";
const cdp = await connectTarget();
// eval click on tab #2
await cdp.evalJs(`Array.from(document.querySelectorAll('.nv-tab'))[2].click()`);
await sleep(600);
const a = await cdp.evalJs(`(() => ({
  active: Array.from(document.querySelectorAll('.nv-tab.active')).map(t => t.textContent.trim()),
  panels: Array.from(document.querySelectorAll('.nv-panel')).map(p => p.getAttribute('data-panel-id')),
}))()`);
console.log("after eval click:", JSON.stringify(a));
cdp.ws.close();
