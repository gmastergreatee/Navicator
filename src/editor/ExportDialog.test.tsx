// @vitest-environment jsdom
/**
 * Export options dialog contract (src/editor/ExportDialog.tsx): RFC 4180
 * defaults on first open; delimiter presets and free-text edits; header /
 * NULL-repr / encoding / line-ending / date-format controls; a complete
 * options object on confirm (never partial); cancel via button, scrim and
 * Escape; session memory of the last used options.
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ExportDialog, { __resetLastOptions } from "./ExportDialog";

const onSubmit = vi.fn();
const onCancel = vi.fn();

function mount() {
  return render(<ExportDialog onCancel={onCancel} onSubmit={onSubmit} />);
}

const overlay = (view: ReturnType<typeof mount>) =>
  view.container.querySelector(".export-overlay")!;
const confirmBtn = (view: ReturnType<typeof mount>) =>
  view.container.querySelector(".export-overlay .nv-btn.primary")!;
const cancelBtn = (view: ReturnType<typeof mount>) =>
  view.container.querySelector(".export-overlay .nv-slide-foot .nv-btn:not(.primary)")!;
const inputs = (view: ReturnType<typeof mount>) => [
  ...view.container.querySelectorAll<HTMLInputElement>(".export-overlay input[type=text]"),
];

beforeEach(() => {
  __resetLastOptions();
  onSubmit.mockReset();
  onCancel.mockReset();
});

afterEach(cleanup);

describe("defaults", () => {
  it("opens with RFC 4180 defaults", () => {
    const view = mount();
    expect(overlay(view)).not.toBeNull();
    const [delimiter, quote, nullRepr] = inputs(view);
    expect(delimiter.value).toBe(",");
    expect(quote.value).toBe('"');
    expect(nullRepr.value).toBe("");
    const header = view.container.querySelector<HTMLInputElement>(
      '.export-overlay input[type=checkbox]',
    )!;
    expect(header.checked).toBe(true);
  });
});

describe("confirm", () => {
  it("returns a complete options object with edits applied", () => {
    const view = mount();
    const [delimiter, , nullRepr] = inputs(view);
    fireEvent.change(delimiter, { target: { value: ";" } });
    fireEvent.change(nullRepr, { target: { value: "\\N" } });
    fireEvent.click(confirmBtn(view));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toEqual({
      delimiter: ";",
      quote: '"',
      header: true,
      null_repr: "\\N",
      encoding: "utf8",
      line_ending: "crlf",
      date_format: "iso",
    });
  });

  it("delimiter presets set comma, semicolon and tab", () => {
    const view = mount();
    const presets = [...view.container.querySelectorAll<HTMLButtonElement>(
      ".export-overlay .nv-btn",
    )].filter((b) => [",", ";", "TAB"].includes(b.textContent ?? ""));
    expect(presets).toHaveLength(3);

    fireEvent.click(presets[1]!); // ";"
    expect(inputs(view)[0].value).toBe(";");
    fireEvent.click(presets[2]!); // TAB
    expect(inputs(view)[0].value).toBe("\t");
    fireEvent.click(presets[0]!); // ","
    expect(inputs(view)[0].value).toBe(",");
  });

  it("header checkbox toggles the header flag", () => {
    const view = mount();
    const header = view.container.querySelector<HTMLInputElement>(
      '.export-overlay input[type=checkbox]',
    )!;
    fireEvent.click(header);
    expect(header.checked).toBe(false);
    fireEvent.click(confirmBtn(view));
    expect(onSubmit.mock.calls[0][0].header).toBe(false);
  });

  it("selects drive encoding, line ending and date format", () => {
    const view = mount();
    const selects = [
      ...view.container.querySelectorAll<HTMLSelectElement>(".export-overlay select"),
    ];
    fireEvent.change(selects[0], { target: { value: "win1252" } });
    fireEvent.change(selects[1], { target: { value: "lf" } });
    fireEvent.change(selects[2], { target: { value: "dmy_slash" } });
    fireEvent.click(confirmBtn(view));
    const opts = onSubmit.mock.calls[0][0];
    expect(opts.encoding).toBe("win1252");
    expect(opts.line_ending).toBe("lf");
    expect(opts.date_format).toBe("dmy_slash");
  });
});

describe("cancel", () => {
  it("cancels via the button, the scrim and Escape", () => {
    let view = mount();
    fireEvent.click(cancelBtn(view));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();

    cleanup();
    view = mount();
    fireEvent.click(overlay(view));
    expect(onCancel).toHaveBeenCalledTimes(2);

    cleanup();
    view = mount();
    fireEvent.keyDown(overlay(view), { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(3);
  });

  it("clicking the card does not cancel (scrim stop-propagation)", () => {
    const view = mount();
    fireEvent.click(view.container.querySelector(".export-dialog-card")!);
    expect(onCancel).not.toHaveBeenCalled();
  });
});

describe("session memory", () => {
  it("reopens with the last used options", () => {
    let view = mount();
    fireEvent.change(inputs(view)[0], { target: { value: "|" } });
    fireEvent.click(confirmBtn(view));

    cleanup();
    view = mount(); // fresh mount — module memory carries the edit
    expect(inputs(view)[0].value).toBe("|");
  });
});

describe("focus trap (fix #28)", () => {
  const focusablesOf = (view: ReturnType<typeof mount>): HTMLElement[] =>
    Array.from(
      view.container.querySelectorAll<HTMLElement>(
        ".export-overlay input, .export-overlay select, .export-overlay button",
      ),
    );

  it("Tab on the last control wraps focus to the first", () => {
    const view = mount();
    const items = focusablesOf(view);
    items[items.length - 1].focus();
    fireEvent.keyDown(overlay(view), { key: "Tab" });
    expect(document.activeElement).toBe(items[0]);
  });

  it("Shift+Tab on the first control wraps focus to the last", () => {
    const view = mount();
    const items = focusablesOf(view);
    items[0].focus();
    fireEvent.keyDown(overlay(view), { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it("Tab in the middle of the dialog is left to the browser", () => {
    const view = mount();
    const items = focusablesOf(view);
    items[1].focus();
    fireEvent.keyDown(overlay(view), { key: "Tab" });
    expect(document.activeElement).toBe(items[1]);
  });

  it("focus that escaped the card is pulled back in", () => {
    const view = mount();
    const items = focusablesOf(view);
    (document.body as HTMLElement).focus(); // simulate an escaped focus
    fireEvent.keyDown(overlay(view), { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(items[items.length - 1]);
    fireEvent.keyDown(overlay(view), { key: "Tab" });
    // Now on the last item, plain Tab wraps to the first — still inside.
    expect(document.activeElement).toBe(items[0]);
  });

  it("Escape still cancels while the trap is active", () => {
    const view = mount();
    fireEvent.keyDown(overlay(view), { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  // Audit #82: closing the dialog returns focus to its trigger element.
  it("unmounting restores focus to the trigger element", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const view = mount();
    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
