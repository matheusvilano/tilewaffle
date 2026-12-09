// SPDX-FileCopyrightText: 2026 Matheus Vilano
// SPDX-License-Identifier: GPL-3.0-or-later

// LonyTiles
//
// A thin, additive tweak to KWin tiling. It does NOT replace native tiling --
// the tile editor (Meta+T), Shift+drag and drag-to-float all keep working. It
// adds:
//
//   1. Auto-tile new windows into the first free tile (active screen first).
//      If the current desktop has no free slot, the other EXISTING virtual
//      desktops are searched before the window is left floating.
//   2. Auto-tile a window moved to another monitor (native Meta+Shift+L/R).
//   3. Swap: dropping a window onto an occupied tile swaps it with the
//      occupant (the occupant goes to the mover's previous tile, or floats at
//      the screen centre if the mover was floating) instead of stacking.
//   4. Virtual-desktop management (opt-in, autoCreateVirtualDesktops): create
//      a virtual desktop when no existing desktop has a free slot, and delete a
//      non-first desktop when its last window is closed. Requires feature 1.
//   5. Per-app exceptions (a proper add/remove list) and an autoTiling switch.
//   6. Opt-in gapped classic quick-tile zones (forceQuickRootTilePadding,
//      off by default), mirroring KWin's native tiling padding. KWin already
//      ships Custom Quick Tile shortcuts that gap natively, so this is an extra
//      for the classic 8-zone quick tiles (see KDE 530079).
//   7. Opt-in dynamic layout (useDynamicTilingLayout, off by default): keep the
//      tile tree in the canonical form for the window count, capped at 4
//      (landscape) / 2 (portrait) (landscape: full; side-by-side; one
//      full-height tile + two stacked beside it; 2x2 grid; portrait: full;
//      top/bottom). It only ever splits leaves or removes EMPTY leaves, then
//      places the windows one-per-leaf in reading order -- so it is safe from
//      any starting shape, idempotent, and applied to every virtual desktop.

let interactive = false;    // a manual move/resize is in progress
let placing = false;        // we are mid auto-tile (suppresses feedback loops)
let swapping = false;       // we are mid swap (suppresses feedback loops)
let reconciling = false;    // we are reshaping the tile tree (no swaps/feedback)
let dragSrcOutputName = null; // output the current drag started on (name)
let dragStartedTiled = false; // the dragged window was tiled when the drag began
let dragFloated = false;      // the drag un-tiled the window (a move, not a resize)
const paddingConnected = []; // custom roots whose paddingChanged we already wired
// IMPORTANT: never keep Tile objects across operations. KWin deletes a removed
// tile with deleteLater(), so a stored handle becomes a dangling C++ pointer and
// touching it crashes the whole compositor. Remember plain geometry instead.
const lastRect = {};          // window internalId -> last tile rect (plain values)
const lastOutputName = {};    // window internalId -> last output name (string)
const lastDesktopId = {};     // window internalId -> desktop id at last tracking

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
function readBool(key, fallback) {
    const v = readConfig(key, fallback);
    if (typeof v === "boolean") return v;
    return v === "true";
}

// Master switch for the auto-tile behaviours (features 1, 2, 3, 4).
function autoTilingEnabled() {
    return readBool("autoTiling", true);
}

// When on, classic quick-tile zones are gapped by mirroring the custom root's
// padding. When off (default), LonyTiles leaves quick tiles exactly as KWin
// draws them -- the native Custom Quick Tile shortcuts already give gapped
// quick-tiling, so this is an opt-in for the classic 8-zone quick tiles.
function forceQuickRootTilePadding() {
    return readBool("forceQuickRootTilePadding", false);
}

// When on, and no free tile exists, a new virtual desktop is created and the
// window tiled there instead of floating. Requires auto-tiling: the config UI
// greys this switch out when Auto-Tiling is off, and a stale saved value must
// not keep the behavior alive either.
function autoCreateVirtualDesktopsEnabled() {
    return autoTilingEnabled()
        && readBool("autoCreateVirtualDesktops", false);
}

// The same switch also deletes a non-first virtual desktop once its last window
// is closed (the two behaviors are one option in the config UI).
function deleteEmptyDesktopsEnabled() {
    return autoCreateVirtualDesktopsEnabled();
}

// Exceptions may be stored as a QStringList (list) or a comma-separated string.
function exceptionList() {
    let v = readConfig("exceptions", []);
    if (v === undefined || v === null) v = [];
    if (!Array.isArray(v)) {
        v = ("" + v).split(",");
    }
    return v
        .map(function (s) { return ("" + s).trim().toLowerCase(); })
        .filter(function (s) { return s.length > 0; });
}

// Normalize the window's desktop-file identity to a bare id: it may be a bare
// id ("org.kde.foo") or a full path ("/opt/.../foo.desktop").
function desktopFileId(win) {
    let d = (win.desktopFileName || "").toLowerCase();
    if (!d) return "";
    const slash = d.lastIndexOf("/");
    if (slash >= 0) d = d.slice(slash + 1);
    if (d.endsWith(".desktop")) d = d.slice(0, -8);
    return d;
}

function isException(win) {
    const list = exceptionList();
    if (!list.length) return false;
    const cls = (win.resourceClass || "").toLowerCase();
    const dfn = desktopFileId(win);
    for (let i = 0; i < list.length; i++) {
        if (list[i] === cls || (dfn && list[i] === dfn)) return true;
    }
    return false;
}

// A window is auto-tile-able if the feature is on, it is a plain top-level
// window (not a dialog/popup/transient/special surface) and not excepted.
//
// `popupWindow` is essential: KWin's *internal* windows (tooltips, decoration
// pop-ups such as the close-button hover tooltip) report normalWindow === true
// (InternalWindow::windowType() is always Normal), so they would otherwise be
// auto-tiled. isPopupWindow() is the one check that catches both those
// (via the Qt::Popup flag) and the standard popup types (Tooltip, PopupMenu,
// DropdownMenu, ComboBox).
function autoTileAllowed(win) {
    return autoTilingEnabled()
        && swapAllowed(win);
}

// A window the tiling behaviour may act on: a plain top-level window, not an
// exception. Whether auto-tiling is enabled does NOT enter here, because an
// explicit user action (drag-drop onto a tile, move-to-tile shortcut) should
// work even when automatic placement is off -- the same way KWin's own tile
// editor does.
function swapAllowed(win) {
    return !!win && !!win.normalWindow
        && !win.transient && !win.specialWindow
        && win.popupWindow !== true
        && !isException(win);
}

// ---------------------------------------------------------------------------
// Tile helpers
// ---------------------------------------------------------------------------
function topmost(tile) {
    let root = tile;
    while (root && root.parent) root = root.parent;
    return root;
}

// The custom-tiling root for an output + desktop -- the tree the tile editor
// (Meta+T) arranges. The classic quick-tile zones live under a separate
// QuickRootTile, which is NOT returned here.
function customRootFor(output, desktop) {
    if (!output) return null;
    if (typeof workspace.rootTile === "function") { // Plasma 6.7+
        return workspace.rootTile(output, desktop || workspace.currentDesktop) || null;
    }
    const tiling = workspace.tilingForScreen(output.name); // < 6.7 fallback
    return tiling ? tiling.rootTile : null;
}

function customRoot(win) {
    const desktop = (win.desktops && win.desktops.length > 0)
        ? win.desktops[0]
        : workspace.currentDesktop;
    return customRootFor(win.output, desktop);
}

