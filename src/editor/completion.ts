/**
 * T-SQL IntelliSense for Monaco (M3 Stage E — docs/ui-design.md "Editor core").
 *
 * Two suggestion sources merge into one list:
 *  - schema metadata from the backend (`completionContext`), cached per
 *    connection+database with in-flight de-duplication; a failed fetch evicts
 *    its entry so the next trigger retries;
 *  - static T-SQL keywords/types/functions — frontend-side by design (Stage B
 *    decision: the backend never ships language keywords).
 *
 * Context-aware narrowing lives in the pure `suggest()`:
 *  - after FROM/JOIN/INTO/UPDATE/APPLY/EXEC… only schema objects;
 *  - after USE only databases;
 *  - `FROM db.` narrows to that database's schemas, `FROM db.schema.` to
 *    that schema's objects (owners: schemas "database", objects
 *    "schema.name" — R1.1);
 *  - `alias.` / `table.` / `schema.table.` resolve columns by owner-path
 *    suffix (longest path wins; aliases resolved from FROM/JOIN clauses in
 *    the same text — heuristic, single-table references);
 *  - otherwise everything, filtered by the typed prefix.
 *
 * The Monaco glue (`registerTsqlCompletion`) is called once under SqlEditor's
 * language guard and reads the current connection context via
 * setSchemaContext; kind mapping resolves lazily so importing this module
 * never touches the monaco runtime (tests mock it entirely).
 */

import type { languages } from "monaco-editor";
import { completionContext, type CompletionItem } from "../api";
import { TSQL_FUNCTIONS, TSQL_KEYWORDS, TSQL_LANGUAGE_ID, TSQL_TYPES } from "./tsql";
import { stripNoise } from "./sqltext";

/** One suggestion before Monaco mapping — plain data so it is testable. */
export interface Suggestion {
  label: string;
  /** Backend kind or one of `keyword` | `type` | `function`. */
  kind: string;
  detail: string | null;
  owner: string | null;
}

/** Words after which only schema objects are useful (no columns/keywords). */
const OBJECT_INTRODUCERS = new Set([
  "FROM", "JOIN", "INTO", "UPDATE", "APPLY", "EXEC", "EXECUTE", "PROC",
]);

/** Kinds kept for introducer contexts. */
const OBJECT_KINDS = new Set(["database", "schema", "table", "view", "procedure", "function"]);

/** Words that commonly follow a table name and are never aliases. */
const NOT_ALIASES = new Set([
  "WHERE", "ON", "GROUP", "ORDER", "HAVING", "INNER", "LEFT", "RIGHT", "FULL",
  "CROSS", "OUTER", "JOIN", "UNION", "EXCEPT", "INTERSECT", "SET", "VALUES",
  "OPTION", "WITH", "APPLY", "PIVOT", "UNPIVOT", "COMPUTE", "OUTPUT", "FOR",
  "FETCH", "WHEN", "THEN", "ELSE", "END", "BEGIN", "AS", "AND", "OR", "NOT",
]);

/** The partial word being typed at the end of `text` ("" when none). */
export function wordPrefix(text: string): string {
  return /[\w$]*$/.exec(text)?.[0] ?? "";
}

function normalizeOwner(raw: string): string {
  const t = raw.trim();
  if (t.startsWith("[") && t.endsWith("]")) return t.slice(1, -1).trim();
  return t;
}

/** Last identifier of a possibly schema-qualified reference ("[dbo].[Orders]"
 *  -> "Orders"); bracket-aware so dots inside brackets survive. */
