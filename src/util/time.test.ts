// @vitest-environment node
/**
 * fmtTimestamp contract (audit #94): same-day entries render as a bare
 * locale time; older entries gain the locale date prefix. Deterministic via
 * the injected `nowMs`.
 */
import { describe, expect, it } from "vitest";
import { fmtTimestamp } from "./time";

const at = (y: number, mo: number, d: number, h: number, mi: number, s: number): number =>
  new Date(y, mo, d, h, mi, s).getTime();

describe("fmtTimestamp", () => {
  it("renders today's entries as a bare time (no date)", () => {
    const ts = at(2026, 11, 26, 14, 5, 30);
    const now = at(2026, 11, 26, 9, 0, 0);
    expect(fmtTimestamp(ts, now)).toBe(
      new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    );
    expect(fmtTimestamp(ts, now)).not.toContain("/");
  });

  it("prefixes older entries with the locale date", () => {
    const ts = at(2024, 4, 2, 8, 1, 5);
    const now = at(2026, 11, 26, 9, 0, 0);
    const out = fmtTimestamp(ts, now);
    expect(out).toBe(
      `${new Date(ts).toLocaleDateString()} ${new Date(ts).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })}`,
    );
    expect(out).toContain(new Date(ts).toLocaleDateString());
  });

  it("treats the day boundary strictly (yesterday is not today)", () => {
    const ts = at(2026, 11, 25, 23, 59, 59);
    const now = at(2026, 11, 26, 0, 0, 1);
    expect(fmtTimestamp(ts, now)).toContain(new Date(ts).toLocaleDateString());
  });

  it("handles the epoch and millisecond-scale inputs", () => {
    // Epoch renders without throwing; history seconds are multiplied by the
    // caller, so this only pins the raw-ms path.
    expect(typeof fmtTimestamp(0, at(2026, 11, 26, 12, 0, 0))).toBe("string");
    expect(fmtTimestamp(1_700_000_000_000, at(2026, 11, 26, 12, 0, 0))).toContain("2023");
  });
});
