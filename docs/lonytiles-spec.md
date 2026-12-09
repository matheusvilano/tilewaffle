# LonyTiles — Specification

A thin, **additive** KWin 6 script that tweaks KWin's tiling without replacing it.

## Goals
- Make keyboard/edge **quick-tiling** (`Meta+Arrow`, drag-to-edge) honor the same gaps the **tiling manager** (Shift+drag / `Meta+T`) already applies — as an opt-in (the native Custom Quick Tile shortcuts already give gapped quick-tiling).
- **Auto-tile** new windows into free tiles (across all connected monitors and existing virtual desktops).
- Make the existing **`Meta+Shift+Left/Right` monitor-move** run the full tiling pipeline (tile the moved window and shrink the source, or swap if the destination is full).
- **Move the focused window to a tile in a direction** with `Meta+Shift+Alt+Up/Down/Left/Right` (swapping if the target is occupied).
- **Swap** a window dropped onto an occupied tile with its occupant (no stacking); a floating mover displaces the occupant to floating at the screen centre.
- **Auto virtual desktop** only when no existing virtual desktop has a free slot (opt-in), and **delete a virtual desktop when its last window is closed** (opt-in, requires the above).
- **Dynamic tiling layout** (opt-in, off by default): reshape the tile layout to match the window count, up to 4 tiles on a landscape monitor and 2 on a portrait one.
- **Exceptions** (per-app, a proper add/remove list), a global **`autoTiling`** flag, a **`forceQuickRootTilePadding`** flag for the gaps, an **`autoCreateVirtualDesktops`** flag, and a **`useDynamicTilingLayout`** flag.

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
On `workspace.windowAdded(win)`: if `autoTiling` is enabled, `win` is a normal (non-dialog, non-transient) window, and it is not an exception → place it into a **free tile** (a leaf tile with zero windows). Screen order within a desktop: active screen first, then the rest.

**Slot search order** (the key fix — do not create a new desktop when an existing one has room):
1. the window's own (current) desktop, across all screens;
2. any **other existing virtual desktop** that has a free slot, in desktop order — the window is moved onto that desktop (`win.desktops = [d]`), the view follows it (`workspace.currentDesktop = d`), and it is tiled into the free slot;
3. a newly created virtual desktop, only if `autoCreateVirtualDesktops` is on (feature 5);
4. otherwise, leave it floating.

