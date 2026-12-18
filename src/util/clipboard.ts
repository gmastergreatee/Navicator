/**
 * Clipboard helper. Prefers the async Clipboard API; falls back to a hidden
 * textarea + `document.execCommand("copy")` so it also works in environments
 * without `navigator.clipboard` (older webviews, jsdom tests). Never throws.
 */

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