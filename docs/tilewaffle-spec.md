# Tilewaffle — Specification

A thin, **additive** KWin 6 script that tweaks KWin's tiling without replacing it.

## Goals
- Make keyboard/edge **quick-tiling** (`Meta+Arrow`, drag-to-edge) honor the same gaps the **tiling manager** (Shift+drag / `Meta+T`) already applies — as an opt-in (the native Custom Quick Tile shortcuts already give gapped quick-tiling).
- **Auto-tile** new windows into free tiles (across all connected monitors and existing virtual desktops).
- Make the existing **`Meta+Shift+Left/Right` monitor-move** run the full tiling pipeline (tile the moved window and shrink the source, or swap if the destination is full).
- **Move the focused window to a tile in a direction** with `Meta+Shift+Alt+Up/Down/Left/Right` (swapping if the target is occupied).
- **Swap** a window dropped onto an occupied tile with its occupant (no stacking); a floating mover displaces the occupant to floating at the screen centre.
- **Virtual Desktops** (opt-in, requires auto-tiling): create one only when no existing virtual desktop has a free slot (opt-in), and **delete a non-first virtual desktop when its last window is closed**.
- **Dynamic Layout** (opt-in, off by default, requires auto-tiling): reshape the tile layout to match the window count, up to 4 tiles on a landscape monitor and 2 on a portrait one.
- **Maximize without losing the tile**: a maximized tiled window keeps its slot reserved, so unmaximizing returns it to its regular tile; new windows do not steal the slot while it is maximized.
- **Fullscreen apps and games**: detect `fullScreen` (and screen-sized borderless windows) and keep them out of the tile layout — on a dedicated virtual desktop, or floating on the current one.
- **Exceptions** (per-app, a proper add/remove list), a global **`autoTiling`** flag, a **`forceQuickRootTilePadding`** flag for the gaps, an **`autoCreateVirtualDesktops`** flag (create + delete), a **`useDynamicTilingLayout`** flag, and a **`persistentFloaters`** flag.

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

**Flag:** gated by `forceQuickRootTilePadding` (default `false`). Off (default) → Tilewaffle leaves classic quick-tile zones exactly as KWin draws them.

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

### Layout Inheritance

- `layoutInheritance` defaults to **true** and is independent of Auto-Tiling and automatic virtual-desktop creation.
- On load or enable, initialize each output's padding on all existing desktops from that output on the first desktop. Do not change existing layout trees.
- Padding edits on any desktop propagate to every desktop for the same output, including the first. A reentrancy guard prevents signal loops. Other monitors keep their own padding.
- New desktops inherit the current shared padding. If Dynamic Layout is active, their layout continues to follow the dynamic-layout policy.
- If Dynamic Layout is inactive, new desktops copy the first desktop's current layout: hierarchy, directions, and relative rectangles. Subsequent layout edits are independent; only padding stays synchronized.
- Clone only empty new-desktop roots. Store plain snapshots and output/desktop identifiers, not KWin tile objects. Root signal subscriptions use identifier keys.
- KWin may announce desktops before tile roots exist. Defer one event-loop turn in that case; script-created desktops also initialize immediately after `createDesktop` returns, before placing a window.
- When disabled, do not propagate padding or copy layouts. On older KWin versions with one shared root per output, avoid copying that root onto itself.

### Desktop-move placement

On a native move of a custom-tiled window to another desktop, queue a plain window-ID/source/destination record. After KWin finishes its desktop transition, use a free destination tile on the same output first, then other outputs on that desktop. With Dynamic Layout active, allow its normal destination layout adjustment and source cleanup. Never search another desktop or create one for this move. Excluded, deliberately floating, minimized, maximized, fullscreen, interactive, and script-controlled moves do not enter this path.

### Persistent floaters (opt-in, off by default)