function lastIdent(ref: string): string {
  const parts = ref.match(/\[[^\]]*\]|[#\w$]+/g);
  return normalizeOwner(parts?.[parts.length - 1] ?? "");
}

/** Map alias -> table name from FROM/JOIN clauses in `text` (heuristic:
 *  single-table references only; comma lists and derived tables are v2). */
export function aliasTables(text: string): Map<string, string> {
  const out = new Map<string, string>();
  // Group 1: full table reference (optional schema prefix, brackets allowed);
  // group 2: optional alias. The prefix is anchored to the dot so it can never
  // swallow a bare table name and shift the alias into the table slot.
  const re = /\b(?:FROM|JOIN)\s+((?:\[[^\]]*\]|[#\w$]+)(?:\.(?:\[[^\]]*\]|[#\w$]+))?)(?:\s+(?:AS\s+)?(\[[^\]]*\]|[#\w$]+))?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[2] === undefined) continue;
    const table = lastIdent(m[1]);
    const alias = normalizeOwner(m[2]);
    if (alias.length === 0 || NOT_ALIASES.has(alias.toUpperCase())) continue;
    out.set(alias.toLowerCase(), table);
  }
  return out;
}

function toSuggestions(items: readonly CompletionItem[]): Suggestion[] {
  return items.map((i) => ({ label: i.label, kind: i.kind, detail: i.detail, owner: i.owner }));
}

function filterPrefix(items: readonly Suggestion[], prefix: string): Suggestion[] {
  if (prefix.length === 0) return [...items];
  const lower = prefix.toLowerCase();
  return items.filter((i) => i.label.toLowerCase().startsWith(lower));
}

/** Columns whose owner path ends with `segs` (case-insensitive,
 *  bracket-tolerant: stored owners may read `dbo.[Order Items]`). Owner
 *  shapes: columns `schema.table`, schemas `database` (R1.1). */
function columnsByOwnerSuffix(
  schemaItems: readonly CompletionItem[],
  segs: readonly string[],
): Suggestion[] {
  const lower = segs.map((s) => normalizeOwner(s).toLowerCase());
  return toSuggestions(
    schemaItems.filter((c) => {
      if (c.kind !== "column") return false;
      const owner = (c.owner ?? "").toLowerCase().split(".").map((p) => normalizeOwner(p));
      const tail = owner.slice(-lower.length);
      return tail.length === lower.length && tail.every((p, i) => p === lower[i]);
    }),
  );
}

/** Dot-context resolution: `alias.`/`table.`/`schema.table.` -> columns.
 *  Longest owner path wins; unknown owners fall back to alias resolution
 *  from FROM/JOIN clauses, then yield nothing (no noise). */
function columnsForOwnerPath(
  segs: readonly string[],
  text: string,
  schemaItems: readonly CompletionItem[],
  prefix: string,
): Suggestion[] {
  if (segs.length >= 2) {
    const bySchemaTable = columnsByOwnerSuffix(schemaItems, segs.slice(-2));
    if (bySchemaTable.length > 0) return filterPrefix(bySchemaTable, prefix);
  }
  const last = segs[segs.length - 1] ?? "";
  const byTable = columnsByOwnerSuffix(schemaItems, [last]);
  if (byTable.length > 0) return filterPrefix(byTable, prefix);

  const resolved = aliasTables(text).get(last.toLowerCase());
  if (resolved !== undefined) {
    const viaAlias = columnsByOwnerSuffix(schemaItems, [resolved]);
    if (viaAlias.length > 0) return filterPrefix(viaAlias, prefix);
  }
  return [];
}

/**
 * Pure context-aware suggestion builder. `textBeforeCursor` is everything up
 * to the caret; `schemaItems` is the cached backend metadata for the current
 * connection+database (may be empty — static suggestions still apply).
 */
export function suggest(
  textBeforeCursor: string,
  schemaItems: readonly CompletionItem[],
): Suggestion[] {
  const text = stripNoise(textBeforeCursor);
  const prefix = wordPrefix(text);
  const before = text.slice(0, text.length - prefix.length);

  // A dotted reference immediately before the cursor — one or more
  // segments (`tbl.`, `sch.tbl.`, `db.sch.tbl.`).
  const dot = /((?:\[[^\]]*\]|[\w$]+)(?:\.(?:\[[^\]]*\]|[\w$]+))*)\.$/.exec(before);
  if (dot !== null) {
    const segs = (dot[1].match(/\[[^\]]*\]|[\w$]+/g) ?? []).map(normalizeOwner);
    const beforeDot = text.slice(0, dot.index);
    const lastWord = /([\w$]+)\s*$/.exec(beforeDot)?.[1]?.toUpperCase() ?? "";
    if (OBJECT_INTRODUCERS.has(lastWord)) {
      if (segs.length >= 2) {
        // `FROM sch.tbl.` — objects of that schema (owner "schema.name").
        const sch = segs[segs.length - 1].toLowerCase();
        const scoped = schemaItems.filter(
          (i) =>
            OBJECT_KINDS.has(i.kind) &&
            (i.owner ?? "").toLowerCase().split(".")[0] === sch,
        );
        if (scoped.length > 0) return filterPrefix(toSuggestions(scoped), prefix);
        return filterPrefix(toSuggestions(schemaItems.filter((i) => OBJECT_KINDS.has(i.kind))), prefix);
      }
      // `FROM db.` — schemas of that database (owner = database name).
      const db = segs[segs.length - 1].toLowerCase();
      const schemas = schemaItems.filter(
        (i) => i.kind === "schema" && (i.owner ?? "").toLowerCase() === db,
      );
      if (schemas.length > 0) return filterPrefix(toSuggestions(schemas), prefix);
      // Unknown db prefix: narrow by kind only (documented v1 limit).
      return filterPrefix(toSuggestions(schemaItems.filter((i) => OBJECT_KINDS.has(i.kind))), prefix);
    }
    return filterPrefix(columnsForOwnerPath(segs, text, schemaItems, prefix), prefix);
  }

  // Introducer keywords: narrow to the kinds that make sense there.
  const lastWord = /([\w$]+)\s*$/.exec(before)?.[1]?.toUpperCase() ?? "";
  if (lastWord === "USE") {
    return filterPrefix(toSuggestions(schemaItems.filter((i) => i.kind === "database")), prefix);
  }
  if (OBJECT_INTRODUCERS.has(lastWord)) {
    return filterPrefix(toSuggestions(schemaItems.filter((i) => OBJECT_KINDS.has(i.kind))), prefix);
  }

  // Generic: everything, prefix-filtered.
  return [
    ...filterPrefix(STATIC_SUGGESTIONS, prefix),
    ...filterPrefix(toSuggestions(schemaItems), prefix),
  ];
}