### 3. Auto-tile on monitor-move
On `win.outputChanged()` (the native `Meta+Shift+Left/Right`; a manual drag is left alone, see feature 7) and auto-tile applies, run the full tiling pipeline for the moved window:
- if the **destination** screen has a free tile, tile the window there and **shrink the source screen** (remove the empty tile it left, so the source's remaining windows reflow);
- if the destination is **full**, **swap** the window with the occupant of the destination's last tile — that occupant goes to the window's original screen/tile (tracked via `lastTile`/`lastOutput`), or floats there if the window had none.
The source screen is tracked in `lastOutput` (updated whenever a tile is tracked), so a cross-screen move knows where the window came from.

### 4. Swap on occupied tile
**Problem:** dropping a window onto an already-occupied tile makes KWin stack them.
**Fix:** on `win.tileChanged`, if the new tile already holds other windows, **swap** instead of stack. The mover keeps the tile; each occupant is moved to the mover's *previous* tile (tracked per-window via `lastTile`). If the mover was **floating** (no previous tile), the displaced occupant is un-tiled and centred on its screen's work area. A `swapping` guard prevents re-entrant swap loops.
**Flag:** part of the auto-tile set — gated by `autoTiling`.

### 5. Virtual-desktop management (opt-in, off by default)
Two related, both gated by `autoCreateVirtualDesktops`:

**5a. Auto-create.** When auto-tile finds no free tile on **any existing virtual desktop** (step 3 of feature 2), and `autoCreateVirtualDesktops` is on → create a new virtual desktop (via `workspace.createDesktop(count, "")`), move the window onto it, switch to it, and tile it into a free slot on the new desktop (the default layout has one). If creation fails, fall back to floating. This is the last resort: an existing desktop with a free slot is always preferred over creating a new one.

**5b. Delete-when-empty.** When `deleteVirtualDesktopIfEmpty` is on (requires 5a's flag), closing the **last** window on a non-first virtual desktop deletes that desktop. On `workspace.windowRemoved(win)`, for each desktop the removed window was on, if no other window remains on it (and it is not the first desktop) → `workspace.removeDesktop(d)`. The first desktop is always kept; KWin itself also refuses to delete the last remaining one. In the settings dialog this option is **greyed out** (disabled) whenever `autoCreateVirtualDesktops` is off — wired via a `.ui` signal/slot connection (`kcfg_autoCreateVirtualDesktops.toggled(bool)` → `kcfg_deleteVirtualDesktopIfEmpty.setEnabled(bool)`) plus an initial `enabled=false` default.

### 6. Exceptions + switches
- `autoTiling` (bool, default `true`) — master switch for features 2, 3, 4 & 5.
- `forceQuickRootTilePadding` (bool, default `false`) — switch for feature 1 (gapped classic quick-tile zones).
- `autoCreateVirtualDesktops` (bool, default `false`) — switch for feature 5a (auto-create virtual desktop).
- `deleteVirtualDesktopIfEmpty` (bool, default `false`) — switch for feature 5b (delete a desktop when its last window closes); only effective when `autoCreateVirtualDesktops` is on, and greyed out in the dialog when it is off.
- `exceptions` (StringList) — apps to skip on auto-tile. Matched against `win.resourceClass` (WM_CLASS) and `win.desktopFileName`. Stored as a `StringList` and edited in the dialog via a proper add/remove **`KEditListWidget`** (not a comma-separated field).

### 7. Dynamic tiling layout (opt-in, off by default)
When `useDynamicTilingLayout` is on, the tile layout is reshaped as windows are opened and closed so the number of tiles tracks the number of windows, capped at **4 (landscape) / 2 (portrait)**, in the canonical forms:
- **landscape:** 1 full; 2 side-by-side; 3 = one left + two stacked right; 4 = a 2×2 grid.
- **portrait:** 1 full; 2 top/bottom.

**Grow** (a new window is tiled and the monitor is under the cap): split one leaf to make a free slot, then place the window there. The split direction and which leaf to split are chosen to reach the next canonical form — 1→2 splits the full tile (horizontal for landscape, vertical for portrait); 2→3 splits the right tile top/bottom; 3→4 splits the left tile top/bottom. **Shrink** (a window is closed **or minimized**, leaving an empty tile): remove the empty leaf that still has a sibling, so KWin merges the pair and reflows the remaining windows to fill the screen. The removed window is excluded from the "empty" test (at the moment `windowRemoved` fires KWin may still list it on the leaf), and the search runs over **every screen** with a fallback to the current desktop, because a window mid-removal may no longer report a valid `output`/`desktops`. **Reset** (dynamic tiling is enabled, or the script loads with it already on): collapse each screen's layout down to a single full-screen tile so the layout starts fresh, then grow/shrink from there as windows are added and closed. Any removal failure leaves the layout as it was. Off by default; when off, none of this runs and the layout is exactly what KWin produces.

**Minimize / unminimize:** KWin keeps a minimized window in its tile (`doMinimize()` does not unmanage it), so it would still occupy a slot and block the shrink. On `minimizedChanged` for an auto-tile window: when it is **minimized**, free its tile (`win.tile = null`, i.e. `unmanage`) and then shrink as above, so the remaining windows reflow; when it is **restored**, run it through the usual new-window pipeline (`autoTileWindow`) so it lands in a free slot (or a grown one). Non-auto-tile windows (auto-tiling off, excepted, dialog/popup) are left to behave natively.

**Drag-to-float:** when a manual drag ends with the window out of the tile it started in (floated, or dropped onto a different tile), that starting tile is remembered at drag start (`dragFrom`) and, if it is now empty, merged away so the remaining windows reflow. Dropping the window back into its own tile does nothing. No-op when dynamic tiling is off.

### 8. Move the focused window to a tile in a direction (shortcuts)
Four shortcuts — `Meta+Shift+Alt+Up/Down/Left/Right` (registered via `registerShortcut`) — move the **focused** window to the tile **immediately** in that direction on the same screen: the tile must lie in that direction **and** overlap the window on the perpendicular axis (same column for Up/Down, same row for Left/Right); the closest such tile wins. This is what makes `Up` from a bottom-right tile go to top-right (not top-left, which is above but not in the same column). Works for both floating and tiled windows. If the target tile is already occupied, the usual swap applies: the mover takes the tile and the occupant goes to the mover's previous tile, or floats at the centre if the mover was floating. If there is no tile immediately in that direction, nothing happens. Gated by `autoTileAllowed` (auto-tiling on, not a dialog/popup/transient, not an exception).

## Design / mechanism (KWin 6 scripting API)
- Globals (KWin 6, no `KWin.` prefix): `workspace`, `options`, `registerShortcut(...)`, `readConfig(key, default)`, `writeConfig(key, value)`.
- **Custom root:** `workspace.rootTile(output, desktop)` (Plasma 6.7+; falls back to `workspace.tilingForScreen(output).rootTile` on 6.3–6.6). `rootTile()` returns the *custom* root the tile editor arranges — **not** the quick root.
- **Gaps:** reach a `QuickRootTile` by walking up `win.tile → parent → …` from a quick-tiled window; confirm it is **not** the custom root; set its `padding` to the custom root's `padding` and inset the window frame by that padding. Re-apply on `croot.paddingChanged`, `options.configChanged`, `screensChanged`, `virtualScreenGeometryChanged`.
- **Free-tile lookup:** custom root → recurse `tile.tiles` to leaf tiles; a free one has `tile.windows.length === 0`. Place via `win.tile = leafTile` (or `leafTile.manage(win)`).
- **Swap:** track each window's previous tile in a plain object keyed by `win.internalId`. On `tileChanged` into an occupied tile, move each occupant to the mover's previous tile (`occ.tile = oldTile`); if the mover had no previous tile (was floating), set `occ.tile = null` and centre it. Centre = `workspace.clientArea(KWin.MaximizeArea, win)` minus the window's size, written to `win.frameGeometry`. A `swapping` flag is the re-entrancy guard. **Important:** the remembered tile is only updated when the window actually has a tile — while a window is dragged it briefly floats (`tile` → `null`), and we must not forget the tile it came from, otherwise on drop there is no "old tile" to swap to and the occupant would be left at the centre.
- **Virtual desktop:** iterate `workspace.desktops` for the cross-desktop free-slot search (feature 2, step 2). To place on another desktop, move the window with `win.desktops = [d]`, switch the view with `workspace.currentDesktop = d`, then tile it. To create one (last resort, feature 5): `workspace.createDesktop(position, name)` returns `void`; a desktop created at `position == count` is appended, so the new one is the **last** entry of `workspace.desktops`.
- **Dynamic layout (feature 7):** reshapes KWin's own tile tree using the `CustomTile` scripting API. `tile.split(direction)` (a `Q_INVOKABLE` returning the two new tiles; `direction` is `KWin::Tile::LayoutDirection` — `Floating=0`, `Horizontal=1`, `Vertical=2`) adds a tile; `tile.remove()` removes one and KWin reflows the rest. A leaf's `tile.tiles` (empty list) and `tile.windows` distinguish leaves from layout nodes; `tile.parent` gives the enclosing node. Grow = split a chosen leaf, then place the window in the resulting empty leaf; shrink = remove an empty leaf whose parent still has a sibling. Orientation comes from `workspace.clientArea(KWin.MaximizeArea, win)`.
- Identity: `win.internalId` (stable UUID).
- Screen ordering: `workspace.screens`, active = `workspace.activeScreen`.

## Settings (script KConfig group `[Script-lonytiles]`)
| Key | Type | Default | Meaning |
|---|---|---|---|
| `autoTiling` | bool | `true` | Enable auto-tile (features 2, 3, 4 & 5) |
| `forceQuickRootTilePadding` | bool | `false` | Gap the classic quick-tile zones (feature 1) |
| `autoCreateVirtualDesktops` | bool | `false` | Create a virtual desktop when no existing desktop has a free slot (feature 5a) |
| `deleteVirtualDesktopIfEmpty` | bool | `false` | Delete a desktop when its last window is closed (feature 5b; requires `autoCreateVirtualDesktops`) |
| `useDynamicTilingLayout` | bool | `false` | Reshape the layout to match the window count, up to 4 landscape / 2 portrait (feature 7) |
| `exceptions` | StringList | `[]` | App ids to skip (WM_CLASS or desktop-file id) |

*(Quick-tile gap mirrors KWin's native `padding`; no separate value.)*

## Repository & install
- Private GitHub repo: `lonytiles`.
- Layout (KWin/Script package: `metadata.json` at root, script under `contents/`):
  ```
  lonytiles/
    metadata.json          # KPlugin metadata (KWin/Script)
    contents/
      code/main.js         # the script
      config/main.xml      # KConfig schema (autoTiling, useDynamicTilingLayout, forceQuickRootTilePadding, autoCreateVirtualDesktops, deleteVirtualDesktopIfEmpty, exceptions)
      ui/config.ui         # settings dialog (checkboxes + KEditListWidget for exceptions)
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
- **Never tile pop-ups:** `win.popupWindow` is checked, so tooltips, popup/dropdown menus, comboboxes, and KWin's internal pop-ups (e.g. the close-button hover tooltip) are left alone. This matters because KWin's internal windows report `normalWindow === true`, so the `normalWindow` filter alone would let them through.
- Never override a manual move/resize — auto-tile fires only on add / screen-change and only for floating windows; the gap pass is non-force (never repositions) after a manual move.
- **Swap re-entrancy:** a `swapping` guard prevents the occupant's own `tileChanged` from triggering a further swap.
- **Swap survives a drag:** while dragging, the window briefly floats; its remembered "previous tile" is preserved (not reset to the floating state), so dropping it on an occupied tile still swaps correctly instead of leaving the occupant at the centre.
- **Dynamic layout safety:** the grow splits a leaf; the shrink (on window close) removes only an *empty* leaf, so it never touches a tile holding a live window; any failure leaves the layout unchanged so the window falls back to the usual path. The reset (on enable) does collapse an occupied layout down to one tile. Capped at 4 (landscape) / 2 (portrait); off by default.
- **Minimize = virtual removal:** a minimized auto-tile window is unmanaged from its tile (KWin otherwise keeps it there) so its leaf becomes free and the shrink can merge it away; on restore the window is re-tiled through the normal new-window path. Gated on `autoTileAllowed`, so excepted / non-auto-tile windows keep native minimize behavior.
- **Screen-move reuses the pipeline:** `onScreenMoved` distinguishes a deliberate move (re-tiles) from a manual drag (`interactive` guard skips it); the source screen is remembered in `lastOutput` so the shrink and the cross-screen swap know where the window came from. A manual screen drag that ends out of its old tile still shrinks that tile via `dragFrom`.
- **Cross-screen swap:** when the destination is full, the occupant is sent to the mover's original screen/tile (`placeInTile(occupant, srcTile, srcOutput)`), or floated and centred there if the mover had no tile; the `swapping` guard suppresses the occupant's own `outputChanged`/`tileChanged` re-entrancy.
- **Move-to-tile (feature 8):** the target must lie in the requested direction *and* overlap the window on the perpendicular axis (so `Up` from a bottom-right tile goes to top-right, not top-left); the closest such tile wins, ties broken by more overlap; the mover's own tile is skipped; a floating mover uses its frame as the reference; no qualifying tile → no-op.
- **Existing desktops preferred:** a free slot on any existing virtual desktop is always used before a new desktop is created — never create a desktop when one already has room.
- **Virtual desktop fallback:** if `createDesktop` fails or the new desktop can't be located, the window is left floating (never lost).
- **First desktop never deleted:** even with delete-when-empty on, the first (base) desktop is always kept; KWin also independently refuses to delete the last remaining desktop.
- **Exceptions type-tolerant:** read as a `StringList`, but also tolerates a legacy comma-separated string.
- HiDPI: use `clientArea` / tile geometry (logical px), not raw screen geometry.

## Related
- Native gapped quick-tiling: KWin's **Custom Quick Tile** shortcuts snap to the user's `Meta+T` layout (the custom tiles), which already carry the native padding. This is why the classic quick-tile gap is an opt-in extra rather than a core feature.
- Upstream bug for the gap: KDE **530079** (Quick Tile ignores the padding setting). If merged, the quick-tile-gaps part becomes native; LonyTiles' auto-tile / monitor-move / exceptions remain valuable.
- Reference implementation for the gaps mechanism: `quicktilegaps` (GPL-3.0), credited in the README.

## License
GPL-3.0-or-later.
