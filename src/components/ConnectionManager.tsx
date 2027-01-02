/**
 * Connection manager: a large centered modal popup (user directive,
 * 2026-12-20) holding the full engine form. Dialogs for Settings and
 * connection management are deliberate; the no-modal-storms principle still
 * governs every other surface. M1 ships the SQL Server form end to end —
 * host/port/instance,
 * auth mode, TLS group, transport, timeouts, color tag, note — plus Test
 * (unsaved config), Save, and Delete-with-confirm.
 */

import { useMemo, useRef, useState } from "react";
import {
  CONFIG_SCHEMA_VERSION,
  type ConnectTest,
  type MssqlConfig,
  type SaveConnectionRequest,
} from "../api";
import { en as t } from "../i18n/en";
import {
  deleteConnection,
  saveConnection,
  testConfig,
  useApp,
  requestCloseManager,
} from "../state/store";
import { Icon } from "./icons";
import { useEnterMotion, useOverlayClose } from "./overlay-motion";
import { trapTab, useRestoreFocus } from "../util/focus";

const DEFAULT_CONFIG: MssqlConfig = {
  engine: "mssql",
  version: CONFIG_SCHEMA_VERSION,
  host: "",
  port: null,
  instance: null,
  database: null,
  auth: { mode: "windows" },
  tls: { encrypt: true, trust_cert: true, ca_file: null },
  transport: { kind: "tcp" },
  query_timeout_secs: null,
  application_name: "Navicator",
};

const COLOR_PRESETS = [
  "#4f8cff", "#3fb950", "#d29922", "#f85149",
  "#a371f7", "#30c7dd", "#e8a33d", "#8b949e",
];

/**
 * Per-engine field presets (issue I-5): applied when the engine selection
 * changes, so switching engines pre-fills the fields that engine expects —
 * SQL Server defaults to Windows auth + TLS, Postgres to SSL on its default
 * port. Unknown engines fall through to no preset fields (the form keeps its
 * current values); the registry drives which engines appear in the selector.
 */
const ENGINE_PRESETS: Record<string, Partial<FormState>> = {
  mssql: {
    authMode: "windows",
    transport: "tcp",
    encrypt: true,
    trustCert: true,
    applicationName: "Navicator",
  },
  postgres: {
    authMode: "sql",
    transport: "tcp",
    encrypt: true,
    trustCert: true,
    applicationName: "Navicator",
    port: "5432",
  },
};

interface FormState {
  engine: string;
  name: string;
  /** Group id; "" means ungrouped (R3.1 server groups). */
  group: string;
  host: string;
  port: string;
  instance: string;
  database: string;
  authMode: "sql" | "windows";
  user: string;
  password: string;
  encrypt: boolean;
  trustCert: boolean;
  caFile: string;
  transport: "tcp" | "named_pipe";
  queryTimeout: string;
  applicationName: string;
  color: string;
  note: string;
}

function configToForm(config: MssqlConfig): FormState {
  const auth = config.auth;
  return {
    engine: config.engine,
    name: "",
    group: "",
    host: config.host,
    port: config.port === null ? "" : String(config.port),
    instance: config.instance ?? "",
    database: config.database ?? "",
    authMode: auth.mode,
    // Never pre-fill the password: empty means "keep the stored secret".
    user: auth.mode === "sql" ? auth.user : "",
    password: "",
    encrypt: config.tls.encrypt,
    trustCert: config.tls.trust_cert,
    caFile: config.tls.ca_file ?? "",
    transport: config.transport.kind,
    queryTimeout:
      config.query_timeout_secs === null ? "" : String(config.query_timeout_secs),
    applicationName: config.application_name,
    color: "",
    note: "",
  };
}

