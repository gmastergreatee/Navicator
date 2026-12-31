/**
 * Local code analysis for the editor (roadmap R1.2) — SSMS-style
 * pre-execution squiggles, client-side only (no backend round-trip).
 *
 * v1 scope is deliberately lexical: errors that need no engine metadata and
 * therefore have zero false positives from catalog gaps.
 *  - unterminated string literal (`'` without a closing `''`-escaped pair);
 *  - unmatched `(`/`)` and `[`/`]` (stack-based, mismatch reported at the
 *    offending character);
 *  - unterminated `/*` block comment (warning).
 * Comments and string contents are skipped as units, so brackets/quotes
 * inside them never produce markers. Semantic checks (unknown database,
 * unresolved names) slot in later behind this same `analyze()` contract.
 *
 * The Monaco glue lives in SqlEditor: markers are pushed via
 * `setModelMarkers` on a debounced content change.
 */

/** One marker before Monaco mapping — plain data so it is testable. */
export interface CodeMarker {
  /** Byte offset of the marker start (inclusive). */
  start: number;
  /** Byte offset just past the marker end (exclusive). */
  end: number;
  /** Human-readable description shown in the hover widget. */
  message: string;
  /** `error` = red squiggle, `warning` = yellow (SSMS severity split). */
  severity: "error" | "warning";
}

const OPENERS: Record<string, string> = { "(": ")", "[": "]" };
const CLOSERS: Record<string, string> = { ")": "(", "]": "[" };

/** Analyze `text` and return every marker, sorted by start offset. */
export function analyze(text: string): CodeMarker[] {
  const markers: CodeMarker[] = [];
  const stack: { ch: string; offset: number }[] = [];
  let i = 0;
  const n = text.length;

  while (i < n) {
    const c = text[i];
    if (c === "'") {
      // String literal: ends at the next quote that is not a `''` escape.
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (text[j] === "'") {
          if (text[j + 1] === "'") {
            j += 2;
            continue;
          }
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closed) {
        markers.push({
          start: i,
          end: j,
          message: "Unterminated string literal",
          severity: "error",
        });
      }
      i = j;
      continue;
    }
    if (c === "-" && text[i + 1] === "-") {
      const nl = text.indexOf("\n", i + 2);
      i = nl === -1 ? n : nl;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) {
        markers.push({
          start: i,
          end: n,
          message: "Unterminated block comment",
          severity: "warning",
        });
        i = n;
      } else {
        i = end + 2;
      }
      continue;
    }
    if (c in OPENERS) {
      stack.push({ ch: c, offset: i });
      i += 1;
      continue;
    }
    if (c in CLOSERS) {
      const top = stack[stack.length - 1];
      if (top !== undefined && top.ch === CLOSERS[c]) {
        stack.pop();
      } else {
        markers.push({
          start: i,
          end: i + 1,
          message: `Unmatched '${c}'`,
          severity: "error",
        });
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  for (const s of stack) {
    markers.push({
      start: s.offset,
      end: s.offset + 1,
      message: `Unmatched '${s.ch}'`,
      severity: "error",
    });
  }
  markers.sort((a, b) => a.start - b.start);
  return markers;
}