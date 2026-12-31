import { connectTarget } from "./ssms-harness.mjs";
const cdp = await connectTarget();
const info = await cdp.evalJs(`(() => ({
  panels: Array.from(document.querySelectorAll('.nv-panel')).map(p => p.getAttribute('data-panel-id')),
  editors: document.querySelectorAll('.nv-editor-workspace .monaco-editor').length,
  buttons: Array.from(document.querySelectorAll('button')).slice(0, 20).map(b => b.textContent.trim()).filter(Boolean),
  bodyText: document.body.innerText.slice(0, 300),
}))()`);
console.log(JSON.stringify(info, null, 1));
cdp.ws.close();
