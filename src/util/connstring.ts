/**
 * Connection-string builder for the status bar copy action (issue I-6).
 * Renders the SELECTED connection as a T-SQL-style connection string —
 * useful for pasting into sqlcmd/SSMS. Pure and defensive: missing host,
 * null instance/database, default port, SQL auth without password and
 * empty app name all degrade to a shorter valid string.
 */

import type { ConnectionSummary } from "../api";

export function connectionString(c: ConnectionSummary): string {
  const cfg = c.config;
  const host = cfg.host || c.host || "";
  let server = host;
  if (cfg.instance) {
    server += `\\${cfg.instance}`;
  } else if (cfg.port !== null && cfg.port !== 1433) {
    // A non-default port only matters without a named instance (SQL Browser).
    server += `,${cfg.port}`;
  }
  const parts: string[] = [`Server=${server}`];
  if (cfg.database) parts.push(`Database=${cfg.database}`);
  if (cfg.auth.mode === "sql") {
    parts.push(`User ID=${cfg.auth.user}`);
    // The password lives in the keyring, never in the summary — omitted.
  }
  parts.push(`Encrypt=${cfg.tls.encrypt ? "true" : "false"}`);
  parts.push(`TrustServerCertificate=${cfg.tls.trust_cert ? "true" : "false"}`);
  if (cfg.query_timeout_secs !== null) parts.push(`Connect Timeout=${cfg.query_timeout_secs}`);
  if (cfg.application_name) parts.push(`Application Name=${cfg.application_name}`);
  return parts.join(";");
}
