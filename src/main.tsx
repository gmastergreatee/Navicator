import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import PanelWindowHost from "./components/PanelWindowHost";

// Fix E: a WebviewWindow spawned for a floated dock panel carries its panel
// id in the URL query (?nv-panel=<id>); that window runs the slim panel host
// instead of the full app shell. Everything else (boot, shortcuts, overlays)
// stays main-window-only.
const panelId = new URLSearchParams(window.location.search).get("nv-panel");

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {panelId === null ? <App /> : <PanelWindowHost panelId={panelId} />}
  </React.StrictMode>,
);