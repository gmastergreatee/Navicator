// @vitest-environment jsdom
/**
 * Audit #128/#129 contract (src/components/Welcome.tsx): the palette button
 * carries a catalog label with the platform shortcut (never bare shortcut
 * text), and the saved-connection hint is catalog-driven with proper
 * English pluralization ("1 saved connection" / "3 saved connections").
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const useAppMock = vi.hoisted(() => vi.fn());
const openManager = vi.hoisted(() => vi.fn());
const openPalette = vi.hoisted(() => vi.fn());
const openSettings = vi.hoisted(() => vi.fn());
vi.mock("../state/store", () => ({
  useApp: () => useAppMock(),
  selectActiveMode: () => ({ layout: { welcomeTips: true } }),
  openManager,
  openPalette,
  openSettings,
}));

import Welcome from "./Welcome";
import { en as t } from "../i18n/en";
import { modShortcut } from "../util/platform";

function conn(n: number): unknown[] {
  return Array.from({ length: n }, (_, i) => ({ id: `c${i}` }));
}

describe("Welcome (audit #128/#129)", () => {
  beforeEach(() => {
    openManager.mockClear();
    openPalette.mockClear();
    openSettings.mockClear();
  });

  afterEach(cleanup);

  it("audit #128: the palette button has a catalog label plus the shortcut", () => {
    useAppMock.mockReturnValue({ connections: conn(1) });
    render(<Welcome />);
    const btn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent !== undefined && b.textContent.includes(t.welcome.paletteOpen),
    );
    expect(btn).toBeTruthy();
    expect(btn!.textContent).toContain(`(${modShortcut})`);
    expect(btn!.getAttribute("aria-keyshortcuts")).toBe(modShortcut);
    btn!.click();
    expect(openPalette).toHaveBeenCalledTimes(1);
  });

  it("audit #129: the hint is catalog-driven and pluralizes correctly", () => {
    useAppMock.mockReturnValue({ connections: conn(1) });
    render(<Welcome />);
    expect(screen.getByText("1 saved connection — pick one from the sidebar or press " + modShortcut + ".")).toBeTruthy();
    cleanup();
    useAppMock.mockReturnValue({ connections: conn(3) });
    render(<Welcome />);
    expect(screen.getByText("3 saved connections — pick one from the sidebar or press " + modShortcut + ".")).toBeTruthy();
  });

  it("audit #129: no hint without saved connections", () => {
    useAppMock.mockReturnValue({ connections: [] });
    render(<Welcome />);
    expect(document.querySelector(".nv-hint")).toBeNull();
  });
});