// Re-gap all quick-tiled windows whenever the custom padding is edited, so the
// mirrored gaps always track KWin's own tiling padding.
function connectPaddingChanged(croot) {
    if (!croot || paddingConnected.indexOf(croot) >= 0) return;
    paddingConnected.push(croot);
    croot.paddingChanged.connect(function () { regapAll(); });
}

// Leaf tiles (no children) that currently hold zero windows.
function freeLeafTiles(root) {
    const free = [];
    (function walk(tile) {
        if (!tile) return;
        const children = tile.tiles || [];
        if (children.length === 0) {
            if ((tile.windows || []).length === 0) free.push(tile);
        } else {
            for (let i = 0; i < children.length; i++) walk(children[i]);
        }
    })(root);
    return free;
}

function orderedScreens() {
    const screens = (workspace.screens || []).slice();
    const active = workspace.activeScreen;
    const idx = screens.indexOf(active);
    if (idx > 0) { screens.splice(idx, 1); screens.unshift(active); }
    return screens;
}

function placeInTile(win, tile, output) {
    try {
        if (output && win.output && win.output.name !== output.name) {
            workspace.sendClientToScreen(win, output);
        }
        win.tile = tile;
    } catch (e) {
        print("LonyTiles: placement failed: " + e);
    }
}

// A leaf holds windows; a layout node holds children. A window may be parked on
// a layout node by KWin, but an occupant must only ever be written into a leaf.
function isLeafTile(tile) {
    return !!tile && (!tile.tiles || tile.tiles.length === 0);
}

// ---------------------------------------------------------------------------
// Swap behaviour (feature 3)
// ---------------------------------------------------------------------------
function trackTile(win) {
    if (!win || !win.internalId) return;
    // Remember the tile's rectangle as plain numbers, never the Tile object.
    const tile = win.tile;
    if (tile) {
        const g = tile.absoluteGeometry;
        if (g && typeof g.x === "number") {
            lastRect[win.internalId] = {
                x: g.x, y: g.y, width: g.width, height: g.height
            };
            const d = winDesktop(win);
            if (d && d.id !== undefined) lastDesktopId[win.internalId] = String(d.id);
        }
    }
    if (win.output) lastOutputName[win.internalId] = win.output.name;
}

// Track every window currently held by a tile under root. Tree surgery (split)
// can move a window to another tile WITHOUT emitting tileChanged, so re-track
// explicitly after reshaping; otherwise the remembered rect drifts and a later
// swap re-finds the wrong tile (or none) and strands the occupant.
function trackAllInRoot(root) {
    (function visit(tile) {
        if (!tile) return;
        (tile.windows || []).forEach(trackTile);
        (tile.tiles || []).forEach(visit);
    })(root);
}

// Output by name. Names are stable, unlike Output objects (a monitor can be
// unplugged, and its wrapper then becomes invalid -- same rule as tiles).
function outputByName(name) {
    if (!name) return null;
    const screens = workspace.screens || [];
    for (let i = 0; i < screens.length; i++) {
        if (screens[i].name === name) return screens[i];
    }
    return null;
}

function winDesktop(win) {
    return (win && win.desktops && win.desktops.length > 0)
        ? win.desktops[0]
        : workspace.currentDesktop;
}

// The leaf whose on-screen rect matches a remembered rect (within a small
// tolerance). Used by the swap, which must find the mover's PREVIOUS tile
// again after a drag without ever holding onto the Tile object itself.
function rectsClose(a, b) {
    const tol = 16; // committed tile geometry can land a few pixels off
    return Math.abs(a.x - b.x) <= tol
        && Math.abs(a.y - b.y) <= tol
        && Math.abs(a.width - b.width) <= tol
        && Math.abs(a.height - b.height) <= tol;
}

function findLeafByRect(root, rect) {
    if (!root || !rect) return null;
    const leaves = allLeafTiles(root);
    for (let i = 0; i < leaves.length; i++) {
        const g = leaves[i].absoluteGeometry;
        if (g && typeof g.x === "number" && rectsClose(g, rect)) return leaves[i];
    }
    return null;
}

// The tile a window was last remembered on, re-found in the CURRENT tree. Returns
// null when there is no record, the window has since changed desktop (the rect
// would be meaningless there), or the tile is gone. Never returns a stored Tile.
function rememberedTile(win) {
    if (!win || !win.internalId) return null;
    const rec = lastRect[win.internalId];
    if (!rec) return null;
    const desktop = winDesktop(win);
    if (desktop && lastDesktopId[win.internalId] !== undefined
        && lastDesktopId[win.internalId] !== String(desktop.id)) {
        return null;
    }
    const out = outputByName(lastOutputName[win.internalId]);
    const root = out ? customRootFor(out, desktop) : null;
    return root ? findLeafByRect(root, rec) : null;
}

// Whether a window sits on the virtual desktop with this (stringified) id.
// An unknown id means "do not check" (single-desktop setups, old records).
function sameDesktopAs(win, desktopId) {
    if (desktopId === undefined || desktopId === null) return true;
    const d = winDesktop(win);
    return !d || String(d.id) === String(desktopId);
}

// A virtual desktop by its (stringified) id.
function desktopById(id) {
    if (id === undefined || id === null) return null;
    const desktops = workspace.desktops || [];
    for (let i = 0; i < desktops.length; i++) {
        if (String(desktops[i].id) === String(id)) return desktops[i];
    }
    return null;
}

// The tile a dragged window vacated, looked up on the screen and desktop the
// drag STARTED on. A drag handler cannot use rememberedTile(): by the time the
// window is dropped its output (and possibly its desktop) already point at the
// destination, while the remembered rect belongs to the origin screen.
function vacatedTileAt(win, srcOutputName) {
    if (!win || !win.internalId) return null;
    const rec = lastRect[win.internalId];
    if (!rec) return null;
    const out = outputByName(srcOutputName) || outputByName(lastOutputName[win.internalId]);
    if (!out) return null;
    const desktop = desktopById(lastDesktopId[win.internalId]) || winDesktop(win);
    const root = customRootFor(out, desktop);
    if (!root) return null;
    const leaf = findLeafByRect(root, rec);
    if (!leaf) return null;
    return ((leaf.windows || []).length === 0) ? leaf : null;
}

function clearTracking() {
    let k;
    for (k in lastRect) delete lastRect[k];
    for (k in lastOutputName) delete lastOutputName[k];
    for (k in lastDesktopId) delete lastDesktopId[k];
}

// Centre a (floating) window on its screen's work area.
function centerWindow(win) {
    if (!win || !win.output) return;
    try {
        const area = workspace.clientArea(KWin.MaximizeArea, win);
        const w = win.width;
        const h = win.height;
        if (!(w > 0) || !(h > 0)) return;
        win.frameGeometry = {
            x: area.x + (area.width - w) / 2,
            y: area.y + (area.height - h) / 2,
            width: w,
            height: h
        };
    } catch (e) {
        print("LonyTiles: center failed: " + e);
    }
}

