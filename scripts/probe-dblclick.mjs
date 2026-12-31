/**
 * Probe the results-split double-click reset with real input: proper
 * click-click sequence (clickCount 1 then 2) on the handle, then report the
 * persisted height before/after and the pane's inline height.
 */
import { connectTarget, sleep } from "./ssms-harness.mjs";

const cdp = await connectTarget();

const handle = await cdp.evalJs(`(() => {
  const h = document.querySelector('.nv-split-handle');
  if (!h) return null;
  const r = h.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
if (!handle) { console.log("no handle"); cdp.ws.close(); process.exit(1); }

const before = await cdp.evalJs(`localStorage.getItem('nv.editor.resultsH')`);

const click = async (clickCount) => {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: handle.x, y: handle.y, button: "left", buttons: 1, clickCount });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: handle.x, y: handle.y, button: "left", buttons: 0, clickCount });
};
await click(1);
await sleep(80);
await click(2);
await sleep(400);

const after = await cdp.evalJs(`(() => ({
  saved: localStorage.getItem('nv.editor.resultsH'),
  paneStyle: document.querySelector('.nv-results-pane')?.style.height ?? null,
}))()`);
console.log(JSON.stringify({ before, after }));
cdp.ws.close();
