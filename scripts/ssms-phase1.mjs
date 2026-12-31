/** Phase 1: connect to "LiveDb" with a real click; verify tree + editor open. */
import { connectTarget, sleep } from "./ssms-harness.mjs";

const cdp = await connectTarget();
const clicked = await cdp.click('button.nv-conn-main', { index: 1 });
console.log("clicked LiveDb:", clicked);
await sleep(2500);
const state = await cdp.evalJs(`(() => ({
  welcome: !!document.querySelector('.nv-welcome'),
  panels: Array.from(document.querySelectorAll('.nv-panel')).map(p => p.getAttribute('data-panel-id')),
  editors: document.querySelectorAll('.nv-editor-workspace').length,
  treeNodes: document.querySelectorAll('.nv-tree [role="treeitem"], .nv-tree-item, .nv-node').length,
  statusBar: document.querySelector('.nv-statusbar')?.textContent?.trim()?.slice(0, 80) ?? null,
}))()`);
console.log(JSON.stringify(state, null, 1));
cdp.ws.close();