function formToConfig(f: FormState): MssqlConfig {
  const port = f.port.trim() === "" ? null : Number(f.port);
  const timeout = f.queryTimeout.trim() === "" ? null : Number(f.queryTimeout);
  return {
    engine: "mssql",
    version: CONFIG_SCHEMA_VERSION,
    host: f.host.trim(),
    // GUI fix #18: serde wants u16/u64 — a decimal that slipped past
    // validation would fail deserialization, so coerce to integer-or-null.
    port: port !== null && Number.isInteger(port) ? port : null,
    instance: f.instance.trim() === "" ? null : f.instance.trim(),
    database: f.database.trim() === "" ? null : f.database.trim(),
    auth:
      f.authMode === "sql"
        ? { mode: "sql", user: f.user.trim(), password: f.password }
        : { mode: "windows" },
    tls: {
      encrypt: f.encrypt,
      trust_cert: f.trustCert,
      ca_file: f.caFile.trim() === "" ? null : f.caFile.trim(),
    },
    transport: { kind: f.transport },
    query_timeout_secs: timeout !== null && Number.isInteger(timeout) ? timeout : null,
    application_name: f.applicationName.trim() === "" ? "Navicator" : f.applicationName.trim(),
  };
}

/** Client-side pre-validation; the backend still validates authoritatively. */
function localErrors(f: FormState): string[] {
  const errs: string[] = [];
  if (f.name.trim() === "") errs.push(t.form.name);
  if (f.host.trim() === "") errs.push(t.form.host);
  if (f.authMode === "sql" && f.user.trim() === "") errs.push(t.form.user);
  // GUI fix #18: ports/timeouts are integers on the wire (u16/u64) — a
  // decimal like "1433.5" must fail here, not at serde deserialization.
  if (
    f.port.trim() !== "" &&
    !(Number.isInteger(Number(f.port)) && Number(f.port) >= 1 && Number(f.port) <= 65535)
  ) {
    errs.push(t.form.port);
  }
  if (f.queryTimeout.trim() !== "" && !(Number.isInteger(Number(f.queryTimeout)) && Number(f.queryTimeout) > 0)) {
    errs.push(t.form.queryTimeout);
  }
  return errs;
}

