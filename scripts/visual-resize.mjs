/**
 * Resize the Tauri window to a normal desktop size (like a real user would)
 * and report what the window manager did. Uses the app's own Tauri runtime.
 *
 * Usage: node scripts/visual-resize.mjs [width] [height]
 */
import { connectTarget } from "./ssms-harness.mjs";

const w = Number(process.argv[2] ?? 1500);
const h = Number(process.argv[3] ?? 950);
const cdp = await connectTarget();

const res = await cdp.send("Runtime.evaluate", {
  expression: `(async () => {
  const tauri = window.__TAURI_INTERNALS__;
  if (!tauri) return { error: "no __TAURI_INTERNALS__" };
  const cur = await tauri.invoke("plugin:window|inner_size", { label: "main" }).catch(() => null);
  await tauri.invoke("plugin:window|set_size", { label: "main", value: { Logical: { width: ${w}, height: ${h} } } });
  const after = await tauri.invoke("plugin:window|inner_size", { label: "main" }).catch(() => null);
  return { before: cur, after };
})()`,
  returnByValue: true,
  awaitPromise: true,
});

console.log(JSON.stringify(res));
cdp.ws.close();
