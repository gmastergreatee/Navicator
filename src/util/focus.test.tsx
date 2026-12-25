// @vitest-environment jsdom
/**
 * util/focus contract (audit #82/#83): focusablesIn filtering, trapTab
 * wrapping/pull-back edges, and useRestoreFocus returning focus to the
 * overlay's trigger on unmount (including the gone-trigger case).
 */

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { focusablesIn, trapTab, useRestoreFocus } from "./focus";

function keyEvent(key: string, shiftKey = false) {
  return { key, shiftKey, preventDefault: vi.fn() };
}

/** Minimal card with N focusable buttons (index 0..n-1) + optional disabled. */
function card(n: number, withDisabled = false): HTMLDivElement {
  const div = document.createElement("div");
  for (let i = 0; i < n; i++) div.appendChild(document.createElement("button"));
  if (withDisabled) {
    const b = document.createElement("button");
    b.setAttribute("disabled", "");
    div.appendChild(b);
  }
  document.body.appendChild(div);
  return div;
}

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

describe("focusablesIn", () => {
  it("returns buttons in DOM order and skips disabled ones", () => {
    const div = card(3, true);
    const items = focusablesIn(div);
    expect(items).toHaveLength(3);
    expect(items.every((el) => el.tagName === "BUTTON")).toBe(true);
  });

  it("null card yields an empty list", () => {
    expect(focusablesIn(null)).toEqual([]);
  });
});

describe("trapTab", () => {
  it("ignores non-Tab keys", () => {
    const div = card(2);
    const e = keyEvent("Enter");
    trapTab(e, div);
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it("no-op on a missing or empty card", () => {
    const e1 = keyEvent("Tab");
    trapTab(e1, null);
    expect(e1.preventDefault).not.toHaveBeenCalled();

    const empty = document.createElement("div");
    document.body.appendChild(empty);
    const e2 = keyEvent("Tab");
    trapTab(e2, empty);
    expect(e2.preventDefault).not.toHaveBeenCalled();
  });

  it("Tab from an escaped focus pulls to the first control", () => {
    const div = card(3);
    document.body.focus(); // focus outside the card
    const e = keyEvent("Tab");
    trapTab(e, div);
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(div.querySelectorAll("button")[0]);
  });

  it("Shift+Tab from an escaped focus pulls to the last control", () => {
    const div = card(3);
    document.body.focus();
    const e = keyEvent("Tab", true);
    trapTab(e, div);
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
    const buttons = div.querySelectorAll("button");
    expect(document.activeElement).toBe(buttons[buttons.length - 1]);
  });

  it("Tab on the last control wraps to the first", () => {
    const div = card(3);
    const buttons = div.querySelectorAll("button");
    (buttons[buttons.length - 1] as HTMLElement).focus();
    const e = keyEvent("Tab");
    trapTab(e, div);
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(buttons[0]);
  });

  it("Shift+Tab on the first control wraps to the last", () => {
    const div = card(3);
    const buttons = div.querySelectorAll("button");
    (buttons[0] as HTMLElement).focus();
    const e = keyEvent("Tab", true);
    trapTab(e, div);
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(buttons[buttons.length - 1]);
  });

  it("Tab in the middle is left to the browser", () => {
    const div = card(3);
    const buttons = div.querySelectorAll("button");
    (buttons[1] as HTMLElement).focus();
    const e = keyEvent("Tab");
    trapTab(e, div);
    expect(e.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(buttons[1]);
  });
});

describe("useRestoreFocus (audit #82)", () => {
  function Harness(): null {
    useRestoreFocus();
    return null;
  }

  it("refocuses the trigger when the overlay unmounts", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const view = render(<Harness />);
    view.unmount();
    expect(document.activeElement).toBe(trigger);
  });

  it("does not crash when the trigger left the DOM meanwhile", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();

    const view = render(<Harness />);
    trigger.remove();
    expect(() => view.unmount()).not.toThrow();
  });
});