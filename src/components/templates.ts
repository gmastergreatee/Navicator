/**
 * Built-in SQL template catalog (roadmap R1.3 — Template Explorer).
 *
 * SSMS ships a categorized tree of starter templates; Navicator's version is
 * a constant catalog seeded into the EXISTING snippets store (no new table):
 * every template is a snippet tagged `template` + `cat:<Category>` with a
 * deterministic id (`tpl:<slug>`), so re-seeding is an idempotent upsert —
 * no duplicates on later runs, and export/import keeps working because the
 * templates are ordinary snippets.
 *
 * User-created templates are snippets tagged `template` without a `cat:` tag
 * (or with `cat:My Templates`); the explorer groups them under "My Templates".
 */

/** Tag marking a snippet as a template (explorer-visible). */
export const TEMPLATE_TAG = "template";

/** Category tag prefix — `cat:<name>` carries the explorer tree grouping. */
export const CAT_TAG_PREFIX = "cat:";

/** Group for user-created templates (never a built-in category). */
export const MY_TEMPLATES = "My Templates";

/** Built-in categories, in display order. Anything else sorts after these. */
export const BUILT_IN_CATEGORIES = [
  "Database",
  "Database Management",
  "Security",
  "Performance",
  "Development",
] as const;

export interface BuiltInTemplate {
  /** Stable slug — the seeded snippet id is `tpl:<slug>`. */
  slug: string;
  title: string;
  category: (typeof BUILT_IN_CATEGORIES)[number];
  sql: string;
}

/** The shipped catalog. Keep entries small and genuinely useful — this is a
 *  starter set, not a cookbook. */
export const BUILT_IN_TEMPLATES: BuiltInTemplate[] = [
  {
    slug: "create-database",
    title: "Create Database",
    category: "Database",
    sql: "CREATE DATABASE [DatabaseName]\n  COLLATE Latin1_General_CI_AS;\nGO\n",
  },
  {
    slug: "add-filegroup",
    title: "Add Filegroup and File",
    category: "Database",
    sql: "ALTER DATABASE [DatabaseName] ADD FILEGROUP [FilegroupName];\nGO\nALTER DATABASE [DatabaseName] ADD FILE\n  (NAME = [FileName], FILENAME = '<path>.ndf', SIZE = 8MB)\n  TO FILEGROUP [FilegroupName];\nGO\n",
  },
  {
    slug: "attach-database",
    title: "Attach Database Files",
    category: "Database",
    sql: "CREATE DATABASE [DatabaseName]\n  FOR ATTACH\n  (FILENAME = '<path>.mdf'),\n  (FILENAME = '<path>.ndf')\n  ;\nGO\n",
  },
  {
    slug: "backup-database",
    title: "Full Backup with Checksum",
    category: "Database Management",
    sql: "BACKUP DATABASE [DatabaseName]\n  TO DISK = '<path>.bak'\n  WITH CHECKSUM, COMPRESSION, STATS = 10;\nGO\n",
  },
  {
    slug: "restore-database",
    title: "Restore Database",
    category: "Database Management",
    sql: "RESTORE DATABASE [DatabaseName]\n  FROM DISK = '<path>.bak'\n  WITH MOVE '<logical data>' TO '<path>.mdf',\n       MOVE '<logical log>' TO '<path>.ldf',\n       REPLACE, STATS = 10;\nGO\n",
  },
  {
    slug: "shrink-database",
    title: "Shrink Data File",
    category: "Database Management",
    sql: "DBCC SHRINKFILE (<file_id>, <target_size_mb>);\nGO\n",
  },
  {
    slug: "create-login",
    title: "Create Login",
    category: "Security",
    sql: "CREATE LOGIN [LoginName]\n  WITH PASSWORD = '<password>' MUST_CHANGE,\n       CHECK_POLICY = ON;\nGO\n",
  },
  {
    slug: "create-user",
    title: "Create Database User",
    category: "Security",
    sql: "CREATE USER [UserName]\n  FOR LOGIN [LoginName]\n  WITH DEFAULT_SCHEMA = [dbo];\nGO\n",
  },
  {
    slug: "grant-select",
    title: "Grant Read Access on a Schema",
    category: "Security",
    sql: "GRANT SELECT ON SCHEMA::[SchemaName] TO [PrincipalName];\nGO\n",
  },
  {
    slug: "rebuild-index",
    title: "Rebuild Index",
    category: "Performance",
    sql: "ALTER INDEX [IndexName]\n  ON [SchemaName].[TableName]\n  REBUILD WITH (FILLFACTOR = 90);\nGO\n",
  },
  {
    slug: "list-indexes",
    title: "List Indexes for a Table",
    category: "Performance",
    sql: "SELECT i.name AS index_name,\n       i.type_desc,\n       i.is_unique,\n       SUM(s.used_page_count) * 8 / 1024 AS size_mb\nFROM sys.indexes AS i\nJOIN sys.dm_db_partition_stats AS s\n  ON s.object_id = i.object_id AND s.index_id = i.index_id\nWHERE i.object_id = OBJECT_ID(N'<schema.table>')\nGROUP BY i.name, i.type_desc, i.is_unique;\n",
  },
  {
    slug: "estimated-plan",
    title: "Estimated Execution Plan",
    category: "Performance",
    sql: "SET SHOWPLAN_XML ON;\nGO\n-- your query here\nGO\nSET SHOWPLAN_XML OFF;\nGO\n",
  },
  {
    slug: "procedure-skeleton",
    title: "Stored Procedure Skeleton",
    category: "Development",
    sql: "CREATE PROCEDURE [SchemaName].[ProcedureName]\n  @Param1 <type>,\n  @Param2 <type> = NULL\nAS\nBEGIN\n  SET NOCOUNT ON;\n\n  -- body\nEND\nGO\n",
  },
  {
    slug: "trigger-skeleton",
    title: "Trigger Skeleton",
    category: "Development",
    sql: "CREATE TRIGGER [SchemaName].[TriggerName]\n  ON [SchemaName].[TableName]\n  AFTER INSERT, UPDATE\nAS\nBEGIN\n  SET NOCOUNT ON;\n\n  -- body\nEND\nGO\n",
  },
  {
    slug: "try-catch",
    title: "TRY/CATCH with Error Reporting",
    category: "Development",
    sql: "BEGIN TRY\n  -- your statements here\nEND TRY\nBEGIN CATCH\n  SELECT ERROR_NUMBER() AS error_number,\n         ERROR_MESSAGE() AS error_message;\n  THROW;\nEND CATCH\n",
  },
];

