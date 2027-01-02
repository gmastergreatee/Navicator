/**
 * Run state store (M3 Stage D, docs/ui-design.md "Results grid").
 *
 * Observable container in the workspace.ts style: one execution slot per
 * connection. `runScript` drives api.editorRun while mirroring
 * "editor-progress" events into `progress`; the completed `BatchOutcome[]`
 * feeds two pure derivations — `resultTabsFor` (one tab per result set, in
 * batch order) and `buildMessages` (the Messages tab: SQL echo + status line
 * per batch, Navicat-style).
 */

import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import type { BatchOutcome, RunProgress } from "../api";
import { editorCancel, editorRun } from "../api";

export interface RunProgressInfo {
  batchIndex: number;
  batchCount: number;
  elapsedMs: number;
}

export interface RunState {
  running: boolean;
  /** Arrives with the FIRST progress event; enables cancelRun. */
  runId: string | null;
  progress: RunProgressInfo | null;
  /** Outcomes of the most recent finished run (empty while first runs). */
  outcomes: BatchOutcome[];
  /** True when a cancel/timeout discarded the editor session mid-run. */
  connectionDiscarded: boolean;
  /** Run-level failure (e.g. USE preamble) — batches never started. */
  error: string | null;
  /** Monotonic per connection; stale completions/events are ignored. */
  generation: number;
}

export interface RunsState {
  byConnection: Record<string, RunState>;
}

const initialState: RunsState = { byConnection: {} };

function blankRun(): RunState {
  return {
    running: false,
    runId: null,
    progress: null,
    outcomes: [],
    connectionDiscarded: false,
    error: null,
    generation: 0,
  };
}

type Listener = () => void;

class RunsStore {
  private state: RunsState = initialState;
  private listeners = new Set<Listener>();

