/**
 * Monaco-backed SQL editor pane (docs/ui-design.md, "Editor core").
 *
 * Thin wrapper: all language/theme logic lives in pure modules (tsql.ts,
 * monaco-theme.ts) so this component is the only place touching the real
 * monaco-editor API. The editor is created lazily (dynamic import keeps the
 * heavy bundle out of the initial paint) and survives callback changes via
 * refs — recreating it would lose undo stacks and cursor state.
 *
 * Spec-driven options: minimap OFF, folding on, bracket-pair colorization +
 * guides, column selection, multi-cursor (Monaco default), line highlight,
 * fonts/sizing from the theme's editor variables. Completion providers hook
 * in through `onReady` (Stage E); run/format shortcuts are wired by the
 * workspace (Stage F) on the same instance.
 */

import { useEffect, useRef, useState } from "react";
import type { editor } from "monaco-editor";
import { en as t } from "../i18n/en";
import { Icon } from "../components/icons";
import { analyze } from "./analyze";
import { configureMonacoWorkers } from "./monaco-setup";
import { registerTsqlCompletion } from "./completion";
import { registerTsqlSignatures } from "./signatures";
import { TSQL_LANGUAGE_ID, tsqlLanguage } from "./tsql";
import {
  MONACO_THEME_ID,
  buildEditorOptions,
  buildMonacoTheme,
  domTokenReader,
} from "./monaco-theme";

/** Canonical language id lives in tsql.ts; re-exported for existing callers. */
export { TSQL_LANGUAGE_ID };

/** Language registration is process-global; guard against double register. */
let languageRegistered = false;

/** Test seam — reset the registration guard between tests. */
export function resetLanguageRegistration(): void {
  languageRegistered = false;
}

/**
 * GUI fix (post-v1): Monaco's theme service is GLOBAL — re-defining the
 * active theme swaps in a new theme object, which refreshes every open
 * editor (all lines re-tokenized). An unconditional defineTheme on each
 * editor creation therefore made every OTHER panel's editor flicker when
 * the user switched tabs in one panel (the "two Query Editor panels are not
 * separated" report). The applied theme signature is cached per Monaco
 * module instance; define+set only run when the built theme actually
 * differs from what is already applied.
 */
let appliedThemeKeys = new WeakMap<object, string>();

function applyTheme(monaco: typeof import("monaco-editor"), dark: boolean): void {
  const data = buildMonacoTheme(domTokenReader(), dark);
  const key = JSON.stringify(data);
  if (appliedThemeKeys.get(monaco) === key) return;
  monaco.editor.defineTheme(MONACO_THEME_ID, data);
  monaco.editor.setTheme(MONACO_THEME_ID);
  appliedThemeKeys.set(monaco, key);
}

/** Test seam — forget applied themes so the next mount re-defines. */
export function resetThemeSync(): void {
  appliedThemeKeys = new WeakMap();
}

/**
 * Audit #118 test seam — override the Monaco module loader. The dynamic
 * import is the only real failure point (a failed chunk leaves a blank pane),
 * so tests swap the loader to force it without re-mocking the whole module.
 */
type MonacoModule = typeof import("monaco-editor");
let monacoLoader: (() => Promise<MonacoModule>) | null = null;
export function setMonacoLoader(fn: (() => Promise<MonacoModule>) | null): void {
  monacoLoader = fn;
}
export function resetMonacoLoader(): void {
  monacoLoader = null;
}

export interface SqlEditorProps {
  /** Full text of the tab being edited. */
  value: string;
  /** Fired on every model change with the new full text. */
  onChange(value: string): void;
  /** Resolved theme variant — drives the Monaco base theme (vs-dark/vs). */
  dark: boolean;
  /** R1.8: wrap long lines at the window edge (SSMS "Word wrap"). Undefined
   *  keeps Monaco's own default (on). */
  wordWrap?: boolean;
  /** R1.8: automatic list completion while typing (SSMS "Auto List Members").
   *  Undefined keeps Monaco's own default (on). */
  autoListCompletion?: boolean;
  /** Called once after the editor instance exists (Stage E providers). */
  onReady?(instance: editor.IStandaloneCodeEditor): void;
}

