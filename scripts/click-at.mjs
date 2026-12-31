/** Click at explicit coordinates (real CDP mouse input), dump status. */
import { connectTarget, sleep } from "./ssms-harness.mjs";
const x = Number(process.argv[2]);
const y = Number(process.argv[3]);
const cdp = await connectTarget();
await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
await sleep(3000);
const state = await cdp.evalJs(`(() => ({
  status: document.querySelector('.nv-statusbar')?.textContent?.trim()?.slice(0, 140) ?? null,
  monaco: document.querySelectorAll('.monaco-editor').length,
  panels: Array.from(document.querySelectorAll('.nv-panel')).map(p => p.querySelector('.nv-panel-title')?.textContent?.trim() ?? '?'),
}))()`);
console.log(JSON.stringify(state, null, 1));
cdp.ws.close();