  getState = (): RunsState => this.state;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  set(patch: Partial<RunsState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  /** Patch one connection's run state immutably. */
  patch(connectionId: string, patch: Partial<RunState>): void {
    const current = this.state.byConnection[connectionId] ?? blankRun();
    this.set({
      byConnection: { ...this.state.byConnection, [connectionId]: { ...current, ...patch } },
    });
  }

  replaceAll(state: RunsState): void {
    this.state = state;
    for (const fn of this.listeners) fn();
  }
}

export const runs = new RunsStore();

/** React binding for the run store (same pattern as useEditorWorkspace). */
export function useRuns(): RunsState {
  return useSyncExternalStore(runs.subscribe, runs.getState);
}

/** Run state for a connection; a blank slot when it never ran. */
export function runStateFor(connectionId: string): RunState {
  return runs.getState().byConnection[connectionId] ?? blankRun();
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Cancels clicked while a run has not yet reported its run id (before the
 * first progress event — e.g. a cold editor session still opening). The
 * progress listener applies them the moment the id arrives; run completion
 * drops them. Issue #80: without this, a cancel clicked right after Run was
 * silently dropped and the query ran to completion.
 */
const pendingCancels = new Set<string>();

// --- actions -----------------------------------------------------------------

/**
 * Run `sql` as a GO-separated batch script on the connection's editor
 * session. One run at a time per connection — a second call while one is
 * in flight is ignored (the Run button disables too). Progress events are
 * filtered by connection id so parallel connections never cross wires.
 *
 * `statementLine` (M3 Stage F): a 1-based editor line for statement-at-caret
 * runs — the backend executes only the batch whose recorded span contains it;
 * null runs every batch.
 *
 * `captureStatistics` (R2.9): when true the backend wraps every executed batch
 * in SET STATISTICS IO/TIME and parses the captured counters onto each
 * outcome's `stats`; the default false keeps runs plain.
 */
export async function runScript(
  connectionId: string,
  sql: string,
  database: string | null,
  statementLine: number | null = null,
  captureStatistics = false,
): Promise<void> {
  const current = runStateFor(connectionId);
  if (current.running) return;
  pendingCancels.delete(connectionId); // a stale queued cancel must not hit the new run
  const generation = current.generation + 1;
  runs.patch(connectionId, {
    running: true,
    runId: null,
    progress: null,
    outcomes: [],
    connectionDiscarded: false,
    error: null,
    generation,
  });

  let unlisten: (() => void) | null = null;
  try {
    unlisten = await listen<RunProgress>("editor-progress", (ev) => {
      const p = ev.payload;
      if (p.connection_id !== connectionId) return;
      const st = runStateFor(connectionId);
      if (st.generation !== generation || !st.running) return;
      runs.patch(connectionId, {
        runId: p.run_id,
        progress: {
          batchIndex: p.batch_index,
          batchCount: p.batch_count,
          elapsedMs: p.elapsed_ms,
        },
      });
      // Issue #80: a cancel clicked before this first event was queued —
      // apply it now that the run id is known.
      if (pendingCancels.delete(connectionId)) {
        void Promise.resolve(editorCancel(p.run_id)).catch(() => {});
      }
    });
  } catch {
    // Event channel unavailable — the run still works; only the live
    // progress readout degrades.
  }

  try {
    const outcome = await editorRun(connectionId, sql, database, statementLine, captureStatistics);
    if (runStateFor(connectionId).generation !== generation) return; // superseded
    pendingCancels.delete(connectionId); // run finished before any progress event
    runs.patch(connectionId, {
      running: false,
      outcomes: outcome.outcomes,
      connectionDiscarded: outcome.connection_discarded,
      progress: null,
    });
  } catch (e) {
    if (runStateFor(connectionId).generation !== generation) return;
    pendingCancels.delete(connectionId);
    runs.patch(connectionId, { running: false, error: errText(e), progress: null });
  } finally {
    if (unlisten !== null) unlisten();
  }
}

/**
 * Signal the in-flight run to cancel. A rejection means "already done".
 * Before the first progress event the run id is unknown (#80): the intent is
 * queued and the progress listener applies it as soon as the id arrives.
 */
export async function cancelRun(connectionId: string): Promise<void> {
  const st = runStateFor(connectionId);
  if (!st.running) return;
  if (st.runId === null) {
    pendingCancels.add(connectionId);
    return;
  }
  try {
    await editorCancel(st.runId);
  } catch {
    // Already finished between the check and the call — nothing to do.
  }
}

/**
 * Fix #33: wipe a finished run's results — result tabs, messages, error and
 * the status-bar summary all reset. No-op while running. The generation bump
 * makes ResultsPane's auto-select effect fire and fall back to Messages.
 */
export function clearResults(connectionId: string): void {
  const st = runStateFor(connectionId);
  if (st.running) return;
  runs.patch(connectionId, { ...blankRun(), generation: st.generation + 1 });
}

/** Test seam: reset all state. */
export function resetRuns(): void {
  pendingCancels.clear();
  runs.replaceAll(structuredClone(initialState));
}

// --- pure derivations ----------------------------------------------------------

/** Aggregate readout for the status bar (M3 Stage F): totals across every
 *  outcome of a FINISHED run. Null while running or when nothing ran yet —
 *  error/cancelled batches still count as batches and contribute their rows. */
export interface RunSummary {
  totalMs: number;
  rowCount: number;
  batches: number;
}

export function summarizeRun(rs: RunState): RunSummary | null {
  if (rs.running) return null;
  if (rs.outcomes.length === 0) return null;
  let totalMs = 0;
  let rowCount = 0;
  for (const outcome of rs.outcomes) {
    totalMs += outcome.duration_ms;
    rowCount += outcome.row_count;
  }
  return { totalMs, rowCount, batches: rs.outcomes.length };
}

/**
 * I-6: per-batch breakdown for the status bar's run-summary tooltip — one
 * line per outcome ("Batch 1: 3 row(s) in 150 ms"), status noted for
 * error/cancelled batches. Null-safe: empty when the run has no outcomes.
 */
export function batchDetailLines(rs: RunState): string[] {
  return rs.outcomes.map((o) => {
    const status =
      o.status === "ok" ? "" : o.status === "error" ? ` (error: ${o.error ?? "?"})` : " (cancelled)";
    return `Batch ${o.index + 1}: ${o.row_count} row(s) in ${formatDuration(o.duration_ms)}${status}`;
  });
}

/** One results tab per result set, numbered across the whole run in batch
 *  order (Navicat: "Result 1", "Result 2", …). Error/cancelled batches carry
 *  no result ids and contribute nothing. */
export interface ResultTabRef {
  /** Stable React key: "<batch index>:<result id>". */
  key: string;
  outcomeIndex: number;
  resultId: string;
  /** 1-based label number across the run. */
  number: number;
}

export function resultTabsFor(outcomes: BatchOutcome[]): ResultTabRef[] {
  const tabs: ResultTabRef[] = [];
  for (const outcome of outcomes) {
    for (const resultId of outcome.result_ids) {
      tabs.push({
        key: `${outcome.index}:${resultId}`,
        outcomeIndex: outcome.index,
        resultId,
        number: tabs.length + 1,
      });
    }
  }
  return tabs;
}

export type MessageKind = "sql" | "ok" | "error" | "cancelled" | "info";

export interface MessageLine {
  kind: MessageKind;
  text: string;
}

/** Human duration: sub-second in ms, otherwise seconds with 3 decimals. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(3)}s`;
}

/** Messages tab content: per batch, echo the SQL then one status line —
 *  OK with row count + duration, the error text, or "Cancelled". A backend
 *  `message` (server notices) is inserted as an info line when present. */
export function buildMessages(outcomes: BatchOutcome[]): MessageLine[] {
  const lines: MessageLine[] = [];
  for (const outcome of outcomes) {
    lines.push({ kind: "sql", text: outcome.sql });
    if (outcome.message !== null && outcome.message.length > 0) {
      lines.push({ kind: "info", text: outcome.message });
    }
    if (outcome.status === "ok") {
      lines.push({
        kind: "ok",
        text: `OK — ${outcome.row_count} row(s), ${formatDuration(outcome.duration_ms)}`,
      });
    } else if (outcome.status === "error") {
      lines.push({ kind: "error", text: outcome.error ?? "Error" });
    } else {
      lines.push({ kind: "cancelled", text: "Cancelled" });
    }
    // R2.9: parsed statistics render after the status line — locale-stable
    // formatting on top of the raw server lines the backend already echoed.
    if (outcome.stats !== null) {
      for (const io of outcome.stats.io) {
        lines.push({
          kind: "info",
          text: `${io.table}: scan ${io.scan_count}, logical reads ${io.logical_reads}, physical reads ${io.physical_reads}`,
        });
      }
      for (const time of outcome.stats.times) {
        lines.push({ kind: "info", text: time });
      }
    }
  }
  return lines;
}