/** Deterministic snippet id for a built-in template (upsert key). */
export function templateSnippetId(slug: string): string {
  return `tpl:${slug}`;
}

/** Tags for a seeded built-in template. */
export function templateTags(category: string): string[] {
  return [TEMPLATE_TAG, `${CAT_TAG_PREFIX}${category}`];
}

/** Seed requests — one per built-in template. Pure: the caller executes them
 *  (idempotent upserts on the deterministic ids). */
export function templateSeedRequests(): Array<{
  id: string;
  title: string;
  sql: string;
  tags: string[];
}> {
  return BUILT_IN_TEMPLATES.map((tpl) => ({
    id: templateSnippetId(tpl.slug),
    title: tpl.title,
    sql: tpl.sql,
    tags: templateTags(tpl.category),
  }));
}

/** Run the seed: upsert every built-in template through `save`. Best-effort —
 *  a failing row is skipped (the next launch retries; upserts are idempotent).
 *  Returns the number of templates seeded. */
export async function seedTemplates(
  save: (req: { id: string; title: string; sql: string; tags: string[] }) => Promise<unknown>,
): Promise<number> {
  let ok = 0;
  for (const req of templateSeedRequests()) {
    try {
      await save(req);
      ok += 1;
    } catch {
      // best-effort: next launch retries
    }
  }
  return ok;
}

/** True when a snippet belongs to the Template Explorer. */
export function isTemplate(snippet: { tags: string[] }): boolean {
  return snippet.tags.includes(TEMPLATE_TAG);
}

/** Explorer category of a snippet: the `cat:` tag value, or "My Templates"
 *  for user-created ones. */
export function categoryOf(snippet: { tags: string[] }): string {
  const tag = snippet.tags.find((t) => t.startsWith(CAT_TAG_PREFIX));
  if (tag === undefined) return MY_TEMPLATES;
  const name = tag.slice(CAT_TAG_PREFIX.length).trim();
  return name === "" ? MY_TEMPLATES : name;
}

/** Group template snippets by category. Display order: built-in categories
 *  (catalog order), then "My Templates", then any other categories
 *  alphabetically. Templates only — caller filters with isTemplate first. */
export function groupByCategory<T extends { tags: string[] }>(
  snippets: readonly T[],
): Array<{ category: string; items: T[] }> {
  const byCategory = new Map<string, T[]>();
  for (const s of snippets) {
    const cat = categoryOf(s);
    const bucket = byCategory.get(cat);
    if (bucket === undefined) byCategory.set(cat, [s]);
    else bucket.push(s);
  }
  const rank = (cat: string): [number, string] => {
    const builtIn = BUILT_IN_CATEGORIES.indexOf(cat as (typeof BUILT_IN_CATEGORIES)[number]);
    if (builtIn >= 0) return [builtIn, cat];
    if (cat === MY_TEMPLATES) return [BUILT_IN_CATEGORIES.length, cat];
    return [BUILT_IN_CATEGORIES.length + 1, cat];
  };
  return [...byCategory.entries()]
    .map(([category, items]) => ({ category, items }))
    .sort((a, b) => {
      const [ar, ac] = rank(a.category);
      const [br, bc] = rank(b.category);
      return ar - br || ac.localeCompare(bc);
    });
}