/** Static keyword/type/function suggestions (frontend-side by design). */
const STATIC_SUGGESTIONS: Suggestion[] = [
  ...TSQL_KEYWORDS.map((label) => ({ label, kind: "keyword", detail: null, owner: null })),
  ...TSQL_TYPES.map((label) => ({ label, kind: "type", detail: null, owner: null })),
  ...TSQL_FUNCTIONS.map((label) => ({ label, kind: "function", detail: null, owner: null })),
];

// --- Schema metadata cache (per connection+database) -------------------------

let contextConnectionId: string | null = null;
let contextDatabase: string | null = null;
const schemaCache = new Map<string, Promise<CompletionItem[]>>();

/** Point the providers at a connection's schema context. Called by the
 *  workspace whenever the selected connection (or its database) changes; the
 *  cache key makes stale entries harmless. */
export function setSchemaContext(connectionId: string, database: string | null): void {
  contextConnectionId = connectionId;
  contextDatabase = database;
}

/** Test seam — drop cached metadata and the current context. */
export function resetSchemaCache(): void {
  schemaCache.clear();
  contextConnectionId = null;
  contextDatabase = null;
}

async function getSchemaItems(): Promise<CompletionItem[]> {
  const id = contextConnectionId;
  if (id === null) return [];
  const key = `${id}\u0000${contextDatabase ?? ""}`;
  let pending = schemaCache.get(key);
  if (pending === undefined) {
    pending = completionContext(id, contextDatabase).catch((err: unknown) => {
      // Evict so the next trigger retries; the provider degrades to keywords.
      schemaCache.delete(key);
      throw err;
    });
    schemaCache.set(key, pending);
  }
  return pending;
}

// --- Monaco glue --------------------------------------------------------------

/** Kind mapping resolved per call: importing this module must never touch the
 *  monaco runtime (SqlEditor tests mock it without enums). NOTE: monaco >=0.5x
 *  dropped `Namespace`; a schema maps to `Module` (a container of objects). */
function kindOf(
  monaco: typeof import("monaco-editor"),
  kind: string,
): languages.CompletionItemKind {
  const kinds = monaco.languages.CompletionItemKind;
  switch (kind) {
    case "database": return kinds.Folder;
    case "schema": return kinds.Module;
    case "table": return kinds.Class;
    case "view": return kinds.Interface;
    case "procedure": return kinds.Method;
    case "function": return kinds.Function;
    case "column": return kinds.Field;
    case "keyword": return kinds.Keyword;
    case "type": return kinds.TypeParameter;
    default: return kinds.Text;
  }
}

/** Register the T-SQL completion provider. SqlEditor calls this once under
 *  its language-registration guard; the returned disposable is intentionally
 *  not disposed (one editor instance lives at a time, providers are global). */
export function registerTsqlCompletion(monaco: typeof import("monaco-editor")): void {
  monaco.languages.registerCompletionItemProvider(TSQL_LANGUAGE_ID, {
    triggerCharacters: ["."],
    provideCompletionItems: async (model, position) => {
      const textBefore = model.getValue().slice(0, model.getOffsetAt(position));
      let schemaItems: CompletionItem[] = [];
      try {
        schemaItems = await getSchemaItems();
      } catch {
        // Backend unreachable: still offer keywords/types/functions.
      }
      const suggestions = suggest(textBefore, schemaItems);
      const prefixLength = wordPrefix(stripNoise(textBefore)).length;
      return {
        suggestions: suggestions.map((s) => ({
          label: s.label,
          kind: kindOf(monaco, s.kind),
          insertText: s.label,
          detail: s.detail ?? undefined,
          range: new monaco.Range(
            position.lineNumber,
            position.column - prefixLength,
            position.lineNumber,
            position.column,
          ),
        })),
      };
    },
  });
}