// When a window is placed into an already-occupied tile, KWin stacks them.
// Swap instead: the mover keeps the tile, and each occupant moves to the
// mover's previous tile -- or, if the mover had no tile of its own (was
// floating), floats at the centre of its screen.
function swapIfOccupied(win) {
    if (swapping || reconciling) return;
    const newTile = win.tile;
    if (!newTile) return;              // un-tiled: nothing to swap (yet)
    if (!autoTilingEnabled() || !swapAllowed(win)) return;
    const occupants = (newTile.windows || []).filter(function (w) { return w !== win; });
    if (!occupants.length) return;     // tile is free: no swap needed

    // Find the mover's previous tile again by geometry (never by held object).
    // Landing back on that same tile is not a move at all: leave it alone (and
    // never evacuate whatever else it already held). Only a tile that is now
    // EMPTY can be the hole the mover left; a match that still holds windows is
    // a stale rect and must not be used either.
    const prevTile = rememberedTile(win);
    if (prevTile && prevTile === newTile) return;
    const oldTile = (prevTile && (prevTile.windows || []).length === 0) ? prevTile : null;
    const prevOut = outputByName(lastOutputName[win.internalId]) || win.output;

    swapping = true;
    try {
        for (let i = 0; i < occupants.length; i++) {
            const occ = occupants[i];
            if (oldTile && isLeafTile(oldTile)) {
                placeInTile(occ, oldTile, prevOut || win.output);
            } else {
                // The mover was floating (or its old tile is gone): float the
                // occupant at the centre of the mover's previous screen.
                if (prevOut && occ.output && occ.output.name !== prevOut.name) {
                    try {
                        workspace.sendClientToScreen(occ, prevOut);
                    } catch (e) {}
                }
                occ.tile = null;
                if (occ.internalId) delete lastRect[occ.internalId];
                centerWindow(occ);
            }
            // The occupant moved without a user-visible tile change; refresh its
            // remembered rect now so a later swap has a correct origin.
            trackTile(occ);
        }
    } finally {
        swapping = false;
    }
}

// A Shift+drag released over a tile is the mouse equivalent of the move-to-tile
// shortcut, and must behave identically. KWin has ALREADY assigned the drop
// target by the time interactiveMoveResizeFinished fires: the scripting `tile`
// property reads the REQUESTED tile, which setQuickTileMode() sets synchronously
// inside finishInteractiveMoveResize(). The tileChanged signal, however, only
// fires later, when the Wayland client acknowledges the configure -- and this
// same handler may shrink the screen before that, deleting the now-empty origin
// tile the swap needs. So do the swap here, synchronously, exactly like the
// shortcut: occupants go to the tile the mover actually vacated (or float if it
// was not tiled when the drag began), then the drop target (which now holds only
// the mover) is final.
//
// `hadTile` is whether the window was tiled when the drag started, and
// `srcOutputName` is the screen it started on. A window that was already
// floating has no origin tile to hand to an occupant, even if it was tiled at
// some point in the past (lastRect may be stale).
function swapOnDrop(win, hadTile, srcOutputName) {
    if (!win || !swapAllowed(win)) return false;
    const newTile = win.tile;
    if (!newTile || !isLeafTile(newTile)) return false;
    // Dropped back on the tile it started on: not a move, leave it (and any
    // window it already shared the tile with) alone.
    const originRect = hadTile ? lastRect[win.internalId] : null;
    const dropGeom = newTile.absoluteGeometry;
    if (originRect && dropGeom && typeof dropGeom.x === "number"
        && rectsClose(dropGeom, originRect)) {
        return false;
    }
    const occupants = (newTile.windows || []).filter(function (w) { return w !== win; });
    if (!occupants.length) { trackTile(win); return false; }

    const srcTile = hadTile ? vacatedTileAt(win, srcOutputName) : null;
    if (srcTile === newTile) return false; // dropped back on its own tile
    const srcLeaf = isLeafTile(srcTile) ? srcTile : null;
    const prevOut = outputByName(srcOutputName)
        || outputByName(lastOutputName[win.internalId]) || win.output;

    // The origin tile lives on the desktop the drag started on. If the drag
    // also changed the window's desktop (per-output desktops), an occupant on
    // the destination desktop cannot be managed into it -- KWin would reject
    // the write and the two windows would stay stacked. Float it instead.
    const srcDesktopId = lastDesktopId[win.internalId];

    const wasSwapping = swapping;
    swapping = true; // a tileChanged for any of these writes must not recurse
    try {
        for (let i = 0; i < occupants.length; i++) {
            const occ = occupants[i];
            if (srcLeaf && sameDesktopAs(occ, srcDesktopId)) {
                placeInTile(occ, srcLeaf, prevOut || win.output);
            } else {
                // The mover came from nowhere tiled (floating): the occupant
                // floats at the centre of the screen the drag started on.
                if (prevOut && occ.output && occ.output.name !== prevOut.name) {
                    try { workspace.sendClientToScreen(occ, prevOut); } catch (e) {}
                }
                occ.tile = null;
                if (occ.internalId) delete lastRect[occ.internalId];
                centerWindow(occ);
            }
            trackTile(occ);
        }
    } finally {
        swapping = wasSwapping;
    }
    trackTile(win);
    return true;
}

// ---------------------------------------------------------------------------
// Auto-tile (features 1, 2, 4, 5)
// ---------------------------------------------------------------------------
// The first free leaf tile on a given desktop (active screen first).
// Returns {tile, output} or null.
function findFreeTile(desktop) {
    if (!desktop) return null;
    const screens = orderedScreens();
    for (let i = 0; i < screens.length; i++) {
        const output = screens[i];
        const root = customRootFor(output, desktop);
        if (!root) continue;
        const free = freeLeafTiles(root);
        if (free.length) return { tile: free[0], output: output };
    }
    return null;
}

// Move a window onto a virtual desktop, follow it with the view, and tile it
// into the given slot. Returns true on success.
function moveToDesktopAndTile(win, desktop, slot) {
    try {
        win.desktops = [desktop];
    } catch (e) {
        print("LonyTiles: desktop move failed: " + e);
        return false;
    }
    try {
        workspace.currentDesktop = desktop;
    } catch (e) {
        print("LonyTiles: desktop switch failed: " + e);
    }
    placeInTile(win, slot.tile, slot.output);
    return true;
}

// Place a newly added window.
//
// Dynamic tiling ON: pick a desktop with room (own first, then other existing
// desktops, then a new one) and normalize that screen so the window gets a tile
// and the layout is in the canonical form. If there is no room anywhere the
// window is left floating.
//
// Dynamic tiling OFF: place into the first free tile, searching in this order:
//   1. the window's own desktop (active screen first);
//   2. any other EXISTING virtual desktop with a free slot (desktop order);
//   3. a newly created virtual desktop (opt-in);
//   4. floating.
function autoTileWindow(win) {
    if (!autoTileAllowed(win)) return;
    const startDesktop = (win.desktops && win.desktops.length > 0)
        ? win.desktops[0]
        : workspace.currentDesktop;
    const wasPlacing = placing;
    placing = true;
    try {
        if (useDynamicTilingLayout()) {
            dynamicAutoTile(win, startDesktop); // handles placement + layout
            return;
        }

        // Non-dynamic: the usual free-tile search.
        const own = findFreeTile(startDesktop);
        if (own) { placeInTile(win, own.tile, own.output); return; }

        const desktops = workspace.desktops || [];
        for (let i = 0; i < desktops.length; i++) {
            const d = desktops[i];
            if (!d || d === startDesktop) continue;
            const slot = findFreeTile(d);
            if (slot && moveToDesktopAndTile(win, d, slot)) return;
        }

        if (autoCreateVirtualDesktopsEnabled()) {
            if (createDesktopAndTile(win)) return;
        }
        // else: leave it floating.
    } finally {
        placing = wasPlacing;
    }
}

