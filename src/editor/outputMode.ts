/**
 * R1.4 output mode (SSMS "Results to"): per-connection `grid | text | file`,
 * persisted in localStorage so the choice survives restarts. Grid is the
 * default; anything unreadable degrades to grid rather than throwing.
 */

export type OutputMode = "grid" | "text" | "file";

const KEY = "navicator.outputMode";

export function getOutputMode(connectionId: string): OutputMode {
  try {
    const raw = localStorage.getItem(`${KEY}.${connectionId}`);
    return raw === "text" || raw === "file" ? raw : "grid";
  } catch {
    return "grid";
  }
}

export function setOutputMode(connectionId: string, mode: OutputMode): void {
  try {
    localStorage.setItem(`${KEY}.${connectionId}`, mode);
  } catch {
    // Storage blocked/full: the mode still applies for this session.
  }
}