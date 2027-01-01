// @vitest-environment jsdom
/**
 * Settings panel contract (src/components/SettingsPanel.tsx), issue I-8:
 * hovering (or focusing) a base-theme card live-previews that theme across
 * the whole UI — tokens apply to <html> immediately and nothing is persisted
 * — while leaving/blurring restores the committed theme. Clicking commits
 * the theme (persisted via settings_set) and clears any preview. The Tauri
 * command layer is mocked; the store is real (reset per test like
 * AppShell.test). Token comparisons go through resolveTheme so they hold
 * regardless of resolve internals.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsPanel, { sanitizeCapInput } from "./SettingsPanel";
import { en as t } from "../i18n/en";
import { applyTheme, closeSettings, previewThemeBase, store, type AppState } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { BUILTIN_THEMES, getBuiltinTheme } from "../theme/builtin";
import { resolveTheme } from "../theme/resolve";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

/** Baseline store: real settings with a deterministic dark variant. */
function resetStore(patch: Partial<AppState> = {}): void {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.theme.variant = "dark";
  store.set({
    loaded: true,
    loadError: null,
    connections: [],
    engines: [],
    customs: [],
    settings,
    themePreview: null,
    prefersDark: true,
    managerOpen: false,
    editingId: null,
    selectedConnectionId: null,
    paletteOpen: false,
    settingsOpen: true,
    aboutOpen: false,
    panelPickerOpen: false,
    importOpen: false,
    managerClosing: false,
    paletteClosing: false,
    settingsClosing: false,
    importClosing: false,
    testResults: {},
    busy: false,
    trees: {},
    sessionsOpen: {},
    selectedNode: null,
    nodeDdl: {},
    nodeDdlLoading: {},
    nodeDdlError: {},
    ...patch,
  });
  applyTheme(store.getState());
}

/** The committed bg token currently on <html>. */
function bgVar(): string {
  return document.documentElement.style.getPropertyValue("--nv-bg");
}

function resolvedBg(id: string): string {
  return resolveTheme(getBuiltinTheme(id), "dark", {}).tokens.bg;
}

function themeCard(id: string): HTMLElement {
  const theme = BUILTIN_THEMES.find((x) => x.id === id);
  return screen.getByText(theme?.name ?? id).closest("button") as HTMLElement;
}

function settingsSetCalls(): unknown[][] {
  return invokeMock.mock.calls.filter((c) => c[0] === "settings_set");
}

function mount() {
  const onClose = vi.fn();
  const view = render(<SettingsPanel onClose={onClose} />);
  return { view, onClose };
}

beforeEach(() => {
  resetStore();
});

afterEach(() => {
  cleanup();
});

describe("modal semantics (audit #76)", () => {
  it("the settings dialog card is modal and labelled", () => {
    const { view } = mount();
    const card = view.container.querySelector(".nv-modal-card") as HTMLElement;
    expect(card.getAttribute("role")).toBe("dialog");
    expect(card.getAttribute("aria-modal")).toBe("true");
    expect(card.getAttribute("aria-label")).toBe(t.settings.title);
  });

  // Audit #81: every dialog autoFocuses on open; settings focused nothing.
  it("the dialog focuses its first control on open (audit #81)", () => {
    const { view } = mount();
    const close = view.container.querySelector(".nv-slide-head .nv-icon-btn");
    expect(document.activeElement).toBe(close);
  });
});