- `persistentFloaters` defaults to **false** and is independent of `autoTiling`; it changes only KWin's Keep Above state, never tiling.
- When on, a plain top-level floating window (`!win.tile`, not minimized) gets `keepAbove = true` as soon as it floats: a new window, a drag-out, an unminimize, or a return from fullscreen. Tiling it again clears the flag. No manual `raiseWindow()` bookkeeping is needed; KWin keeps Keep Above windows above normal tiled windows across activations.
- Only the flag Tilewaffle set is cleared: `floaterKeepAbove` records the window IDs. A window that was already Keep Above (for example the user enabled it manually) is not claimed, so tiling it or disabling the option leaves the user's choice intact. Re-applied to every open window when the option is switched through **Apply**.
- Dialogs, transients, popups, special surfaces, and minimized windows are skipped.
- Exceptions are **not** exempt: a floating exception still gets the flag.
- Fullscreen-like windows (`fullscreenState` or `isFullscreenLike`) are excluded, preserving the existing rule that focusing a tile raises the grid over an inactive floating fullscreen window. Disabled → no flag is set or cleared.

### 6. Exceptions + switches

KDE's authentication agent (`org.kde.polkit-kde-authentication-agent-1`) is always excluded from automatic handling, independently of the configured Exceptions list. On Wayland its password prompt reports `normalWindow=true` with dialog, transient, modal, and popup flags all false. Match its exact class/instance/normalized desktop-file ID, never a password-related title or substring. Explicit tile actions remain available.

Exception defaults are `org.kde.spectacle` and `org.flameshot.Flameshot`. Existing saved lists, including explicitly empty lists, override defaults. Read KConfig StringLists using a **string** default: QJSEngine arrays are unsupported QVariant defaults in KWin's `readConfig` and return `undefined` for saved lists. Decode escaped commas and backslashes to preserve title regexes. The configuration module notifies KWin to reconfigure after saving.

- `autoTiling` (bool, default `true`) — master switch for features 2, 3, 4, 5 & 7.
- `forceQuickRootTilePadding` (bool, default `false`) — switch for feature 1 (gapped classic quick-tile zones).
- `autoCreateVirtualDesktops` (bool, default `false`) — switch for feature 5 (auto-create and delete virtual desktops). Requires `autoTiling`; the dialog greys it out when Auto-Tiling is off, and `autoCreateVirtualDesktopsEnabled()` also returns false while `autoTiling` is off, so a stale saved `true` cannot act.
- `useDynamicTilingLayout` (bool, default `false`) — switch for feature 7. Requires `autoTiling`, with the same dialog grey-out and runtime gate.
- `persistentFloaters` (bool, default `false`) — keep floating windows above tiled windows on the same desktop. Independent of `autoTiling`.
- `exceptions` (StringList) — applications and window-title rules in one list. Application entries match `resourceClass`, `resourceName`, or normalized `desktopFileName` exactly and case-insensitively. `/pattern/` and `/pattern/i` instead match `caption` using JavaScript RegExp, preserving case and supporting only the optional `i` flag. Absolute `.desktop` paths always mean applications. Invalid regex entries are rejected by the editor and ignored at runtime. Rules apply at auto-tiling decisions, not retroactively on title changes.
- The compiled `kcm_tilewaffle` module loads the existing form and adds a custom editor to `KEditListWidget`: a shared text input, Browse, Add, inline validation, and the shared removal list. Browse selects `.desktop` files; it does not execute them or infer `StartupWMClass`. Regex validation uses `QJSEngine` for the same syntax as KWin. Existing StringList entries need no migration. The Examples label is removed.

**Settings dialog (labels/tooltips).** Short labels: **Auto-Tiling** ("Automatically tile new windows."), **Dynamic Layout** ("Automatically update the tiling layout as needed."), **Virtual Desktops** ("Automatically create and delete Virtual Desktops."), **Force Padding** ("Force padding. Useful if you use Quick Tile shortcuts."), **Layout Inheritance** ("Share padding and inherit layouts across desktops."), **Persistent Floaters** ("Keep floating windows above tiled windows."). `Dynamic Layout` and `Virtual Desktops` are indented under **Auto-Tiling** (their tickboxes and labels shift right by one checkbox width) and are disabled while it is off: a `.ui` connection (`kcfg_autoTiling.toggled(bool)` → `setEnabled(bool)`) handles live toggling, and `kcfg_autoTiling` is deliberately left `checked=false` in the `.ui` so that `KConfigDialogManager::updateWidgets()` calls `setChecked(true)` (which emits `toggled`) when the saved value is true, enabling the dependents on open; when the saved value is false no signal fires and they stay disabled. `Virtual Desktops` sits directly under `Dynamic Layout`; the independent `Force Padding` follows the indented pair, then **Layout Inheritance** and **Persistent Floaters**.

