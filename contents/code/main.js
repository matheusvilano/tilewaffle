// SPDX-FileCopyrightText: 2026 Matheus Vilano
// SPDX-License-Identifier: GPL-3.0-or-later

// LonyTiles
//
// A thin, additive tweak to KWin tiling. It does NOT replace native tiling --
// the tile editor (Meta+T), Shift+drag and drag-to-float all keep working. It
// adds:
//
//   1. Gaps on the classic quick-tile zones (Meta+Arrow / drag-to-edge),
//      mirroring the padding that Shift+drag / custom tiles already use.
//      (KWin hardcodes the quick-tile root padding to 0 -- see KDE 530079.)
//      Optional: disable with the "forceQuickRootTilePadding" setting.
//   2. Auto-tiling of new windows into the first free tile (active screen
//      first, then the rest); floating if none is free.
//   3. Auto-tiling after a window is moved to another monitor (so the native
//      Meta+Shift+Left/Right places it into a free tile when one is open).
//   4. Per-app exceptions and a master "autoTiling" switch.

let interactive = false;   // a manual move/resize is in progress
let placing = false;       // we are mid auto-tile (suppresses feedback loops)
const paddingConnected = []; // custom roots whose paddingChanged we already wired

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
function readBool(key, fallback) {
    const v = readConfig(key, fallback);
    if (typeof v === "boolean") return v;
    return v === "true";
}

function autoTilingEnabled() {
    return readBool("autoTiling", true);
}

// When on, classic quick-tile zones are gapped by mirroring the custom root's
// padding. When off (default), LonyTiles leaves quick tiles exactly as KWin
// draws them -- note the native Custom Quick Tile shortcuts already give
// gapped quick-tiling, so this is an opt-in for the classic 8-zone quick tiles.
function forceQuickRootTilePadding() {
    return readBool("forceQuickRootTilePadding", false);
}

function exceptionList() {
    return (readConfig("exceptions", "") + "")
        .toLowerCase()
        .split(",")
        .map(function (s) { return s.trim(); })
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
// Auto-tile (features 2 & 3)
// ---------------------------------------------------------------------------
// Place a window into the first free tile (active screen first).
function autoTileWindow(win) {
    if (!autoTileAllowed(win)) return;
    const desktop = (win.desktops && win.desktops.length > 0)
        ? win.desktops[0]
        : workspace.currentDesktop;
    const screens = orderedScreens();
    placing = true;
    try {
        for (let i = 0; i < screens.length; i++) {
            const output = screens[i];
            const root = customRootFor(output, desktop);
            if (!root) continue;
            const free = freeLeafTiles(root);
            if (free.length) { placeInTile(win, free[0], output); return; }
        }
    } finally {
        placing = false;
    }
    // No free tile anywhere: leave it floating.
}

// A window just changed screens. If it is floating on the new screen and a
// tile is free there, tile it; otherwise leave it floating.
function onScreenMoved(win) {
    if (placing) return;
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
// Quick-tile gaps (feature 1): mirror KWin's native tiling padding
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
// Wiring
// ---------------------------------------------------------------------------
function watch(win) {
    if (!win || !win.managed) return;
    connectPaddingChanged(customRoot(win));
    win.tileChanged.connect(function () { applyGap(win, true); });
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
    applyGap(win, true);
}

workspace.windowList().forEach(watch);
workspace.windowAdded.connect(function (win) {
    watch(win);
    autoTileWindow(win);
});

options.configChanged.connect(function () { regapAll(); });
workspace.screensChanged.connect(regapAll);
workspace.virtualScreenGeometryChanged.connect(regapAll);
