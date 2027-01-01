/**
 * R1.4 output mode (SSMS "Results to"): per-connection `grid | text | file`,
 * persisted in localStorage so the choice survives restarts. `fallback` is
 * the app-level default (R1.8 settings `results.defaultOutputMode`) used when
 * a connection never chose one explicitly; anything unreadable degrades to it
 * rather than throwing.
 */

export type OutputMode = "grid" | "text" | "file";

const KEY = "navicator.outputMode";

export function getOutputMode(connectionId: string, fallback: OutputMode = "grid"): OutputMode {
  try {
    const raw = localStorage.getItem(`${KEY}.${connectionId}`);
    // An explicit choice (including "grid") wins; anything else — absent,
    // corrupt, or foreign — takes the app-level fallback.
    return raw === "grid" || raw === "text" || raw === "file" ? raw : fallback;
  } catch {
    return fallback;
  }
}

export function setOutputMode(connectionId: string, mode: OutputMode): void {
  try {
    localStorage.setItem(`${KEY}.${connectionId}`, mode);
  } catch {
    // Storage blocked/full: the mode still applies for this session.
  }
}