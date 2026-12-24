# M9 — Packaging & v1.0 release

**Status:** 🚧 in progress — bundling, CI/CD, updater & docs done; build verification pending · **Depends on:** M1–M8 · **Blocks:** —

## Goal

Ship a signed, auto-updatable Windows installer and a v1.0 release with
docs and screenshots.

## Tasks

1. **Bundling:** Tauri bundler → NSIS installer + portable `.zip`; app icon
   (original design — no Navicat resemblance); product name, version,
   description, license in `tauri.conf.json`.
2. **Code signing:** plan for Authenticode signing (self-signed for early
   builds; note SmartScreen behavior); document the process for releases.
3. **CI/CD:** GitHub Actions — build + test on PRs (Rust: `cargo test`,
   frontend: vitest), release workflow producing tagged installers with
   checksums.
4. **Auto-update:** Tauri updater with a static `latest.json` feed (GitHub
   Releases or any static host); update check + in-app update flow.
5. **Docs polish:** README with screenshots/GIFs; docs/ cross-links verified;
   CHANGELOG.md; user guide page (getting started, connection setup, grid
   editing, import wizard).
6. **Release checklist:** performance targets re-verified on a clean machine;
   adversarial edge-case pass re-run; license/attribution audit (all deps
   permissive-compatible with MIT); privacy statement (zero telemetry).
7. **Naming decision:** final product-name review (working name "Navicator";
   confirm it's safe/distinct enough, or rename before launch).

## Acceptance criteria

- Installer installs cleanly on a clean Windows VM; app runs; a connection
  works end-to-end.
- Auto-update: installing v1.0.1 over v1.0.0 updates in place.
- CI green on tag push produces release artifacts automatically.
- All docs links resolve; screenshots current.

## Notes

- **Naming decision (2026-12-23):** KEEP "Navicator" — distinct from Navicat,
  communicates the influence, already branded (identifier `dev.navicator.app`,
  start-menu folder, About dialog). No rename before launch.

- macOS/Linux builds are cheap post-hoc (Tauri) — schedule as v1.1, not v1.0,
  to keep the release focused.
- After v1.0: pick the first v1.x milestone from the inventory's 🔜 list
  (candidates: PostgreSQL driver, SSH tunnel, execution plans).
