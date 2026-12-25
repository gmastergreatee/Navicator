// @vitest-environment jsdom
/**
 * M9 updater flow (src/updates.ts): check → consent → install → relaunch,
 * with every branch asserted (up to date, declined, installed, error).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const check = vi.fn();
const relaunch = vi.fn();
vi.mock("@tauri-apps/plugin-updater", () => ({ check: () => check() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: () => relaunch() }));

import { checkForUpdates } from "./updates";
import { en as t } from "./i18n/en";

function makeUpdate(version = "1.0.1") {
  return {
    version,
    downloadAndInstall: vi.fn(async () => undefined),
  };
}

describe("checkForUpdates", () => {
  let confirmSpy: ReturnType<typeof vi.spyOn>;
  let alertSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    check.mockReset();
    relaunch.mockReset();
    confirmSpy = vi.spyOn(window, "confirm");
    alertSpy = vi.spyOn(window, "alert");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports up-to-date without asking when no update exists", async () => {
    check.mockResolvedValue(null);
    await checkForUpdates();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(relaunch).not.toHaveBeenCalled();
    expect(alertSpy).toHaveBeenCalledWith(t.updates.upToDate);
  });

  it("installs and relaunches after consent", async () => {
    const update = makeUpdate();
    check.mockResolvedValue(update);
    confirmSpy.mockReturnValue(true);
    await checkForUpdates();
    expect(confirmSpy).toHaveBeenCalledWith(t.updates.confirm.replace("{version}", "1.0.1"));
    expect(update.downloadAndInstall).toHaveBeenCalledTimes(1);
    expect(relaunch).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith(t.updates.installed);
  });

  it("declines cleanly when the user says no", async () => {
    const update = makeUpdate("2.0.0");
    check.mockResolvedValue(update);
    confirmSpy.mockReturnValue(false);
    await checkForUpdates();
    expect(update.downloadAndInstall).not.toHaveBeenCalled();
    expect(relaunch).not.toHaveBeenCalled();
    expect(alertSpy).toHaveBeenCalledWith(t.updates.declined.replace("{version}", "2.0.0"));
  });

  it("alerts the error text when the feed fails", async () => {
    check.mockRejectedValue(new Error("feed unreachable"));
    await checkForUpdates();
    expect(alertSpy).toHaveBeenCalledWith("feed unreachable");
    expect(relaunch).not.toHaveBeenCalled();
  });

  // The Tauri dialog shim replaces window.confirm with an ASYNC function
  // (plugin:dialog|message); a truthy Promise would silently take the install
  // branch if the result were not awaited. Edge case: consent resolves false.
  it("awaits async consent (Tauri dialog shim) before installing", async () => {
    const update = makeUpdate("3.0.0");
    check.mockResolvedValue(update);
    confirmSpy.mockResolvedValue(false);
    await checkForUpdates();
    expect(update.downloadAndInstall).not.toHaveBeenCalled();
    expect(alertSpy).toHaveBeenCalledWith(t.updates.declined.replace("{version}", "3.0.0"));
  });

  // --- Audit #61: repeat triggers must not stack native dialogs -------------
  it("collapses concurrent triggers into a single check and alert", async () => {
    check.mockResolvedValue(null);
    const p1 = checkForUpdates();
    const p2 = checkForUpdates();
    expect(p1).toBe(p2); // same in-flight unit, not a second dialog
    await Promise.all([p1, p2]);
    expect(check).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps the unit alive while the result alert is still open", async () => {
    check.mockResolvedValue(null);
    let release!: () => void;
    alertSpy.mockImplementation(() => new Promise<void>((res) => (release = res)));
    const p1 = checkForUpdates();
    await vi.waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1));
    const p2 = checkForUpdates(); // user re-triggers while alert is open
    expect(p2).toBe(p1);
    expect(check).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([p1, p2]);
    expect(alertSpy).toHaveBeenCalledTimes(1);
  });

  it("allows a fresh check once the first unit completed", async () => {
    check.mockResolvedValue(null);
    await checkForUpdates();
    await checkForUpdates();
    expect(check).toHaveBeenCalledTimes(2);
    expect(alertSpy).toHaveBeenCalledTimes(2);
  });

  it("clears the guard on the error path so retries work", async () => {
    check.mockRejectedValueOnce(new Error("feed unreachable"));
    await checkForUpdates();
    expect(alertSpy).toHaveBeenCalledWith("feed unreachable");
    check.mockResolvedValue(null);
    await checkForUpdates();
    expect(check).toHaveBeenCalledTimes(2);
    expect(alertSpy).toHaveBeenCalledTimes(2);
  });

  it("never leaves a stale guard when the alert itself rejects", async () => {
    check.mockResolvedValue(null);
    alertSpy.mockRejectedValue(new Error("dialog gone"));
    await expect(checkForUpdates()).resolves.toBeUndefined();
    check.mockResolvedValue(null);
    await checkForUpdates();
    expect(check).toHaveBeenCalledTimes(2);
  });
});
