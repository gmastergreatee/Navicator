/**
 * Editor-scoped shortcut contract (src/editor/shortcuts.ts): the numeric
 * keybindings match monaco-editor 0.58 enum values (verified against
 * standaloneEnums/keyCodes/keybindings), all eight combos are distinct and
 * carry exactly their intended modifiers (F5 alone — the SSMS execute alias —
 * and the seven Ctrl-modified ones), and wireShortcuts registers exactly those
 * eight on the instance with handlers that delegate to the supplied
 * ShortcutHandlers — nothing more, nothing less, and nothing fired at
 * registration time.
 *
 * R1.5: Ctrl+M (KB_INCLUDE_PLAN) and Ctrl+L (KB_ESTIMATE_PLAN) are both
 * registered and both delegate to the SAME showPlan handler — the v1 design
 * collapses the SSMS distinction until R2.2 actual plans land. Verified free
 * of Monaco defaults: no binding exists for 2048|43, 2048|42 or 2560|56.
 */

import { describe, expect, it, vi } from "vitest";
import type { editor } from "monaco-editor";
import {
  KB_CLOSE_TAB,
  KB_ESTIMATE_PLAN,
  KB_FORMAT_DOCUMENT,
  KB_INCLUDE_PLAN,
  KB_RUN_ALL,
  KB_SAVE,
  KB_SMART_RUN,
  KB_SMART_RUN_F5,
  MOD_ALT,
  MOD_CTRL,
  MOD_SHIFT,
  wireShortcuts,
  type ShortcutHandlers,
} from "./shortcuts";

function spyHandlers(): ShortcutHandlers {
  return {
    smartRun: vi.fn(),
    runAll: vi.fn(),
    save: vi.fn(),
    closeTab: vi.fn(),
    formatDocument: vi.fn(),
    showPlan: vi.fn(),
  };
}

describe("keybinding constants", () => {
  it("modifier values match monaco KeyMod (0.58)", () => {
    expect(MOD_CTRL).toBe(2048);
    expect(MOD_ALT).toBe(512);
    expect(MOD_SHIFT).toBe(1024);
  });

  it("the eight combos match the verified numeric bindings", () => {
    expect(KB_SMART_RUN).toBe(2051); // Ctrl+Enter
    expect(KB_SMART_RUN_F5).toBe(63); // F5 (SSMS execute alias)
    expect(KB_RUN_ALL).toBe(2563); // Ctrl+Alt+Enter
    expect(KB_SAVE).toBe(2097); // Ctrl+S
    expect(KB_CLOSE_TAB).toBe(2101); // Ctrl+W
    expect(KB_FORMAT_DOCUMENT).toBe(3108); // Ctrl+Shift+F
    expect(KB_INCLUDE_PLAN).toBe(2091); // Ctrl+M (2048 | 43)
    expect(KB_ESTIMATE_PLAN).toBe(2090); // Ctrl+L (2048 | 42)
  });

  it("no two shortcuts share a binding", () => {
    const all = [
      KB_SMART_RUN,
      KB_SMART_RUN_F5,
      KB_RUN_ALL,
      KB_SAVE,
      KB_CLOSE_TAB,
      KB_FORMAT_DOCUMENT,
      KB_INCLUDE_PLAN,
      KB_ESTIMATE_PLAN,
    ];
    expect(new Set(all).size).toBe(all.length);
  });

  it("each combo carries exactly its intended modifiers (no stray bits)", () => {
    const mods = (kb: number): number[] =>
      [MOD_CTRL, MOD_ALT, MOD_SHIFT].filter((m) => (kb & m) !== 0);
    expect(mods(KB_SMART_RUN)).toEqual([MOD_CTRL]);
    expect(mods(KB_SMART_RUN_F5)).toEqual([]); // bare F5 — no modifiers
    expect(mods(KB_RUN_ALL)).toEqual([MOD_CTRL, MOD_ALT]);
    expect(mods(KB_SAVE)).toEqual([MOD_CTRL]);
    expect(mods(KB_CLOSE_TAB)).toEqual([MOD_CTRL]);
    expect(mods(KB_FORMAT_DOCUMENT)).toEqual([MOD_CTRL, MOD_SHIFT]);
    expect(mods(KB_INCLUDE_PLAN)).toEqual([MOD_CTRL]);
    expect(mods(KB_ESTIMATE_PLAN)).toEqual([MOD_CTRL]);
  });
});

describe("wireShortcuts", () => {
  function wire() {
    const addCommand = vi.fn();
    const handlers = spyHandlers();
    wireShortcuts({ addCommand } as unknown as editor.IStandaloneCodeEditor, handlers);
    return { addCommand, handlers };
  }

  it("registers exactly the eight commands on the instance", () => {
    const { addCommand } = wire();
    expect(addCommand).toHaveBeenCalledTimes(8);
    expect(addCommand.mock.calls.map((c) => c[0])).toEqual([
      KB_SMART_RUN,
      KB_SMART_RUN_F5,
      KB_RUN_ALL,
      KB_SAVE,
      KB_CLOSE_TAB,
      KB_FORMAT_DOCUMENT,
      KB_INCLUDE_PLAN,
      KB_ESTIMATE_PLAN,
    ]);
  });

  it("each registered handler delegates to exactly its ShortcutHandler", () => {
    const { addCommand, handlers } = wire();
    const byKey = new Map<number, () => void>(
      addCommand.mock.calls.map((c) => [c[0] as number, c[1] as () => void]),
    );
    byKey.get(KB_SMART_RUN)!();
    byKey.get(KB_SMART_RUN_F5)!();
    byKey.get(KB_RUN_ALL)!();
    byKey.get(KB_SAVE)!();
    byKey.get(KB_CLOSE_TAB)!();
    byKey.get(KB_FORMAT_DOCUMENT)!();
    byKey.get(KB_INCLUDE_PLAN)!();
    byKey.get(KB_ESTIMATE_PLAN)!();
    expect(handlers.smartRun).toHaveBeenCalledTimes(2); // Ctrl+Enter AND F5
    expect(handlers.runAll).toHaveBeenCalledTimes(1);
    expect(handlers.save).toHaveBeenCalledTimes(1);
    expect(handlers.closeTab).toHaveBeenCalledTimes(1);
    expect(handlers.formatDocument).toHaveBeenCalledTimes(1);
    expect(handlers.showPlan).toHaveBeenCalledTimes(2); // Ctrl+M AND Ctrl+L
  });

  it("handlers are not invoked at registration time", () => {
    const { handlers } = wire();
    for (const fn of Object.values(handlers)) {
      expect(fn).not.toHaveBeenCalled();
    }
  });
});
