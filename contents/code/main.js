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
//   4. Virtual-desktop management (opt-in):
//      a. Auto-create a virtual desktop when no existing desktop has a free
//         slot (autoCreateVirtualDesktops).
//      b. Delete a virtual desktop when its last window is closed
//         (deleteVirtualDesktopIfEmpty, requires (a) to be enabled). The first
//         desktop is never deleted.
//   5. Per-app exceptions (a proper add/remove list) and an autoTiling switch.
//   6. Opt-in gapped classic quick-tile zones (forceQuickRootTilePadding,
//      off by default), mirroring KWin's native tiling padding. KWin already
//      ships Custom Quick Tile shortcuts that gap natively, so this is an extra
//      for the classic 8-zone quick tiles (see KDE 530079).
//   7. Opt-in dynamic layout (useDynamicTilingLayout, off by default): reshape
//      the tile tree so the number of tiles tracks the window count, capped at
//      4 (landscape) / 2 (portrait), in the canonical forms (landscape: full;
//      side-by-side; one left + two stacked right; 2x2 grid; portrait: full;
//      top/bottom). It grows by splitting a leaf and shrinks by removing an
//      empty leaf; it never removes a tile that holds a window.

let interactive = false;    // a manual move/resize is in progress
let placing = false;        // we are mid auto-tile (suppresses feedback loops)
let swapping = false;       // we are mid swap (suppresses feedback loops)
const paddingConnected = []; // custom roots whose paddingChanged we already wired
const lastTile = {};          // window internalId -> tile (or null)
const lastOutput = {};        // window internalId -> output (for cross-screen ops)
const dragFrom = {};          // window internalId -> tile at drag start (or null)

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
// window tiled there instead of floating.
function autoCreateVirtualDesktopsEnabled() {
    return readBool("autoCreateVirtualDesktops", false);
}

