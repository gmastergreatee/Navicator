/**
 * Tiny fuzzy matcher for the command palette: subsequence match with
 * bonuses for consecutive runs and word-prefix hits. Returns null when the
 * query does not match. Pure — unit-testable without a DOM.
 */

export function fuzzyMatch(query: string, text: string): number | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (q.length === 0) return 0;

  let score = 0;
  let qi = 0;
  let run = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      run++;
      // Consecutive-run bonus, scaled so runs matter but prefix wins too.
      score += 1 + run * run;
      // Word boundary (start or after a separator) bonus.
      const prev = ti > 0 ? t[ti - 1] : " ";
      if (prev === " " || prev === "_" || prev === "-" || prev === ":" || prev === ".") {
        score += 4;
      }
    } else {
      run = 0;
    }
  }
  if (qi < q.length) return null;
  // Prefer shorter targets on ties.
  return score - Math.min(t.length, 100) / 100;
}

export interface HighlightSegment {
  text: string;
  hit: boolean;
}

/**
 * Greedy leftmost subsequence highlight of `query` inside `text`, using the
 * same matching rule as fuzzyMatch. Returns segments split on hit boundaries;
 * when the query does not match, the whole text comes back unhit. Empty query
 * matches nothing visually (all segments unhit) so the palette renders plain
 * labels until the user actually types.
 */
export function fuzzyHighlight(query: string, text: string): HighlightSegment[] {
  const q = query.toLowerCase();
  if (q.length === 0) return [{ text, hit: false }];
  const hits: number[] = [];
  let qi = 0;
  for (let ti = 0; ti < text.length && qi < q.length; ti++) {
    if (text.toLowerCase()[ti] === q[qi]) {
      hits.push(ti);
      qi++;
    }
  }
  if (qi < q.length) return [{ text, hit: false }];
  const hitSet = new Set(hits);
  const segments: HighlightSegment[] = [];
  let run = "";
  let runHit = hitSet.has(0);
  for (let i = 0; i < text.length; i++) {
    const hit = hitSet.has(i);
    if (hit === runHit) {
      run += text[i];
    } else {
      segments.push({ text: run, hit: runHit });
      run = text[i];
      runHit = hit;
    }
  }
  if (run.length > 0) segments.push({ text: run, hit: runHit });
  return segments;
}
