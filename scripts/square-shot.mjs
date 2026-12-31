/**
 * Type + run a SELECT with real input, then screenshot the results pane
 * so the squarish-style changes can be audited in pixels.
 */
import { writeFileSync } from "node:fs";
import { connectTarget, sleep } from "./ssms-harness.mjs";

const cdp = await connectTarget();

// Focus Monaco with a real click.
const pos = await cdp.evalJs(`(() => {
  const ed = document.querySelector('.monaco-editor');
  if (!ed) return null;
  const r = ed.getBoundingClientRect();
  return { x: r.x + Math.min(200, r.width / 2), y: r.y + 30 };
})()`);
if (!pos) { console.log("no monaco"); cdp.ws.close(); process.exit(1); }
await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", buttons: 1, clickCount: 1 });
await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", buttons: 0, clickCount: 1 });
await sleep(400);

await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
await cdp.send("Input.insertText", { text: "SELECT name FROM sys.databases ORDER BY name;" });
await sleep(300);
await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "F5", code: "F5", windowsVirtualKeyCode: 116, nativeVirtualKeyCode: 116 });
await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "F5", code: "F5", windowsVirtualKeyCode: 116, nativeVirtualKeyCode: 116 });
await sleep(4000);

const state = await cdp.evalJs(`(() => ({
  rows: document.querySelectorAll('.nv-grid-row, [class*="grid"] [role="row"]').length,
  resultMeta: document.querySelector('.nv-result-meta')?.textContent?.trim() ?? null,
}))()`);
console.log(JSON.stringify(state));

const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
writeFileSync("docs/screenshots/audit/squared-results.png", Buffer.from(shot.data, "base64"));
console.log("saved docs/screenshots/audit/squared-results.png");
cdp.ws.close();
