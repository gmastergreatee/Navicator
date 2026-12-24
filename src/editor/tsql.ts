/**
 * T-SQL language definition for Monaco (docs/ui-design.md, "Editor core"):
 * a custom monarch tokenizer covering keywords, types, built-in functions,
 * system objects (`sys.` / `information_schema.`), variables (`@@x`, `@x`),
 * temp tables (`#t`, `##t`), comments (line + NESTED block), strings
 * (single/double/bracketed with doubled-char escapes), and numbers.
 *
 * Pure data + factory — monaco-editor is imported TYPE-ONLY so this module
 * is unit-testable without a DOM or bundler worker setup.
 */

import type { languages } from "monaco-editor";

/** Monaco language id for the custom T-SQL definition. Canonical home so the
 *  editor wrapper and the Stage E providers agree on one constant. */
export const TSQL_LANGUAGE_ID = "tsql";

/** T-SQL reserved keywords (matched case-insensitively via `ignoreCase`).
 *  Words that double as built-in functions/types live in the other lists —
 *  the grammar checks functions FIRST, so a word appears exactly once. */
export const TSQL_KEYWORDS: readonly string[] = [
  "ADD", "ALL", "ALTER", "AND", "ANY", "APPLY", "AS", "ASC", "AUTHORIZATION",
  "BACKUP", "BEGIN", "BETWEEN", "BREAK", "BROWSE", "BULK", "BY", "CASCADE",
  "CASE", "CHECK", "CHECKPOINT", "CLOSE", "CLUSTERED", "COLLATE", "COLUMN",
  "COMMIT", "COMPUTE", "CONSTRAINT", "CONTAINS", "CONTAINSTABLE", "CONTINUE",
  "CREATE", "CROSS", "CURRENT", "CURRENT_DATE", "CURRENT_TIME",
  "CURRENT_TIMESTAMP", "CURRENT_USER", "CURSOR", "DATABASE", "DBCC",
  "DEALLOCATE", "DECLARE", "DEFAULT", "DELETE", "DENY", "DESC", "DISK",
  "DISTINCT", "DISTRIBUTED", "DOUBLE", "DROP", "DUMP", "ELSE", "END",
  "ERRLVL", "ESCAPE", "EXCEPT", "EXEC", "EXECUTE", "EXISTS", "EXIT",
  "EXTERNAL", "FETCH", "FILE", "FILLFACTOR", "FOR", "FOREIGN", "FREETEXT",
  "FREETEXTTABLE", "FROM", "FULL", "FUNCTION", "GOTO", "GRANT", "GROUP",
  "HAVING", "IDENTITY", "IDENTITYCOL", "IF", "IN", "INDEX", "INNER",
  "INSERT", "INTERSECT", "INTO", "IS", "JOIN", "KEY", "KILL", "LEFT",
  "LIKE", "LINENO", "LOAD", "MERGE", "NATIONAL", "NOCHECK", "NONCLUSTERED",
  "NOT", "NULL", "OF", "OFF", "OFFSETS", "ON", "OPEN", "OPENDATASOURCE",
  "OPENROWSET", "OPTION", "OR", "ORDER", "OUT", "OUTER", "OUTPUT", "OVER",
  "PLAN", "PRECISION", "PRIMARY", "PRINT", "PROC", "PUBLIC", "RAISERROR",
  "READ", "READTEXT", "RECONFIGURE", "REFERENCES", "REPLICATION", "RESTORE",
  "REVERT", "REVOKE", "RIGHT", "ROLLBACK", "ROWGUIDCOL", "ROWCOUNT", "RULE",
  "SAVE", "SCHEMA", "SECURITYAUDIT", "SELECT", "SESSION_USER", "SET",
  "SETUSER", "SHUTDOWN", "SOME", "STATISTICS", "SYSTEM_USER", "TABLE",
  "TEXTSIZE", "THEN", "TO", "TOP", "TRAN", "TRANSACTION", "TRIGGER",
  "TRUNCATE", "TSEQUAL", "UNION", "UNIQUE", "UNPIVOT", "UPDATE", "USE",
  "USER", "VALUES", "VARYING", "VIEW", "WAITFOR", "WHEN", "WHERE", "WHILE",
  "WITH", "WRITETEXT",
];

/** T-SQL built-in data types. */
export const TSQL_TYPES: readonly string[] = [
  "BIGINT", "BINARY", "BIT", "CHAR", "NCHAR", "VARCHAR", "NVARCHAR",
  "DATETIME", "DATETIME2", "DATETIMEOFFSET", "SMALLDATETIME", "DECIMAL",
  "NUMERIC", "FLOAT", "REAL", "MONEY", "SMALLMONEY", "UNIQUEIDENTIFIER",
  "INT", "SMALLINT", "TINYINT", "DATE", "TIME", "XML", "SQL_VARIANT",
  "VARBINARY", "IMAGE", "TEXT", "NTEXT", "GEOGRAPHY", "GEOMETRY",
  "ROWVERSION", "HIERARCHYID",
];