**Live settings.** Settings apply immediately after **Apply** or **OK**; the dialog carries no restart note. The module's `save()` calls `org.kde.KWin.reconfigure`, which refreshes KWin's `kwinrc` cache and makes `options.configChanged` fire in the running script. That handler re-reads Layout Inheritance, padding (`regapAll()`), Auto-Tiling (auto-tiling existing windows when enabled), and Dynamic Layout (normalizing when enabled); enabling or disabling Persistent Floaters applies the Keep Above flag to every open window. Virtual Desktops, Force Padding, maximize/fullscreen behavior, and the Exceptions list are read at their point of use. Only installing a new script or module version still requires restarting the session or disabling/re-enabling Tilewaffle.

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

### 9. Maximized and fullscreen/borderless windows
Both behaviors are part of auto-tiling: they are gated by `autoTiling` (with it off nothing here runs), but a window already being managed when auto-tiling is switched off is still restored/returned on its way out.

#### 9a. Maximize keeps the custom tile
KWin's `maximize()` calls `exitQuickTileMode()`, which forgets the window from its custom tile; the leaf stays in the tree but becomes empty. To keep the user's tile:
- Capture the current leaf's **plain rect** (plus output name and desktop id) on `maximizedAboutToChange`, before KWin forgets it. Tile-edge resizing can change this rect without `tileChanged`; last-tracked geometry is only a compatibility fallback.
- While the window is maximized, keep that slot **reserved**: it is excluded from free-slot searches and from layout shrinking, and the reserved count is added to the window count when the dynamic layout chooses how many leaves to keep. If KWin reshapes the tree while the slot is maximized, the reserved **count** still keeps one slot free even when the remembered rect no longer matches a leaf.
- On unmaximize, place the window back into the matching leaf when it still exists and is still free; otherwise run the normal new-window pipeline.
- When a maximized custom-tiled window loses focus, request `setMaximize(false, false)` and restore its reserved tile on the maximize acknowledgement. Keep focus on the newly activated window. Fullscreen games and maximized floating/native-quick-tiled windows are excluded.
- A manual drag/resize out of the maximized state releases the reservation (the user is taking the window out), and closing a maximized window releases it and reflows the layout.
- Only **custom** tiles are reserved. A window maximized out of a native 8-zone quick tile keeps KWin's behavior.
- Works with dynamic tiling on or off; the reservation count and the reading-order placement both honor it.

#### 9b. Fullscreen / borderless apps and games
Detection: `win.fullScreen === true` is authoritative. A screen-sized, borderless window is also treated as a game when it is a normal, non-transient/non-special/non-popup window that is **not maximized**, has `noBorder`, and whose frame fills the output's `FullScreenArea` within 4 px. This includes a game that was tiled during startup and then requests a frame larger than its tile. A tile that itself fills the output is excluded to avoid mistaking a lone full tile for a game. Pending maximize requests and reserved slots suppress the heuristic. Exceptions prevent entry into fullscreen management, including at load; Spectacle capture overlays must stay on their original desktop.

Exceptions bypass automatic per-window management, including maximize reservation/restoration, forced padding, and automatic group raising. Explicit tiling shortcuts and swaps remain available. If a managed fullscreen window later matches an exception, its existing desktop cleanup completes on exit, without re-tiling or reserving it. Shared layout/padding still applies to explicitly tiled exceptions.

On entry, if the window held a custom tile, free it (so the layout reflows) and remember its rect; the window is never auto-tiled while it is handled as fullscreen.

KWin's `requestTile(nullptr)` restores its saved windowed geometry even during fullscreen. Capture the intended fullscreen rect before detaching, then reapply it immediately; suppress transition re-entry during that operation. Watch `decorationPolicyChanged` as well as geometry/fullscreen signals so setting borderless after resizing is detected.

A lone tile with padding greater than the 4 px tolerance can still be outgrown: a borderless frame filling that padding is a fullscreen transition. An unpadded tile already filling the output is geometrically indistinguishable and remains tiled unless true fullscreen is requested.

