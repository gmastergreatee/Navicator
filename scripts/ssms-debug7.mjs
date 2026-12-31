import { connectTarget } from "./ssms-harness.mjs";
const cdp = await connectTarget();
const info = await cdp.evalJs(`(() => {
  const panel = document.querySelector('.nv-panel[data-panel-id="main:connections"]');
  const group = panel?.closest('.nv-dock-group');
  const strip = group?.querySelector('.nv-tabstrip');
  const tabs = strip ? Array.from(strip.querySelectorAll('.nv-tab')).map(t => ({ text: t.textContent.trim(), active: t.className.includes('active') })) : null;
  return { hasPanel: !!panel, hasGroup: !!group, tabs };
})()`);
console.log(JSON.stringify(info, null, 1));
cdp.ws.close();
