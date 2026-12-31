import { connectTarget, sleep } from "./ssms-harness.mjs";
const cdp = await connectTarget();
const click = await cdp.click(".nv-editor-workspace .monaco-editor textarea", { timeoutMs: 5000 });
console.log("focus click:", click);
await sleep(200);
await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
await cdp.send("Input.insertText", { text: "SELECT name FROM sys.databases ORDER BY name;" });
await sleep(300);
const before = await cdp.evalJs(`Array.from(document.querySelectorAll('.nv-editor-workspace')).map(w => w.querySelector('.view-lines')?.textContent?.slice(0, 80) ?? null)`);
console.log("editor text after typing:", JSON.stringify(before));
const active = await cdp.evalJs(`document.activeElement?.className?.slice(0, 60) ?? null`);
console.log("activeElement:", active);
await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "F5", code: "F5", windowsVirtualKeyCode: 116, nativeVirtualKeyCode: 116 });
await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "F5", code: "F5", windowsVirtualKeyCode: 116, nativeVirtualKeyCode: 116 });
await sleep(600);
console.log("running:", await cdp.evalJs(`!!document.querySelector('.nv-run-progress')`));
await sleep(4000);
const state = await cdp.evalJs(`(() => ({
  running: !!document.querySelector('.nv-run-progress'),
  panes: document.querySelectorAll('.nv-results-pane').length,
  tabs: Array.from(document.querySelectorAll('.nv-results-tab')).map(t => t.textContent.trim()),
  msgs: Array.from(document.querySelectorAll('.nv-msg-line')).map(m => m.textContent.trim()),
}))()`);
console.log(JSON.stringify(state, null, 1));
cdp.ws.close();
