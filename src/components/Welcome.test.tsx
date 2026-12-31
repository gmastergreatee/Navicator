// @vitest-environment jsdom
/**
 * Welcome dialog contract (src/components/Welcome.tsx):
 * - Audit #128/#129: the palette button carries a catalog label with the
 *   platform shortcut (never bare shortcut text), and the saved-connection
 *   hint is catalog-driven with proper English pluralization.
 * - Dialog semantics: the header X and the scrim call requestCloseWelcome
 *   (the store-driven exit phase); the footer checkbox persists
 *   `settings.welcomeEnabled` and unchecking it also starts the close.
 */

import { cleanup, render, screen } from "@testing-library/react";
import { fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const useAppMock = vi.hoisted(() => vi.fn());
const openManager = vi.hoisted(() => vi.fn());
const openPalette = vi.hoisted(() => vi.fn());
const openSettings = vi.hoisted(() => vi.fn());
const setWelcomeEnabled = vi.hoisted(() => vi.fn());
const requestCloseWelcome = vi.hoisted(() => vi.fn());
vi.mock("../state/store", () => ({
  useApp: () => useAppMock(),
  selectActiveMode: () => ({ layout: { welcomeTips: true } }),
  openManager,
  openPalette,
  openSettings,
  setWelcomeEnabled,
  requestCloseWelcome,
}));

import WelcomeDialog from "./Welcome";
import { en as t } from "../i18n/en";
import { modShortcut } from "../util/platform";

function conn(n: number): unknown[] {
  return Array.from({ length: n }, (_, i) => ({ id: `c${i}` }));
}

const onClose = vi.hoisted(() => vi.fn());

function state(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    connections: conn(0),
    settings: { welcomeEnabled: true },
    ...overrides,
  };
}

describe("WelcomeDialog (audit #128/#129 + dialog semantics)", () => {
  beforeEach(() => {
    openManager.mockClear();
    openPalette.mockClear();
    openSettings.mockClear();
    setWelcomeEnabled.mockClear();
    onClose.mockClear();
  });

  afterEach(cleanup);

  it("audit #128: the palette button has a catalog label plus the shortcut", () => {
    useAppMock.mockReturnValue(state({ connections: conn(1) }));
    render(<WelcomeDialog onClose={onClose} />);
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
    useAppMock.mockReturnValue(state({ connections: conn(1) }));
    render(<WelcomeDialog onClose={onClose} />);
    expect(screen.getByText("1 saved connection — pick one from the Connections panel or press " + modShortcut + ".")).toBeTruthy();
    cleanup();
    useAppMock.mockReturnValue(state({ connections: conn(3) }));
    render(<WelcomeDialog onClose={onClose} />);
    expect(screen.getByText("3 saved connections — pick one from the Connections panel or press " + modShortcut + ".")).toBeTruthy();
  });

  it("audit #129: no hint without saved connections", () => {
    useAppMock.mockReturnValue(state());
    render(<WelcomeDialog onClose={onClose} />);
    expect(document.querySelector(".nv-welcome .nv-hint")).toBeNull();
  });

  it("the header X starts the exit phase", () => {
    useAppMock.mockReturnValue(state());
    render(<WelcomeDialog onClose={onClose} />);
    const x = document.querySelector<HTMLButtonElement>(".nv-slide-head .nv-icon-btn")!;
    expect(x.getAttribute("aria-label")).toBe(t.settings.close);
    fireEvent.click(x);
    expect(requestCloseWelcome).toHaveBeenCalledTimes(1);
  });

  it("scrim click starts the exit phase; card clicks do not", () => {
    useAppMock.mockReturnValue(state());
    render(<WelcomeDialog onClose={onClose} />);
    fireEvent.click(document.querySelector(".nv-modal-overlay .nv-modal-card")!);
    expect(requestCloseWelcome).not.toHaveBeenCalled();
    fireEvent.click(document.querySelector(".nv-modal-overlay")!);
    expect(requestCloseWelcome).toHaveBeenCalledTimes(1);
  });

  it("the footer checkbox mirrors settings.welcomeEnabled", () => {
    useAppMock.mockReturnValue(state({ settings: { welcomeEnabled: false } }));
    render(<WelcomeDialog onClose={onClose} />);
    const box = document.querySelector<HTMLInputElement>(".nv-welcome-foot input[type=checkbox]")!;
    expect(box.checked).toBe(false);
  });

  it("unchecking persists the opt-out AND starts the exit phase", () => {
    useAppMock.mockReturnValue(state({ settings: { welcomeEnabled: true } }));
    render(<WelcomeDialog onClose={onClose} />);
    fireEvent.click(document.querySelector<HTMLInputElement>(".nv-welcome-foot input[type=checkbox]")!);
    expect(setWelcomeEnabled).toHaveBeenCalledWith(false);
    expect(requestCloseWelcome).toHaveBeenCalledTimes(1);
  });

  it("re-checking only persists — the dialog stays open", () => {
    useAppMock.mockReturnValue(state({ settings: { welcomeEnabled: false } }));
    render(<WelcomeDialog onClose={onClose} />);
    fireEvent.click(document.querySelector<HTMLInputElement>(".nv-welcome-foot input[type=checkbox]")!);
    expect(setWelcomeEnabled).toHaveBeenCalledWith(true);
    expect(requestCloseWelcome).not.toHaveBeenCalled();
  });
});