// Tile the windows that are already open when the script (re)loads or when
// auto-tiling is switched on. Without this, enabling LonyTiles only affects
// NEW windows and the desktop keeps its pre-existing floating windows.
//
// Deliberately conservative: each window is tiled on its OWN virtual desktop
// (any screen on it) and no desktop is ever created or switched. Auto-creating
// desktops for a whole session's backlog would be a nasty surprise (and, in
// non-dynamic mode, could create one desktop per window).
function autoTileExisting() {
    if (!autoTilingEnabled()) return;
    const wins = workspace.windowList() || [];
    const wasPlacing = placing;
    placing = true;
    try {
        for (let i = 0; i < wins.length; i++) {
            const w = wins[i];
            if (!w || w.minimized || w.tile) continue;
            if (!autoTileAllowed(w)) continue;
            const desktop = winDesktop(w);
            try {
                if (useDynamicTilingLayout()) {
                    // Own screen first, then the other screens on this desktop.
                    const ordered = orderedScreens();
                    const own = w.output;
                    const list = own
                        ? [own].concat(ordered.filter(function (s) { return s !== own; }))
                        : ordered;
                    for (let s = 0; s < list.length; s++) {
                        if (!screenHasRoom(list[s], desktop)) continue;
                        if (ensureLayout(list[s], desktop, w) && w.tile) break;
                    }
                } else {
                    const slot = findFreeTile(desktop); // all screens, this desktop
                    if (slot) placeInTile(w, slot.tile, slot.output);
                }
            } catch (e) {
                print("LonyTiles: initial tiling failed: " + e);
            }
        }
    } finally {
        placing = wasPlacing;
    }
}

// createDesktop(position, name) returns void; a desktop created at
// position == count is appended, so it becomes the last entry.
function createDesktopAndTile(win) {
    const before = (workspace.desktops || []).length;
    try {
        workspace.createDesktop(before, "");
    } catch (e) {
        print("LonyTiles: createDesktop failed: " + e);
        return false;
    }
    const descs = workspace.desktops || [];
    const newDesktop = descs.length > before ? descs[descs.length - 1] : null;
    if (!newDesktop) return false;
    // The new desktop starts with the default layout, which has free slots.
    const slot = findFreeTile(newDesktop);
    if (!slot) return false;
    return moveToDesktopAndTile(win, newDesktop, slot);
}

// ---------------------------------------------------------------------------
// Virtual desktop cleanup (feature 4b): delete a desktop whose last window
// was just closed
// ---------------------------------------------------------------------------
// Number of windows currently on a desktop, excluding a specific window (the
// one being removed). Works whether or not that window is still in the list
// when windowRemoved fires.
function windowCountOnDesktopExcluding(desktop, exceptWin) {
    let n = 0;
    workspace.windowList().forEach(function (w) {
        if (w === exceptWin) return;
        const ds = w.desktops || [];
        for (let i = 0; i < ds.length; i++) {
            if (ds[i] === desktop) { n++; return; }
        }
    });
    return n;
}

// When the last window on a non-first virtual desktop is closed, delete that
// desktop. The first desktop is always kept; KWin itself also refuses to
// delete the last remaining one.
function maybeDeleteEmptyDesktop(win) {
    if (!deleteEmptyDesktopsEnabled()) return;
    if (!win) return;
    const desktops = win.desktops || [];
    const first = workspace.desktops && workspace.desktops[0];
    for (let i = 0; i < desktops.length; i++) {
        const d = desktops[i];
        if (!d || d === first) continue;
        if (windowCountOnDesktopExcluding(d, win) === 0) {
            try {
                workspace.removeDesktop(d);
            } catch (e) {
                print("LonyTiles: removeDesktop failed: " + e);
            }
        }
    }
}

// A window just changed screens (Meta+Shift+Left/Right or a manual drag). Run
// the normal tiling pipeline for it:
//   - if the destination screen has (or can grow) a free tile, tile the window
//     there and shrink the source screen (drop the empty tile it left, reflow
//     the rest);
//   - if the destination is at the cap, swap the window with the occupant of
//     the destination's last tile (that occupant goes to the window's original
//     screen/tile, or floats there if the window had none).
function onScreenMoved(win) {
    if (placing || swapping) return;
    if (interactive) return; // a manual drag is placing it on purpose
    if (!autoTileAllowed(win)) return;
    const dstOutput = win.output;
    if (!dstOutput) return;
    const desktop = winDesktop(win);
    const srcOutput = outputByName(lastOutputName[win.internalId]);
    const srcTile = rememberedTile(win); // the tile it left (or null if floating)

    const wasPlacing = placing;
    placing = true;
    try {
        if (useDynamicTilingLayout()) {
            if (!placeOnScreen(win, dstOutput, desktop)) {
                // Destination at the cap: swap with the occupant of its last tile.
                const dstRoot = customRootFor(dstOutput, desktop);
                const leaves = dstRoot ? allLeafTiles(dstRoot) : [];
                const lastLeaf = leaves[leaves.length - 1] || null;
                if (lastLeaf) swapAcrossScreens(win, lastLeaf, dstOutput, srcOutput, desktop, srcTile);
            }
            if (srcOutput && srcOutput.name !== dstOutput.name) {
                shrinkScreen(srcOutput, desktop); // drop the tile the window left
            }
        } else {
            // Non-dynamic: tile into a free leaf of the destination, else swap
            // with the occupant of the destination's last tile -- the same
            // pipeline the dynamic case uses, just without reshaping.
            const dstRoot = customRootFor(dstOutput, desktop);
            if (!dstRoot) return;
            const free = freeLeafTiles(dstRoot);
            if (free.length) {
                placeInTile(win, free[0], dstOutput);
            } else {
                const leaves = allLeafTiles(dstRoot);
                const lastLeaf = leaves[leaves.length - 1] || null;
                if (lastLeaf) swapAcrossScreens(win, lastLeaf, dstOutput, srcOutput, desktop, srcTile);
            }
        }
    } finally {
        placing = wasPlacing;
    }
    trackTile(win); // remember the new screen's tile (plain geometry)
}

// Swap a screen-moved window with the occupant of the target tile: the occupant
// goes to the mover's original screen/tile (or floats there if the mover had
// none), and the mover takes the target tile.
function swapAcrossScreens(win, dstLeaf, dstOutput, srcOutput, desktop, srcTile) {
    const occupant = (dstLeaf.windows || []).find(function (w) { return w !== win; });
    swapping = true;
    try {
        if (occupant) {
            if (srcTile && srcTile !== dstLeaf) {
                placeInTile(occupant, srcTile, srcOutput); // occupant -> source tile
            } else {
                // No source tile to give it: float the occupant (on the source
                // screen if known) and centre it there.
                if (srcOutput && occupant.output && occupant.output.name !== srcOutput.name) {
                    try { workspace.sendClientToScreen(occupant, srcOutput); } catch (e) {}
                }
                occupant.tile = null;
                centerWindow(occupant);
            }
            trackTile(occupant);
        }
        placeInTile(win, dstLeaf, dstOutput); // mover -> destination tile
    } finally {
        swapping = false;
    }
}

// ---------------------------------------------------------------------------
// Quick-tile gaps (feature 6): mirror KWin's native tiling padding
// ---------------------------------------------------------------------------
function inset(rect, left, top, right, bottom) {
    return {
        x: rect.x + left,
        y: rect.y + top,
        width: rect.width - left - right,
        height: rect.height - top - bottom
    };
}

function intersect(a, b) {
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    return {
        x: x,
        y: y,
        width: Math.min(a.x + a.width, b.x + b.width) - x,
        height: Math.min(a.y + a.height, b.y + b.height) - y
    };
}

function sameRect(a, b) {
    const tol = 2; // committed frames land a pixel or so off
    return Math.abs(a.x - b.x) <= tol
        && Math.abs(a.y - b.y) <= tol
        && Math.abs(a.width - b.width) <= tol
        && Math.abs(a.height - b.height) <= tol;
}

