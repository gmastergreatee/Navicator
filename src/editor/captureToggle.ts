/**
 * R2.9 "Capture statistics" toggle: when on, every run wraps its batches in
 * SET STATISTICS IO/TIME (backend `capture_statistics`) and the parsed
 * counters render in the Messages pane. Per-connection and persisted in
 * localStorage like the output mode (R1.4); anything unreadable degrades to
 * off rather than throwing.
 */

const KEY = "navicator.captureStatistics";

export function getCaptureStatistics(connectionId: string): boolean {
  try {
    return localStorage.getItem(`${KEY}.${connectionId}`) === "1";
  } catch {
    return false;
  }
}

export function setCaptureStatistics(connectionId: string, on: boolean): void {
  try {
    localStorage.setItem(`${KEY}.${connectionId}`, on ? "1" : "0");
  } catch {
    // Storage blocked/full: the toggle still applies for this session.
  }
}
