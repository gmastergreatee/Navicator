// @vitest-environment jsdom
/**
 * Multi-server results strip contract (src/editor/MultiServerResults.tsx):
 * renders nothing without an active run, one tab per known server (unknown ids
 * skipped), the active server's results render through ResultsPane, clicking a
 * tab switches the server, and the close button dismisses the strip.
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runsMock = vi.hoisted(() => ({
  runScript: vi.fn(),
  cancelRun: vi.fn(),
}));

vi.mock("./runs", () => ({
  runScript: (...a: unknown[]) => runsMock.runScript(...a),
  cancelRun: (...a: unknown[]) => runsMock.cancelRun(...a),
}));

vi.mock("./ResultsPane", () => ({
  default: ({ connection }: { connection: { name: string } }) => (
    <div data-testid="results-pane">{connection.name}</div>
  ),
}));

import MultiServerResults from "./MultiServerResults";
import { multi, resetMulti, runMultiServer } from "./multi";
import type { ConnectionSummary } from "../api";

const CONNS = [
  { id: "a", name: "Alpha", engine: "mssql", config: {} },
  { id: "b", name: "Beta", engine: "mssql", config: {} },
] as unknown as ConnectionSummary[];

beforeEach(() => {
  resetMulti();
  runsMock.runScript.mockReset();
  runsMock.cancelRun.mockReset();
  runsMock.runScript.mockResolvedValue(undefined);
  runsMock.cancelRun.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe("MultiServerResults", () => {
  it("renders nothing without an active run", () => {
    const { container } = render(<MultiServerResults connections={CONNS} heightPx={null} />);
    expect(container.querySelector(".nv-multi-results")).toBeNull();
  });

  it("renders one tab per known server and shows the first server's results", async () => {
    await runMultiServer(["a", "b"], "SELECT 1");
    const { getByRole, getByTestId } = render(
      <MultiServerResults connections={CONNS} heightPx={null} />,
    );
    expect(getByRole("tab", { name: "Alpha" })).toBeDefined();
    expect(getByRole("tab", { name: "Beta" })).toBeDefined();
    expect(getByRole("tab", { name: "Alpha" }).getAttribute("aria-selected")).toBe("true");
    expect(getByTestId("results-pane").textContent).toBe("Alpha");
  });

  it("skips ids missing from the connection list", async () => {
    await runMultiServer(["a", "ghost"], "SELECT 1");
    const { queryByRole } = render(<MultiServerResults connections={CONNS} heightPx={null} />);
    expect(queryByRole("tab", { name: "Alpha" })).not.toBeNull();
    expect(queryByRole("tab", { name: "Beta" })).toBeNull();
    expect(document.querySelectorAll('[role="tab"]')).toHaveLength(1);
  });

  it("clicking a tab switches the shown server", async () => {
    await runMultiServer(["a", "b"], "SELECT 1");
    const { getByRole, getByTestId } = render(
      <MultiServerResults connections={CONNS} heightPx={null} />,
    );
    fireEvent.click(getByRole("tab", { name: "Beta" }));
    expect(getByRole("tab", { name: "Beta" }).getAttribute("aria-selected")).toBe("true");
    expect(getByTestId("results-pane").textContent).toBe("Beta");
  });

  it("close button dismisses the strip", async () => {
    await runMultiServer(["a"], "SELECT 1");
    const { getByRole } = render(<MultiServerResults connections={CONNS} heightPx={null} />);
    fireEvent.click(getByRole("button", { name: "Close multi-server results" }));
    expect(multi.getState().active).toBeNull();
  });

  it("shows cancel-all while running and signals every server", () => {
    // Hold the run in flight so `running` stays true.
    let resolveRun!: () => void;
    runsMock.runScript.mockReturnValue(new Promise<void>((r) => (resolveRun = r)));
    void runMultiServer(["a", "b"], "SELECT 1");
    const { getByRole, getByLabelText } = render(
      <MultiServerResults connections={CONNS} heightPx={null} />,
    );
    expect(multi.getState().active?.running).toBe(true);
    fireEvent.click(getByRole("button", { name: "Cancel all servers" }));
    expect(runsMock.cancelRun).toHaveBeenCalledTimes(2);
    expect(runsMock.cancelRun).toHaveBeenCalledWith("a");
    expect(runsMock.cancelRun).toHaveBeenCalledWith("b");
    // Sanity: the stop icon button is present alongside the close button.
    expect(getByLabelText("Cancel all servers")).toBeDefined();
    resolveRun();
  });

  it("hides cancel-all once the run settles", async () => {
    await runMultiServer(["a"], "SELECT 1");
    const { queryByRole } = render(<MultiServerResults connections={CONNS} heightPx={null} />);
    expect(queryByRole("button", { name: "Cancel all servers" })).toBeNull();
  });
});