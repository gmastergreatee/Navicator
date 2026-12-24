/**
 * App version, single-sourced from package.json (the Tauri config mirrors it
 * — src-tauri/tauri.conf.json). Imported by the About dialog so the version
 * shown is never a stale copy.
 */
import pkg from "../../package.json";

export const APP_VERSION: string = pkg.version;