describe("focus trap + restore (audit #82/#83)", () => {
  const focusables = (container: HTMLElement): HTMLElement[] =>
    [...container.querySelectorAll<HTMLElement>(
      ".nv-modal-card input, .nv-modal-card select, .nv-modal-card textarea, .nv-modal-card button, .nv-modal-card [href], .nv-modal-card [tabindex]:not([tabindex='-1'])",
    )].filter((el) => !el.hasAttribute("disabled"));

  it("Tab on the last control wraps focus to the first", () => {
    const { view } = mount();
    const items = focusables(view.container);
    (items[items.length - 1] as HTMLElement).focus();
    fireEvent.keyDown(view.container.querySelector(".nv-modal-overlay")!, { key: "Tab" });
    expect(document.activeElement).toBe(items[0]);
  });

  it("a focus that escaped the card is pulled back in", () => {
    const { view } = mount();
    const items = focusables(view.container);
    (document.body as HTMLElement).focus();
    fireEvent.keyDown(view.container.querySelector(".nv-modal-overlay")!, { key: "Tab" });
    expect(document.activeElement).toBe(items[0]);
  });

  it("unmounting restores focus to the trigger element", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const { view } = mount();
    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});

describe("theme card selection (audit #79)", () => {
  it("exactly one theme card is aria-pressed and follows selection", () => {
    const { view } = mount();
    const cards = [...view.container.querySelectorAll<HTMLElement>(".nv-theme-card")];
    expect(cards.filter((b) => b.getAttribute("aria-pressed") === "true")).toHaveLength(1);

    const other = cards.find((b) => b.getAttribute("aria-pressed") !== "true")!;
    fireEvent.click(other);
    expect(
      cards.filter((b) => b.getAttribute("aria-pressed") === "true"),
    ).toEqual([other]);
  });
});

describe("segmented controls (audit #66)", () => {
  it("exactly one button per group carries aria-pressed, tracking selection", () => {
    const { view } = mount();
    for (const label of [t.theme.title, t.theme.density, t.theme.motion]) {
      const group = view.container.querySelector(`[aria-label="${label}"]`) as HTMLElement;
      expect(group).not.toBeNull();
      const pressed = [...group.querySelectorAll("button")].filter(
        (b) => b.getAttribute("aria-pressed") === "true",
      );
      expect(pressed).toHaveLength(1);
    }
  });

  it("clicking a segment moves aria-pressed to it", () => {
    const { view } = mount();
    const group = view.container.querySelector(`[aria-label="${t.theme.density}"]`)!;
    const [compact, comfortable] = [...group.querySelectorAll("button")];
    expect(compact.getAttribute("aria-pressed")).toBe("true");
    expect(comfortable.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(comfortable);
    expect(compact.getAttribute("aria-pressed")).toBe("false");
    expect(comfortable.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("live theme preview on card hover (I-8)", () => {
  it("hovering a card previews the theme without persisting", () => {
    mount();
    const committed = bgVar();
    expect(committed).toBe(resolvedBg("slate"));
    fireEvent.mouseEnter(themeCard("obsidian"));
    expect(store.getState().themePreview).toBe("obsidian");
    expect(bgVar()).toBe(resolvedBg("obsidian"));
    // Nothing committed or persisted yet.
    expect(store.getState().settings.theme.base).toBe("slate");
    expect(settingsSetCalls()).toHaveLength(0);
  });

  it("leaving the card restores the committed theme", () => {
    mount();
    const committed = bgVar();
    const card = themeCard("obsidian");
    fireEvent.mouseEnter(card);
    expect(bgVar()).toBe(resolvedBg("obsidian"));
    fireEvent.mouseLeave(card);
    expect(store.getState().themePreview).toBeNull();
    expect(bgVar()).toBe(committed);
    expect(settingsSetCalls()).toHaveLength(0);
  });

  it("clicking a card commits the theme and clears the preview", async () => {
    mount();
    const card = themeCard("obsidian");
    fireEvent.mouseEnter(card);
    fireEvent.click(card);
    await waitFor(() => expect(store.getState().settings.theme.base).toBe("obsidian"));
    expect(store.getState().themePreview).toBeNull();
    expect(bgVar()).toBe(resolvedBg("obsidian"));
    expect(settingsSetCalls()).toHaveLength(1);
  });

  it("focus and blur mirror the hover preview (keyboard parity)", () => {
    mount();
    const committed = bgVar();
    const card = themeCard("harbor");
    card.focus();
    expect(store.getState().themePreview).toBe("harbor");
    expect(bgVar()).toBe(resolvedBg("harbor"));
    card.blur();
    expect(store.getState().themePreview).toBeNull();
    expect(bgVar()).toBe(committed);
  });
});

describe("preview edge cases (I-8)", () => {
  it("an unknown preview id falls back to the first builtin theme", () => {
    mount();
    previewThemeBase("nope");
    expect(store.getState().themePreview).toBe("nope");
    expect(bgVar()).toBe(resolvedBg(BUILTIN_THEMES[0]?.id ?? "slate"));
  });

  it("previewing the already-committed theme is a no-op visually", () => {
    mount();
    const committed = bgVar();
    previewThemeBase("slate");
    expect(bgVar()).toBe(committed);
    previewThemeBase(null);
    expect(store.getState().themePreview).toBeNull();
  });

  it("closing the settings panel clears a leaked hover preview", () => {
    mount();
    previewThemeBase("obsidian");
    expect(store.getState().themePreview).toBe("obsidian");
    closeSettings();
    expect(store.getState().themePreview).toBeNull();
    expect(bgVar()).toBe(resolvedBg("slate"));
  });
});

describe("reset to defaults (fix #35)", () => {
  /** The footer's danger button ("Reset to defaults" / confirm text). */
  function resetBtn(): HTMLElement {
    return screen.getByRole("button", { name: /Reset to defaults|Click again to confirm/ });
  }

  it("first click arms, second click persists the factory defaults", async () => {
    const custom = { id: "m1", name: "My mode", flags: {} } as never;
    resetStore({ customs: [custom] });
    // Diverge from defaults so the reset is observable.
    mount();
    fireEvent.click(themeCard("obsidian"));
    await waitFor(() => expect(store.getState().settings.theme.base).toBe("obsidian"));
    expect(store.getState().settings.theme.variant).toBe("dark");

    fireEvent.click(resetBtn());
    expect(store.getState().settings.theme.variant).toBe("dark"); // armed only
    expect(screen.getByText("Click again to confirm")).toBeTruthy();

    fireEvent.click(resetBtn());
    await waitFor(() => expect(store.getState().settings.theme.variant).toBe("system"));
    expect(store.getState().settings).toEqual(DEFAULT_SETTINGS);
    // The history mirror keys re-sync to defaults too.
    const mirrors = invokeMock.mock.calls.filter(
      (c) => c[0] === "settings_set" && (c[1]?.key === "history.enabled" || c[1]?.key === "history.cap"),
    );
    expect(mirrors).toHaveLength(2);
    // Custom modes live in their own table and survive the reset.
    expect(store.getState().customs).toHaveLength(1);
  });

  it("the armed confirm resets on the next click without touching the theme preview", async () => {
    resetStore();
    mount();
    fireEvent.click(resetBtn());
    fireEvent.click(resetBtn());
    await waitFor(() =>
      expect(
        settingsSetCalls().some((c) => JSON.stringify(c[1]).includes('"ui.settings"')),
      ).toBe(true),
    );
    expect(store.getState().themePreview).toBeNull();
  });
});

describe("history cap input clamping (audit #59)", () => {
  function capInput(): HTMLInputElement {
    return document.querySelector<HTMLInputElement>('input[type="number"]')!;
  }

  it("sanitizeCapInput rounds, clamps, and rejects junk", () => {
    expect(sanitizeCapInput("251")).toBe(251);
    expect(sanitizeCapInput("  251  ")).toBe(251);
    expect(sanitizeCapInput("0")).toBe(1);
    expect(sanitizeCapInput("-5")).toBe(1);
    expect(sanitizeCapInput("5001")).toBe(5000);
    expect(sanitizeCapInput("250.6")).toBe(251);
    expect(sanitizeCapInput("")).toBeNull();
    expect(sanitizeCapInput("   ")).toBeNull();
    expect(sanitizeCapInput("abc")).toBeNull();
  });

  it("typing does not persist; blur commits the clamped value", async () => {
    mount();
    expect(store.getState().settings.historyCap).toBe(500);
    fireEvent.change(capInput(), { target: { value: "251" } });
    // Still editing — nothing committed yet.
    expect(store.getState().settings.historyCap).toBe(500);
    fireEvent.blur(capInput());
    await waitFor(() => expect(store.getState().settings.historyCap).toBe(251));
  });

  it("Enter commits the same way", async () => {
    mount();
    fireEvent.change(capInput(), { target: { value: "42" } });
    fireEvent.keyDown(capInput(), { key: "Enter" });
    await waitFor(() => expect(store.getState().settings.historyCap).toBe(42));
  });

  it("out-of-range values clamp to the declared bounds", async () => {
    mount();
    fireEvent.change(capInput(), { target: { value: "99999" } });
    fireEvent.blur(capInput());
    await waitFor(() => expect(store.getState().settings.historyCap).toBe(5000));

    fireEvent.change(capInput(), { target: { value: "0" } });
    fireEvent.blur(capInput());
    await waitFor(() => expect(store.getState().settings.historyCap).toBe(1));
  });

  it("clearing the box reverts to the stored value without persisting", async () => {
    mount();
    fireEvent.change(capInput(), { target: { value: "" } });
    expect(capInput().value).toBe("");
    fireEvent.blur(capInput());
    await waitFor(() => expect(capInput().value).toBe("500"));
    expect(store.getState().settings.historyCap).toBe(500);
    const mirrors = invokeMock.mock.calls.filter(
      (c) => c[0] === "settings_set" && c[1]?.key === "history.cap",
    );
    expect(mirrors).toHaveLength(0);
  });
});

describe("scheme delete confirm (audit #60)", () => {
  function mountWithSchemes(): void {
    resetStore();
    const settings = store.getState().settings;
    store.set({
      settings: {
        ...settings,
        theme: {
          ...settings.theme,
          schemes: [
            { id: "s1", name: "Alpha scheme", tokens: {} },
            { id: "s2", name: "Beta scheme", tokens: {} },
          ],
        },
      },
    });
    mount();
  }

  /** The trash buttons in list order (one per scheme). */
  function trashBtns(): HTMLElement[] {
    return Array.from(document.querySelectorAll("li > button.nv-btn.danger"));
  }

  it("first click arms, second click deletes", async () => {
    mountWithSchemes();
    const [first] = trashBtns();

    fireEvent.click(first);
    expect(store.getState().settings.theme.schemes).toHaveLength(2);
    expect(first.getAttribute("aria-label")).toBe("Click again to confirm");
    expect(first.className).toContain("armed");

    fireEvent.click(first);
    await waitFor(() =>
      expect(store.getState().settings.theme.schemes).toHaveLength(1),
    );
    expect(store.getState().settings.theme.schemes[0].id).toBe("s2");
  });

  it("arming another scheme disarms the first", () => {
    mountWithSchemes();
    const [a, b] = trashBtns();
    fireEvent.click(a);
    fireEvent.click(b);
    expect(a.getAttribute("aria-label")).toBe("Delete");
    expect(a.className).not.toContain("armed");
    expect(b.getAttribute("aria-label")).toBe("Click again to confirm");
    expect(store.getState().settings.theme.schemes).toHaveLength(2);
  });

  it("an armed scheme clicked once more after losing focus re-arms, not deletes", () => {
    mountWithSchemes();
    const [a, b] = trashBtns();
    fireEvent.click(a); // arm a
    fireEvent.click(b); // arm b, disarm a
    fireEvent.click(a); // a is disarmed → arms again, no delete
    expect(store.getState().settings.theme.schemes).toHaveLength(2);
    expect(a.getAttribute("aria-label")).toBe("Click again to confirm");
  });
});

// Audit #137: Enter in the "Scheme name" input was a dead key (button-only
// save) and the button's "…" label implied a dialog that never opened.
describe("scheme save via form (audit #137)", () => {
  function nameInput(): HTMLInputElement {
    return document.querySelector(".nv-inline-form input") as HTMLInputElement;
  }
  function saveBtn(): HTMLButtonElement {
    return document.querySelector(".nv-inline-form button[type=submit]") as HTMLButtonElement;
  }

  it("Enter in the name input saves the trimmed name and clears the field", async () => {
    resetStore();
    mount();
    fireEvent.change(nameInput(), { target: { value: "  my scheme  " } });
    // jsdom has no implicit Enter→submit plumbing; requestSubmit() is exactly
    // what a browser runs when Enter is pressed in the field.
    nameInput().closest("form")?.requestSubmit();
    await waitFor(() =>
      expect(store.getState().settings.theme.schemes).toHaveLength(1),
    );
    expect(store.getState().settings.theme.schemes[0].name).toBe("my scheme");
    expect(nameInput().value).toBe("");
  });

  it("the submit button still saves (regression)", async () => {
    resetStore();
    mount();
    fireEvent.change(nameInput(), { target: { value: "via button" } });
    fireEvent.click(saveBtn());
    await waitFor(() =>
      expect(store.getState().settings.theme.schemes).toHaveLength(1),
    );
    expect(store.getState().settings.theme.schemes[0].name).toBe("via button");
  });

  it("a whitespace-only name saves nothing", async () => {
    resetStore();
    mount();
    expect(saveBtn().disabled).toBe(true);
    fireEvent.change(nameInput(), { target: { value: "   " } });
    nameInput().closest("form")?.requestSubmit();
    await Promise.resolve();
    expect(store.getState().settings.theme.schemes).toHaveLength(0);
    expect(nameInput().value).toBe("   ");
  });

  it("the save label implies no dialog (no ellipsis)", () => {
    resetStore();
    mount();
    expect(saveBtn().textContent).not.toContain("…");
    expect(saveBtn().textContent).toBe(t.theme.saveScheme);
  });
});

describe("wheel-scroll tab toggles", () => {
  it("toggling scroll off persists wheelScrollTabs=false", async () => {
    mount();
    const box = screen
      .getByText(t.settings.wheelScrollTabs)
      .closest("label")
      ?.querySelector("input") as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() => expect(store.getState().settings.wheelScrollTabs).toBe(false));
    expect(settingsSetCalls()).toHaveLength(1);
  });

  it("the invert toggle is present, checked=false by default, and disabled while scroll is off", async () => {
    mount();
    const invertBox = screen
      .getByText(t.settings.wheelScrollInvert)
      .closest("label")
      ?.querySelector("input") as HTMLInputElement;
    expect(invertBox.checked).toBe(false); // fresh-install default: OFF
    expect(invertBox.disabled).toBe(false); // scroll toggle is on by default
    // Turn scroll off -> the invert toggle becomes disabled (no effect while
    // the strip wheel is off anyway).
    const scrollBox = screen
      .getByText(t.settings.wheelScrollTabs)
      .closest("label")
      ?.querySelector("input") as HTMLInputElement;
    fireEvent.click(scrollBox);
    await waitFor(() => expect(store.getState().settings.wheelScrollTabs).toBe(false));
    await waitFor(() => expect(invertBox.disabled).toBe(true));
  });

  it("toggling invert on persists wheelScrollInvert=true", async () => {
    mount();
    const invertBox = screen
      .getByText(t.settings.wheelScrollInvert)
      .closest("label")
      ?.querySelector("input") as HTMLInputElement;
    fireEvent.click(invertBox);
    await waitFor(() => expect(store.getState().settings.wheelScrollInvert).toBe(true));
  });
});

describe("R1.8 defaults (editor / grid / results)", () => {
  function checkboxFor(label: string): HTMLInputElement {
    return screen.getByText(label).closest("label")?.querySelector("input") as HTMLInputElement;
  }

  it("word wrap toggle flips and persists editor.wordWrap", async () => {
    mount();
    const box = checkboxFor(t.settings.wordWrap);
    expect(box.checked).toBe(true); // fresh-install default: ON
    fireEvent.click(box);
    await waitFor(() => expect(store.getState().settings.editor.wordWrap).toBe(false));
    expect(settingsSetCalls()).toHaveLength(1);
    // The sibling editor toggle is untouched.
    expect(store.getState().settings.editor.autoListCompletion).toBe(true);
  });

  it("auto list completion toggle flips and persists editor.autoListCompletion", async () => {
    mount();
    const box = checkboxFor(t.settings.autoListCompletion);
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    await waitFor(() => expect(store.getState().settings.editor.autoListCompletion).toBe(false));
    expect(store.getState().settings.editor.wordWrap).toBe(true);
  });

  it("grid default identity toggle flips and persists grid.defaultIdentityEditing", async () => {
    mount();
    const box = checkboxFor(t.settings.defaultIdentityEditing);
    expect(box.checked).toBe(false); // fresh-install default: OFF
    fireEvent.click(box);
    await waitFor(() => expect(store.getState().settings.grid.defaultIdentityEditing).toBe(true));
    // The per-table opt-in record is untouched by the global default.
    expect(store.getState().settings.gridIdentityEditing).toEqual({});
  });

  it("default output mode select persists results.defaultOutputMode", async () => {
    mount();
    const select = screen
      .getByText(t.settings.defaultOutputMode)
      .closest("label")
      ?.querySelector("select") as HTMLSelectElement;
    expect(select.value).toBe("grid");
    fireEvent.change(select, { target: { value: "text" } });
    await waitFor(() => expect(store.getState().settings.results.defaultOutputMode).toBe("text"));
    expect(settingsSetCalls()).toHaveLength(1);
  });

  it("all four controls render with their hint texts", () => {
    mount();
    expect(screen.getByText(t.settings.wordWrapHint)).toBeTruthy();
    expect(screen.getByText(t.settings.autoListCompletionHint)).toBeTruthy();
    expect(screen.getByText(t.settings.defaultIdentityEditingHint)).toBeTruthy();
    expect(screen.getByText(t.settings.defaultOutputModeHint)).toBeTruthy();
  });
});
