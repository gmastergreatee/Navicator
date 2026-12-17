/**
 * Ambient shim for the `vitest` module.
 *
 * The npm registry was unreachable when M1's tests were written
 * (docs/internet-retry-log.md #2), so `vitest` itself is not installed
 * yet. This file lets `tsc --noEmit` typecheck the test suite against the
 * API subset the tests use. DELETE this file and rely on the real vitest
 * types once `npm install -D vitest` succeeds (retry log entry #2).
 */
declare module "vitest" {
  export function describe(name: string, fn: () => void): void;
  export function it(name: string, fn: () => void | Promise<void>): void;
  export function beforeEach(fn: () => void | Promise<void>): void;
  export function afterEach(fn: () => void | Promise<void>): void;

  export interface Assertion {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toBeDefined(): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toContain(item: unknown): void;
    toHaveLength(n: number): void;
    toThrow(expected?: unknown): void;
    not: Assertion;
    resolves: Assertion;
    rejects: Assertion;
  }

  export interface ExpectStatic {
    (actual: unknown): Assertion;
  }
  export const expect: ExpectStatic;

  export interface MockFunction {
    (...args: any[]): any;
    mockImplementation(fn: (...args: any[]) => any): MockFunction;
    mockResolvedValue(value: unknown): MockFunction;
    mockRejectedValue(value: unknown): MockFunction;
    mockClear(): void;
    mockReset(): void;
    mock: { calls: any[][] };
  }

  export interface VitestUtils {
    fn: {
      (): MockFunction;
      (impl: (...args: any[]) => any): MockFunction;
    };
    mock: (path: string, factory?: () => any) => void;
    hoisted<T>(fn: () => T): T;
  }
  export const vi: VitestUtils;
}