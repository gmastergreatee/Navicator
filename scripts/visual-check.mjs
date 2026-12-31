/**
 * Visual-only check: screenshot the app window as a user sees it, dump what
 * the UI itself shows (connection/db status, panel sizes, editor text) so the
 * findings are grounded in pixels, not DOM scanning alone.
 *
 * Usage: node scripts/visual-check.mjs [outName]
 */
import { writeFileSync } from "node:fs";
import { connectTarget } from "./ssms-harness.mjs";

const out = process.argv[2] ?? "visual-current.png";
const cdp = await connectTarget();

const state = await cdp.evalJs(`(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); return {w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y)}; };
  const panels = Array.from(document.querySelectorAll('.nv-dock-panel')).map(p => ({
    id: p.dataset.panelId ?? p.getAttribute('data-panel-id') ?? '?',
    title: p.querySelector('.nv-panel-title')?.textContent?.trim() ?? '',
    ...vis(p),
  }));
  const editors = Array.from(document.querySelectorAll('.nv-editor')).map(e => ({ ...vis(e) }));
  const statusbar = document.querySelector('.nv-statusbar, .nv-status-bar, [class*="status"]');
  return {
    panels, editors,
    statusbarText: statusbar ? statusbar.textContent.trim().slice(0, 200) : null,
    statusbarClass: statusbar ? statusbar.className : null,
    bodyText: document.body.innerText.slice(0, 3000),
  };
})()`);

console.log(JSON.stringify(state, null, 1));

const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
writeFileSync(`docs/screenshots/${out}`, Buffer.from(shot.data, "base64"));
console.log(`saved docs/screenshots/${out}`);
cdp.ws.close();
