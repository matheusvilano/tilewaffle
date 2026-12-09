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
//   7. Opt-in dynamic layout (useDynamicTilingLayout, off by default): keep the
//      tile tree in the canonical form for the window count, capped at 4
//      (landscape) / 2 (portrait) (landscape: full; side-by-side; one left +
//      two stacked right; 2x2 grid; portrait: full; top/bottom). It reconciles
//      by collapsing to one tile, regrowing to the canonical form, and
//      redistributing the windows one-per-tile -- idempotent and self-healing,
//      and applied to every virtual desktop.

let interactive = false;    // a manual move/resize is in progress
let placing = false;        // we are mid auto-tile (suppresses feedback loops)
let swapping = false;       // we are mid swap (suppresses feedback loops)
const paddingConnected = []; // custom roots whose paddingChanged we already wired
const lastTile = {};          // window internalId -> tile (or null)
const lastOutput = {};        // window internalId -> output (for cross-screen ops)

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

// Place a newly added window.
//
// Dynamic tiling ON: pick a desktop with room (own first, then other existing
// desktops, then a new one) and reconcile that screen, which tiles the window
// and reshapes the layout into the canonical form. If there is no room anywhere
// the window is left floating.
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
    if (!useDynamicTilingLayout()) return; // non-dynamic: leave it native
    const dstOutput = win.output;
    if (!dstOutput) return;
    const desktop = (win.desktops && win.desktops.length > 0)
        ? win.desktops[0]
        : workspace.currentDesktop;

    // Where the window came from: its screen and the tile it held there.
    const srcOutput = lastOutput[win.internalId];
    const srcTile = lastTile[win.internalId] || null;

    const wasPlacing = placing;
    placing = true;
    try {
        const cap = capFor(win);
        if (tiledCount(dstOutput, desktop) < cap) {
            // Destination has room: tile the window there, then reconcile the
            // source (its now-empty slot is merged away, the rest reflows).
            reconcileScreen(dstOutput, desktop, win);
            if (srcOutput && srcOutput.name !== dstOutput.name) {
                reconcileScreen(srcOutput, desktop);
            }
        } else {
            // Destination is full: swap with the occupant of its last tile.
            const dstRoot = customRootFor(dstOutput, desktop);
            const leaves = dstRoot ? allLeafTiles(dstRoot) : [];
            const lastLeaf = leaves[leaves.length - 1] || null;
            if (lastLeaf) swapAcrossScreens(win, lastLeaf, dstOutput, srcOutput, srcTile);
        }
    } finally {
        placing = wasPlacing;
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
// Keeps each screen's tile tree in the canonical form for its window count,
// capped at 4 (landscape) / 2 (portrait):
//   landscape: 1 full; 2 side-by-side; 3 = one left + two stacked right;
//              4 = a 2x2 grid.
//   portrait:  1 full; 2 top/bottom.
//
// It is idempotent and state-independent: on any change it collapses the tree
// to a single tile, regrows it to the canonical form for the current window
// count, and redistributes the windows one-per-tile. Because it rebuilds from
// a known-good base rather than tweaking the existing shape, it self-heals no
// matter how broken the layout got, and it applies per (screen, desktop) so
// every virtual desktop follows the rules.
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

// Max tiles (the cap) for a screen, from its orientation.
function capFor(refWin) {
    return monitorIsLandscape(refWin) ? 4 : 2;
}

function leafGeomX(leaf) {
    const g = leaf.absoluteGeometry;
    return (g && typeof g.x === "number") ? g.x : 0;
}

// The windows currently tiled under root, in READING order (top-to-bottom, then
// left-to-right) by the position of the tile that holds each one. A floating
// window (no tile) is not included. Visits every tile (not just leaves) because
// a window can sit in a layout tile (KWin keeps it there when that leaf is
// split); a self-healing reconcile must count and re-place those too. Reading
// order keeps a window's relative position when the layout is rebuilt.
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

// Number of windows tiled on a given output + desktop (0 if there is no root).
function tiledCount(output, desktop) {
    const root = customRootFor(output, desktop);
    if (!root) return 0;
    return collectTiledWindows(root).length;
}

function minByX(root) {
    const leaves = allLeafTiles(root);
    if (!leaves.length) return null;
    let best = leaves[0];
    for (let i = 1; i < leaves.length; i++) {
        if (leafGeomX(leaves[i]) < leafGeomX(best)) best = leaves[i];
    }
    return best;
}

function maxByX(root) {
    const leaves = allLeafTiles(root);
    if (!leaves.length) return null;
    let best = leaves[0];
    for (let i = 1; i < leaves.length; i++) {
        if (leafGeomX(leaves[i]) > leafGeomX(best)) best = leaves[i];
    }
    return best;
}

// Leaves in reading order: top-to-bottom first, then left-to-right.
function sortLeaves(root) {
    return allLeafTiles(root).sort(function (a, b) {
        const ga = a.absoluteGeometry, gb = b.absoluteGeometry;
        const ya = (ga && typeof ga.y === "number") ? ga.y : 0;
        const yb = (gb && typeof gb.y === "number") ? gb.y : 0;
        if (Math.abs(ya - yb) > 4) return ya - yb;
        return leafGeomX(a) - leafGeomX(b);
    });
}

// Collapse the tree so the root is the only leaf. Removing a leaf floats any
// window in it (KWin unmanages it); the caller re-places the windows.
// Idempotent: if the root is already the only leaf, this is a no-op.
function collapseToRoot(root) {
    let guard = 0;
    while (guard++ < 64) {
        const leaves = allLeafTiles(root).filter(function (l) { return l !== root; });
        if (!leaves.length) break;
        let removed = false;
        for (let i = 0; i < leaves.length; i++) {
            try {
                leaves[i].remove();
                removed = true;
                break;
            } catch (e) { /* try the next leaf */ }
        }
        if (!removed) break; // nothing removable; stop to avoid an infinite loop
    }
}

// Grow the root (which must be a single full-screen leaf) into N leaves in the
// canonical form:
//   landscape: 2 = side-by-side; 3 = one left + two stacked right; 4 = 2x2 grid.
//   portrait:  2 = top/bottom.
// No-op when N <= 1. `root.split()` keeps any window the leaf holds and creates
// a new empty leaf, so the windows are re-placed by the caller's distribute step.
function regrowToN(root, N, landscape) {
    if (N <= 1) return;
    const H = TILE_DIR.Horizontal, V = TILE_DIR.Vertical;
    if (!landscape) {
        if (N >= 2) root.split(V); // full -> top/bottom
        return;
    }
    root.split(H); // full -> [left, right]
    if (N === 2) return;
    if (N === 3) {
        maxByX(root).split(V); // split the right leaf -> [left, top-right, bottom-right]
        return;
    }
    // N === 4 (the cap): a 2x2 grid.
    minByX(root).split(V); // split the left leaf
    maxByX(root).split(V); // split the right leaf
}

// Reconcile one screen + desktop into the canonical layout for its window
// count. This is idempotent and state-independent: no matter what shape the
// tree is in (drifted, broken, or a fresh single tile), it ends in the correct
// canonical form. `extraWin` is a window that should be tiled here but is not
// yet (a newly added or restored one). Returns true if dynamic tiling applied.
function reconcileScreen(output, desktop, extraWin) {
    if (!useDynamicTilingLayout()) return false;
    if (!output) return false;
    const root = customRootFor(output, desktop);
    if (!root) return false; // no layout on this screen yet
    const refWin = extraWin || collectTiledWindows(root)[0] || null;
    if (!refWin) {
        // No windows at all (and none to add): just make sure it is one tile.
        collapseToRoot(root);
        return true;
    }
    const landscape = monitorIsLandscape(refWin);
    const cap = capFor(refWin);
    let wins = collectTiledWindows(root);
    if (extraWin && wins.indexOf(extraWin) < 0) wins.push(extraWin);
    const N = Math.min(wins.length, cap);
    if (N <= 0) { collapseToRoot(root); return true; }
    const wasPlacing = placing;
    placing = true;
    try {
        collapseToRoot(root);
        regrowToN(root, N, landscape);
        const leaves = sortLeaves(root);
        for (let i = 0; i < N && i < leaves.length; i++) {
            const win = wins[i];
            const leaf = leaves[i];
            if (!win || !leaf) continue;
            win.tile = leaf; // manage into the leaf (evacuates any other tile)
        }
    } catch (e) {
        // Leave the layout as-is; the next reconcile (idempotent) self-heals it.
        print("LonyTiles: reconcile failed: " + e);
    } finally {
        placing = wasPlacing;
    }
    return true;
}

// Reconcile every screen on every existing virtual desktop. Used when dynamic
// tiling is (re)enabled / on load, so ALL desktops follow the rules -- a new
// desktop starts as a single tile and grows as windows are added.
function reconcileAll() {
    if (!useDynamicTilingLayout()) return;
    const desktops = workspace.desktops || [];
    const screens = workspace.screens || [];
    if (!desktops.length || !screens.length) return;
    const wasPlacing = placing;
    placing = true;
    try {
        for (let d = 0; d < desktops.length; d++) {
            for (let s = 0; s < screens.length; s++) {
                reconcileScreen(screens[s], desktops[d]);
            }
        }
    } finally {
        placing = wasPlacing;
    }
}

// Dynamic-tile a new window: pick a desktop with room (own first, then others,
// then a new one) and reconcile that screen so the window gets a tile and the
// layout is in the canonical form. Returns true if the window was tiled.
function dynamicAutoTile(win, startDesktop) {
    const output = win.output;
    if (!output) return false;
    const cap = capFor(win);
    const wasPlacing = placing;
    placing = true;
    try {
        const tryDesktop = function (d) {
            if (!d) return false;
            if (!customRootFor(output, d)) return false; // no layout here yet
            if (tiledCount(output, d) >= cap) return false; // full: no room
            if (d !== startDesktop) {
                try {
                    win.desktops = [d];
                } catch (e) {
                    return false;
                }
                try { workspace.currentDesktop = d; } catch (e) {}
            }
            return reconcileScreen(output, d, win);
        };
        // 1. Own desktop.
        if (tryDesktop(startDesktop)) return true;
        // 2. Other existing desktops (in order).
        const desktops = workspace.desktops || [];
        for (let i = 0; i < desktops.length; i++) {
            const d = desktops[i];
            if (d === startDesktop) continue;
            if (tryDesktop(d)) return true;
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
            if (newDesktop && tryDesktop(newDesktop)) return true;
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
// its tile and (dynamic tiling) reconcile the screen so the remaining windows
// reflow to fill it. On restore, run it through the usual new-window pipeline
// so it lands in a (reconciled) slot.
function onMinimizedChanged(win) {
    if (placing || swapping) return;
    if (!win) return;
    if (!autoTileAllowed(win)) return; // leave non-auto-tile windows native
    if (win.minimized) {
        const output = win.output;
        const desktop = (win.desktops && win.desktops.length > 0)
            ? win.desktops[0]
            : workspace.currentDesktop;
        if (win.tile) {
            try {
                win.tile = null; // unmanage from its tile, freeing the leaf
            } catch (e) {
                print("LonyTiles: untile on minimize failed: " + e);
            }
        }
        if (useDynamicTilingLayout() && output) {
            reconcileScreen(output, desktop);
        }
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
        interactive = true; // a manual move is in progress: suppress auto-tiling
    });
    win.interactiveMoveResizeFinished.connect(function () {
        interactive = false;
        // Reconcile the screens the window touched so the layout reflows if it
        // left a tile (dragged to float, or onto a different tile). No-op when
        // the window is back in its own tile (idempotent) or dynamic tiling is
        // off.
        if (useDynamicTilingLayout()) {
            const desktop = (win.desktops && win.desktops.length > 0)
                ? win.desktops[0]
                : workspace.currentDesktop;
            const srcOutput = lastOutput[win.internalId];
            const dstOutput = win.output;
            if (dstOutput) reconcileScreen(dstOutput, desktop);
            if (srcOutput && srcOutput !== dstOutput) reconcileScreen(srcOutput, desktop);
        }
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
    // A window left: reconcile the affected screen(s) so the layout reflows to
    // fill the freed slot (dynamic tiling). Reconciling every screen on the
    // desktop is safe -- only the one that lost a window actually changes.
    if (useDynamicTilingLayout()) {
        const desktop = (win && win.desktops && win.desktops.length > 0)
            ? win.desktops[0]
            : workspace.currentDesktop;
        const screens = workspace.screens || [];
        for (let i = 0; i < screens.length; i++) {
            reconcileScreen(screens[i], desktop);
        }
    }
    maybeDeleteEmptyDesktop(win);
});

// Dynamic tiling reconciles each screen to the canonical layout for its window
// count. When it is (re)enabled, reconcile every screen on every existing
// desktop so all of them follow the rules (a fresh desktop is a single tile).
let dynamicLayoutOn = useDynamicTilingLayout();
if (dynamicLayoutOn) reconcileAll();
options.configChanged.connect(function () {
    regapAll();
    const nowOn = useDynamicTilingLayout();
    if (nowOn && !dynamicLayoutOn) reconcileAll();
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
