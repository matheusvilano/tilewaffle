# LonyTiles — Specification

A thin, **additive** KWin 6 script that tweaks KWin's tiling without replacing it.

## Goals
- Make keyboard/edge **quick-tiling** (`Meta+Arrow`, drag-to-edge) honor the same gaps the **tiling manager** (Shift+drag / `Meta+T`) already applies — as an opt-in (the native Custom Quick Tile shortcuts already give gapped quick-tiling).
- **Auto-tile** new windows into free tiles (across all connected monitors).
- Make the existing **`Meta+Shift+Left/Right` monitor-move** auto-tile the moved window when a tile is free.
- **Exceptions** (per-app), a global **`autoTiling`** flag, and a **`forceQuickRootTilePadding`** flag for the gaps.

## Non-goals (v1)
- Replacing or reconfiguring the native tiling manager (`Meta+T`), Shift+drag, or drag-to-float.
- Gaps on maximized / fullscreen windows (deferred).
- Being a full tiling engine (no custom layouts beyond KWin's own tiles).

## Principles
- **Additive only** — every native behavior keeps working; the script only adds behavior on top.
- **One knob for gaps** — quick-tile gaps mirror KWin's native tiling `padding`, so the tile editor's padding setting controls both quick-tile and custom tiles.
- **Never fight the user** — the script only acts on window-add and screen-change, and only on floating windows; a manual drag/resize is always left alone.

## Features

### 1. Quick-tile gaps (opt-in, off by default)
**Problem:** KWin hardcodes the quick-tile root and its eight zones to `padding = 0` (`src/tiles/quicktile.cpp`), while the custom-tiling root uses the configured `padding` (`src/tiles/tilemanager.cpp`). So Shift+drag tiles have gaps; `Meta+Arrow` / edge-drag tiles do not.

**Fix:** set each `QuickRootTile`'s `padding` to mirror the custom-tiling root's live `padding`, and inset the quick-tiled window's frame by that padding (half on shared edges, full on screen edges). Re-applied whenever the custom padding changes (`paddingChanged`) or on reconfigure.

**Flag:** gated by `forceQuickRootTilePadding` (default `false`). Off (default) → LonyTiles leaves classic quick-tile zones exactly as KWin draws them.

**Rationale for off-by-default:** KWin ships *Custom Quick Tile* shortcuts that snap to the user's `Meta+T` layout — those are gapped natively (they use the custom tiles). So gapped quick-tiling is already achievable without any script; this flag only adds gaps to the classic 8-zone `Meta+Arrow` quick tiles, which is a niche extra, hence opt-in.

### 2. Auto-tile new windows
On `workspace.windowAdded(win)`: if `autoTiling` is enabled, `win` is a normal (non-dialog, non-transient) window, and it is not an exception → place it into a **free tile** (a leaf tile with zero windows). Screen order: active screen first, then the rest. If no free tile exists on any screen → leave it floating.

### 3. Auto-tile on monitor-move
On `win.outputChanged()`: if the window is now **floating** on its new screen and auto-tile applies → place it into a free tile on that screen; else leave it floating. This makes the native `Meta+Shift+Left/Right` (and manual screen drags) auto-tile without rebinding anything.

### 4. Exceptions + switches
- `autoTiling` (bool, default `true`) — master switch for features 2 & 3.
- `forceQuickRootTilePadding` (bool, default `false`) — switch for feature 1 (gapped classic quick-tile zones).
- `exceptions` (comma-separated app ids) — apps to skip on auto-tile. Matched against `win.resourceClass` (WM_CLASS) and `win.desktopFileName`.

## Design / mechanism (KWin 6 scripting API)
- Globals (KWin 6, no `KWin.` prefix): `workspace`, `options`, `registerShortcut(...)`, `readConfig(key, default)`, `writeConfig(key, value)`.
- **Custom root:** `workspace.rootTile(output, desktop)` (Plasma 6.7+; falls back to `workspace.tilingForScreen(output).rootTile` on 6.3–6.6). `rootTile()` returns the *custom* root the tile editor arranges — **not** the quick root.
- **Gaps:** reach a `QuickRootTile` by walking up `win.tile → parent → …` from a quick-tiled window; confirm it is **not** the custom root; set its `padding` to the custom root's `padding` and inset the window frame by that padding. Re-apply on `croot.paddingChanged`, `options.configChanged`, `screensChanged`, `virtualScreenGeometryChanged`.
- **Free-tile lookup:** custom root → recurse `tile.tiles` to leaf tiles; a free one has `tile.windows.length === 0`. Place via `win.tile = leafTile` (or `leafTile.manage(win)`).
- Identity: `win.internalId` (stable UUID).
- Screen ordering: `workspace.screens`, active = `workspace.activeScreen`.

## Settings (script KConfig group `[Script-lonytiles]`)
| Key | Type | Default | Meaning |
|---|---|---|---|
| `autoTiling` | bool | `true` | Enable auto-tile (features 2 & 3) |
| `forceQuickRootTilePadding` | bool | `false` | Gap the classic quick-tile zones (feature 1) |
| `exceptions` | string | `""` | Comma-separated app ids to skip |

*(Quick-tile gap mirrors KWin's native `padding`; no separate value.)*

## Repository & install
- Private GitHub repo: `lonytiles`.
- Layout (KWin/Script package: `metadata.json` at root, script under `contents/`):
  ```
  lonytiles/
    metadata.json          # KPlugin metadata (KWin/Script)
    contents/
      code/main.js         # the script
      config/main.xml      # KConfig schema (autoTiling, forceQuickRootTilePadding, exceptions)
      ui/config.ui         # settings dialog
    docs/lonytiles-spec.md # this spec
    README.md
    LICENSE
    .gitignore
  ```
- Install: `kpackagetool6 --type KWin/Script --install .` → enable in System Settings → Window Management → KWin Scripts.
- Requires Plasma 6 (KWin 6.3+). Tested on Wayland.

## Edge cases handled
- Gaps are opt-in (`forceQuickRootTilePadding`, off by default); when off, none of the gap logic runs.
- `QuickRootTile` is per (output, desktop) — set/track per desktop.
- Re-apply padding on KWin reconfigure and on custom-padding change (`paddingChanged`).
- Skip dialogs, transients, and special window types on auto-tile (`normalWindow` + `transient` + `specialWindow` checks).
- Never override a manual move/resize — auto-tile fires only on add / screen-change and only for floating windows; the gap pass is non-force (never repositions) after a manual move.
- HiDPI: use `clientArea` / tile geometry (logical px), not raw screen geometry.

## Related
- Native gapped quick-tiling: KWin's **Custom Quick Tile** shortcuts snap to the user's `Meta+T` layout (the custom tiles), which already carry the native padding. This is why the classic quick-tile gap is an opt-in extra rather than a core feature.
- Upstream bug for the gap: KDE **530079** (Quick Tile ignores the padding setting). If merged, the quick-tile-gaps part becomes native; LonyTiles' auto-tile / monitor-move / exceptions remain valuable.
- Reference implementation for the gaps mechanism: `quicktilegaps` (GPL-3.0), credited in the README.

## License
GPL-3.0-or-later.