// When on (and autoCreateVirtualDesktops is on), closing the last window on a
// non-first virtual desktop deletes that desktop.
function deleteEmptyDesktopsEnabled() {
    return autoCreateVirtualDesktopsEnabled()
        && readBool("deleteVirtualDesktopIfEmpty", false);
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
        && !!win && !!win.normalWindow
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

// ---------------------------------------------------------------------------
// Swap behaviour (feature 3)
// ---------------------------------------------------------------------------
function trackTile(win) {
    if (win && win.internalId) {
        lastTile[win.internalId] = win.tile;
        lastOutput[win.internalId] = win.output;
    }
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
    if (swapping) { trackTile(win); return; }
    const newTile = win.tile;
    const oldTile = lastTile[win.internalId] || null;
    // Remember the tile only when there IS one. A window briefly floats while
    // it is being dragged (tile becomes null); we must NOT forget the tile it
    // came from, otherwise on drop there is no "old tile" to swap to and the
    // occupant would be left floating at the centre instead of swapping.
    if (newTile) {
        lastTile[win.internalId] = newTile;
    }
    if (!newTile) return;              // un-tiled: nothing to swap (yet)
    if (!autoTilingEnabled()) return;  // swap is part of the auto-tile set
    const occupants = (newTile.windows || []).filter(function (w) { return w !== win; });
    if (!occupants.length) return;     // tile is free: no swap needed
    swapping = true;
    try {
        for (let i = 0; i < occupants.length; i++) {
            const occ = occupants[i];
            if (oldTile) {
                occ.tile = oldTile;
            } else {
                occ.tile = null;
                centerWindow(occ);
            }
            lastTile[occ.internalId] = oldTile;
        }
    } finally {
        swapping = false;
    }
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

// Place a window into the first free tile, searching in this order:
//   1. the window's own desktop (active screen first);
//   2. (dynamic layout, opt-in) grow that monitor's layout by one tile if it is
//      under the cap, and place the window in the new slot;
//   3. any other EXISTING virtual desktop with a free slot (desktop order) --
//      the window is moved there and the view follows it;
//   4. a newly created virtual desktop (opt-in);
//   5. floating.
function autoTileWindow(win) {
    if (!autoTileAllowed(win)) return;
    const startDesktop = (win.desktops && win.desktops.length > 0)
        ? win.desktops[0]
        : workspace.currentDesktop;
    placing = true;
    try {
        // 1. A free tile on the window's own desktop.
        const own = findFreeTile(startDesktop);
        if (own) { placeInTile(win, own.tile, own.output); return; }

        // 2. (dynamic layout) grow this monitor's layout if it is under the
        //    cap (4 landscape / 2 portrait) and tile the window in the new slot.
        if (useDynamicTilingLayout() && growAndPlace(win, startDesktop)) return;

        // 3. A free tile on another existing virtual desktop.
        const desktops = workspace.desktops || [];
        for (let i = 0; i < desktops.length; i++) {
            const d = desktops[i];
            if (!d || d === startDesktop) continue;
            const slot = findFreeTile(d);
            if (slot && moveToDesktopAndTile(win, d, slot)) return;
        }

        // 4. No free slot on any existing desktop: optionally create one.
        if (autoCreateVirtualDesktopsEnabled()) {
            if (createDesktopAndTile(win)) return;
        }
        // 5. Leave it floating.
    } finally {
        placing = false;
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
//   - if the destination screen has a free tile, tile the window there and
//     shrink the source screen (remove the empty tile it left, reflow the rest);
//   - if the destination is full, swap the window with the occupant of the
//     destination's last tile (that occupant goes to the window's original
//     screen/tile, or floats there if the window had none).
function onScreenMoved(win) {
    if (placing || swapping) return;
    if (interactive) return; // a manual drag is placing it on purpose
    if (!autoTileAllowed(win)) return;
    const dstOutput = win.output;
    if (!dstOutput) return;
    const desktop = (win.desktops && win.desktops.length > 0)
        ? win.desktops[0]
        : workspace.currentDesktop;
    const dstRoot = customRootFor(dstOutput, desktop);
    if (!dstRoot) return;

    // Where the window came from: its screen and the tile it held there.
    const srcOutput = lastOutput[win.internalId];
    const srcTile = lastTile[win.internalId] || null;

    placing = true;
    try {
        const dstFree = freeLeafTiles(dstRoot);
        if (dstFree.length) {
            // Destination has room: tile the window there, then shrink the
            // source (its now-empty tile is merged away, the rest reflows).
            placeInTile(win, dstFree[0], dstOutput);
            if (useDynamicTilingLayout() && srcOutput && srcOutput.name !== dstOutput.name) {
                const srcRoot = customRootFor(srcOutput, desktop);
                if (srcRoot) shrinkLayout(srcRoot, win);
            }
        } else {
            // Destination is full: swap with the occupant of its last tile.
            const leaves = allLeafTiles(dstRoot);
            const lastLeaf = leaves[leaves.length - 1] || null;
            if (lastLeaf) swapAcrossScreens(win, lastLeaf, dstOutput, srcOutput, srcTile);
        }
    } finally {
        placing = false;
    }
    lastOutput[win.internalId] = dstOutput;
}

// Swap a screen-moved window with the occupant of the target tile: the occupant
// goes to the mover's original screen/tile (or floats there if the mover had
// none), and the mover takes the target tile.
function swapAcrossScreens(win, dstLeaf, dstOutput, srcOutput, srcTile) {
    const occupant = (dstLeaf.windows || []).find(function (w) { return w !== win; });
    swapping = true;
    try {
        if (occupant) {
            if (srcTile && srcOutput) {
                placeInTile(occupant, srcTile, srcOutput); // occupant -> source tile
            } else {
                // No source tile to give it: float the occupant (on the source
                // screen if known) and centre it there.
                if (srcOutput) workspace.sendClientToScreen(occupant, srcOutput);
                occupant.tile = null;
                centerWindow(occupant);
            }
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
// Dynamic tiling layout (feature 7, opt-in, off by default)
//
// Reshapes the tile tree so the number of tiles tracks the number of windows,
// capped at 4 (landscape) / 2 (portrait), in the canonical forms:
//   landscape: 1 full; 2 side-by-side; 3 = one left + two stacked right;
//              4 = a 2x2 grid.
//   portrait:  1 full; 2 top/bottom.
// It grows by splitting one leaf (making a free slot) and shrinks by removing
// one EMPTY leaf (KWin merges and reflows the rest). It never removes a tile
// that holds a window, and any failure simply leaves the layout as it was.
// ---------------------------------------------------------------------------
function useDynamicTilingLayout() {
    return readBool("useDynamicTilingLayout", false);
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

function monitorIsLandscape(win) {
    try {
        const a = workspace.clientArea(KWin.MaximizeArea, win);
        return a.width >= a.height;
    } catch (e) {
        return true;
    }
}

function maxTilesFor(win) {
    return monitorIsLandscape(win) ? 4 : 2;
}

function leafX(tile) {
    const g = tile.absoluteGeometry;
    return (g && typeof g.x === "number") ? g.x : 0;
}

// Grow the layout by one tile toward the next canonical form and return the new
// free leaf. Returns null when the layout is already at the cap or the split
// could not be made (in which case the caller falls back to the usual path).
function growLayout(root, win) {
    const leaves = allLeafTiles(root);
    const n = leaves.length;
    if (!n) return null;
    const landscape = monitorIsLandscape(win);
    if (n >= maxTilesFor(win)) return null; // at the cap: no room to grow
    let target = null;
    let dir = 0;
    if (n === 1) {
        // 1 -> 2: split the full tile.
        target = leaves[0];
        dir = landscape ? TILE_DIR.Horizontal : TILE_DIR.Vertical;
    } else if (landscape) {
        // 2 -> 3: split the right tile (top/bottom).  3 -> 4: split the left.
        const sorted = leaves.slice().sort(function (a, b) { return leafX(a) - leafX(b); });
        target = (n === 2) ? sorted[n - 1] : sorted[0];
        dir = TILE_DIR.Vertical;
    } else {
        return null; // portrait is capped at 2; n === 1 is already handled
    }
    if (!target) return null;
    try {
        target.split(dir);
    } catch (e) {
        print("LonyTiles: grow split failed: " + e);
        return null;
    }
    // The split produced a new empty leaf; return it so the caller can place
    // the window there.
    return allLeafTiles(root)
        .filter(function (l) { return (l.windows || []).length === 0; })[0] || null;
}

// Remove one leaf whose parent still has a sibling, so KWin merges the pair and
// reflows the remaining windows. `accepts(leaf)` decides which leaves may be
// removed (e.g. only empty ones when shrinking, any when resetting). Returns
// true if it removed a leaf.
function removeMergeableLeaf(root, accepts) {
    const leaves = allLeafTiles(root);
    const mergeable = leaves.filter(function (l) {
        if (!accepts(l)) return false;
        const p = l.parent;
        return p && (p.tiles || []).length >= 2;
    });
    if (!mergeable.length) return false; // nothing to merge away
    // Prefer undoing a vertical (stacked) split first.
    let candidate = mergeable[0];
    for (let i = 0; i < mergeable.length; i++) {
        const p = mergeable[i].parent;
        if (p && (p.layoutDirection === TILE_DIR.Vertical || p.layoutDirection === "Vertical")) {
            candidate = mergeable[i];
            break;
        }
    }
    try {
        candidate.remove();
        return true;
    } catch (e) {
        print("LonyTiles: remove tile failed: " + e);
        return false;
    }
}

// Shrink the layout by one tile: remove the empty tile left by a closed window
// (the removed window is excluded from the "empty" test, since at the moment
// windowRemoved fires KWin may still list it on the leaf).
function shrinkLayout(root, exceptWin) {
    return removeMergeableLeaf(root, function (l) {
        return (l.windows || []).filter(function (w) { return w !== exceptWin; }).length === 0;
    });
}

// Collapse a screen's tile layout down to a single full-screen tile by
// repeatedly merging away leaves (windows included, so we actually reach one
// tile). Used when dynamic tiling is (re)enabled so the layout starts fresh.
function resetLayoutToSingleTile(root) {
    let guard = 0;
    while (guard++ < 32) {
        if (allLeafTiles(root).length <= 1) break;
        if (!removeMergeableLeaf(root, function () { return true; })) break;
    }
}

// Reset the tile layout on every screen to a single tile (dynamic tiling is
// turning on / was just enabled on load).
function resetLayouts() {
    if (!useDynamicTilingLayout()) return;
    const desktop = workspace.currentDesktop;
    if (!desktop) return;
    const screens = workspace.screens || [];
    placing = true;
    try {
        for (let i = 0; i < screens.length; i++) {
            const root = customRootFor(screens[i], desktop);
            if (root) resetLayoutToSingleTile(root);
        }
    } finally {
        placing = false;
    }
}

// Grow this monitor's layout by one tile and place the window in the new slot.
function growAndPlace(win, desktop) {
    const output = win.output;
    if (!output) return false;
    const root = customRootFor(output, desktop);
    if (!root) return false;
    const free = growLayout(root, win);
    if (!free) return false;
    placeInTile(win, free, output);
    return true;
}

// After a window was closed, merge away the empty tile it left behind so the
// remaining windows reflow to fill the screen. The removed window may no longer
// have a valid output/desktops, so work on every screen and fall back to the
// current desktop; only a screen with a free mergeable leaf actually changes.
function maybeShrinkLayout(win) {
    if (!useDynamicTilingLayout()) return;
    const desktop = (win && win.desktops && win.desktops.length > 0)
        ? win.desktops[0]
        : workspace.currentDesktop;
    if (!desktop) return;
    const screens = workspace.screens || [];
    placing = true;
    try {
        for (let i = 0; i < screens.length; i++) {
            const root = customRootFor(screens[i], desktop);
            if (root) shrinkLayout(root, win);
        }
    } finally {
        placing = false;
    }
}

// After a manual drag ends, if the window is no longer in the tile it was
// dragged from (it was floated, or moved onto a different tile), merge away that
// now-empty tile so the remaining windows reflow. No-op when dynamic tiling is
// off, the window was not tiled at drag start, or it was dropped back into its
// own tile.
function shrinkIfLeftOldTile(win) {
    if (!useDynamicTilingLayout()) return;
    if (!win || !win.internalId) return;
    const oldTile = dragFrom[win.internalId];
    delete dragFrom[win.internalId];
    if (!oldTile) return; // was floating at drag start: no tile to free
    const stillThere = (oldTile.windows || []).some(function (w) { return w === win; });
    if (stillThere) return; // dropped back into its own tile: nothing to do
    const output = lastOutput[win.internalId] || win.output;
    if (!output) return;
    const desktop = (win.desktops && win.desktops.length > 0)
        ? win.desktops[0]
        : workspace.currentDesktop;
    const root = customRootFor(output, desktop);
    if (!root) return;
    placing = true;
    try {
        shrinkLayout(root, win);
    } finally {
        placing = false;
    }
}

// ---------------------------------------------------------------------------
// Minimize / unminimize
// ---------------------------------------------------------------------------
// KWin keeps a minimized window in its tile (doMinimize() does not unmanage
// it), so its tile still lists the window and would both block a slot and stop
// the shrink from seeing an empty leaf. Treat a minimized auto-tile window as
// gone: free its tile and (dynamic tiling) delete the now-empty tile so the
// remaining windows reflow to fill the screen. On restore, run it through the
// usual new-window pipeline so it lands in a free slot (or a grown one).
function onMinimizedChanged(win) {
    if (placing || swapping) return;
    if (!win) return;
    if (!autoTileAllowed(win)) return; // leave non-auto-tile windows native
    if (win.minimized) {
        if (win.tile) {
            try {
                win.tile = null; // unmanage from its tile, freeing the leaf
            } catch (e) {
                print("LonyTiles: untile on minimize failed: " + e);
            }
        }
        maybeShrinkLayout(win);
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
            inDir = l >= refR; dist = l - refR;
            overlap = Math.min(b, refB) - Math.max(t, refT); // vertical
        } else if (direction === "Left") {
            inDir = r <= refL; dist = refL - r;
            overlap = Math.min(b, refB) - Math.max(t, refT); // vertical
        } else if (direction === "Down") {
            inDir = t >= refB; dist = t - refB;
            overlap = Math.min(r, refR) - Math.max(l, refL); // horizontal
        } else if (direction === "Up") {
            inDir = b <= refT; dist = refT - b;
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
// Works for floating and tiled windows; if the target tile is already occupied
// the usual swap applies (the occupant goes to the mover's previous tile, or
// floats at the centre if the mover was floating).
function moveToTileInDirection(win, direction) {
    if (!win) return;
    if (placing || swapping) return;
    if (!autoTileAllowed(win)) return;
    const target = tileInDirection(win, direction);
    if (!target) return; // no tile in that direction
    placing = true;
    try {
        placeInTile(win, target, win.output); // triggers swapIfOccupied if occupied
    } finally {
        placing = false;
    }
}

// ---------------------------------------------------------------------------
// Combined tile-change handler + wiring
// ---------------------------------------------------------------------------
function onTileChanged(win) {
    swapIfOccupied(win); // feature 3
    applyGap(win, true); // feature 6
}

function watch(win) {
    if (!win || !win.managed) return;
    trackTile(win);
    connectPaddingChanged(customRoot(win));
    win.tileChanged.connect(function () { onTileChanged(win); });
    win.frameGeometryChanged.connect(function () {
        if (!interactive) applyGap(win, false);
    });
    win.interactiveMoveResizeStarted.connect(function () {
        interactive = true;
        // Remember where the window started so we can shrink its old tile if it
        // ends up somewhere else (floated, or on a different tile).
        if (win.internalId) dragFrom[win.internalId] = win.tile;
    });
    win.interactiveMoveResizeFinished.connect(function () {
        interactive = false;
        // If the window left its old tile (dragged to float, or onto another
        // tile), remove the now-empty old tile and reflow the rest (dynamic).
        shrinkIfLeftOldTile(win);
        // Non-force: re-check, but never snap a window the user just moved.
        workspace.windowList().forEach(function (other) { applyGap(other, false); });
    });
    win.outputChanged.connect(function () { onScreenMoved(win); });
    win.minimizedChanged.connect(function () { onMinimizedChanged(win); });
    applyGap(win, true); // initial gap only -- do not swap a pre-arranged layout
}

workspace.windowList().forEach(watch);
workspace.windowAdded.connect(function (win) {
    watch(win);
    autoTileWindow(win);
});
workspace.windowRemoved.connect(function (win) {
    if (win && win.internalId) delete lastTile[win.internalId];
    maybeShrinkLayout(win);
    maybeDeleteEmptyDesktop(win);
});

// Dynamic tiling starts from a fresh single-tile layout per screen. Reset the
// layout when it is (re)enabled, and once on load if it is already enabled.
let dynamicLayoutOn = useDynamicTilingLayout();
if (dynamicLayoutOn) resetLayouts();
options.configChanged.connect(function () {
    regapAll();
    const nowOn = useDynamicTilingLayout();
    if (nowOn && !dynamicLayoutOn) resetLayouts();
    dynamicLayoutOn = nowOn;
});
workspace.screensChanged.connect(regapAll);
workspace.virtualScreenGeometryChanged.connect(regapAll);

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
