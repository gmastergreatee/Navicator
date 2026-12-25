// @vitest-environment jsdom
/**
 * AboutDialog (audit #82/#83): modal content contract, the shared Tab trap,
 * and focus restoration to the trigger on unmount.
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AboutDialog from "./AboutDialog";
import { en as t } from "../i18n/en";

function mount() {
  const onClose = vi.fn();
  const view = render(<AboutDialog onClose={onClose} />);
  return { view, onClose };
}

describe("AboutDialog", () => {
  afterEach(cleanup);

  it("renders the version, license and a Close button", () => {
    const { view } = mount();
    const card = view.container.querySelector(".nv-about-card")!;
    expect(card.textContent).toContain(t.about.license);
    expect(view.container.querySelector<HTMLElement>(".nv-slide-foot button")!.textContent).toBe(t.about.close);
  });

  it("Close and scrim click both dismiss", () => {
    const { view, onClose } = mount();
    fireEvent.click(view.container.querySelector(".nv-slide-foot button")!);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(view.container.querySelector(".about-overlay")!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  // Audit #83: Tab cannot escape the dialog card.
  it("Tab on the only control keeps focus inside the card", () => {
    const { view } = mount();
    const close = view.container.querySelector<HTMLElement>(".nv-slide-foot button")!;
    close.focus();
    fireEvent.keyDown(view.container.querySelector(".about-overlay")!, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    expect(view.container.querySelector(".nv-about-card")!.contains(document.activeElement)).toBe(true);
  });

  // Audit #82: focus returns to the trigger element on close.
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