// Make a quick-tiled window honor the same padding as custom tiles.
//   force = true  -> actively (re)position the window (tile change, config).
//   force = false -> only a no-op check; never reposition a user-moved window.
function applyGap(win, force) {
    if (!forceQuickRootTilePadding()) return; // feature disabled
    if (!win || !win.output) return;
    const tile = win.tile;
    if (!tile) return; // floating: nothing to gap
    const root = topmost(tile);
    if (!root) return;
    const croot = customRoot(win);
    if (!croot) return; // no custom layout to mirror padding from
    if (root === croot) return; // custom tile: KWin pads it itself
    connectPaddingChanged(croot);

    // Mirror the custom root's padding onto the quick-tile root.
    const target = (typeof croot.padding === "number") ? croot.padding : 0;
    if (root.padding !== target) root.padding = target;
    if (target <= 0) return; // no padding configured: nothing to add

    // KWin's padding gives shared edges half the gap and boundary edges the
    // whole of it.
    const area = workspace.clientArea(KWin.MaximizeArea, win);
    const rel = tile.relativeGeometry;
    const onLeft = rel.x <= 0;
    const onTop = rel.y <= 0;
    const onRight = rel.x + rel.width >= 1;
    const onBottom = rel.y + rel.height >= 1;
    const half = target / 2;
    const base = intersect(tile.absoluteGeometry, area);
    const frame = inset(base,
        onLeft ? target : half,
        onTop ? target : half,
        onRight ? target : half,
        onBottom ? target : half);
    if (frame.width <= 0 || frame.height <= 0) return;
    if (sameRect(win.frameGeometry, frame)) return; // already gapped
    if (!force) return; // user moved/resized it: leave it alone
    win.frameGeometry = frame;
}

// Re-apply gaps to every quick-tiled window (used after config / screen /
// padding changes).
function regapAll() {
    workspace.windowList().forEach(function (win) { applyGap(win, true); });
}

// ---------------------------------------------------------------------------
// Dynamic tiling layout (feature 7, opt-in, off by default; requires autoTiling)
//
// Keeps each screen's tile tree in the canonical form for its window count,
// capped at 4 (landscape) / 2 (portrait):
//   landscape: 1 full; 2 side-by-side; 3 = one full-height tile with two
//              stacked beside it (either side); 4 = a 2x2 grid.
//   portrait:  1 full; 2 top/bottom.
//
// Tree surgery is deliberately conservative, for KWin's safety:
//   * NEVER remove a leaf that holds a window. CustomTile::remove() re-manages
//     the windows a removed tile holds and schedules the tile for deletion, so
//     removing an occupied tile surprises the user AND can leave a dangling
//     C++ handle behind. Only strictly empty leaves are removed.
//   * NEVER store a Tile object. KWin deletes removed tiles with deleteLater(),
//     so a held handle eventually points at freed C++ memory; touching it
//     crashes kwin_wayland. Remember plain geometry instead (trackTile).
//   * No tree surgery from interactive move/resize: KWin routes tile-edge
//     resizing through it, and rebuilding the tree there resets tile sizes.
//
// The layout is normalized per (output, desktop) on window add/restore and on
// enable/load: split leaves until there is one per window (up to the cap),
// remove surplus empty leaves, and place the windows one per leaf in reading
// order. That is idempotent and converges from any starting shape without ever
// destroying a window's tile, so every virtual desktop follows the rules.
// ---------------------------------------------------------------------------
function useDynamicTilingLayout() {
    // Requires auto-tiling: the config UI greys this switch out when Auto-Tiling
    // is off, and a stale saved value must not keep the layout reshaping either.
    return autoTilingEnabled()
        && readBool("useDynamicTilingLayout", false);
}

// KWin::Tile::LayoutDirection (a Q_ENUM): Floating=0, Horizontal=1, Vertical=2
var TILE_DIR = { Floating: 0, Horizontal: 1, Vertical: 2 };

function allLeafTiles(root) {
    const out = [];
    (function walk(tile) {
        if (!tile) return;
        const ch = tile.tiles || [];
        if (ch.length === 0) {
            out.push(tile);
        } else {
            for (let i = 0; i < ch.length; i++) walk(ch[i]);
        }
    })(root);
    return out;
}

// Orientation of a specific output (NOT the window's current output: dynamic
// tiling must be able to place a window onto another monitor, whose cap differs).
function monitorIsLandscape(output) {
    try {
        if (output && typeof workspace.clientArea === "function") {
            const a = workspace.clientArea(KWin.MaximizeArea, output, workspace.currentDesktop);
            if (a && typeof a.width === "number" && typeof a.height === "number") {
                return a.width >= a.height;
            }
        }
    } catch (e) {}
    try {
        if (output && output.geometry) {
            return output.geometry.width >= output.geometry.height;
        }
    } catch (e) {}
    return true;
}

// Max tiles (the cap) for a screen, from its orientation.
function capFor(output) {
    return monitorIsLandscape(output) ? 4 : 2;
}

// Relative geometry (0..1 within the root) as plain numbers, or null.
function relGeom(tile) {
    const g = tile && tile.relativeGeometry;
    if (!g || typeof g.x !== "number") return null;
    return { x: g.x, y: g.y, width: g.width, height: g.height };
}

// The windows currently tiled under root, in READING order (top-to-bottom, then
// left-to-right) by the position of the tile that holds each one. Visits every
// tile (not just leaves) because a window can sit in a layout tile (KWin keeps
// it there when that tile is split); the placement step must move those too.
function collectTiledWindows(root) {
    const pairs = [];
    (function visit(tile) {
        if (!tile) return;
        (tile.windows || []).forEach(function (w) {
            if (w) pairs.push([w, tile]);
        });
        (tile.tiles || []).forEach(visit);
    })(root);
    pairs.sort(function (a, b) {
        const ga = a[1].absoluteGeometry, gb = b[1].absoluteGeometry;
        const ya = (ga && typeof ga.y === "number") ? ga.y : 0;
        const yb = (gb && typeof gb.y === "number") ? gb.y : 0;
        if (Math.abs(ya - yb) > 4) return ya - yb;
        const xa = (ga && typeof ga.x === "number") ? ga.x : 0;
        const xb = (gb && typeof gb.x === "number") ? gb.x : 0;
        return xa - xb;
    });
    const wins = [];
    pairs.forEach(function (p) { if (wins.indexOf(p[0]) < 0) wins.push(p[0]); });
    return wins;
}

// Leaves in reading order: top-to-bottom first, then left-to-right.
function sortLeaves(root) {
    return allLeafTiles(root).sort(function (a, b) {
        const ga = a.absoluteGeometry, gb = b.absoluteGeometry;
        const ya = (ga && typeof ga.y === "number") ? ga.y : 0;
        const yb = (gb && typeof gb.y === "number") ? gb.y : 0;
        if (Math.abs(ya - yb) > 4) return ya - yb;
        const xa = (ga && typeof ga.x === "number") ? ga.x : 0;
        const xb = (gb && typeof gb.x === "number") ? gb.x : 0;
        return xa - xb;
    });
}

function emptyLeafTiles(root) {
    return allLeafTiles(root).filter(function (l) {
        return (l.windows || []).length === 0;
    });
}

function firstEmptyLeaf(root) {
    const free = emptyLeafTiles(root);
    return free.length ? free[0] : null;
}

