/**
 * Monaco worker wiring for Vite (docs/ui-design.md, "Editor core").
 *
 * monaco-editor needs a `MonacoEnvironment.getWorker` factory; without it the
 * editor logs warnings and language services stall. Only the base editor
 * worker is configured — T-SQL is a custom monarch language with no dedicated
 * language-service worker (Stage E registers providers on the main thread).
 *
 * Idempotent: safe to call from every editor mount (StrictMode double-mount,
 * multiple tabs later in Stage C4).
 */

// monaco 0.58 exports map rewrites "./*" -> "./esm/vs/*", so the specifier
// must NOT carry the esm/vs prefix (it would double-nest and fail to resolve).
import EditorWorker from "monaco-editor/editor/editor.worker?worker";

let configured = false;

export function configureMonacoWorkers(): void {
  if (configured) return;
  configured = true;
  const scope = window as unknown as {
    MonacoEnvironment?: { getWorker(id: string, label: string): Worker };
  };
  scope.MonacoEnvironment = {
    getWorker(_id: string, _label: string): Worker {
      return new EditorWorker();
    },
  };
}

/** Test seam: reset the idempotency guard between tests. */
export function resetMonacoWorkers(): void {
  configured = false;
}
