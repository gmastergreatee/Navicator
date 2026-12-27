// @vitest-environment jsdom
/**
 * PanelPicker (custom-layout recovery surface): one entry per built-in panel
 * type; picking one re-creates it on screen (dockActivateType) and closes the
 * picker. The empty-dock dead-end must always have a way back.
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PanelPicker from "./PanelPicker";
import { dockStore } from "../dock/dockStore";
import { PANEL_ID, emptyLayout } from "../dock/layout";
import { en as t } from "../i18n/en";

describe("PanelPicker", () => {
  afterEach(cleanup);
  beforeEach(() => {
    dockStore.setLayout(emptyLayout(), false);
  });

  it("renders one entry per built-in panel type, titled", () => {
    const onClose = vi.fn();
    const view = render(<PanelPicker onClose={onClose} />);
    const items = Array.from(
      view.container.querySelectorAll<HTMLElement>(".nv-panel-picker-item"),
    );
    expect(items).toHaveLength(Object.keys(PANEL_ID).length);
    expect(view.container.querySelector(".nv-panel-picker-card")!.textContent).toContain(
      t.dock.pickerTitle,
    );
    // The schema tree entry carries its human title.
    const treeItem = items.find((el) => el.textContent!.includes("Schema Tree"));
    expect(treeItem).toBeDefined();
  });

  it("picking an entry re-creates the built-in panel and closes the picker", () => {
    const onClose = vi.fn();
    const view = render(<PanelPicker onClose={onClose} />);
    const items = Array.from(view.container.querySelectorAll<HTMLElement>(".nv-panel-picker-item"));
    const treeItem = items.find((el) => el.textContent!.includes("Schema Tree"))!;

    fireEvent.click(treeItem);

    const layout = dockStore.getState().layout;
    expect(layout.root).not.toBeNull();
    expect(layout.panels[PANEL_ID.tree]).toMatchObject({ type: "tree" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("the query editor entry recovers from a fully empty dock (dead-end fix)", () => {
    // Fully empty: no root, no panels, no floating — the state that used to
    // strand the user. Picking "Query Editor" must produce a visible panel.
    dockStore.setLayout(emptyLayout(), false);
    const onClose = vi.fn();
    const view = render(<PanelPicker onClose={onClose} />);
    const items = Array.from(view.container.querySelectorAll<HTMLElement>(".nv-panel-picker-item"));
    const editorItem = items.find((el) => el.textContent!.includes("Query Editor"))!;

    fireEvent.click(editorItem);

    const layout = dockStore.getState().layout;
    expect(layout.root).not.toBeNull();
    expect(layout.panels[PANEL_ID.queryEditor]).toMatchObject({ type: "queryEditor" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Close and scrim click dismiss without touching the layout", () => {
    const onClose = vi.fn();
    const view = render(<PanelPicker onClose={onClose} />);
    fireEvent.click(view.container.querySelector(".nv-slide-foot button")!);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector(".panel-picker-overlay")!.textContent).toContain(
      t.dock.pickerClose,
    );
    fireEvent.click(view.container.querySelector(".panel-picker-overlay")!);
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(dockStore.getState().layout.root).toBeNull();
  });

  it("Tab is trapped inside the picker card", () => {
    const onClose = vi.fn();
    const view = render(<PanelPicker onClose={onClose} />);
    const close = view.container.querySelector<HTMLElement>(".nv-slide-foot button")!;
    close.focus();
    fireEvent.keyDown(view.container.querySelector(".panel-picker-overlay")!, { key: "Tab" });
    expect(view.container.querySelector(".nv-panel-picker-card")!.contains(document.activeElement)).toBe(true);
  });
});