// The leaf to split next (and the direction) to approach the canonical form.
// Splitting never destroys a window: KWin keeps a leaf's window on one half, or
// re-manages it into the new children.
function chooseSplit(root, landscape) {
    const leaves = allLeafTiles(root);
    if (!leaves.length) return null;
    if (leaves.length === 1) {
        return {
            tile: leaves[0],
            dir: landscape ? TILE_DIR.Horizontal : TILE_DIR.Vertical
        };
    }
    if (!landscape) {
        return { tile: leaves[leaves.length - 1], dir: TILE_DIR.Vertical };
    }
    // Landscape: split the full-height leaf vertically (this turns side-by-side
    // into left-full + right-stacked, and that into a 2x2). If no leaf is full
    // height, split the rightmost one.
    let best = leaves[0];
    let bestRel = relGeom(best);
    for (let i = 1; i < leaves.length; i++) {
        const r = relGeom(leaves[i]);
        if (!r) continue;
        if (!bestRel
            || r.height > bestRel.height + 0.01
            || (Math.abs(r.height - bestRel.height) <= 0.01 && r.x > bestRel.x)) {
            best = leaves[i];
            bestRel = r;
        }
    }
    return { tile: best, dir: TILE_DIR.Vertical };
}

// Remove strictly empty non-root leaves until at most `minLeaves` remain.
// Removing an empty leaf lets KWin promote a lone sibling; loop until stable.
function removeEmptyLeaves(root, minLeaves) {
    const floor = (typeof minLeaves === "number") ? minLeaves : 0;
    let guard = 0;
    while (guard++ < 32 && allLeafTiles(root).length > floor) {
        const empty = emptyLeafTiles(root).filter(function (l) { return l !== root; });
        if (!empty.length) break;
        let removed = false;
        for (let i = 0; i < empty.length; i++) {
            try {
                empty[i].remove(); // safe: the leaf holds no window
                removed = true;
                break;
            } catch (e) {
                print("LonyTiles: remove empty tile failed: " + e);
            }
        }
        if (!removed) break;
    }
}

// Drop empty leaves on a screen so the layout tracks the window count.
function shrinkScreen(output, desktop) {
    if (!useDynamicTilingLayout() || !output) return;
    const root = customRootFor(output, desktop);
    if (!root) return;
    const wasReconciling = reconciling;
    reconciling = true;
    try {
        removeEmptyLeaves(root, 0);
        trackAllInRoot(root); // promotion changes sibling geometry silently
    } finally {
        reconciling = wasReconciling;
    }
}

// Ensure `output`/`desktop` has one leaf per tiled window (including extraWin),
// never more than the cap, and place the windows one per leaf in reading order.
// Safe from any starting shape: it only splits leaves and removes strictly
// empty ones, so no live window is ever un-tiled by the tree surgery itself.
function ensureLayout(output, desktop, extraWin) {
    if (!useDynamicTilingLayout() || !output) return false;
    const root = customRootFor(output, desktop);
    if (!root) return false;

    let wins = collectTiledWindows(root);
    if (extraWin && wins.indexOf(extraWin) < 0) wins.push(extraWin);
    if (!wins.length) return true; // empty: a single tile is canonical

    const landscape = monitorIsLandscape(output);
    const cap = landscape ? 4 : 2;
    const N = Math.min(wins.length, cap);

    const wasReconciling = reconciling;
    reconciling = true; // suppress swaps while we rearrange
    try {
        // 1. Drop surplus empty leaves (never touch an occupied one).
        removeEmptyLeaves(root, N);
        // 2. Grow: split leaves until there is one per window.
        let guard = 0;
        while (allLeafTiles(root).length < N && guard++ < 8) {
            const choice = chooseSplit(root, landscape);
            if (!choice || !choice.tile) break;
            try {
                choice.tile.split(choice.dir);
            } catch (e) {
                print("LonyTiles: split failed: " + e);
                break;
            }
        }
        // 3. Still too many occupied leaves (a layout KWin or the user made):
        //    unmanage the surplus windows from the last leaves, then drop those
        //    now-empty leaves. The new window is never floated here.
        guard = 0;
        while (allLeafTiles(root).length > N && guard++ < 8) {
            const leaves = sortLeaves(root);
            const leaf = leaves[leaves.length - 1];
            if (!leaf) break;
            const victims = (leaf.windows || []).filter(function (w) { return w !== extraWin; });
            for (let i = 0; i < victims.length; i++) {
                try { victims[i].tile = null; } catch (e) {}
                delete lastRect[victims[i].internalId]; // floating: no origin
            }
            if ((leaf.windows || []).length === 0) {
                try { leaf.remove(); } catch (e) { break; }
            } else {
                break; // could not empty it; leave the layout alone
            }
        }
        // 4. One window per leaf, in reading order.
        const leaves = sortLeaves(root);
        for (let i = 0; i < N && i < leaves.length; i++) {
            const w = wins[i];
            const leaf = leaves[i];
            if (!w || !leaf) continue;
            if (w.tile !== leaf) {
                try {
                    if (w.output && w.output.name !== output.name) {
                        workspace.sendClientToScreen(w, output);
                    }
                } catch (e) {}
                try {
                    w.tile = leaf; // manage() evacuates any other tile
                } catch (e) {
                    print("LonyTiles: place failed: " + e);
                }
            }
        }
        // Splits can re-manage a window without a tileChanged signal; refresh
        // every remembered rect so later swaps look up the right tile.
        trackAllInRoot(root);
    } finally {
        reconciling = wasReconciling;
    }
    return !!extraWin ? extraWin.tile !== null : true;
}

// Place a window on a screen: use an empty leaf, or split one to make room.
// Returns false when the screen is already at the cap (caller falls back).
function placeOnScreen(win, output, desktop) {
    const root = customRootFor(output, desktop);
    if (!root) return false;
    const landscape = monitorIsLandscape(output);
    let leaf = firstEmptyLeaf(root);
    if (!leaf) {
        if (allLeafTiles(root).length >= (landscape ? 4 : 2)) return false;
        const choice = chooseSplit(root, landscape);
        if (!choice || !choice.tile) return false;
        const wasReconciling = reconciling;
        reconciling = true;
        try {
            choice.tile.split(choice.dir);
        } catch (e) {
            return false;
        } finally {
            reconciling = wasReconciling;
        }
        leaf = firstEmptyLeaf(root);
    }
    if (!leaf) return false;
    placeInTile(win, leaf, output);
    trackAllInRoot(root);
    return true;
}

// Normalize every screen on every existing virtual desktop. Only splits and
// removes empty leaves, so it is safe to run on enable / load; a new desktop
// (no windows) stays KWin's single tile and grows as windows are added.
function normalizeAll() {
    if (!useDynamicTilingLayout()) return;
    const desktops = workspace.desktops || [];
    const screens = workspace.screens || [];
    if (!desktops.length || !screens.length) return;
    const wasPlacing = placing;
    placing = true;
    try {
        for (let d = 0; d < desktops.length; d++) {
            for (let s = 0; s < screens.length; s++) {
                ensureLayout(screens[s], desktops[d]);
            }
        }
    } finally {
        placing = wasPlacing;
    }
}

// Does `output`/`desktop` have room for one more window (an empty leaf, or a
// leaf to split below the screen's cap)? Read-only; does not move anything.
function screenHasRoom(output, desktop) {
    const root = customRootFor(output, desktop);
    if (!root) return false;
    if (firstEmptyLeaf(root)) return true;
    return allLeafTiles(root).length < capFor(output);
}