- **Virtual Desktops ON + one enabled output** (`autoCreateVirtualDesktops`): move the window to its **own dedicated virtual desktop** (created unnamed at the end on first use, reused if it still exists when the script loads), then follow it with the view. That desktop is **exclusive**: no auto-tiling and no layout normalization happen on it. On exit, move the window back to the desktop it came from, switch back to that desktop, restore its previous tile when possible, and delete the dedicated desktop if it is now empty. A window that went fullscreen **while maximized** returns maximized and keeps its slot reserved (unmaximizing then restores it), because KWin only restores the pre-fullscreen geometry and leaves the maximize mode untouched. Closing the window also deletes the desktop. When the script loads with a fullscreen window already alone on a non-first desktop, that desktop is adopted as the dedicated one instead of creating another; its origin falls back to the first desktop.
- **Virtual Desktops ON + multiple enabled outputs**: a dedicated desktop hides every monitor, not just the one the window fills, so the window **floats in place** exactly as it does with Virtual Desktops off. Other monitors keep their windows and the view does not change. The check counts enabled logical outputs at the moment fullscreen begins (`workspace.screens`); disabled connectors do not count, and a monitor count that changes later only affects subsequent transitions. A video, a game, or any other fullscreen app follows the same rule.
- **Load with a stranded dedicated desktop**: with multiple outputs, a fullscreen window already alone on a non-first desktop is moved back to the first desktop (and that now-empty desktop is removed, unless it is the first). The view follows only if it was already showing that desktop, so a reload never yanks the user away from unrelated work. Single-output sessions keep the existing adoption behavior.
- **Virtual Desktops OFF**: leave the window **floating on the current desktop** without consuming a tile; the freed tile reflows the layout. On exit, KWin restores the pre-fullscreen geometry and, for a window that had a tile, the script places it back in its previous slot (or the normal pipeline if that slot is gone); a window that went fullscreen while maximized stays maximized over its reserved slot. A manual drag/resize out leaves the user's geometry alone.
- **Minimize / restore** with a dedicated desktop: minimizing switches the view back to the origin desktop, restoring switches to the dedicated one; the hidden game stays on its own desktop.
- **Raise the layout over a floating game**: while an inactive floating fullscreen window is on the desktop, activating any tiled window raises every tiled window on that desktop above it, so Alt+Tab / focusing a tile reveals the whole layout at once.
- A tiled window that requests true fullscreen is always given the game treatment, even if the user explicitly tiled it.

State is plain data only — desktop ids as strings, output names, rects, booleans — never a KWin object.

### 10. Custom tiling shortcut setup

- The configuration form uses **Tiling / Layout**, **Exceptions**, and **Setup Tools** headings to visually separate behavior settings, exclusions, and shortcut setup.
- **Set Shortcuts**, under **Setup Tools**, is independent of Auto-Tiling and immediately transfers all current bindings from KWin's four `Window Quick Tile Left/Right/Top/Bottom` actions to the matching `Window Custom Quick Tile …` actions. It does not assume Meta+Arrow, alter defaults, or touch diagonal actions. Existing destination bindings are merged without duplicates.
- A preview lists all eight actions and their current/proposed bindings. Cancel makes no changes. Unassigned source actions are a no-op, not an invitation to take Meta+Arrow from another action.
- Use the running KGlobalAccel service's `shortcutKeys`, `setForeignShortcutKeys`, and `globalShortcutAvailable` D-Bus methods. The foreign setter persists assignments and emits `yourShortcutsChanged` so KWin updates immediately. Preserve full multi-chord sequences using the modern `a(ai)` wire format; do not edit `kglobalshortcutsrc` directly or register competing KWin actions.
- Validate registered actions, reread the preview snapshot before writing, clear changed assignments before transferring, reject conflicts, and verify read-back. On failure, attempt to restore the snapshot and report restoration failures explicitly.
- Save plain portable key sequences in `tilewaffle-shortcutsrc` before applying. **Unset Shortcuts** previews the reverse operation and restores only when the eight current assignments still match the saved post-setup snapshot; otherwise it refuses rather than overwrite subsequent edits. Undo survives closing the dialog. Global shortcut changes remain after disabling Tilewaffle and are independent of Apply, Cancel on the main settings dialog, and Restore Defaults.
- Both buttons have short tooltips and extended What's This/Shift help. Setup's extended help explains that regular Quick Tile ignores the custom layout and breaks Tilewaffle's layout-based tiling, and that replacing the invoked actions with Custom Quick Tile fixes it.
- Tests cover retained destination keys, multi-chord sequences, empty sources, repeated setup, stale snapshots, conflict/failure restoration, tooltips, and an opt-in live D-Bus round-trip using an isolated temporary component.

