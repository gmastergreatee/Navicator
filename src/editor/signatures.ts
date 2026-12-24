/**
 * T-SQL signature help (M3 Stage E): static parameter shapes for the common
 * built-in functions, pure caret detection (`signatureAt`), and the Monaco
 * glue (`registerTsqlSignatures`, called once under SqlEditor's guard).
 *
 * Detection walks backwards from the cursor to the innermost enclosing "(",
 * reads the identifier before it (whitespace allowed — `COUNT (*)` is valid
 * T-SQL), and counts commas inside the parens for the active parameter.
 * Literals and comments are stripped first (`stripNoise`) so `'a,b'` or
 * `-- a,b` never inflates the count. v1 limits: no nested-paren name recovery
 * beyond the innermost call (an unknown inner function yields null), and
 * cursor-inside-literal handling is best-effort.
 */

import type { languages } from "monaco-editor";
import { TSQL_LANGUAGE_ID } from "./tsql";
import { stripNoise } from "./sqltext";

/** What `signatureAt` returns for a known function at the caret. */
export interface SignatureInfo {
  /** Full signature text, e.g. `DATEADD(datepart, number, date)`. */
  label: string;
  /** Individual parameter labels (Monaco renders/highlights these). */
  parameters: string[];
  /** Zero-based index of the parameter being typed (comma count). */
  activeParameter: number;
}

/** Static shapes for the built-ins worth hinting. Names are upper-case keys;
 *  lookup is case-insensitive. Variadic functions list a trailing "...". */
const SIGNATURES: Record<string, { label: string; parameters: string[] }> = {
  ABS: { label: "ABS ( numeric_expression )", parameters: ["numeric_expression"] },
  CEILING: { label: "CEILING ( numeric_expression )", parameters: ["numeric_expression"] },
  FLOOR: { label: "FLOOR ( numeric_expression )", parameters: ["numeric_expression"] },
  SIGN: { label: "SIGN ( numeric_expression )", parameters: ["numeric_expression"] },
  EXP: { label: "EXP ( float_expression )", parameters: ["float_expression"] },
  LOG: { label: "LOG ( float_expression )", parameters: ["float_expression"] },
  POWER: { label: "POWER ( numeric_expression, y )", parameters: ["numeric_expression", "y"] },
  ROUND: { label: "ROUND ( expression, length )", parameters: ["expression", "length"] },
  SQRT: { label: "SQRT ( float_expression )", parameters: ["float_expression"] },
  DATALENGTH: { label: "DATALENGTH ( expression )", parameters: ["expression"] },
  LEN: { label: "LEN ( string_expression )", parameters: ["string_expression"] },
  CAST: { label: "CAST ( expression AS data_type )", parameters: ["expression", "AS data_type"] },
  TRY_CAST: { label: "TRY_CAST ( expression AS data_type )", parameters: ["expression", "AS data_type"] },
  CONVERT: { label: "CONVERT ( data_type, expression [ , style ] )", parameters: ["data_type", "expression", "style"] },
  TRY_CONVERT: { label: "TRY_CONVERT ( data_type, expression [ , style ] )", parameters: ["data_type", "expression", "style"] },
  ISNULL: { label: "ISNULL ( check_expression, replacement_value )", parameters: ["check_expression", "replacement_value"] },
  COALESCE: { label: "COALESCE ( expression [ ,...n ] )", parameters: ["expression", "..."] },
  NULLIF: { label: "NULLIF ( expression1, expression2 )", parameters: ["expression1", "expression2"] },
  GETDATE: { label: "GETDATE ( )", parameters: [] },
  GETUTCDATE: { label: "GETUTCDATE ( )", parameters: [] },
  NEWID: { label: "NEWID ( )", parameters: [] },
  SYSDATETIME: { label: "SYSDATETIME ( )", parameters: [] },
  USER_NAME: { label: "USER_NAME ( )", parameters: [] },
  DATEADD: { label: "DATEADD ( datepart, number, date )", parameters: ["datepart", "number", "date"] },
  DATEDIFF: { label: "DATEDIFF ( datepart, startdate, enddate )", parameters: ["datepart", "startdate", "enddate"] },
  DATENAME: { label: "DATENAME ( datepart, date )", parameters: ["datepart", "date"] },
  DATEPART: { label: "DATEPART ( datepart, date )", parameters: ["datepart", "date"] },
  DAY: { label: "DAY ( date )", parameters: ["date"] },
  MONTH: { label: "MONTH ( date )", parameters: ["date"] },
  YEAR: { label: "YEAR ( date )", parameters: ["date"] },
  CHARINDEX: { label: "CHARINDEX ( expression1, expression2 [ , start_location ] )", parameters: ["expression1", "expression2", "start_location"] },
  LOWER: { label: "LOWER ( string_expression )", parameters: ["string_expression"] },
  UPPER: { label: "UPPER ( string_expression )", parameters: ["string_expression"] },
  LTRIM: { label: "LTRIM ( character_expression )", parameters: ["character_expression"] },
  RTRIM: { label: "RTRIM ( character_expression )", parameters: ["character_expression"] },
  REVERSE: { label: "REVERSE ( string_value )", parameters: ["string_value"] },
  REPLACE: { label: "REPLACE ( string_expression, string_pattern, string_replacement )", parameters: ["string_expression", "string_pattern", "string_replacement"] },
  STUFF: { label: "STUFF ( expression, start, length, replacement )", parameters: ["expression", "start", "length", "replacement"] },
  SUBSTRING: { label: "SUBSTRING ( expression, start, length )", parameters: ["expression", "start", "length"] },
  STRING_AGG: { label: "STRING_AGG ( expression, delimiter )", parameters: ["expression", "delimiter"] },
  STRING_SPLIT: { label: "STRING_SPLIT ( string, delimiter [ , remove_nulls ] )", parameters: ["string", "delimiter", "remove_nulls"] },
  JSON_VALUE: { label: "JSON_VALUE ( json_expression, json_path )", parameters: ["json_expression", "json_path"] },
  ISJSON: { label: "ISJSON ( json_expression )", parameters: ["json_expression"] },
  OBJECT_ID: { label: "OBJECT_ID ( object_name )", parameters: ["object_name"] },
  COUNT: { label: "COUNT ( { expression | * } )", parameters: ["expression | *"] },
  SUM: { label: "SUM ( ALL | DISTINCT expression )", parameters: ["ALL | DISTINCT expression"] },
  AVG: { label: "AVG ( ALL | DISTINCT expression )", parameters: ["ALL | DISTINCT expression"] },
  MIN: { label: "MIN ( expression )", parameters: ["expression"] },
  MAX: { label: "MAX ( expression )", parameters: ["expression"] },
};

