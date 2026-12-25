// @vitest-environment node
/**
 * English pluralization helper (GUI fix #2):
 *
 * - "1 row"/"3 rows"/"2 batches"/"1 snippet"/"3 snippets" — the exact
 *   strings user-facing call sites render (StatusBar, ResultsPane,
 *   ImportWizard, CrudGrid, Welcome, SnippetsPanel).
 * - Adversarial edge cases: consonant/vowel+"y" discrimination, sibilant
 *   endings, irregular variant, and the pluralize rules in isolation.
 */

import { describe, expect, it } from "vitest";
import { pluralCount, pluralCountOf, pluralize } from "./plural";

describe("pluralize", () => {
  it("pluralizes sibilant endings with -es", () => {
    expect(pluralize("batch")).toBe("batches");
    expect(pluralize("box")).toBe("boxes");
    expect(pluralize("dish")).toBe("dishes");
    expect(pluralize("church")).toBe("churches");
    expect(pluralize("bus")).toBe("buses");
  });

  it("pluralizes consonant+y with -ies, vowel+y with -s", () => {
    expect(pluralize("query")).toBe("queries");
    expect(pluralize("policy")).toBe("policies");
    expect(pluralize("toy")).toBe("toys");
    expect(pluralize("day")).toBe("days");
  });

  it("pluralizes regular words with -s", () => {
    expect(pluralize("row")).toBe("rows");
    expect(pluralize("snippet")).toBe("snippets");
    expect(pluralize("result set")).toBe("result sets");
    expect(pluralize("data row")).toBe("data rows");
    expect(pluralize("change")).toBe("changes");
    expect(pluralize("connection")).toBe("connections");
  });

  it("is case-insensitive on the endings it detects", () => {
    expect(pluralize("Batch")).toBe("Batches");
    expect(pluralize("Query")).toBe("Queries");
  });
});

describe("pluralCount", () => {
  it("keeps singular wording at exactly 1", () => {
    expect(pluralCount(1, "row")).toBe("1 row");
    expect(pluralCount(1, "batch")).toBe("1 batch");
    expect(pluralCount(1, "snippet")).toBe("1 snippet");
  });

  it("uses proper English plurals beyond 1", () => {
    expect(pluralCount(3, "row")).toBe("3 rows");
    expect(pluralCount(2, "batch")).toBe("2 batches");
    expect(pluralCount(0, "snippet")).toBe("0 snippets");
    expect(pluralCount(101, "result set")).toBe("101 result sets");
  });
});

describe("pluralCountOf", () => {
  it("uses the supplied irregular plural", () => {
    expect(pluralCountOf(1, "child")).toBe("1 child");
    expect(pluralCountOf(2, "child", "children")).toBe("2 children");
  });
});
