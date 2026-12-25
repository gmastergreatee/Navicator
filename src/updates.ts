/**
 * M9 — Help → Check for updates. Wraps the Tauri updater against the GitHub
 * Releases latest.json feed: check(), user consent, downloadAndInstall(),
 * relaunch. The result is reported through a single alert so the flow is
 * fully testable without the native layer.
 *
 * NOTE (audit F-07): Tauri replaces window.alert/window.confirm with shims
 * that call `plugin:dialog|message` — the confirm shim is ASYNC and needs the
 * `dialog:allow-message` capability (capabilities/default.json). The consent
 * result must therefore be awaited; a bare truthy Promise would take the
 * install branch without asking.
 */

import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { en as t } from "./i18n/en";

function errText(e: unknown) {
  if (e instanceof Error) return e.message;
  return String(e);
}

/**
 * Audit #61: the result alert is a NATIVE modal — re-triggering Help ▸ Check
 * for updates while one is still open used to queue a second identical dialog,
 * so closing it revealed another ("stuck" on the up-to-date alert). The whole
 * check → consent → alert flow is therefore a single in-flight unit: a repeat
 * trigger while any part of it is running returns the SAME promise and shows
 * no additional dialog. The alert is awaited so the unit only ends once the
 * user has dismissed it.
 */
let inFlight: Promise<void> | null = null;

export function checkForUpdates(): Promise<void> {
  if (inFlight !== null) return inFlight;
  const p = runCheck().finally(() => {
    inFlight = null;
  });
  inFlight = p;
  return p;
}

async function runCheck(): Promise<void> {
  let message;
  try {
    const update = await check();
    if (update === null || update === undefined) {
      message = t.updates.upToDate;
    } else if (await window.confirm(t.updates.confirm.replace("{version}", update.version))) {
      await update.downloadAndInstall();
      await relaunch();
      message = t.updates.installed;
    } else {
      message = t.updates.declined.replace("{version}", update.version);
    }
  } catch (e) {
    message = errText(e);
  }
  try {
    await window.alert(message);
  } catch {
    // A failed/dismissed modal must not reject the public API (callers are
    // fire-and-forget) nor leave the in-flight guard set.
  }
}
