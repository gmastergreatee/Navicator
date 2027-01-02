/**
 * Connection-string builder tests (src/util/connstring.ts): host/instance/
 * port rules, auth modes, TLS flags and the adversarial edges (missing host,
 * null database, default port, empty app name, SQL auth without password).
 */

import { describe, expect, it } from "vitest";

import { connectionString } from "./connstring";
import type { ConnectionSummary, MssqlConfig } from "../api";

function cfg(overrides: Partial<MssqlConfig> = {}): MssqlConfig {
  return {
    engine: "mssql",
    version: 1,
    host: "localhost",
    port: null,
    instance: null,
    database: null,
    auth: { mode: "windows" },
    tls: { encrypt: true, trust_cert: true, ca_file: null },
    transport: { kind: "tcp" },
    query_timeout_secs: null,
    application_name: "Navicator",
    ...overrides,
  };
}

function summary(config: MssqlConfig): ConnectionSummary {
  return {
    id: "c1",
    name: "Test",
    engine: "mssql",
    host: config.host,
    port: config.port,
    database: config.database,
    user: null,
    auth_mode: config.auth.mode,
    tls: config.tls.encrypt,
    color: null,
    note: null,
    has_password: false,
    group_id: null,
    created_at: 0,
    updated_at: 0,
    config,
  };
}

describe("connectionString", () => {
  it("plain host with TLS flags and app name", () => {
    expect(connectionString(summary(cfg()))).toBe(
      "Server=localhost;Encrypt=true;TrustServerCertificate=true;Application Name=Navicator",
    );
  });

  it("named instance uses backslash and suppresses the port", () => {
    const s = connectionString(summary(cfg({ instance: "SQLEXPRESS", port: 1433 })));
    expect(s).toContain("Server=localhost\\SQLEXPRESS;");
    expect(s).not.toContain(",");
  });

  it("non-default port appends ,port when there is no instance", () => {
    expect(connectionString(summary(cfg({ port: 14333 })))).toContain("Server=localhost,14333;");
  });

  it("default port 1433 is omitted", () => {
    expect(connectionString(summary(cfg({ port: 1433 })))).toContain("Server=localhost;");
  });

  it("database, SQL user and timeout appear when set", () => {
    const s = connectionString(
      summary(
        cfg({
          database: "MyDb",
          auth: { mode: "sql", user: "sa", password: "secret" },
          query_timeout_secs: 30,
        }),
      ),
    );
    expect(s).toContain("Database=MyDb;");
    expect(s).toContain("User ID=sa;");
    expect(s).not.toContain("secret"); // password never leaks into the string
    expect(s).toContain("Connect Timeout=30;");
  });

  it("empty host degrades to an empty Server= without throwing", () => {
    const s = connectionString(summary(cfg({ host: "", database: null })));
    expect(s.startsWith("Server=;")).toBe(true);
  });

  it("TLS false renders false flags", () => {
    const s = connectionString(
      summary(cfg({ tls: { encrypt: false, trust_cert: false, ca_file: null } })),
    );
    expect(s).toContain("Encrypt=false;TrustServerCertificate=false;");
  });

  it("empty application name is omitted", () => {
    const s = connectionString(summary(cfg({ application_name: "" })));
    expect(s).not.toContain("Application Name");
  });
});
