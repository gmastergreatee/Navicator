/**
 * Wall-clock rendering (audit #94). Log and history rows record WHEN a
 * statement ran (`at_ms` milliseconds, history `started_at` unix seconds);
 * both panels now render it. Today's entries show the time only; older ones
 * gain a locale date prefix so persisted history can be placed in time.
 *
 * `nowMs` is injectable for deterministic tests.
 */
export function fmtTimestamp(ms: number, nowMs: number = Date.now()): string {
  const d = new Date(ms);
  const n = new Date(nowMs);
  const sameDay =
    d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return sameDay ? time : `${d.toLocaleDateString()} ${time}`;
}