export default function SqlEditor({
  value,
  onChange,
  dark,
  wordWrap,
  autoListCompletion,
  onReady,
}: SqlEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const instanceRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<typeof import("monaco-editor") | null>(null);
  // Audit #118: loading/ready/error state for the lazy import + retry counter
  // (each increment re-runs the create effect).
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [attempt, setAttempt] = useState(0);

  // Latest-callback refs: the editor is created once and must not be
  // recreated when the parent re-renders with new closures. Audit #167: these
  // are latest-value mirrors updated synchronously during render so the async
  // create/import always calls the newest closure — justified refs disables.
  const onChangeRef = useRef(onChange);
  // eslint-disable-next-line react-hooks/refs
  onChangeRef.current = onChange;
  const onReadyRef = useRef(onReady);
  // eslint-disable-next-line react-hooks/refs
  onReadyRef.current = onReady;
  const darkRef = useRef(dark);
  // eslint-disable-next-line react-hooks/refs
  darkRef.current = dark;
  // R1.8: latest-setting mirrors — the create effect reads them at build time,
  // the update effects below re-apply them live on every settings change.
  const wordWrapRef = useRef(wordWrap);
  // eslint-disable-next-line react-hooks/refs
  wordWrapRef.current = wordWrap;
  const autoCompletionRef = useRef(autoListCompletion);
  // eslint-disable-next-line react-hooks/refs
  autoCompletionRef.current = autoListCompletion;
  // Prop value can change between render and the async import resolving.
  const valueRef = useRef(value);
  // eslint-disable-next-line react-hooks/refs
  valueRef.current = value;

  /** Re-define + re-activate the theme from live :root variables — but only
   *  when the built theme actually changed (see appliedThemeKeys). */
  const resyncTheme = (): void => {
    const monaco = monacoRef.current;
    if (!monaco || !instanceRef.current) return;
    applyTheme(monaco, darkRef.current);
  };

  // Create on mount; re-runs on every retry (audit #118).
  useEffect(() => {
    let cancelled = false;
    let observer: MutationObserver | null = null;
    // R1.2: analysis debounce timer — declared in the effect scope so the
    // cleanup closure can clear a pending run after unmount.
    let analysisTimer: ReturnType<typeof setTimeout> | undefined;
    // Audit #167: the create effect is keyed on the retry nonce — the loading
    // flag must be set before the async import so the UI shows the loading
    // state during the fetch (rule text blesses the async pattern; every
    // other setState runs in the async continuation below).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoadState("loading");

    void (async () => {
      try {
        const monaco = monacoLoader
          ? await monacoLoader()
          : await import("monaco-editor");
        if (cancelled || !hostRef.current) return;
        monacoRef.current = monaco;
        configureMonacoWorkers();

        if (!languageRegistered) {
          languageRegistered = true;
          monaco.languages.register({ id: TSQL_LANGUAGE_ID });
          monaco.languages.setMonarchTokensProvider(
            TSQL_LANGUAGE_ID,
            tsqlLanguage(),
          );
          // Stage E: completion + signature help providers — global per
          // language, registered once under the same guard.
          registerTsqlCompletion(monaco);
          registerTsqlSignatures(monaco);
        }

        const readVar = domTokenReader();
        // Define BEFORE create so the theme id resolves at construction —
        // applyTheme skips the global define+set when the theme already
        // matches (no cross-panel refresh flicker on every tab switch).
        applyTheme(monaco, darkRef.current);

        const instance = monaco.editor.create(hostRef.current, {
          value: valueRef.current,
          language: TSQL_LANGUAGE_ID,
          theme: MONACO_THEME_ID,
          automaticLayout: true,
          minimap: { enabled: false },
          folding: true,
          selectOnLineNumbers: true,
          renderLineHighlight: "all",
          bracketPairColorization: { enabled: true },
          guides: { bracketPairs: true, indentation: true },
          columnSelection: true,
          scrollBeyondLastLine: false,
          readOnly: false,
          // R1.8: editor defaults from Settings (undefined = Monaco default).
          ...(wordWrapRef.current !== undefined
            ? { wordWrap: wordWrapRef.current ? ("on" as const) : ("off" as const) }
            : {}),
          ...(autoCompletionRef.current !== undefined
            ? { quickSuggestions: autoCompletionRef.current !== false }
            : {}),
          ...buildEditorOptions(readVar),
        });
        instanceRef.current = instance;

        // R1.2: local code analysis — debounced lexical markers (squiggles)
        // pushed through setModelMarkers; no backend round-trip.
        const runAnalysis = () => {
          const monaco = monacoRef.current;
          const inst = instanceRef.current;
          const model = inst?.getModel();
          if (!monaco || !inst || !model) return;
          const text = inst.getValue();
          const marks = analyze(text).map((m) => {
            const s = model.getPositionAt(m.start);
            const e = model.getPositionAt(Math.min(m.end, text.length));
            return {
              severity:
                m.severity === "error"
                  ? monaco.MarkerSeverity.Error
                  : monaco.MarkerSeverity.Warning,
              message: m.message,
              startLineNumber: s.lineNumber,
              startColumn: s.column,
              endLineNumber: e.lineNumber,
              endColumn: e.column,
            };
          });
          monaco.editor.setModelMarkers(model, "navicator-analysis", marks);
        };
        const scheduleAnalysis = () => {
          if (analysisTimer !== undefined) clearTimeout(analysisTimer);
          analysisTimer = setTimeout(runAnalysis, 200);
        };

        instance.onDidChangeModelContent(() => {
          onChangeRef.current(instance.getValue());
          scheduleAnalysis();
        });
        runAnalysis(); // initial content gets markers too

        // Theme tokens are rewritten on :root by the theme engine — watch and
        // re-sync so syntax colors follow base theme x dark/light live.
        observer = new MutationObserver(resyncTheme);
        observer.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["style"],
        });

        onReadyRef.current?.(instance);
        setLoadState("ready");
      } catch {
        // Audit #118: a failed import (or setup throw) used to be an unhandled
        // rejection leaving a blank pane — show a retryable error instead.
        if (!cancelled) setLoadState("error");
      }
    })();

    return () => {
      cancelled = true;
      if (analysisTimer !== undefined) clearTimeout(analysisTimer);
      observer?.disconnect();
      instanceRef.current?.dispose();
      instanceRef.current = null;
      monacoRef.current = null;
    };
  }, [attempt]);

  // Dark/light variant changed: re-apply the base theme.
  useEffect(() => {
    if (instanceRef.current) resyncTheme();
  }, [dark]);

  // R1.8: settings changes re-apply the editor defaults live — updateOptions
  // keeps the instance (undo stack, cursor, view state) intact; the instance
  // is null until the lazy import resolves, and the create options already
  // reflect the latest settings then.
  useEffect(() => {
    if (wordWrap === undefined) return;
    instanceRef.current?.updateOptions({ wordWrap: wordWrap ? "on" : "off" });
  }, [wordWrap]);

  useEffect(() => {
    if (autoListCompletion === undefined) return;
    instanceRef.current?.updateOptions({ quickSuggestions: autoListCompletion });
  }, [autoListCompletion]);

  // External value change (tab switch/restore): adopt it unless identical,
  // so typing never loops back through the parent.
  useEffect(() => {
    const instance = instanceRef.current;
    if (!instance || value === instance.getValue()) return;
    instance.setValue(value);
  }, [value]);

  return (
    <>
      <div ref={hostRef} className="nv-sql-editor" data-testid="sql-editor-host" />
      {loadState === "loading" && (
        <div className="nv-editor-note" role="status">
          {t.editor.monacoLoading}
        </div>
      )}
      {loadState === "error" && (
        <div className="nv-load-error" role="alert">
          <Icon name="alert" size={12} /> {t.editor.monacoLoadFailed}
          <button
            type="button"
            className="nv-btn sm"
            onClick={() => setAttempt((a) => a + 1)}
          >
            {t.editor.retry}
          </button>
        </div>
      )}
    </>
  );
}