// Dynamic-tile a new window. The slot search must mirror the non-dynamic one
// (feature 2) and, importantly, span ALL screens: a full primary must not send
// the window to a new desktop while the secondary still has room.
//   1. the window's own desktop, across every screen (active screen first);
//   2. any other existing desktop, across every screen;
//   3. a newly created desktop (opt-in);
//   4. floating.
function dynamicAutoTile(win, startDesktop) {
    if (!win || !win.output) return false;
    const screens = orderedScreens();
    if (!screens.length) return false;
    const wasPlacing = placing;
    placing = true;
    try {
        const tryScreen = function (output, d) {
            if (!output || !d) return false;
            if (!screenHasRoom(output, d)) return false;
            const movedDesktop = (d !== startDesktop);
            if (movedDesktop) {
                try {
                    win.desktops = [d];
                } catch (e) {
                    return false;
                }
                try { workspace.currentDesktop = d; } catch (e) {}
            }
            const ok = ensureLayout(output, d, win) && !!win.tile;
            if (!ok && movedDesktop) {
                // Do not strand the window on a desktop we only tried.
                try { win.desktops = [startDesktop]; } catch (e) {}
            }
            return ok;
        };
        // 1. Own desktop, across all screens (active first).
        for (let s = 0; s < screens.length; s++) {
            if (tryScreen(screens[s], startDesktop)) return true;
        }
        // 2. Other existing desktops, across all screens.
        const desktops = workspace.desktops || [];
        for (let i = 0; i < desktops.length; i++) {
            const d = desktops[i];
            if (d === startDesktop) continue;
            for (let s = 0; s < screens.length; s++) {
                if (tryScreen(screens[s], d)) return true;
            }
        }
        // 3. A newly created desktop (opt-in).
        if (autoCreateVirtualDesktopsEnabled()) {
            const before = (workspace.desktops || []).length;
            try {
                workspace.createDesktop(before, "");
            } catch (e) {
                return false;
            }
            const descs = workspace.desktops || [];
            const newDesktop = descs.length > before ? descs[descs.length - 1] : null;
            if (newDesktop) {
                for (let s = 0; s < screens.length; s++) {
                    if (tryScreen(screens[s], newDesktop)) return true;
                }
            }
        }
    } finally {
        placing = wasPlacing;
    }
    return false; // no room anywhere; the caller leaves it floating
}

// ---------------------------------------------------------------------------
// Minimize / unminimize
// ---------------------------------------------------------------------------
// KWin keeps a minimized window in its tile (doMinimize() does not unmanage
// it), so its tile still lists the window and would both block a slot and stop
// the layout from reflowing. Treat a minimized auto-tile window as gone: free
// its tile and drop the now-empty leaf so the rest reflows. On restore, run it
// through the usual new-window pipeline so it lands in a slot again.
function onMinimizedChanged(win) {
    if (placing || swapping || reconciling) return;
    if (!win) return;
    if (!autoTileAllowed(win)) return; // leave non-auto-tile windows native
    if (win.minimized) {
        const output = win.output;
        const desktop = winDesktop(win);
        if (win.tile) {
            try {
                win.tile = null; // unmanage from its tile, freeing the leaf
            } catch (e) {
                print("LonyTiles: untile on minimize failed: " + e);
            }
        }
        if (output) shrinkScreen(output, desktop);
    } else {
        autoTileWindow(win);
    }
}

// ---------------------------------------------------------------------------
// Move the focused window to the tile in a given direction (feature 8)
// ---------------------------------------------------------------------------
// The leaf tile "immediately" in the given direction: it must lie in that
// direction AND overlap the window on the perpendicular axis (same column for
// Up/Down, same row for Left/Right). The closest such tile wins; if there is no
// tile in that direction that overlaps the window, return null (no-op). The
// window's current tile (if tiled) is the reference; a floating window uses its
// frame. This is what makes "Up" from a bottom-right tile go to top-right (not
// top-left): the top-left tile does not horizontally overlap the window.
function tileInDirection(win, direction) {
    const root = customRoot(win);
    if (!root) return null;
    const ref = (win.tile && win.tile.absoluteGeometry)
        ? win.tile.absoluteGeometry
        : (win.frameGeometry || null);
    if (!ref) return null;
    // Absolute tile geometry is rounded, so two adjacent edges can differ by a
    // pixel. Treat a near-touch as adjacent or direction detection silently
    // fails and the shortcut appears to do nothing.
    const EPS = 2;
    const refL = ref.x, refR = ref.x + ref.width;
    const refT = ref.y, refB = ref.y + ref.height;
    let best = null;
    let bestDist = Infinity;
    let bestOverlap = 0;
    allLeafTiles(root).forEach(function (leaf) {
        if (win.tile && leaf === win.tile) return; // skip the window's own tile
        const g = leaf.absoluteGeometry;
        if (!g || !(g.width > 0) || !(g.height > 0)) return;
        const l = g.x, r = g.x + g.width;
        const t = g.y, b = g.y + g.height;
        let inDir = false;
        let dist = 0;
        let overlap = 0; // overlap on the perpendicular axis (must be > 0)
        if (direction === "Right") {
            inDir = l >= refR - EPS; dist = Math.max(0, l - refR);
            overlap = Math.min(b, refB) - Math.max(t, refT); // vertical
        } else if (direction === "Left") {
            inDir = r <= refL + EPS; dist = Math.max(0, refL - r);
            overlap = Math.min(b, refB) - Math.max(t, refT); // vertical
        } else if (direction === "Down") {
            inDir = t >= refB - EPS; dist = Math.max(0, t - refB);
            overlap = Math.min(r, refR) - Math.max(l, refL); // horizontal
        } else if (direction === "Up") {
            inDir = b <= refT + EPS; dist = Math.max(0, refT - b);
            overlap = Math.min(r, refR) - Math.max(l, refL); // horizontal
        }
        if (!inDir || overlap <= 0) return;
        if (dist < bestDist || (dist === bestDist && overlap > bestOverlap)) {
            best = leaf;
            bestDist = dist;
            bestOverlap = overlap;
        }
    });
    return best;
}

// Move the focused window to the tile in the given direction (if one exists).
// Works for floating and tiled windows. The swap is done explicitly from the
// tile the window occupies RIGHT NOW, rather than round-tripping through the
// remembered rectangle, so a shortcut always swaps and never strands anyone.
function moveToTileInDirection(win, direction) {
    if (!win) return;
    if (placing || swapping) return;
    if (!swapAllowed(win)) return;
    const target = tileInDirection(win, direction);
    if (!target) return; // no tile in that direction
    const srcTile = win.tile;
    const srcOutput = win.output;
    // A window can sit on a LAYOUT node (KWin keeps it there when that tile was
    // split); never write an occupant into a layout node, only into a leaf.
    const srcLeaf = isLeafTile(srcTile) ? srcTile : null;
    const occupants = (target.windows || []).filter(function (w) { return w !== win; });
    const wasPlacing = placing;
    const wasSwapping = swapping;
    placing = true;
    swapping = true; // suppress the generic tileChanged swap; we do it here
    try {
        placeInTile(win, target, srcOutput);
        for (let i = 0; i < occupants.length; i++) {
            const occ = occupants[i];
            if (srcLeaf && srcLeaf !== target) {
                placeInTile(occ, srcLeaf, srcOutput);
            } else {
                occ.tile = null;
                if (occ.internalId) delete lastRect[occ.internalId];
                centerWindow(occ);
            }
            trackTile(occ);
        }
    } finally {
        swapping = wasSwapping;
        placing = wasPlacing;
    }
    trackTile(win);
}

