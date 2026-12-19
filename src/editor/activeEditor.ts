/**
 * Active-editor registry (M3 Stage F).
 *
 * Menu bar, command palette and global shortcuts live OUTSIDE EditorWorkspace,
 * but the editor commands they trigger need the live Monaco instance of the
 * active tab. This module is the bridge: EditorWorkspace registers the active
 * instance here on `onReady`; everything else reads it. Same observable-store
 * pattern as runs.ts / workspace.ts so React components can subscribe and the
 * menu model can read synchronously (buildMenu stays pure data).
 *
 * Identity guard: clearActiveEditor only clears when the registry still holds
 * the SAME instance it was handed — a stale cleanup from a previous tab or
 * connection can never wipe a newer registration (React runs old cleanups
 * around async onReady in unpredictable orders; StrictMode doubles effects).
 */

import { useSyncExternalStore } from "react";
import type { editor } from "monaco-editor";

export interface ActiveEditor {
  instance: editor.IStandaloneCodeEditor;
  /** Connection the tab belongs to (run target + database context). */
  connectionId: string;
  /** Tab the instance renders (save/close target). */
  tabId: string;
}

type Listener = () => void;

class ActiveEditorStore {
  private state: ActiveEditor | null = null;
  private listeners = new Set<Listener>();

  getState = (): ActiveEditor | null => this.state;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  set(active: ActiveEditor | null): void {
    this.state = active;
    for (const fn of this.listeners) fn();
  }
}

export const activeEditors = new ActiveEditorStore();

/** React binding: the registered editor, or null when none is mounted. */
export function useActiveEditor(): ActiveEditor | null {
  return useSyncExternalStore(activeEditors.subscribe, activeEditors.getState);
}

/** Synchronous read for non-React callers (menu model, actions). */
export function getActiveEditor(): ActiveEditor | null {
  return activeEditors.getState();
}

/** True when an editor tab is mounted and registered. */
export function hasActiveEditor(): boolean {
  return activeEditors.getState() !== null;
}

/** Register the live instance (called once per EditorWorkspace onReady). */
export function setActiveEditor(
  instance: editor.IStandaloneCodeEditor,
  connectionId: string,
  tabId: string,
): void {
  activeEditors.set({ instance, connectionId, tabId });
}

/**
 * Identity-guarded clear: only clears when the registry still holds `instance`
 * (or nothing was handed and it holds an entry at all). Passing the instance
 * captured at registration time makes stale cleanups no-ops.
 */
export function clearActiveEditor(instance?: editor.IStandaloneCodeEditor): void {
  const current = activeEditors.getState();
  if (current === null) return;
  if (instance !== undefined && current.instance !== instance) return; // stale
  activeEditors.set(null);
}

/** Test seam: reset the registry. */
export function resetActiveEditor(): void {
  activeEditors.set(null);
}
