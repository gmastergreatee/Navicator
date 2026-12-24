/**
 * Color-input coercion for the token override editor.
 *
 * `<input type="color">` only accepts `#rrggbb`. Theme tokens can legitimately
 * be other formats (rgba(...), named colors, malformed values), so this
 * helper normalizes what it can and falls back to a neutral grey otherwise —
 * editing always works, and the fallback is obviously not the real color.
 * Pure — unit-testable without a DOM.
 */
export function toColorInput(value: string): string {
  // Runtime guard: token values can come from persisted JSON of any shape
  // (old app versions, hand-edited files). Never trust the type.
  if (typeof value !== "string") return "#808080";
  const m = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (m) return `#${m[1].toLowerCase()}`;
  const short = /^#([0-9a-f]{3})$/i.exec(value.trim());
  if (short) {
    const h = short[1].toLowerCase();
    return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`;
  }
  return "#808080";
}
