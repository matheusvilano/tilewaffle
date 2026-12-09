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

let interactive = false;    // a manual move/resize is in progress
let placing = false;        // we are mid auto-tile (suppresses feedback loops)
let swapping = false;       // we are mid swap (suppresses feedback loops)
const paddingConnected = []; // custom roots whose paddingChanged we already wired
const lastTile = {};          // window internalId -> tile (or null)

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
function autoTileAllowed(win) {
    return autoTilingEnabled()
        && !!win && !!win.normalWindow
        && !win.transient && !win.specialWindow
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
    if (win && win.internalId) lastTile[win.internalId] = win.tile;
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
// mover's previous tile -- or, if the mover was floating, floats at the centre
// of its screen.
function swapIfOccupied(win) {
    if (swapping) { trackTile(win); return; }
    const newTile = win.tile;
    const oldTile = lastTile[win.internalId] || null;
    lastTile[win.internalId] = newTile;
    if (!newTile) return;              // un-tiled: nothing to swap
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
//   2. any other EXISTING virtual desktop with a free slot (desktop order) --
//      the window is moved there and the view follows it;
//   3. a newly created virtual desktop (opt-in);
//   4. floating.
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

        // 2. A free tile on another existing virtual desktop.
        const desktops = workspace.desktops || [];
        for (let i = 0; i < desktops.length; i++) {
            const d = desktops[i];
            if (!d || d === startDesktop) continue;
            const slot = findFreeTile(d);
            if (slot && moveToDesktopAndTile(win, d, slot)) return;
        }

        // 3. No free slot on any existing desktop: optionally create one.
        if (autoCreateVirtualDesktopsEnabled()) {
            if (createDesktopAndTile(win)) return;
        }
        // 4. Leave it floating.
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

// A window just changed screens. If it is floating on the new screen and a
// tile is free there, tile it; otherwise leave it floating.
function onScreenMoved(win) {
    if (placing || swapping) return;
    if (!autoTileAllowed(win)) return;
    if (win.tile) return; // already tiled: nothing to do
    const output = win.output;
    const desktop = (win.desktops && win.desktops.length > 0)
        ? win.desktops[0]
        : workspace.currentDesktop;
    const root = customRootFor(output, desktop);
    if (!root) return;
    const free = freeLeafTiles(root);
    if (!free.length) return;
    placing = true;
    try { placeInTile(win, free[0], output); } finally { placing = false; }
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
    win.interactiveMoveResizeStarted.connect(function () { interactive = true; });
    win.interactiveMoveResizeFinished.connect(function () {
        interactive = false;
        // Non-force: re-check, but never snap a window the user just moved.
        workspace.windowList().forEach(function (other) { applyGap(other, false); });
    });
    win.outputChanged.connect(function () { onScreenMoved(win); });
    applyGap(win, true); // initial gap only -- do not swap a pre-arranged layout
}

workspace.windowList().forEach(watch);
workspace.windowAdded.connect(function (win) {
    watch(win);
    autoTileWindow(win);
});
workspace.windowRemoved.connect(function (win) {
    if (win && win.internalId) delete lastTile[win.internalId];
    maybeDeleteEmptyDesktop(win);
});

options.configChanged.connect(function () { regapAll(); });
workspace.screensChanged.connect(regapAll);
workspace.virtualScreenGeometryChanged.connect(regapAll);
