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