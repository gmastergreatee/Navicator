// @vitest-environment jsdom
/**
 * Multi-server dialog contract (src/editor/MultiServerDialog.tsx): the current
 * connection arrives pre-checked, toggling checkboxes updates the selection,
 * Run is disabled with zero selections and passes the selected ids, and
 * Cancel/overlay-click/Escape all dismiss.
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import MultiServerDialog from "./MultiServerDialog";
import type { ConnectionSummary } from "../api";

const CONNS = [
  {
    id: "a",
    name: "Alpha",
    engine: "mssql",
    host: "h1",
    port: 1433,
    database: "Db1",
    user: "u",
    auth_mode: "sql",
    tls: false,
    color: null,
    note: null,
    has_password: true,
    created_at: 1,
    updated_at: 1,
    group_id: null,
    config: {},
  },
  {
    id: "b",
    name: "Beta",
    engine: "mssql",
    host: "h2",
    port: 1433,
    database: "Db2",
    user: "u",
    auth_mode: "sql",
    tls: false,
    color: null,
    note: null,
    has_password: true,
    created_at: 1,
    updated_at: 1,
    group_id: null,
    config: {},
  },
] as unknown as ConnectionSummary[];

afterEach(cleanup);

function renderDialog(overrides?: Partial<Parameters<typeof MultiServerDialog>[0]>) {
  const onCancel = vi.fn();
  const onRun = vi.fn();
  const utils = render(
    <MultiServerDialog
      connections={CONNS}
      currentConnectionId="a"
      onCancel={onCancel}
      onRun={onRun}
      {...overrides}
    />,
  );
  return { ...utils, onCancel, onRun };
}

describe("MultiServerDialog", () => {
  it("pre-checks the current connection only", () => {
    const { getByLabelText } = renderDialog();
    expect((getByLabelText("Alpha") as HTMLInputElement).checked).toBe(true);
    expect((getByLabelText("Beta") as HTMLInputElement).checked).toBe(false);
  });

  it("toggling checkboxes updates the selection and Run", () => {
    const { getByLabelText, getByRole } = renderDialog();
    fireEvent.click(getByLabelText("Beta"));
    expect((getByLabelText("Beta") as HTMLInputElement).checked).toBe(true);
    expect((getByRole("button", { name: "Run on selected servers" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("disables Run with zero selections", () => {
    const { getByLabelText, getByRole } = renderDialog();
    fireEvent.click(getByLabelText("Alpha")); // uncheck the pre-checked one
    expect((getByRole("button", { name: "Run on selected servers" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("Run passes the selected ids", () => {
    const { getByLabelText, getByRole, onRun } = renderDialog();
    fireEvent.click(getByLabelText("Beta"));
    fireEvent.click(getByRole("button", { name: "Run on selected servers" }));
    expect(onRun).toHaveBeenCalledWith(["a", "b"]);
  });

  it("Cancel button dismisses", () => {
    const { getByRole, onCancel } = renderDialog();
    fireEvent.click(getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("overlay click dismisses, inner clicks do not", () => {
    const { container, onCancel } = renderDialog();
    const overlay = container.querySelector(".nv-modal-overlay") as HTMLElement;
    fireEvent.mouseDown(overlay);
    expect(onCancel).toHaveBeenCalledTimes(1);
    const card = container.querySelector(".nv-modal-card") as HTMLElement;
    fireEvent.mouseDown(card);
    expect(onCancel).toHaveBeenCalledTimes(1); // no extra call
  });

  it("Escape dismisses", () => {
    const { container, onCancel } = renderDialog();
    const overlay = container.querySelector(".nv-modal-overlay") as HTMLElement;
    fireEvent.keyDown(overlay, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});