export default function ConnectionManager({ onClose }: { onClose: () => void }) {
  const state = useApp();
  const editing = state.connections.find((c) => c.id === state.editingId) ?? null;
  // Audit #85 (Navicat parity): Duplicate clones the current form into a NEW
  // connection. While duplicating, every "editing" affordance (title, delete,
  // Save target id) behaves like a new-connection form.
  const [duplicating, setDuplicating] = useState(false);
  const effectiveEditing = duplicating ? null : editing;
  // Store-driven exit phase: scrim click / Escape call requestCloseManager,
  // which keeps the overlay mounted while its exit animation plays; onClose
  // fires when the animation ends (or after the fallback timeout). Saving
  // skips the exit entirely — the store hard-closes on success.
  const { onAnimationEnd } = useOverlayClose(state.managerClosing, onClose);
  const requestClose = requestCloseManager;
  const partyEnter = useEnterMotion();

  const initial = useMemo<FormState>(() => {
    const base = configToForm(editing ? (editing.config as MssqlConfig) : DEFAULT_CONFIG);
    return editing
      ? {
          ...base,
          name: editing.name,
          color: editing.color ?? "",
          note: editing.note ?? "",
          group: editing.group_id ?? "",
        }
      : base;
    // Audit #154: state.editingId is listed on purpose even though the body
    // only reads `editing` (derived from it). Re-targeting to an id ABSENT
    // from the connections list leaves `editing` null either way — without
    // the id the memo would not re-run and the form (plus the test-on-save
    // checkbox) would keep the previous target's state. state.connections
    // stays OUT on purpose too: the post-save refresh must not clear a
    // shown test result.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.editingId, editing]);

  const [form, setForm] = useState<FormState>(initial);
  const [errors, setErrors] = useState<string[]>([]);
  const [testResult, setTestResult] = useState<ConnectTest | string | null>(null);
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // GUI fix #27: reveal/hide the stored password in the form.
  const [showPassword, setShowPassword] = useState(false);
  // I-5: when set, Save runs the connection test first and aborts on failure.
  const [testOnSave, setTestOnSave] = useState(false);

  // Audit #159: the retarget reset moved from a [initial] effect to the
  // render-time "adjust state while rendering" pattern — React re-renders
  // immediately with the fresh values instead of painting the old form and
  // cascading an effect render after commit. Identity compare on the memo:
  // a re-target produces a new object; a stable memo never resets.
  const [appliedInitial, setAppliedInitial] = useState(initial);
  if (appliedInitial !== initial) {
    setAppliedInitial(initial);
    setForm(initial);
    setErrors([]);
    setTestResult(null);
    setConfirmDelete(false);
    setTestOnSave(false);
    setDuplicating(false);
  }

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  /** Shared wire payload for Test and Save (identical shape by contract). */
  function formRequest(): SaveConnectionRequest {
    return {
      id: duplicating || !effectiveEditing ? null : effectiveEditing.id,
      name: form.name.trim() || t.form.unsavedName,
      config: formToConfig(form),
      password: form.password === "" ? null : form.password,
      color: form.color || null,
      note: form.note || null,
      // R3.1: only offer groups that still exist; a stale selection saves as
      // ungrouped rather than tripping the backend's group validation.
      group_id: state.groups.some((g) => g.id === form.group) ? form.group : null,
    };
  }

  async function runTest() {
    setBusy("test");
    setTestResult(null);
    try {
      setTestResult(await testConfig(formRequest()));
    } catch (e) {
      setTestResult(typeof e === "string" ? e : e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function runSave() {
    const errs = localErrors(form);
    setErrors(errs);
    if (errs.length > 0) return;
    setBusy("save");
    try {
      if (testOnSave) {
        // Test-on-save: a failing test blocks the save and surfaces the error.
        try {
          setTestResult(await testConfig(formRequest()));
        } catch (e) {
          setTestResult(typeof e === "string" ? e : e instanceof Error ? e.message : String(e));
          setBusy(null);
          return;
        }
      }
      await saveConnection(formRequest());
      // Store closes the manager on success.
    } catch (e) {
      setErrors([typeof e === "string" ? e : e instanceof Error ? e.message : String(e)]);
      setBusy(null);
    }
  }

  const engines = state.engines;

  // Audit #82/#83: Tab stays inside the card; focus returns to the trigger.
  const cardRef = useRef<HTMLDivElement>(null);
  useRestoreFocus();

  return (
    <div
      className="nv-overlay nv-modal-overlay"
      data-closing={state.managerClosing ? "" : undefined}
      onClick={requestClose}
      onKeyDown={(e) => trapTab(e, cardRef.current)}
      onAnimationEnd={onAnimationEnd}
    >
      <div
        ref={cardRef}
        className="nv-modal-card"
        data-enter={partyEnter ? "party" : undefined}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={effectiveEditing ? t.connections.edit : t.connections.add}
      >
        <header className="nv-slide-head">
          <h2>{effectiveEditing ? t.connections.edit : t.connections.add}</h2>
          <button className="nv-icon-btn" onClick={requestClose} aria-label={t.settings.close}>
            <Icon name="x" />
          </button>
        </header>

        <div className="nv-slide-body">
          <label className="nv-field">
            <span>{t.form.name}</span>
            <input value={form.name} onChange={(e) => set("name", e.currentTarget.value)} autoFocus />
          </label>

          <label className="nv-field">
            <span>{t.form.engine}</span>
            <select
              value={form.engine}
              onChange={(e) => {
                const engine = e.currentTarget.value;
                // Apply the per-engine field preset on top of the current form.
                setForm((prev) => ({ ...prev, engine, ...ENGINE_PRESETS[engine] }));
              }}
              title={engines.map((e) => e.display_name).join(", ")}
            >
              {engines.length > 0
                ? engines.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.display_name}
                    </option>
                  ))
                : <option value="mssql">{t.form.engineFallback}</option>}
            </select>
          </label>

          {/* R3.1 (#21): server group assignment. Options come from the store's
              group list; "" = ungrouped. A stale group_id (group deleted while
              the manager was open) displays as ungrouped. */}
          <label className="nv-field">
            <span>{t.connections.group}</span>
            <select
              value={state.groups.some((g) => g.id === form.group) ? form.group : ""}
              onChange={(e) => set("group", e.currentTarget.value)}
            >
              <option value="">{t.connections.groupNone}</option>
              {state.groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>

          <div className="nv-field-row">
            <label className="nv-field">
              <span>{t.form.host}</span>
              <input value={form.host} onChange={(e) => set("host", e.currentTarget.value)} />
            </label>
            <label className="nv-field">
              <span>{t.form.port}</span>
              <input
                value={form.port}
                onChange={(e) => set("port", e.currentTarget.value)}
                placeholder={t.form.portPlaceholder}
                inputMode="numeric"
              />
            </label>
          </div>

          <div className="nv-field-row">
            <label className="nv-field">
              <span>{t.form.instance}</span>
              <input
                value={form.instance}
                onChange={(e) => set("instance", e.currentTarget.value)}
                placeholder={t.form.instancePlaceholder}
              />
            </label>
            <label className="nv-field">
              <span>{t.form.database}</span>
              <input
                value={form.database}
                onChange={(e) => set("database", e.currentTarget.value)}
                placeholder={t.form.databasePlaceholder}
              />
            </label>
          </div>

          <fieldset className="nv-fieldset">
            <legend>{t.form.auth}</legend>
            <label>
              <input
                type="radio"
                name="auth"
                checked={form.authMode === "windows"}
                onChange={() => set("authMode", "windows")}
              />{" "}
              {t.form.authWindows}
            </label>
            <label>
              <input
                type="radio"
                name="auth"
                checked={form.authMode === "sql"}
                onChange={() => set("authMode", "sql")}
              />{" "}
              {t.form.authSql}
            </label>

            {form.authMode === "sql" && (
              <>
                <label className="nv-field">
                  <span>{t.form.user}</span>
                  <input value={form.user} onChange={(e) => set("user", e.currentTarget.value)} />
                </label>
                <label className="nv-field">
                  <span>{t.form.password}</span>
                  <span className="nv-password-row">
                    <input
                      type={showPassword ? "text" : "password"}
                      value={form.password}
                      onChange={(e) => set("password", e.currentTarget.value)}
                      placeholder={t.form.passwordPlaceholder}
                      autoComplete="off"
                    />
                    <button
                      type="button"
                      className="nv-icon-btn"
                      title={showPassword ? t.form.hidePassword : t.form.showPassword}
                      aria-label={showPassword ? t.form.hidePassword : t.form.showPassword}
                      aria-pressed={showPassword}
                      onClick={() => setShowPassword((v) => !v)}
                    >
                      👁
                    </button>
                  </span>
                </label>
              </>
            )}
          </fieldset>

          <fieldset className="nv-fieldset">
            <legend>{t.form.tls}</legend>
            <label>
              <input
                type="checkbox"
                checked={form.encrypt}
                onChange={(e) => set("encrypt", e.currentTarget.checked)}
              />{" "}
              {t.form.encrypt}
            </label>
            <label>
              <input
                type="checkbox"
                checked={form.trustCert}
                onChange={(e) => set("trustCert", e.currentTarget.checked)}
              />{" "}
              {t.form.trustCert}
            </label>
            <p className="nv-hint">{t.form.trustCertHint}</p>
            {form.encrypt && (
              <label className="nv-field">
                <span>{t.form.caFile}</span>
                <input value={form.caFile} onChange={(e) => set("caFile", e.currentTarget.value)} />
              </label>
            )}
          </fieldset>

          <div className="nv-field-row">
            <fieldset className="nv-fieldset">
              <legend>{t.form.transport}</legend>
              <label>
                <input
                  type="radio"
                  name="transport"
                  checked={form.transport === "tcp"}
                  onChange={() => set("transport", "tcp")}
                />{" "}
                {t.form.tcp}
              </label>
              <label>
                <input
                  type="radio"
                  name="transport"
                  checked={form.transport === "named_pipe"}
                  onChange={() => set("transport", "named_pipe")}
                />{" "}
                {t.form.namedPipe}
              </label>
            </fieldset>
            <label className="nv-field">
              <span>{t.form.queryTimeout}</span>
              <input
                value={form.queryTimeout}
                onChange={(e) => set("queryTimeout", e.currentTarget.value)}
                inputMode="numeric"
              />
              <span className="nv-hint">{t.form.queryTimeoutHint}</span>
            </label>
          </div>

          <label className="nv-field">
            <span>{t.form.applicationName}</span>
            <input
              value={form.applicationName}
              onChange={(e) => set("applicationName", e.currentTarget.value)}
            />
          </label>

          <fieldset className="nv-fieldset">
            <legend>{t.connections.color}</legend>
            <div className="nv-color-row">
              {COLOR_PRESETS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={form.color === c ? "nv-color-swatch selected" : "nv-color-swatch"}
                  style={{ background: c }}
                  onClick={() => set("color", c)}
                  aria-label={c}
                />
              ))}
              <input
                type="color"
                value={form.color || "#4f8cff"}
                onChange={(e) => set("color", e.currentTarget.value)}
                aria-label={t.connections.color}
              />
            </div>
          </fieldset>

          <label className="nv-field">
            <span>{t.connections.note}</span>
            <textarea
              value={form.note}
              onChange={(e) => set("note", e.currentTarget.value)}
              rows={2}
            />
          </label>

          {errors.length > 0 && (
            <div className="nv-conn-result err">
              <Icon name="alert" size={12} /> {errors.join(" · ")}
            </div>
          )}

          {typeof testResult === "object" && testResult !== null && (
            <div className="nv-conn-result ok">
              <Icon name="check" size={12} /> {testResult.server_version} ·{" "}
              {testResult.latency_ms}ms
            </div>
          )}
          {typeof testResult === "string" && (
            <div className="nv-conn-result err">
              <Icon name="alert" size={12} /> {testResult}
            </div>
          )}
        </div>

        <footer className="nv-slide-foot">
          {effectiveEditing && (
            <div className="nv-confirm inline">
              {/* Audit #85: Navicat-parity Duplicate — clones the form into a
                  new connection ("name (copy)"), switching Save to a create. */}
              <button
                className="nv-btn sm"
                onClick={() => {
                  set("name", form.name.trim() === "" ? form.name : `${form.name.trim()} (copy)`);
                  setDuplicating(true);
                }}
              >
                <Icon name="copy" size={12} /> {t.connections.duplicate}
              </button>
              {confirmDelete ? (
                <>
                  <span>{t.connections.deleteConfirm}</span>
                  <button
                    className="nv-btn danger sm"
                    onClick={() => {
                      // Audit #116: a failed delete surfaces in the error list
                      // (it was an unhandled rejection — the dialog stayed open
                      // with no feedback and the confirm stayed armed).
                      void deleteConnection(effectiveEditing.id)
                        .then(requestClose)
                        .catch((e) =>
                          setErrors([
                            typeof e === "string" ? e : e instanceof Error ? e.message : String(e),
                          ]),
                        );
                    }}
                  >
                    {t.connections.delete}
                  </button>
                </>
              ) : (
                <button className="nv-btn danger sm" onClick={() => setConfirmDelete(true)}>
                  <Icon name="trash" size={12} /> {t.connections.delete}
                </button>
              )}
            </div>
          )}
          <label className="nv-test-save">
            <input
              type="checkbox"
              checked={testOnSave}
              onChange={(e) => setTestOnSave(e.currentTarget.checked)}
            />{" "}
            {t.connections.testOnSave}
          </label>
          <div className="nv-slide-foot-actions">
            <button className="nv-btn" onClick={() => void runTest()} disabled={busy !== null}>
              <Icon name="play" /> {busy === "test" ? t.connections.testing : t.connections.test}
            </button>
            <button className="nv-btn primary" onClick={() => void runSave()} disabled={busy !== null}>
              <Icon name="check" /> {busy === "save" ? "…" : t.connections.save}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
