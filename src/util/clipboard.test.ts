// @vitest-environment jsdom
/**
 * Clipboard helper contract (src/util/clipboard.ts): prefer the async
 * Clipboard API, fall back to a hidden textarea + `document.execCommand`,
 * and NEVER throw — the caller gets a boolean. jsdom defines neither
 * `navigator.clipboard` nor `document.execCommand`, so both paths are
 * stubbed explicitly per test.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText, readText, READ_TIMEOUT_MS } from "./clipboard";

/** Replace navigator.clipboard with a stub (or remove it entirely). */
function setClipboard(stub: { writeText?: (text: string) => Promise<void>; readText?: () => Promise<string> } | undefined): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: stub,
  });
}

/** Replace document.execCommand with a stub. */
function setExecCommand(impl: (commandId: string) => boolean): void {
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    writable: true,
    value: impl,
  });
}

describe("copyText", () => {
  afterEach(() => {
    setClipboard(undefined);
    delete (document as { execCommand?: unknown }).execCommand;
  });

  it("uses the Clipboard API when it is available", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    setClipboard({ writeText });
    setExecCommand(() => {
      throw new Error("execCommand must not be reached");
    });

    expect(await copyText("hello")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello");
  });

  it("falls back to execCommand when the Clipboard API rejects", async () => {
    setClipboard({
      writeText: async () => {
        throw new Error("denied");
      },
    });
    const exec = vi.fn(() => true);
    setExecCommand(exec);

    expect(await copyText("hello")).toBe(true);
    expect(exec).toHaveBeenCalledWith("copy");
  });

  it("falls back when navigator.clipboard is absent", async () => {
    setClipboard(undefined);
    const exec = vi.fn(() => true);
    setExecCommand(exec);

    expect(await copyText("hello")).toBe(true);
    expect(exec).toHaveBeenCalledWith("copy");
  });

  it("returns false when execCommand reports failure", async () => {
    setClipboard(undefined);
    setExecCommand(() => false);

    expect(await copyText("hello")).toBe(false);
  });

  it("returns false when both paths throw — it never throws itself", async () => {
    setClipboard(undefined);
    setExecCommand(() => {
      throw new Error("nope");
    });

    expect(await copyText("hello")).toBe(false);
    // The fallback textarea must not leak into the body on failure either.
    expect(document.body.querySelectorAll("textarea")).toHaveLength(0);
  });

  it("removes the fallback textarea from the document", async () => {
    setClipboard(undefined);
    setExecCommand(() => true);

    await copyText("hello");
    expect(document.body.querySelectorAll("textarea")).toHaveLength(0);
  });

  it("handles the empty string without special-casing it", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    setClipboard({ writeText });

    expect(await copyText("")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("");
  });

  it("handles the empty string through the execCommand fallback", async () => {
    setClipboard(undefined);
    const exec = vi.fn(() => true);
    setExecCommand(exec);

    expect(await copyText("")).toBe(true);
    expect(exec).toHaveBeenCalledWith("copy");
    expect(document.body.querySelectorAll("textarea")).toHaveLength(0);
  });
});

describe("readText", () => {
  afterEach(() => {
    setClipboard(undefined);
    vi.useRealTimers();
  });

  it("returns the clipboard text when the API resolves", async () => {
    const readText = vi.fn(async () => "pasted");
    setClipboard({ readText });

    expect(await readText()).toBe("pasted");
  });

  it("resolves null when the read hangs past the timeout", async () => {
    // A pending permission prompt never settles; the race timer must win.
    vi.useFakeTimers();
    const read = vi.fn(() => new Promise<string>(() => undefined));
    setClipboard({ readText: read });

    const pending = readText();
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    expect(await pending).toBeNull();
  });

  it("resolves null when the read rejects", async () => {
    setClipboard({
      readText: async () => {
        throw new Error("denied");
      },
    });

    expect(await readText()).toBeNull();
  });

  it("resolves null when navigator.clipboard is absent", async () => {
    setClipboard(undefined);

    expect(await readText()).toBeNull();
  });
});
