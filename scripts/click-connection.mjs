/**
 * Click a connection row by its on-screen position (real mouse input via CDP),
 * then dump workspace state. Usage: node scripts/click-connection.mjs <name>
 */
import { connectTarget, sleep } from "./ssms-harness.mjs";

const name = process.argv[2] ?? "LiveDb";
const cdp = await connectTarget();

const pos = await cdp.evalJs(`(() => {
  const rows = Array.from(document.querySelectorAll('.nv-conn-row, .nv-conn-item, [class*="conn"] li, li'));
  const row = rows.find(r => r.textContent.includes(${JSON.stringify(name)}));
  if (!row) return null;
  const r = row.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);
if (!pos) { console.log("row not found for", name); cdp.ws.close(); process.exit(1); }

await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", buttons: 1, clickCount: 1 });
await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", buttons: 0, clickCount: 1 });
await sleep(3000);

const state = await cdp.evalJs(`(() => ({
  status: document.querySelector('.nv-statusbar')?.textContent?.trim()?.slice(0, 120) ?? null,
  editors: document.querySelectorAll('.nv-editor-workspace, .monaco-editor').length,
  panels: Array.from(document.querySelectorAll('.nv-dock-panel')).map(p => p.dataset.panelId ?? '?'),
}))()`);
console.log(JSON.stringify(state, null, 1));
cdp.ws.close();
