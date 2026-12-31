import { connectTarget, sleep } from "./ssms-harness.mjs";
const cdp = await connectTarget();
async function clickAt(x, y) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
}
await clickAt(137, 372); // LiveDb
await sleep(3000);
const state = await cdp.evalJs(`(() => ({
  status: document.querySelector('.nv-statusbar')?.textContent?.trim()?.slice(0, 100) ?? null,
  editors: document.querySelectorAll('.nv-editor-workspace').length,
  monaco: document.querySelectorAll('.monaco-editor').length,
  selected: document.querySelector('.nv-conn-item.selected, .nv-conn-main.selected')?.textContent?.trim() ?? null,
}))()`);
console.log(JSON.stringify(state, null, 1));
cdp.ws.close();
