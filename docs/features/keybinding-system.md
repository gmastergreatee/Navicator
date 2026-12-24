# Keybinding system — Helix-style chords (IDEA, under consideration)

> Status: **note only — do not implement yet.** Gate: viable *only if*
> every action can be mapped properly. Traditional combinations must remain
> available via a Settings toggle (Zed-style), never removed.

## The idea (from the user)

1. **Helix-style shortcut system**: modal, chord-first keybindings
   (Helix's normal/insert/visual model, user-defined keymaps).
2. **Live keybind hints**: while the user starts typing a shortcut
   combination, show a Helix-like documentation popup at the **bottom
   right** listing the bindings that match the partial chord.
3. **Scope**: the modal keybinding modes are available when focus is in
   the **editor** — the app shell keeps plain shortcuts.
4. **Toggle**: a Settings option (like Zed's keymap handling) to switch
   between the Helix-style scheme and traditional combinations.

## Viability assessment

**Viable, with conditions.** The pieces exist or are planned:

- **Stable command IDs already exist.** Everything user-reachable flows
  through the command layer that feeds the command palette (M1) and will
  feed the editor toolbar/results grid (M3/M4). A keybinding scheme is just
  a second front-end onto that registry — no new action plumbing needed.
- **The editor will be CodeMirror 6 (M3).** CM6 has first-class `keymap`
  extensions: custom modal keymaps (vim-style or helix-style) are a
  supported pattern, so modal editing inside the editor does not fight the
  framework.
- **App-shell chords are simple.** Ctrl+K-style combos arrive as normal
  DOM keydown events; a chord state machine over `keydown` is trivial at
  this scale (dozens of commands, not hundreds).
- **Hints popup is a pure UI layer** over the same registry: on partial
  chord input, fuzzy-filter the command table and render matches bottom-right.

### Conditions before implementation

- [ ] **Full mapping audit**: every action (palette commands, editor
      actions, grid navigation, window operations) must have a key binding
      in *both* schemes. Any unmappable action blocks the feature.
- [ ] Chord timeout + escape semantics defined (partial chord abandoned →
      fall back to first-key actions, matching Helix).
- [ ] Conflict policy: traditional scheme is never degraded; the two
      schemes are independent maps over the same command IDs.
- [ ] IME composition, autocomplete popup navigation, and browser-reserved
      shortcuts (Ctrl+K etc.) enumerated so neither scheme steals them.

### Known risks

- Webview key-event capture is reliable but focus quirks differ across
  Windows/Linux WMs (edge-resize, DevTools, native menus).
- Helix chord hints add latency to every first keystroke unless the popup
  is debounced and rendered off the critical path.
- Modal state must survive blur/focus changes cleanly (editor loses focus
  mid-chord → chord resets, never sticks).

## Scheduling

Revisit at **M3 (SQL editor)** when the editor command surface is final.
Settings toggle ships with whichever scheme lands first; the other scheme
is not shipped until its mapping audit passes.