/** T-SQL built-in functions (checked before keywords/types in the grammar). */
export const TSQL_FUNCTIONS: readonly string[] = [
  "ABS", "AVG", "CAST", "CEILING", "CHARINDEX", "COALESCE",
  "COLUMNPROPERTY", "CONVERT", "COUNT", "CUME_DIST", "DATALENGTH",
  "DATEADD", "DATEDIFF", "DATENAME", "DATEPART", "DAY", "DENSE_RANK",
  "EXP", "FIRST_VALUE", "FLOOR", "GETDATE", "GETUTCDATE", "HOUR", "ISNULL",
  "ISJSON", "JSON_QUERY", "JSON_VALUE", "LAG", "LAST_VALUE", "LEAD", "LEN",
  "LOG", "LOWER", "LTRIM", "MAX", "MIN", "MINUTE", "MONTH", "NEWID",
  "NULLIF", "OBJECT_ID", "OBJECT_NAME", "PERCENT_RANK", "POWER", "RANK",
  "ROUND", "REPLACE", "REVERSE", "ROW_NUMBER", "RTRIM", "SECOND", "SIGN",
  "SQRT", "STRING_AGG", "STRING_SPLIT", "STUFF", "SUBSTRING", "SUM",
  "SYSDATETIME", "TRY_CAST", "TRY_CONVERT", "UNICODE", "UPPER", "USER_NAME",
  "YEAR",
];

/** The monarch language definition for T-SQL. Register it under the model
 *  language id `tsql` (see SqlEditor.tsx). */
export function tsqlLanguage(): languages.IMonarchLanguage {
  return {
    defaultToken: "",
    // T-SQL is case-insensitive; keywords/types/functions match either case.
    ignoreCase: true,
    tokenPostfix: ".tsql",
    keywords: [...TSQL_KEYWORDS],
    types: [...TSQL_TYPES],
    functions: [...TSQL_FUNCTIONS],
    tokenizer: {
      root: [
        // Line comment.
        [/--.*$/, "comment"],
        // Block comment (nested — T-SQL allows /* */ inside /* */).
        [/\/\*/, "comment", "@block_comment"],
        // Single-quoted string (N'...' is covered: the N matches as an
        // identifier before the quote opens the string state).
        [/'/, "string.quote", "@string_single"],
        // Double-quoted identifier/string.
        [/"/, "string.quote", "@string_double"],
        // Bracketed identifier: [dbo].[Users].
        [/\[/, "identifier.quote", "@bracketed_identifier"],
        // System objects tinted whole: sys.foo, information_schema.foo.
        [/\b(?:sys|information_schema)\.\w+/, "support.type"],
        // System variables (@@VERSION) and user variables (@param).
        [/@@?\w+/, "variable.predefined"],
        // Temp tables (#t, ##t, #1 — digits are valid first characters).
        [/##?\w+/, "variable.name"],
        // Numbers: hex first (else 0xFF splits at the 0), dotted floats, then
        // exponent-only floats (1e5 — else it splits into int + identifier),
        // then plain ints.
        [/0[xX][0-9a-fA-F]+/, "number.number.hex"],
        [/\d+\.\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?/, "number.number.float"],
        [/\d+[eE][+-]?\d+/, "number.number.float"],
        [/\d+/, "number.number.int"],
        // Identifiers vs keywords/types/functions — functions FIRST so a word
        // that is both (CONVERT, COALESCE, NULLIF) never double-lists.
        [/[a-z_][\w$]*/, {
          cases: {
            "@functions": "function",
            "@types": "type",
            "@keywords": "keyword",
            "@default": "identifier",
          },
        }],
        // Punctuation and operators.
        [/[;(),.]/, "delimiter"],
        [/[[\]{}()]/, "delimiter.bracket"],
        [/[-+*/%=!<>&|^~]+/, "operator"],
      ],
      block_comment: [
        // Nested block comment: push the same state again.
        [/\/\*/, "comment", "@push"],
        [/\*\//, "comment", "@pop"],
        [/[^/*]+/, "comment"],
        [/./, "comment"],
      ],
      string_single: [
        // Doubled quote escapes ('') — checked BEFORE the closing quote.
        [/''/, "string.escape"],
        [/'/, "string.quote", "@pop"],
        [/[^']+/, "string"],
      ],
      string_double: [
        [/""/, "string.escape"],
        [/"/, "string.quote", "@pop"],
        [/[^"]+/, "string"],
      ],
      bracketed_identifier: [
        // Doubled bracket escapes (]]) — checked BEFORE the closing bracket.
        [/]]/, "identifier.escape"],
        [/\]/, "identifier.quote", "@pop"],
        [/[^]]+/, "identifier"],
      ],
    },
  };
}
