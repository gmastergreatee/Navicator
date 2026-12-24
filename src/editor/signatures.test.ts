// @vitest-environment jsdom
/**
 * Signature-help contract (src/editor/signatures.ts, M3 Stage E). Pins pure
 * caret detection (enclosing-paren walk, comma counting with string literals
 * stripped, clamping, case-insensitivity, whitespace tolerance) and the Monaco
 * glue's `SignatureHelpResult` wrapper shape (monaco >=0.46 consumes
 * `{ value, dispose() }`).
 */

import { beforeEach, describe, expect, it } from "vitest";
import { registerTsqlSignatures, signatureAt } from "./signatures";

describe("signatureAt — pure detection", () => {
  it("detects a known function and counts the active parameter", () => {
    const sig = signatureAt("SELECT DATEADD(day, ");
    expect(sig?.label).toBe("DATEADD ( datepart, number, date )");
    expect(sig?.parameters).toEqual(["datepart", "number", "date"]);
    expect(sig?.activeParameter).toBe(1);
  });

  it("is case-insensitive on the function name", () => {
    expect(signatureAt("dateadd(day, ")?.activeParameter).toBe(1);
  });

  it("tolerates whitespace between name and paren (COUNT (*))", () => {
    const sig = signatureAt("SELECT COUNT (*");
    expect(sig?.label).toBe("COUNT ( { expression | * } )");
    expect(sig?.activeParameter).toBe(0);
  });

  it("finds the INNERMOST enclosing call, not the outer one", () => {
    const sig = signatureAt("SELECT ABS(LEN(x");
    expect(sig?.label).toBe("LEN ( string_expression )");
    expect(sig?.activeParameter).toBe(0);
  });

  it("does not fire when the caret is past the closing paren", () => {
    expect(signatureAt("LEN('a,b')")).toBeNull();
    expect(signatureAt("SELECT 1")).toBeNull();
    expect(signatureAt("")).toBeNull();
  });

  it("returns null for unknown functions", () => {
    expect(signatureAt("MY_FUNC(a, ")).toBeNull();
  });

  it("string-literal commas do not inflate the parameter count", () => {
    // Without stripping this would read 2 commas -> activeParameter 2.
    const sig = signatureAt("DATEADD(day, 'a,b'");
    expect(sig?.activeParameter).toBe(1);
  });

  it("clamps beyond the last declared parameter (variadic tail)", () => {
    const sig = signatureAt("COALESCE(a, b, c, d, ");
    expect(sig?.parameters).toEqual(["expression", "..."]);
    expect(sig?.activeParameter).toBe(1);
  });

  it("zero-parameter functions report parameter 0 without crashing", () => {
    const sig = signatureAt("GETDATE(");
    expect(sig?.label).toBe("GETDATE ( )");
    expect(sig?.parameters).toEqual([]);
    expect(sig?.activeParameter).toBe(0);
  });

  it("handles nested parens inside arguments", () => {
    const sig = signatureAt("ISNULL(CAST(x AS int), ");
    expect(sig?.label).toBe("ISNULL ( check_expression, replacement_value )");
    expect(sig?.activeParameter).toBe(1);
  });

  it("commas inside closed nested parens do not inflate the count", () => {
    // STUFF takes 4 parameters. The comma inside G(a, b) sits at depth 1;
    // only the two real separators count -> caret is on parameter 2.
    const sig = signatureAt("STUFF(G(a, b), c, ");
    expect(sig?.label).toContain("STUFF");
    expect(sig?.activeParameter).toBe(2);
  });

  it("an unknown innermost call yields null — no fallback to the outer one", () => {
    // Documented v1 limit: detection stops at the innermost enclosing paren.
    expect(signatureAt("SELECT ABS(MY_FUNC(x")).toBeNull();
  });

  it("comment commas do not inflate the parameter count", () => {
    // Without comment stripping this would read 2 commas -> activeParameter 2.
    const sig = signatureAt("DATEADD(day, -- a,b\n");
    expect(sig?.activeParameter).toBe(1);
  });

  it("a phantom ) inside a comment does not break paren depth", () => {
    // The caret is inside the still-open ABS(...) — must still report it.
    const sig = signatureAt("SELECT ABS(LEN(x) -- )\n");
    expect(sig?.label).toBe("ABS ( numeric_expression )");
    expect(sig?.activeParameter).toBe(0);
  });

  it("an unclosed call with a commented-out ) is still detected", () => {
    const sig = signatureAt("LEN(x -- )\n");
    expect(sig?.label).toBe("LEN ( string_expression )");
    expect(sig?.activeParameter).toBe(0);
  });

  it("caret inside an unbalanced literal: best-effort, clamped, no crash", () => {
    const sig = signatureAt("LEN('a,b");
    expect(sig?.label).toBe("LEN ( string_expression )");
    expect(sig?.activeParameter).toBe(0); // comma clamped to the last parameter
  });

  it("zero-parameter function with commas clamps without crashing", () => {
    const sig = signatureAt("GETDATE(a, b,");
    expect(sig?.parameters).toEqual([]);
    expect(sig?.activeParameter).toBe(0); // Math.max(len-1, 0) guard
  });
});

// --- Monaco glue ---------------------------------------------------------------

interface FakeSigProvider {
  signatureHelpTriggerCharacters?: string[];
  provideSignatureHelp: (model: unknown, position: unknown) =>
    | undefined
    | {
        value: {
          signatures: Array<{ label: string; parameters: Array<{ label: string }> }>;
          activeSignature: number;
          activeParameter: number;
        };
        dispose(): void;
      };
}

let capturedSigProvider!: FakeSigProvider;

const fakeMonaco = {
  languages: {
    registerSignatureHelpProvider: (_id: string, provider: FakeSigProvider) => {
      capturedSigProvider = provider;
    },
  },
} as unknown as typeof import("monaco-editor");

async function help(text: string) {
  return capturedSigProvider.provideSignatureHelp(
    { getValue: () => text, getOffsetAt: () => text.length } as never,
    { lineNumber: 1, column: text.length + 1 } as never,
  );
}

describe("signature provider glue", () => {
  beforeEach(() => {
    registerTsqlSignatures(fakeMonaco);
  });

  it("registers with ( and , trigger characters", () => {
    expect(capturedSigProvider.signatureHelpTriggerCharacters).toEqual([
      "(",
      ",",
    ]);
  });

  it("returns a SignatureHelpResult wrapper with a working dispose", async () => {
    const result = await help("DATEADD(day, ");
    expect(result?.value.signatures[0].label).toBe(
      "DATEADD ( datepart, number, date )",
    );
    expect(result?.value.signatures[0].parameters).toEqual([
      { label: "datepart" },
      { label: "number" },
      { label: "date" },
    ]);
    expect(result?.value.activeSignature).toBe(0);
    expect(result?.value.activeParameter).toBe(1);
    expect(typeof result?.dispose).toBe("function");
    expect(() => result?.dispose()).not.toThrow();
  });

  it("returns undefined outside a known call", async () => {
    expect(await help("SELECT ")).toBeUndefined();
  });
});
