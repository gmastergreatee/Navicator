/**
 * Shared text heuristics for the editor's pure analysis modules (Stage E).
 * Kept dependency-free so completion/signature detection never sees noise.
 */

/** One-pass noise stripper for heuristic parsers: collapses single-quoted
 *  literals (`''` escapes handled) to `''`, and replaces `--` line comments
 *  and `/* *\/` block comments with a single space — token boundaries survive,
 *  so commas/dots/parens inside them never inflate counts. A single pass (not
 *  chained regexes) is required: a line comment may contain an unterminated
 *  `/*`, and a block comment may span lines containing `--`; either order of
 *  chained replacements eats live SQL in one of those cases. Unbalanced
 *  literals are copied verbatim (caret-inside-literal is best-effort by
 *  design); unterminated block comments run to end-of-text, like T-SQL. */
export function stripNoise(text: string): string {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === "'") {
      // Scan to the closing quote; a doubled '' inside is an escaped quote.
      let j = i + 1;
      while (j < n) {
        if (text[j] === "'" && text[j + 1] === "'") { j += 2; continue; }
        if (text[j] === "'") break;
        j += 1;
      }
      if (j >= n) {
        out += text.slice(i); // Unbalanced: keep verbatim.
        i = n;
      } else {
        out += "''";
        i = j + 1;
      }
    } else if (ch === "-" && text[i + 1] === "-") {
      while (i < n && text[i] !== "\n") i += 1;
      out += " ";
    } else if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2; // Skip past the terminator, or run to end-of-text.
      out += " ";
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}