## Design / mechanism (KWin 6 scripting API)

- Globals (KWin 6, no `KWin.` prefix): `workspace`, `options`, `registerShortcut(...)`, `readConfig(key, default)`, `writeConfig(key, value)`.
- **Custom root:** `workspace.rootTile(output, desktop)` (Plasma 6.7+; falls back to `workspace.tilingForScreen(output).rootTile` on 6.3–6.6). `rootTile()` returns the *custom* root the tile editor arranges — **not** the quick root.
- **Gaps:** reach a `QuickRootTile` by walking up `win.tile → parent → …` from a quick-tiled window; confirm it is **not** the custom root; set its `padding` to the custom root's `padding` and inset the window frame by that padding. Re-apply on `croot.paddingChanged`, `options.configChanged`, `screensChanged`, `virtualScreenGeometryChanged`.
- **Free-tile lookup:** custom root → recurse `tile.tiles` to leaf tiles; a free one has `tile.windows.length === 0`. Place via `win.tile = leafTile` (or `leafTile.manage(win)`).
- **Swap:** remember each window's previous tile as **plain geometry** (a rect) keyed by `win.internalId`, plus its output **name** and desktop **id** — never a `Tile` object. On `tileChanged` into an occupied tile, look the previous tile up again in the current tree by matching that rect (`findLeafByRect`), and move each occupant there (`occ.tile = oldTile`); if there is no such tile (the mover was floating, changed desktop, or the tile is gone), set `occ.tile = null` and centre it. Centre = `workspace.clientArea(KWin.MaximizeArea, win)` minus the window's size, written to `win.frameGeometry`. A `swapping` flag is the re-entrancy guard. **Important:** the remembered rect is only updated when the window actually has a tile — while a window is dragged it briefly floats (`tile` → `null`), so the previous rect is preserved for the drop. Tree surgery (split/promotion) can move a window without a `tileChanged` signal, so every normalize/shrink re-tracks all windows under the root. The move-to-tile shortcut does not use this lookup at all: it captures `win.tile` before moving and swaps explicitly. **Why geometry, never the tile:** KWin deletes a removed tile with `deleteLater()`, so a held handle becomes a dangling C++ pointer; writing a window into it later crashes `kwin_wayland` (and a resize/close that reshapes the tree makes that easy to hit).
- **Virtual desktop:** iterate `workspace.desktops` for the cross-desktop free-slot search (feature 2, step 2). To place on another desktop, move the window with `win.desktops = [d]`, switch the view with `workspace.currentDesktop = d`, then tile it. To create one (last resort, feature 5): `workspace.createDesktop(position, name)` returns `void`; a desktop created at `position == count` is appended, so the new one is the **last** entry of `workspace.desktops`.
- **Dynamic layout (feature 7):** reshapes KWin's own tile tree using the `CustomTile` scripting API. `tile.split(direction)` (a `Q_INVOKABLE`; `direction` is `KWin::Tile::LayoutDirection` — `Floating=0`, `Horizontal=1`, `Vertical=2`) halves the leaf (keeping its window) and adds a new empty sibling, or — for the root / a full parent — turns the tile into a two-child layout (KWin re-manages its window into a child). `tile.remove()` removes a leaf and KWin reflows the rest; a window in the removed leaf is unmanaged/re-managed, and the tile is deleted with `deleteLater()`. A leaf's `tile.tiles` (empty list) and `tile.windows` distinguish leaves from layout nodes; `tile.parent` gives the enclosing node; `tile.absoluteGeometry` gives the on-screen rect (reading order / remembered rects); `tile.relativeGeometry` gives the 0..1 rect (choosing which leaf to split). Normalize = drop surplus **empty** leaves → `split()` until one leaf per window (`N = min(count, cap)`) → place one window per leaf with `win.tile = leaf` (which evacuates it from any other tile). Shrink = `remove()` **only strictly empty leaves**. The script never removes an occupied leaf and never keeps a `Tile` handle after an operation. Orientation comes from **the output being shaped** (`workspace.clientArea(KWin.MaximizeArea, output, desktop)`, falling back to `output.geometry`), so a landscape primary and a portrait secondary each get their own cap; the slot search iterates all screens.
- **Maximize (feature 9a):** KWin's `maximize()` emits `maximizedAboutToChange` before calling `exitQuickTileMode()` → `TileManager::forgetWindow()` → `Tile::forget()`. Capture the live custom leaf at that request signal. The leaf stays in the tree, but tile-change and maximize acknowledgements can arrive in either order; reservation must not depend on their ordering. `win.maximizeMode` is numeric; the plain-JS `KWin` global does not export `MaximizeMode`, so restore is compared against `0`. Reservations store only `{rect, outputName, desktopId}`. Their count protects capacity even if KWin reshapes the layout.
- **Fullscreen (feature 9b):** signals `win.fullScreenChanged`, `win.maximizedAboutToChange`, `win.maximizedChanged`, `win.frameGeometryChanged`, `win.minimizedChanged`, `workspace.windowActivated`; properties `win.fullScreen`, `win.fullScreenable`, `win.noBorder`, `win.frameGeometry`, `win.maximizeMode`; areas `workspace.clientArea(KWin.FullScreenArea, win)` / `MaximizeArea`. A borderless game fills the fullscreen area; a window that fills only the smaller maximize area (panel struts) is maximized. Desktop moves use `win.desktops = [d]`; dedicated desktops are created with `workspace.createDesktop(count, "")` and removed with `workspace.removeDesktop(d)`; the view follows with `workspace.currentDesktop = d`. Raising uses `workspace.raiseWindow(w)` over `workspace.stackingOrder` (falling back to `windowList()`). In KWin 6.8 an inactive fullscreen window is in `NormalLayer`, so re-raising the tiled windows above it works; `windowActivated` fires after the activation/layer update. `maximizedAboutToChange` closes the gap where KWin has already applied the maximize geometry but the client has not yet acked `maximizeMode`; the signal is connected defensively (guarded) so an older KWin without it still works.
- Identity: `win.internalId` (stable UUID). KWin exposes it as a UUID object; compare its string representation when matching stored keys.
- Screen ordering: `workspace.screens`, active = `workspace.activeScreen`.

