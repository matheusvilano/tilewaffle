# LonyTiles — Specification

A thin, **additive** KWin 6 script that tweaks KWin's tiling without replacing it.

## Goals
- Make keyboard/edge **quick-tiling** (`Meta+Arrow`, drag-to-edge) honor the same gaps the **tiling manager** (Shift+drag / `Meta+T`) already applies — as an opt-in (the native Custom Quick Tile shortcuts already give gapped quick-tiling).
- **Auto-tile** new windows into free tiles (across all connected monitors and existing virtual desktops).
- Make the existing **`Meta+Shift+Left/Right` monitor-move** run the full tiling pipeline (tile the moved window and shrink the source, or swap if the destination is full).
- **Move the focused window to a tile in a direction** with `Meta+Shift+Alt+Up/Down/Left/Right` (swapping if the target is occupied).
- **Swap** a window dropped onto an occupied tile with its occupant (no stacking); a floating mover displaces the occupant to floating at the screen centre.
- **Virtual Desktops** (opt-in, requires auto-tiling): create one only when no existing virtual desktop has a free slot (opt-in), and **delete a non-first virtual desktop when its last window is closed**.
- **Dynamic Layout** (opt-in, off by default, requires auto-tiling): reshape the tile layout to match the window count, up to 4 tiles on a landscape monitor and 2 on a portrait one.
- **Exceptions** (per-app, a proper add/remove list), a global **`autoTiling`** flag, a **`forceQuickRootTilePadding`** flag for the gaps, an **`autoCreateVirtualDesktops`** flag (create + delete), and a **`useDynamicTilingLayout`** flag.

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

With dynamic tiling on, step 1 also spans **all screens**, and each screen's cap follows its own orientation (so a full landscape primary does not push the window to a new desktop while a portrait secondary still has room).

**Existing windows on enable / load:** when the script loads, or auto-tiling (or dynamic tiling) is switched on, the already-open floating windows are tiled too — each on **its own virtual desktop**, across that desktop's screens, with **no desktop created or switched**. (Auto-creating desktops for a session's backlog would be a surprise, and in non-dynamic mode could create one desktop per window.)

