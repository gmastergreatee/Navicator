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

export async function checkForUpdates() {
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
  window.alert(message);
}
