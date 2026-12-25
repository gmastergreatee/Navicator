/**
 * English pluralization (GUI fix #2). The i18n templates used hardcoded
 * "row(s)"/"batch(es)" placeholders; user-facing counts now render proper
 * English ("1 row", "3 rows", "2 batches"). Non-English locales override
 * these strings wholesale — this helper is English-only by design (i18n/en.ts
 * is the English catalog).
 */

/** Regular English pluralization of a noun phrase's last word:
 *  words ending in -s/-sh/-ch/-x/-z take "es" ("batches", "boxes");
 *  consonant+"y" takes "ies" ("queries"); everything else takes "s". */
export function pluralize(word: string): string {
  if (/(?:s|sh|ch|x|z)$/i.test(word)) return `${word}es`;
  if (/[^aeiou]y$/i.test(word)) return `${word.slice(0, -1)}ies`;
  return `${word}s`;
}

/** "1 row" / "3 rows" / "2 batches" — count + noun, regular pluralization. */
export function pluralCount(n: number, word: string): string {
  return n === 1 ? `${n} ${word}` : `${n} ${pluralize(word)}`;
}

/** Irregular-plural variant for nouns the rules above get wrong
 *  ("data rows" is regular; keep this for true irregulars like "children"). */
export function pluralCountOf(
  n: number,
  singular: string,
  plural: string = pluralize(singular),
): string {
  return n === 1 ? `${n} ${singular}` : `${n} ${plural}`;
}
