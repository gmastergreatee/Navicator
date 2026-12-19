/**
 * Active-editor registry contract (src/editor/activeEditor.ts): a single-slot
 * observable store bridging EditorWorkspace's onReady to the menu bar, command
 * palette and shortcut actions. set/get/has reflect the registration; the
 * identity guard makes clearActiveEditor ignore stale instances so an old tab
 * cleanup can never wipe a newer registration (React effect ordering +
 * StrictMode safe); listeners fire on every change and detach cleanly.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { editor } from "monaco-editor";
import {
  activeEditors,
  clearActiveEditor,
  getActiveEditor,
  hasActiveEditor,
  resetActiveEditor,
  setActiveEditor,
} from "./activeEditor";

function fakeInstance(): editor.IStandaloneCodeEditor {
  return {} as editor.IStandaloneCodeEditor;
}

describe("active editor registry", () => {
  beforeEach(() => {
    resetActiveEditor();
  });

  afterEach(() => {
    resetActiveEditor();
  });

  it("starts empty: get null, has false", () => {
    expect(getActiveEditor()).toBeNull();
    expect(hasActiveEditor()).toBe(false);
  });

  it("setActiveEditor records instance, connection and tab", () => {
    const instance = fakeInstance();
    setActiveEditor(instance, "c1", "t1");
    expect(getActiveEditor()).toEqual({ instance, connectionId: "c1", tabId: "t1" });
    expect(hasActiveEditor()).toBe(true);
  });

  it("a second registration replaces the first (tab switch)", () => {
    setActiveEditor(fakeInstance(), "c1", "t1");
    const second = fakeInstance();
    setActiveEditor(second, "c2", "t2");
    expect(getActiveEditor()).toEqual({ instance: second, connectionId: "c2", tabId: "t2" });
  });

  it("clearActiveEditor() with no argument clears whatever is registered", () => {
    setActiveEditor(fakeInstance(), "c1", "t1");
    clearActiveEditor();
    expect(getActiveEditor()).toBeNull();
    expect(hasActiveEditor()).toBe(false);
  });

  it("identity guard: a stale instance cannot wipe a newer registration", () => {
    const older = fakeInstance();
    setActiveEditor(older, "c1", "t1");
    const newer = fakeInstance();
    setActiveEditor(newer, "c2", "t2");
    clearActiveEditor(older); // stale cleanup arriving after re-registration
    expect(getActiveEditor()).toEqual({ instance: newer, connectionId: "c2", tabId: "t2" });
  });

  it("identity guard: clearing with the registered instance clears it", () => {
    const instance = fakeInstance();
    setActiveEditor(instance, "c1", "t1");
    clearActiveEditor(instance);
    expect(getActiveEditor()).toBeNull();
  });

  it("clearing an empty registry is a no-op (no listener notification)", () => {
    const listener = vi.fn();
    const unsubscribe = activeEditors.subscribe(listener);
    clearActiveEditor();
    clearActiveEditor(fakeInstance()); // stale instance against an empty slot
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("listeners fire on set and stop after unsubscribe", () => {
    const listener = vi.fn();
    const unsubscribe = activeEditors.subscribe(listener);
    setActiveEditor(fakeInstance(), "c1", "t1");
    expect(listener).toHaveBeenCalledTimes(1);
    clearActiveEditor();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    setActiveEditor(fakeInstance(), "c9", "t9");
    expect(listener).toHaveBeenCalledTimes(2); // detached — no further calls
  });

  it("resetActiveEditor empties the registry (test seam)", () => {
    setActiveEditor(fakeInstance(), "c1", "t1");
    resetActiveEditor();
    expect(getActiveEditor()).toBeNull();
    expect(hasActiveEditor()).toBe(false);
  });
});