### 3. Auto-tile on monitor-move
On `win.outputChanged()` (the native `Meta+Shift+Left/Right`; a manual drag is left alone, see feature 7) and auto-tile applies, run the tiling pipeline for the moved window — **with dynamic tiling on or off**:
- if the **destination** screen has a free tile, tile the window there and (dynamic tiling only) **shrink the source screen** (remove the empty tile it left, so the source's remaining windows reflow);
- if the destination is **full**, **swap** the window with the occupant of the destination's last tile — that occupant goes to the window's original screen/tile (found via the remembered rect + `lastOutputName`), or floats there if the window had none.
The source screen is tracked by name in `lastOutputName` (updated whenever a tile is tracked), so a cross-screen move knows where the window came from.

### 4. Swap on occupied tile
**Problem:** dropping a window onto an already-occupied tile makes KWin stack them.
**Fix:** **swap** instead of stack. The mover keeps the tile; each occupant is moved to the mover's *previous* tile (remembered per-window as a rect and re-found in the tree). If the mover was **floating** (no previous tile), the displaced occupant is un-tiled and centred on the drag's origin screen. A `swapping` guard prevents re-entrant swap loops.

The swap runs **synchronously on drag-drop**, in `interactiveMoveResizeFinished`: KWin calls `setQuickTileMode(QuickTileFlag::Custom, anchor)` inside `finishInteractiveMoveResize()` *before* emitting that signal, and the scripting `tile` getter reads the **requested** tile — so the drop target is already known. The origin tile is the one the drag vacated, resolved on the screen and desktop the drag **started** on (by then the window's output/desktop may already point at the destination). `tileChanged` is only emitted when the Wayland client acks the configure, and by that time the dynamic-layout shrink has often removed the empty origin tile. The same explicit swap is repeated when `win.tileChanged` reports an occupied tile, as a fallback for any drop path that did not go through the drag handlers.
**Flag:** the drag-drop swap is an explicit user action and works with `autoTiling` on or off; the automatic `tileChanged` fallback is gated by `autoTiling`.

### 5. Virtual-desktop management (opt-in, off by default; requires `autoTiling`)
One switch, `autoCreateVirtualDesktops`, covers two related behaviors (one checkbox, **Virtual Desktops**, in the dialog):

**5a. Auto-create.** When auto-tile finds no free tile on **any existing virtual desktop** (step 3 of feature 2), and `autoCreateVirtualDesktops` is on → create a new virtual desktop (via `workspace.createDesktop(count, "")`), move the window onto it, switch to it, and tile it into a free slot on the new desktop (the default layout has one). If creation fails, fall back to floating. This is the last resort: an existing desktop with a free slot is always preferred over creating a new one.

**5b. Delete-when-empty.** With the same switch on, closing the **last** window on a non-first virtual desktop deletes that desktop. On `workspace.windowRemoved(win)`, for each desktop the removed window was on, if no other window remains on it (and it is not the first desktop) → `workspace.removeDesktop(d)`. The first desktop is always kept; KWin itself also refuses to delete the last remaining one.

### 6. Exceptions + switches
- `autoTiling` (bool, default `true`) — master switch for features 2, 3, 4, 5 & 7.
- `forceQuickRootTilePadding` (bool, default `false`) — switch for feature 1 (gapped classic quick-tile zones).
- `autoCreateVirtualDesktops` (bool, default `false`) — switch for feature 5 (auto-create and delete virtual desktops). Requires `autoTiling`; the dialog greys it out when Auto-Tiling is off, and `autoCreateVirtualDesktopsEnabled()` also returns false while `autoTiling` is off, so a stale saved `true` cannot act.
- `useDynamicTilingLayout` (bool, default `false`) — switch for feature 7. Requires `autoTiling`, with the same dialog grey-out and runtime gate.
- `exceptions` (StringList) — apps to skip on auto-tile. Matched against `win.resourceClass` (WM_CLASS) and `win.desktopFileName`. Stored as a `StringList` and edited in the dialog via a proper add/remove **`KEditListWidget`** (not a comma-separated field).

**Settings dialog (labels/tooltips).** Short labels: **Auto-Tiling** ("Automatically tile new windows."), **Dynamic Layout** ("Automatically update the tiling layout as needed."), **Virtual Desktops** ("Automatically create and delete Virtual Desktops."), **Force Padding** ("Force padding. Useful if you use Quick Tile shortcuts."). `Dynamic Layout` and `Virtual Desktops` are indented under **Auto-Tiling** (their tickboxes and labels shift right by one checkbox width) and are disabled while it is off: a `.ui` connection (`kcfg_autoTiling.toggled(bool)` → `setEnabled(bool)`) handles live toggling, and `kcfg_autoTiling` is deliberately left `checked=false` in the `.ui` so that `KConfigDialogManager::updateWidgets()` calls `setChecked(true)` (which emits `toggled`) when the saved value is true, enabling the dependents on open; when the saved value is false no signal fires and they stay disabled. `Virtual Desktops` sits directly under `Dynamic Layout`; the independent `Force Padding` follows the indented pair.

**Apply/OK hint.** All settings are read when the script loads, so the dialog carries a note: after clicking **Apply** or **OK**, disable and re-enable LonyTiles (System Settings → KWin Scripts) or restart the session to apply the changes.

### 7. Dynamic tiling layout (opt-in, off by default; requires `autoTiling`)
When `useDynamicTilingLayout` is on (and `autoTiling` is on), the tile layout is reshaped as windows are opened and closed so the number of tiles tracks the number of windows, capped at **4 (landscape) / 2 (portrait)**, in the canonical forms:
- **landscape:** 1 full; 2 side-by-side; 3 = one full-height tile with two stacked beside it (on either side); 4 = a 2×2 grid.
- **portrait:** 1 full; 2 top/bottom.

**Normalize** (on window add / restore, and on enable / load): per **(output, desktop)**, collect the tiled windows in **reading order** (top-to-bottom, then left-to-right); drop surplus **empty** leaves; split leaves until there is one per window (up to the cap) — 1→2 splits the full tile horizontally for landscape / vertically for portrait, then the full-height leaf is split vertically to reach 3 and then 4 (the 2×2); and place the windows one per leaf in reading order. The cap and split direction come from **that output's own orientation**, not the moved window's. Placement searches **all screens on the desktop** (own screen first), so a full primary uses a secondary with room and never jumps to a new desktop while room exists; each screen is normalized independently. This is idempotent and converges from any starting shape, including windows KWin left sitting in a layout node, because placement (`win.tile = leaf`) evacuates a window from whatever tile currently holds it. It applies to **every** virtual desktop — a new desktop starts as a single tile and grows as windows are added, and existing desktops are brought into line — but it is **non-destructive**: it only ever splits leaves or removes leaves that hold **no window**, so no live window's tile is destroyed.

**Shrink** (close / minimize / drag-to-float): when a window leaves, free its tile if needed (minimize) and remove the **now-empty** leaves on that screen, so the remaining windows reflow. Windows are **not** redistributed on these events, so a shrink never reorders or resizes anyone else's tile. A future add normalizes the shape again if it drifted.

**No surgery during a resize:** tile-edge resizing is left entirely to KWin. The script does not rebuild or normalize the layout from interactive move/resize events; it only reacts on drag-end when the window actually let go of its tile (dragged out to float or onto another screen), never when it is still tiled. This keeps manual tile sizes exactly as the user set them.

Off by default; when off, none of this runs and the layout is exactly what KWin produces.

**Minimize / unminimize:** KWin keeps a minimized window in its tile (`doMinimize()` does not unmanage it), so it would still occupy a slot and block the reflow. On `minimizedChanged` for an auto-tile window: when it is **minimized**, free its tile (`win.tile = null`, i.e. `unmanage`) and drop the empty leaf, so the remaining windows reflow; when it is **restored**, run it through the usual new-window pipeline (`autoTileWindow`) so it lands in a slot. Non-auto-tile windows (auto-tiling off, excepted, dialog/popup) are left to behave natively.

**Drag-to-float:** when a manual drag ends with the window **floating** (out of its tile), that screen's empty leaf is dropped so the remaining windows reflow, and a cross-screen drag also shrinks the source screen. Dropping the window back into its own tile, or resizing an edge while still tiled, does nothing. A move is detected from the drag's start state, from the window ending floating, or from an origin tile found empty — sampled *before* the drop swap fills it again. No-op when dynamic tiling is off.

### 8. Move the focused window to a tile in a direction (shortcuts)
Four shortcuts — `Meta+Shift+Alt+Up/Down/Left/Right` (registered via `registerShortcut`) — move the **focused** window to the tile **immediately** in that direction on the same screen: the tile must lie in that direction **and** overlap the window on the perpendicular axis (same column for Up/Down, same row for Left/Right); the closest such tile wins. This is what makes `Up` from a bottom-right tile go to top-right (not top-left, which is above but not in the same column). Works for both floating and tiled windows. If the target tile is already occupied, the usual swap applies: the mover takes the tile and the occupant goes to the mover's previous tile, or floats at the centre if the mover was floating. If there is no tile immediately in that direction, nothing happens. Gated by `swapAllowed` (a plain top-level window, not a dialog/popup/transient, not an exception) — an explicit shortcut works with `autoTiling` on or off, the same as drag-drop.

## Design / mechanism (KWin 6 scripting API)
- Globals (KWin 6, no `KWin.` prefix): `workspace`, `options`, `registerShortcut(...)`, `readConfig(key, default)`, `writeConfig(key, value)`.
- **Custom root:** `workspace.rootTile(output, desktop)` (Plasma 6.7+; falls back to `workspace.tilingForScreen(output).rootTile` on 6.3–6.6). `rootTile()` returns the *custom* root the tile editor arranges — **not** the quick root.
- **Gaps:** reach a `QuickRootTile` by walking up `win.tile → parent → …` from a quick-tiled window; confirm it is **not** the custom root; set its `padding` to the custom root's `padding` and inset the window frame by that padding. Re-apply on `croot.paddingChanged`, `options.configChanged`, `screensChanged`, `virtualScreenGeometryChanged`.
- **Free-tile lookup:** custom root → recurse `tile.tiles` to leaf tiles; a free one has `tile.windows.length === 0`. Place via `win.tile = leafTile` (or `leafTile.manage(win)`).
- **Swap:** remember each window's previous tile as **plain geometry** (a rect) keyed by `win.internalId`, plus its output **name** and desktop **id** — never a `Tile` object. On `tileChanged` into an occupied tile, look the previous tile up again in the current tree by matching that rect (`findLeafByRect`), and move each occupant there (`occ.tile = oldTile`); if there is no such tile (the mover was floating, changed desktop, or the tile is gone), set `occ.tile = null` and centre it. Centre = `workspace.clientArea(KWin.MaximizeArea, win)` minus the window's size, written to `win.frameGeometry`. A `swapping` flag is the re-entrancy guard. **Important:** the remembered rect is only updated when the window actually has a tile — while a window is dragged it briefly floats (`tile` → `null`), so the previous rect is preserved for the drop. Tree surgery (split/promotion) can move a window without a `tileChanged` signal, so every normalize/shrink re-tracks all windows under the root. The move-to-tile shortcut does not use this lookup at all: it captures `win.tile` before moving and swaps explicitly. **Why geometry, never the tile:** KWin deletes a removed tile with `deleteLater()`, so a held handle becomes a dangling C++ pointer; writing a window into it later crashes `kwin_wayland` (and a resize/close that reshapes the tree makes that easy to hit).
- **Virtual desktop:** iterate `workspace.desktops` for the cross-desktop free-slot search (feature 2, step 2). To place on another desktop, move the window with `win.desktops = [d]`, switch the view with `workspace.currentDesktop = d`, then tile it. To create one (last resort, feature 5): `workspace.createDesktop(position, name)` returns `void`; a desktop created at `position == count` is appended, so the new one is the **last** entry of `workspace.desktops`.
- **Dynamic layout (feature 7):** reshapes KWin's own tile tree using the `CustomTile` scripting API. `tile.split(direction)` (a `Q_INVOKABLE`; `direction` is `KWin::Tile::LayoutDirection` — `Floating=0`, `Horizontal=1`, `Vertical=2`) halves the leaf (keeping its window) and adds a new empty sibling, or — for the root / a full parent — turns the tile into a two-child layout (KWin re-manages its window into a child). `tile.remove()` removes a leaf and KWin reflows the rest; a window in the removed leaf is unmanaged/re-managed, and the tile is deleted with `deleteLater()`. A leaf's `tile.tiles` (empty list) and `tile.windows` distinguish leaves from layout nodes; `tile.parent` gives the enclosing node; `tile.absoluteGeometry` gives the on-screen rect (reading order / remembered rects); `tile.relativeGeometry` gives the 0..1 rect (choosing which leaf to split). Normalize = drop surplus **empty** leaves → `split()` until one leaf per window (`N = min(count, cap)`) → place one window per leaf with `win.tile = leaf` (which evacuates it from any other tile). Shrink = `remove()` **only strictly empty leaves**. The script never removes an occupied leaf and never keeps a `Tile` handle after an operation. Orientation comes from **the output being shaped** (`workspace.clientArea(KWin.MaximizeArea, output, desktop)`, falling back to `output.geometry`), so a landscape primary and a portrait secondary each get their own cap; the slot search iterates all screens.
- Identity: `win.internalId` (stable UUID).
- Screen ordering: `workspace.screens`, active = `workspace.activeScreen`.

## Settings (script KConfig group `[Script-lonytiles]`)
| Key | Type | Default | Meaning |
|---|---|---|---|
| `autoTiling` | bool | `true` | Enable auto-tiling and the automatic behaviors (features 2, 3, 5 & 7); explicit swaps still work |
| `forceQuickRootTilePadding` | bool | `false` | Gap the classic quick-tile zones (feature 1) |
| `autoCreateVirtualDesktops` | bool | `false` | Create and delete virtual desktops (feature 5; requires `autoTiling`) |
| `useDynamicTilingLayout` | bool | `false` | Reshape the layout to match the window count, up to 4 landscape / 2 portrait (feature 7; requires `autoTiling`) |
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
      config/main.xml      # KConfig schema (autoTiling, useDynamicTilingLayout, forceQuickRootTilePadding, autoCreateVirtualDesktops, exceptions)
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
- **Swap re-entrancy:** a `swapping` guard prevents the occupant's own `tileChanged` from triggering a further swap. A `reconciling` guard additionally suppresses swaps entirely while the script itself is splitting/placing, so programmatic placement can never be mistaken for a user drop.
- **Swap survives a drag:** while dragging, the window briefly floats; its remembered previous-tile **rect** is preserved (not reset to the floating state). The drop swap is performed synchronously on `interactiveMoveResizeFinished` — before the dynamic-layout shrink can delete the empty origin leaf and before the client's asynchronous tile commit — and resolves the origin on the screen/desktop the drag **started** on, because the window's own output/desktop already point at the destination by then. A quick drag that never reports an intermediate un-tile still swaps.
- **Never hold a `Tile`:** `CustomTile::remove()` calls `deleteLater()`, so a stored handle outlives the tile and later writes crash the compositor. The script stores only rects/output names and re-finds the tile by geometry; this is the fix for the close-triggered KWin restarts.
- **Never remove an occupied tile:** `CustomTile::remove()` re-manages the windows a removed tile holds and then deletes it. Dynamic tiling removes **only leaves whose `windows` list is empty**, so ordinary layout changes never touch a live window's tile; surplus leaves are emptied (windows un-tiled) *before* they are removed.
- **Resize is sacred:** dynamic tiling does no tree surgery from interactive move/resize events. KWin routes tile-edge resizing through them, so rebuilding there reset the tile sizes (the "snap back"). The drop handler does attempt the swap at every drag-end, but a resize's target is the window's own tile, which holds no other window, so the swap is a no-op and the window keeps its tile; the shrink runs only when the finish is a real move (the start state, a floating result, or an empty origin leaf).
- **Minimize = virtual removal:** a minimized auto-tile window is unmanaged from its tile (KWin otherwise keeps it there) and its now-empty leaf is dropped; on restore the window is re-tiled through the normal new-window path. Gated on `autoTileAllowed`, so excepted / non-auto-tile windows keep native minimize behavior.
- **Screen-move reuses the pipeline:** `onScreenMoved` distinguishes a deliberate move (tiles it) from a manual drag (`interactive` guard skips it); with dynamic tiling it places the window on the destination (using an empty leaf or splitting one) and shrinks the source, and with either mode it falls back to a cross-screen swap when the destination is at the cap. The source screen is remembered by **name** (not by object) for the swap. A manual screen drag that ends elsewhere shrinks the source on drag-finish.
- **Cross-screen swap:** when the destination is full, the occupant is returned to the mover's original screen/tile (found by the remembered rect), or floated and centred there if the mover had no tile; the `swapping` guard suppresses the occupant's own `outputChanged`/`tileChanged` re-entrancy.
- **Move-to-tile (feature 8):** the target must lie in the requested direction *and* overlap the window on the perpendicular axis (so `Up` from a bottom-right tile goes to top-right, not top-left); the closest such tile wins, ties broken by more overlap; the mover's own tile is skipped; a floating mover uses its frame as the reference; no qualifying tile → no-op. Direction matching allows a 2 px tolerance so rounded tile edges do not hide an adjacent tile. The swap is performed **explicitly from `win.tile` captured before the move** (the occupant goes there, or floats if the mover had none), not via the remembered-rect lookup, so the shortcut is reliable even after a desktop switch.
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
