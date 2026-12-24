/**
 * Clipboard helper. Prefers the async Clipboard API; falls back to a hidden
 * textarea + `document.execCommand("copy")` so it also works in environments
 * without `navigator.clipboard` (older webviews, jsdom tests). Never throws.
 */

/** Read timeout (ms). A pending permission prompt must not block the caller
 * forever — after this window readText resolves null (observed hanging in
 * CDP-driven tests when the webview never answers the prompt). */
export const READ_TIMEOUT_MS = 2000;

export async function readText(): Promise<string | null> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
      return await Promise.race([
        navigator.clipboard.readText(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), READ_TIMEOUT_MS)),
      ]);
    }
  } catch {
    // Denied or unsupported — nothing readable; the caller no-ops.
  }
  return null;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Denied or unsupported — fall through to the legacy path below.
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    try {
      ta.select();
      return document.execCommand("copy");
    } finally {
      // Guaranteed removal — also when execCommand throws, so the body never
      // accumulates stray textareas across calls.
      ta.remove();
    }
  } catch {
    return false;
  }
}