/** Pure caret detection: does `textBeforeCursor` end inside a known call's
 *  parentheses? Returns null for unknown functions or no enclosing paren. */
export function signatureAt(textBeforeCursor: string): SignatureInfo | null {
  const text = stripNoise(textBeforeCursor);
  let depth = 0;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === ")") {
      depth += 1;
    } else if (ch === "(") {
      if (depth === 0) {
        // Enclosing open paren — read the identifier before it.
        let j = i - 1;
        while (j >= 0 && /\s/.test(text[j])) j -= 1;
        const end = j + 1;
        while (j >= 0 && /[\w$]/.test(text[j])) j -= 1;
        const name = text.slice(j + 1, end).toUpperCase();
        const sig = SIGNATURES[name];
        if (sig === undefined) return null;
        // Commas at depth 0 only: commas inside nested parens/brackets belong
        // to the inner call, not to this signature's parameter list
        // (`STUFF(G(a, b), c, ` -> parameter 2, not 3).
        let commas = 0;
        let depth = 0;
        for (let k = i + 1; k < text.length; k += 1) {
          const c = text[k];
          if (c === "(" || c === "[") depth += 1;
          else if (c === ")" || c === "]") depth -= 1;
          else if (c === "," && depth === 0) commas += 1;
        }
        const activeParameter = Math.min(commas, Math.max(sig.parameters.length - 1, 0));
        return { label: sig.label, parameters: [...sig.parameters], activeParameter };
      }
      depth -= 1;
    }
  }
  return null;
}

/** Register the T-SQL signature help provider (once, under SqlEditor's guard).
 *  monaco >=0.46 consumes `SignatureHelpResult` (`{ value, dispose() }`) and
 *  calls dispose on every path — the wrapper below satisfies that contract;
 *  there is nothing to release, so dispose is a no-op. */
export function registerTsqlSignatures(monaco: typeof import("monaco-editor")): void {
  monaco.languages.registerSignatureHelpProvider(TSQL_LANGUAGE_ID, {
    signatureHelpTriggerCharacters: ["(", ","],
    provideSignatureHelp: (model, position) => {
      const textBefore = model.getValue().slice(0, model.getOffsetAt(position));
      const sig = signatureAt(textBefore);
      if (sig === null) return undefined;
      return {
        value: {
          signatures: [
            { label: sig.label, parameters: sig.parameters.map((p) => ({ label: p })) },
          ],
          activeSignature: 0,
          activeParameter: sig.activeParameter,
        },
        dispose() {},
      };
    },
  });
}

/** Exposed for tests/typing only. */
export type SignatureHelpLike = languages.SignatureHelp;
