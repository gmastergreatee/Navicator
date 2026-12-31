/**
 * Built-in template catalog contract (src/components/templates.ts):
 *
 * - Seed requests carry deterministic ids (`tpl:<slug>`), the template tag
 *   and a `cat:<category>` tag — that combination is what makes re-seeding an
 *   idempotent upsert, so running the seed twice leaves no duplicates.
 * - seedTemplates is best-effort: a failing row is skipped, the rest proceed.
 * - isTemplate/categoryOf classify snippets; unknown/blank categories land in
 *   "My Templates".
 * - groupByCategory orders built-in categories in catalog order, then My
 *   Templates, then anything else alphabetically; rows stay together.
 */

import { describe, expect, it } from "vitest";
import {
  BUILT_IN_CATEGORIES,
  BUILT_IN_TEMPLATES,
  CAT_TAG_PREFIX,
  MY_TEMPLATES,
  TEMPLATE_TAG,
  categoryOf,
  groupByCategory,
  isTemplate,
  seedTemplates,
  templateSeedRequests,
  templateSnippetId,
  templateTags,
} from "./templates";

describe("template catalog", () => {
  it("every built-in template is complete and has a unique slug", () => {
    const slugs = new Set<string>();
    for (const tpl of BUILT_IN_TEMPLATES) {
      expect(tpl.slug).not.toBe("");
      expect(slugs.has(tpl.slug)).toBe(false);
      slugs.add(tpl.slug);
      expect(tpl.title).not.toBe("");
      expect(tpl.sql).not.toBe("");
      expect(BUILT_IN_CATEGORIES).toContain(tpl.category);
    }
  });

  it("seed requests are deterministic id-tagged upserts", () => {
    const reqs = templateSeedRequests();
    expect(reqs).toHaveLength(BUILT_IN_TEMPLATES.length);
    for (const req of reqs) {
      expect(req.id).toBe(templateSnippetId(req.id.slice(4)));
      expect(req.title).not.toBe("");
      expect(req.sql).not.toBe("");
      expect(req.tags).toContain(TEMPLATE_TAG);
      expect(req.tags.some((tag) => tag.startsWith(CAT_TAG_PREFIX))).toBe(true);
    }
  });

  it("templateTags puts the template tag plus the category tag", () => {
    expect(templateTags("Security")).toEqual([TEMPLATE_TAG, "cat:Security"]);
  });
});

describe("seedTemplates", () => {
  it("is idempotent — seeding twice through an id-keyed store yields no duplicates", async () => {
    const store = new Map<string, { title: string; sql: string; tags: string[] }>();
    const save = async (req: { id: string; title: string; sql: string; tags: string[] }) => {
      store.set(req.id, { title: req.title, sql: req.sql, tags: req.tags });
    };
    const first = await seedTemplates(save);
    const second = await seedTemplates(save);
    expect(first).toBe(BUILT_IN_TEMPLATES.length);
    expect(second).toBe(BUILT_IN_TEMPLATES.length);
    expect(store.size).toBe(BUILT_IN_TEMPLATES.length); // upserts, not duplicates
  });

  it("is best-effort — a failing row is skipped, the rest still seed", async () => {
    const failingId = templateSeedRequests()[0].id;
    const ok: string[] = [];
    const save = async (req: { id: string }) => {
      if (req.id === failingId) throw new Error("nope");
      ok.push(req.id);
    };
    const seeded = await seedTemplates(save);
    expect(seeded).toBe(BUILT_IN_TEMPLATES.length - 1);
    expect(ok).toHaveLength(BUILT_IN_TEMPLATES.length - 1);
    expect(ok).not.toContain(failingId);
  });
});

describe("classification helpers", () => {
  it("isTemplate keys off the template tag only", () => {
    expect(isTemplate({ tags: [TEMPLATE_TAG] })).toBe(true);
    expect(isTemplate({ tags: [TEMPLATE_TAG, "cat:Security"] })).toBe(true);
    expect(isTemplate({ tags: ["demo"] })).toBe(false);
    expect(isTemplate({ tags: [] })).toBe(false);
  });

  it("categoryOf reads the cat: tag and defaults to My Templates", () => {
    expect(categoryOf({ tags: ["cat:Security"] })).toBe("Security");
    expect(categoryOf({ tags: [] })).toBe(MY_TEMPLATES);
    expect(categoryOf({ tags: ["cat:  "] })).toBe(MY_TEMPLATES); // blank name
    expect(categoryOf({ tags: ["cat:", "cat:Real"] })).toBe(MY_TEMPLATES); // first match wins
  });
});

describe("groupByCategory", () => {
  it("orders built-ins in catalog order, then My Templates, then others", () => {
    const groups = groupByCategory([
      { tags: ["cat:Development"] },
      { tags: ["cat:ZZZ custom"] },
      { tags: ["cat:Security"] },
      { tags: [] }, // My Templates
      { tags: ["cat:Database"] },
    ]);
    expect(groups.map((g) => g.category)).toEqual([
      "Database",
      "Security",
      "Development",
      MY_TEMPLATES,
      "ZZZ custom",
    ]);
  });

  it("keeps every row inside exactly its category bucket", () => {
    const rows = [
      { id: "a", tags: ["cat:Security"] },
      { id: "b", tags: ["cat:Security"] },
      { id: "c", tags: [] },
    ];
    const groups = groupByCategory(rows);
    const security = groups.find((g) => g.category === "Security")!;
    expect(security.items.map((i) => i.id)).toEqual(["a", "b"]);
    expect(groups.find((g) => g.category === MY_TEMPLATES)!.items.map((i) => i.id)).toEqual(["c"]);
  });

  it("an empty input groups to nothing", () => {
    expect(groupByCategory([])).toEqual([]);
  });
});