## Settings (script KConfig group `[Script-tilewaffle]`)
| Key | Type | Default | Meaning |
|---|---|---|---|
| `autoTiling` | bool | `true` | Enable auto-tiling and the automatic behaviors (features 2, 3, 5, 7 & 9); explicit swaps still work |
| `forceQuickRootTilePadding` | bool | `false` | Gap the classic quick-tile zones (feature 1) |
| `autoCreateVirtualDesktops` | bool | `false` | Create and delete virtual desktops (feature 5), and give fullscreen games a dedicated desktop instead of floating them (feature 9b); requires `autoTiling` |
| `useDynamicTilingLayout` | bool | `false` | Reshape the layout to match the window count, up to 4 landscape / 2 portrait (feature 7; requires `autoTiling`) |
| `exceptions` | StringList | Spectacle, Flameshot IDs | Application class/instance/desktop ID/path or `/title regex/i` |
| `layoutInheritance` | Bool | `true` | Share padding across desktops; copy the first desktop's layout only to new desktops when Dynamic Layout is inactive |
| `persistentFloaters` | Bool | `false` | Keep floating windows above tiled windows on the same desktop; independent of `autoTiling` |

*(Quick-tile gap mirrors KWin's native `padding`; no separate value.)*

## Repository & install
- Project and package ID: `tilewaffle`.
- Layout (KWin/Script package: `metadata.json` at root, script under `contents/`):
  ```
  tilewaffle/
    metadata.json          # KPlugin metadata (KWin/Script)
    contents/
      code/main.js         # the script
      config/main.xml      # KConfig schema (autoTiling, useDynamicTilingLayout, forceQuickRootTilePadding, autoCreateVirtualDesktops, exceptions)
      ui/config.ui         # settings dialog (checkboxes + KEditListWidget for exceptions)
    docs/tilewaffle-spec.md # this spec
    README.md
    LICENSE
    .gitignore
  ```
- Install both the script and configuration module with CMake (see README), then enable in System Settings → Window Management → KWin Scripts. Installed metadata references the module at its configured absolute install path, including for user-local prefixes.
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
- **Maximize keeps a slot:** the reserved leaf is skipped by the free-slot search and protected from `remove()` and from being chosen as a split target; the reserved **count** also pads `N = min(windows + reserved, cap)` so a reshaped tree still keeps a slot free. Unmaximize finds the leaf by its remembered rect, or falls back to the normal pipeline if the layout changed. Dragging/resizing out of the maximized state or closing the window drops the reservation; closing also shrinks the now-empty slot. Moving a maximized window to another desktop releases the old slot and reflows it, but a fullscreen window's move to its dedicated desktop does **not** (its origin slot stays reserved). Only custom tiles are reserved — native quick tiles keep KWin's behavior.
- **Maximize across fullscreen:** a window that goes fullscreen while maximized keeps its slot reserved the whole time; on exit it returns still maximized (KWin's `setFullScreen(false)` restores geometry only), so the script re-reserves the slot instead of tiling it. Unmaximizing then restores the tile.
- **Fullscreen is re-entrancy-safe:** entry/exit are funneled through `maybeFullscreenTransition`, guarded by `handlingFullscreen`, and every geometry/desktop/fullscreen signal is idempotent. Moving a game onto its dedicated desktop also emits desktop/output signals; the guard prevents a second transition while that happens.
- **Tiled window going fullscreen:** true fullscreen is applied even to a window the user tiled; its tile is freed and the layout reflows. A borderless frame that outgrows its smaller startup tile is detected too; a lone screen-sized tile is excluded. Detaching preserves fullscreen geometry instead of leaving KWin's stale windowed restore rect.
- **Dedicated desktop lifecycle:** created unnamed (the last desktop) on first use, reused on re-entry only while the window is still handled; adopted at load when a fullscreen window is already alone on a non-first desktop (origin falls back to the first desktop); returned to and deleted when empty on exit or close, even if the option was switched off in the meantime; an exclusive desktop is never tiled or normalized.
- **Minimize on a dedicated desktop:** minimizing switches the view to the origin desktop and restoring switches back to the dedicated one; the game is not un-tiled or re-tiled by the minimize pipeline.
- **VD off restore:** KWin restores the pre-fullscreen geometry itself; the script only puts a previously tiled window back into its slot. A manual drag/resize out of fullscreen marks the exit manual and leaves the user's geometry untouched.
- **Alt+Tab over a floating game:** while an inactive floating fullscreen window shares the desktop, activating a tiled window raises every tiled window on that desktop (`workspace.raiseWindow`) so the whole layout comes forward; the floating game is not raised.
- **Fullscreen-to-borderless switching:** a window that stays screen-sized and borderless remains managed when protocol fullscreen ends. Grid visibility also checks live fullscreen/borderless windows, so signal-order gaps in the tracking records do not hide the rest of the grid.
- **No new config keys:** both behaviors reuse `autoTiling` and `autoCreateVirtualDesktops`; the dialog is unchanged.
- HiDPI: use `clientArea` / tile geometry (logical px), not raw screen geometry.

## Related
- Native gapped quick-tiling: KWin's **Custom Quick Tile** shortcuts snap to the user's `Meta+T` layout (the custom tiles), which already carry the native padding. This is why the classic quick-tile gap is an opt-in extra rather than a core feature.
- Upstream bug for the gap: KDE **530079** (Quick Tile ignores the padding setting). If merged, the quick-tile-gaps part becomes native; Tilewaffle' auto-tile / monitor-move / exceptions remain valuable.
- Reference implementation for the gaps mechanism: `quicktilegaps` (GPL-3.0), credited in the README.

## License
GPL-3.0-or-later.
