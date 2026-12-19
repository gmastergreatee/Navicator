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

import { useEffect, useRef } from "react";
import type { editor } from "monaco-editor";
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

export interface SqlEditorProps {
  /** Full text of the tab being edited. */
  value: string;
  /** Fired on every model change with the new full text. */
  onChange(value: string): void;
  /** Resolved theme variant — drives the Monaco base theme (vs-dark/vs). */
  dark: boolean;
  /** Called once after the editor instance exists (Stage E providers). */
  onReady?(instance: editor.IStandaloneCodeEditor): void;
}

export default function SqlEditor({ value, onChange, dark, onReady }: SqlEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const instanceRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<typeof import("monaco-editor") | null>(null);

  // Latest-callback refs: the editor is created once and must not be
  // recreated when the parent re-renders with new closures.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const darkRef = useRef(dark);
  darkRef.current = dark;
  // Prop value can change between render and the async import resolving.
  const valueRef = useRef(value);
  valueRef.current = value;

  /** Re-define + re-activate the theme from live :root variables. */
  const resyncTheme = (): void => {
    const monaco = monacoRef.current;
    if (!monaco || !instanceRef.current) return;
    monaco.editor.defineTheme(
      MONACO_THEME_ID,
      buildMonacoTheme(domTokenReader(), darkRef.current),
    );
    monaco.editor.setTheme(MONACO_THEME_ID);
  };

  // Create once on mount.
  useEffect(() => {
    let cancelled = false;
    let observer: MutationObserver | null = null;

    void (async () => {
      const monaco = await import("monaco-editor");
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
      // Define BEFORE create so the theme id resolves at construction.
      monaco.editor.defineTheme(
        MONACO_THEME_ID,
        buildMonacoTheme(readVar, darkRef.current),
      );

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
        ...buildEditorOptions(readVar),
      });
      instanceRef.current = instance;

      instance.onDidChangeModelContent(() => {
        onChangeRef.current(instance.getValue());
      });

      // Theme tokens are rewritten on :root by the theme engine — watch and
      // re-sync so syntax colors follow base theme x dark/light live.
      observer = new MutationObserver(resyncTheme);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["style"],
      });

      onReadyRef.current?.(instance);
    })();

    return () => {
      cancelled = true;
      observer?.disconnect();
      instanceRef.current?.dispose();
      instanceRef.current = null;
      monacoRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Dark/light variant changed: re-apply the base theme.
  useEffect(() => {
    if (instanceRef.current) resyncTheme();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dark]);

  // External value change (tab switch/restore): adopt it unless identical,
  // so typing never loops back through the parent.
  useEffect(() => {
    const instance = instanceRef.current;
    if (!instance || value === instance.getValue()) return;
    instance.setValue(value);
  }, [value]);

  return <div ref={hostRef} className="nv-sql-editor" data-testid="sql-editor-host" />;
}