// ---------------------------------------------------------------------------
// Combined tile-change handler + wiring
// ---------------------------------------------------------------------------
function onTileChanged(win) {
    // KWin un-tiles a window when it is dragged, so a tileChanged that finds no
    // tile while a drag is in progress tells us the drag is a MOVE (not a
    // tile-edge resize). Record it for the drag-finish handler.
    if (interactive && !win.tile) dragFloated = true;
    if (!reconciling) swapIfOccupied(win); // feature 3
    trackTile(win);                        // remember the new tile (geometry)
    applyGap(win, true);                   // feature 6
}

function watch(win) {
    if (!win || !win.managed) return;
    trackTile(win);
    connectPaddingChanged(customRoot(win));
    win.tileChanged.connect(function () { onTileChanged(win); });
    win.frameGeometryChanged.connect(function () {
        // Every drag step re-emits this with the live frame. A MOVE un-tiles the
        // window (KWin keeps it floating while it follows the cursor), a
        // tile-edge RESIZE does not -- so this is the reliable way to tell the
        // two apart, even when the un-tile commit is acknowledged late.
        if (interactive) {
            if (!win.tile) dragFloated = true;
            return;
        }
        applyGap(win, false);
    });
    win.interactiveMoveResizeStarted.connect(function () {
        interactive = true; // a manual move is in progress: suppress auto-tiling
        dragSrcOutputName = win.output ? win.output.name : null;
        dragStartedTiled = !!win.tile;
        dragFloated = !win.tile; // a floating window is moved freely from the start
    });
    win.interactiveMoveResizeFinished.connect(function () {
        interactive = false;
        const srcOutput = outputByName(dragSrcOutputName);
        const dstOutput = win.output;
        const desktop = winDesktop(win);
        // The origin desktop can differ from the current one when per-output
        // desktops are in use. Remember it before the swap re-tracks the window.
        const srcDesktop = desktopById(lastDesktopId[win.internalId]) || desktop;
        const movedScreen = !!(srcOutput && dstOutput && srcOutput.name !== dstOutput.name);

        // Is this finish a MOVE (which may have landed on another tile, or in
        // empty space) or a tile-edge RESIZE (which keeps its tile)? A move is
        // known by the start state, a drag that ended floating, or a tile the
        // window left empty behind it. This must be sampled BEFORE the swap,
        // which fills that tile again.
        const vacated = dragStartedTiled ? vacatedTileAt(win, dragSrcOutputName) : null;
        const wasMove = dragFloated || !win.tile || !!vacated;

        // Mouse drop onto a tile == the move-to-tile shortcut. Do the swap NOW,
        // synchronously: win.tile already holds the drop target, while KWin's
        // tileChanged only arrives later (when the Wayland client acks the
        // configure) -- and the shrink below may delete the origin tile before
        // that, leaving the later swap with no destination for the occupant.
        // Always run it: on a resize the drop target is the window's own tile
        // and holds no other window, so it is a no-op and the window keeps its
        // tile (no snap-back).
        try {
            swapOnDrop(win, dragStartedTiled, dragSrcOutputName);
        } catch (e) {
            print("LonyTiles: drop swap failed: " + e);
        }

        if (wasMove && useDynamicTilingLayout()) {
            if (movedScreen) {
                shrinkScreen(srcOutput, srcDesktop); // drop the tile it left
            } else if (!win.tile) {
                shrinkScreen(srcOutput || dstOutput, srcDesktop); // dragged to float
            } else {
                shrinkScreen(dstOutput, desktop); // a drop may leave an empty tile
            }
        }
        // Non-force: re-check, but never snap a window the user just moved.
        workspace.windowList().forEach(function (other) { applyGap(other, false); });
    });
    win.outputChanged.connect(function () { onScreenMoved(win); });
    win.minimizedChanged.connect(function () { onMinimizedChanged(win); });
    applyGap(win, true); // initial gap only -- do not swap a pre-arranged layout
}

workspace.windowList().forEach(function (win) {
    try { watch(win); } catch (e) { print("LonyTiles: watch failed: " + e); }
});
workspace.windowAdded.connect(function (win) {
    try { watch(win); } catch (e) { print("LonyTiles: watch failed: " + e); }
    try { autoTileWindow(win); } catch (e) { print("LonyTiles: auto-tile failed: " + e); }
});
workspace.windowRemoved.connect(function (win) {
    try {
        if (useDynamicTilingLayout()) {
            // A closing window may still be listed on its leaf (KWin's own
            // unmanage can run after the script handler for tiles created after
            // load). Unmanage it explicitly, then drop the now-empty leaves.
            // Only empty leaves are removed, so no live window is ever un-tiled.
            if (win && win.tile) {
                try { win.tile = null; } catch (e) {}
            }
            const desktop = win ? winDesktop(win) : workspace.currentDesktop;
            const screens = workspace.screens || [];
            for (let i = 0; i < screens.length; i++) {
                shrinkScreen(screens[i], desktop);
            }
        }
    } catch (e) {
        print("LonyTiles: remove handling failed: " + e);
    }
    if (win && win.internalId) {
        delete lastRect[win.internalId];
        delete lastOutputName[win.internalId];
        delete lastDesktopId[win.internalId];
    }
    maybeDeleteEmptyDesktop(win);
});

// Load / enable: tile already-open floating windows, then normalize each screen
// to the shape for its window count. Both are wrapped so a single failure can
// never abort the rest of the script (the shortcuts are registered below).
let dynamicLayoutOn = useDynamicTilingLayout();
let autoTilingOn = autoTilingEnabled();
try {
    if (autoTilingOn) autoTileExisting();
    if (dynamicLayoutOn) normalizeAll();
} catch (e) {
    print("LonyTiles: initial tiling failed: " + e);
}
options.configChanged.connect(function () {
    regapAll();
    const nowAuto = autoTilingEnabled();
    const nowOn = useDynamicTilingLayout();
    try {
        if (nowAuto && !autoTilingOn) autoTileExisting();
        if (nowOn && !dynamicLayoutOn) {
            // A window that was floating before dynamic tiling was switched on
            // should join the layout too, not just the already-tiled ones.
            if (nowAuto) autoTileExisting();
            normalizeAll();
        }
    } catch (e) {
        print("LonyTiles: config tiling failed: " + e);
    }
    autoTilingOn = nowAuto;
    dynamicLayoutOn = nowOn;
});
workspace.screensChanged.connect(function () { clearTracking(); regapAll(); });
workspace.virtualScreenGeometryChanged.connect(function () {
    clearTracking();
    regapAll();
});
// Note: remembered rects are scoped to a desktop id, so switching desktops does
// NOT invalidate them. That keeps drag-swaps working across a desktop change.

// ---------------------------------------------------------------------------
// Move-to-tile shortcuts (feature 8): Meta+Shift+Alt+Up/Down/Left/Right
// ---------------------------------------------------------------------------
[
    ["Up", "Meta+Shift+Alt+Up"],
    ["Down", "Meta+Shift+Alt+Down"],
    ["Left", "Meta+Shift+Alt+Left"],
    ["Right", "Meta+Shift+Alt+Right"]
].forEach(function (pair) {
    const dir = pair[0];
    try {
        registerShortcut(
            "lonytiles_move_to_tile_" + dir.toLowerCase(),
            "Move window to " + dir.toLowerCase() + " tile",
            pair[1],
            function () { moveToTileInDirection(workspace.activeWindow, dir); }
        );
    } catch (e) {
        print("LonyTiles: registerShortcut (" + dir + ") failed: " + e);
    }
});
