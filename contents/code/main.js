// SPDX-FileCopyrightText: 2026 Matheus Vilano
// SPDX-License-Identifier: GPL-3.0-or-later

// Tilewaffle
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
const paddingConnected = {}; // output/desktop keys only, never retained KWin objects
let inheritanceDesktops = [];
let inheritanceSyncing = false;
let inheritanceTimer = null;
const pendingDesktopMoves = {};
let desktopMoveTimer = null;
// IMPORTANT: never keep Tile objects across operations. KWin deletes a removed
// tile with deleteLater(), so a stored handle becomes a dangling C++ pointer and
// touching it crashes the whole compositor. Remember plain geometry instead.
const lastRect = {};          // window internalId -> last tile rect (plain values)
const lastOutputName = {};    // window internalId -> last output name (string)
const lastDesktopId = {};     // window internalId -> desktop id at last tracking
const lastCustom = {};        // window internalId -> was the last tile a CUSTOM one?
const tileLost = {};          // window internalId -> tile it lost (maximize detection)

// Fullscreen / borderless handling (feature 9). Like the tile records above,
// these hold only plain values: desktop ids as strings, output names, rects and
// booleans. No KWin object is ever kept here.
const fullscreenState = {};   // window internalId -> { mode, ownDesktopId, ... }
const reservedSlots = {};     // window internalId -> { rect, outputName, desktopId }
const borderlessSuppressed = {}; // window internalId -> true until it stops filling
const pendingMaximize = {};   // window internalId -> maximize requested, ack not yet
const floaterKeepAbove = {};  // window internalId -> true when Tilewaffle set keepAbove
let handlingFullscreen = false;

// KWin's MaximizeMode enum is NOT exported to plain-JS KWin scripts (the global
// `KWin` object only exposes ClientAreaOption/ElectricBorder), so compare the
// numeric MaximizeRestore value that `maximizeMode` returns.
const MAXIMIZE_RESTORE = 0;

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
// padding. When off (default), Tilewaffle leaves quick tiles exactly as KWin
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

// Fullscreen apps/games use the same "Virtual Desktops" switch: with it on they
// get a dedicated desktop, with it off they float on the current one.
function virtualDesktopsEnabled() {
    return autoCreateVirtualDesktopsEnabled();
}

// A dedicated fullscreen desktop hides every output, not just the one the
// window fills. That is useful when the session has a single screen to spare;
// with more than one enabled output it would blank the monitors the user is
// still working on, so those windows float in place instead.
function singleOutputSetup() {
    return (workspace.screens || []).length <= 1;
}

// When on, ordinary floating windows stay above the tiled windows through
// KWin's own Keep Above state. Only the flag Tilewaffle sets is cleared later.
function persistentFloatersEnabled() {
    return readBool("persistentFloaters", false);
}

// QJSEngine arrays are not valid QVariant defaults for KWin's readConfig.
// Read the StringList as text and decode KConfig's escaped commas/backslashes.
function exceptionList() {
    let v = readConfig("exceptions", "org.kde.spectacle,org.flameshot.Flameshot");
    if (v === undefined || v === null) v = [];
    if (!Array.isArray(v)) {
        const text = String(v);
        const entries = [];
        let entry = "";
        for (let i = 0; i < text.length; i++) {
            if (text[i] === "\\" && (text[i + 1] === "\\" || text[i + 1] === ",")) {
                entry += text[++i];
            } else if (text[i] === ",") {
                entries.push(entry);
                entry = "";
            } else {
                entry += text[i];
            }
        }
        entries.push(entry);
        v = entries;
    }
    return v
        .map(function (s) { return ("" + s).trim(); })
        .filter(function (s) { return s.length > 0; });
}

// Normalize a desktop-file identity to a bare id: it may be a bare
// id ("org.kde.foo") or a full path ("/opt/.../foo.desktop").
function desktopFileId(value) {
    let d = String(value || "").trim().toLowerCase();
    if (!d) return "";
    const slash = d.lastIndexOf("/");
    if (slash >= 0) d = d.slice(slash + 1);
    if (d.endsWith(".desktop")) d = d.slice(0, -8);
    return d;
}

function isException(win) {
    const cls = String(win.resourceClass || "").toLowerCase();
    const instance = String(win.resourceName || "").toLowerCase();
    const dfn = desktopFileId(win.desktopFileName);
    // KDE's polkit agent reports a normal, non-transient window on Wayland.
    // Keep authentication prompts floating even when user exceptions are empty.
    const authenticationAgent = "org.kde.polkit-kde-authentication-agent-1";
    if (cls === authenticationAgent || instance === authenticationAgent
        || dfn === authenticationAgent) return true;
    const list = exceptionList();
    for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        // Absolute .desktop paths are applications, never regex rules.
        if (entry[0] === "/" && !entry.toLowerCase().endsWith(".desktop")) {
            const end = entry.lastIndexOf("/");
            const flags = entry.slice(end + 1);
            if (end < 1 || (flags !== "" && flags !== "i")) continue;
            try {
                if (new RegExp(entry.slice(1, end), flags).test(String(win.caption || ""))) return true;
            } catch (e) {
                // Malformed hand-edited config must not interrupt window handling.
            }
            continue;
        }
        const app = entry.toLowerCase();
        if (app === cls || (instance && app === instance)
            || (dfn && desktopFileId(app) === dfn)) return true;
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
        && swapAllowed(win) && !isException(win);
}

// A window explicit tiling actions may act on: a plain top-level window.
// Exceptions and auto-tiling enablement do NOT enter here, because an
// explicit user action (drag-drop onto a tile, move-to-tile shortcut) should
// work even when automatic placement is off -- the same way KWin's own tile
// editor does.
function swapAllowed(win) {
    return !!win && !!win.normalWindow
        && !win.transient && !win.specialWindow
        && win.popupWindow !== true;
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

// True when `tile` belongs to the custom-tiling tree (Meta+T / Shift+drag)
// rather than one of KWin's native quick-tile zones. Maximize keeps a slot
// reserved only for custom tiles; quick tiles keep KWin's own behavior.
function isCustomTile(tile, output, desktop) {
    if (!tile) return false;
    const root = customRootFor(output, desktop);
    if (!root) return false;
    try {
        let t = tile;
        for (let i = 0; t && i < 128; i++) {
            if (t === root) return true;
            t = t.parent || null;
        }
    } catch (e) {}
    return false;
}

// Re-gap all quick-tiled windows whenever the custom padding is edited, so the
// mirrored gaps always track KWin's own tiling padding.
function connectPaddingChanged(croot) {
    if (!croot) return;
    for (const output of workspace.screens || []) {
        for (const desktop of workspace.desktops || []) {
            if (customRootFor(output, desktop) !== croot) continue;
            const outputName = String(output.name);
            const desktopId = String(desktop.id);
            const key = JSON.stringify([outputName, desktopId]);
            if (paddingConnected[key]) return;
            paddingConnected[key] = true;
            croot.paddingChanged.connect(function () {
                inheritPaddingChange(outputName, desktopId);
                regapAll();
            });
            return;
        }
    }
}

function layoutInheritanceEnabled() {
    return readConfig("layoutInheritance", true);
}

function inheritPaddingChange(outputName, desktopId) {
    if (!layoutInheritanceEnabled() || inheritanceSyncing) return;
    const output = (workspace.screens || []).find(function (o) { return o.name === outputName; });
    const desktop = desktopById(desktopId);
    if (!output || !desktop) return;
    const root = customRootFor(output, desktop);
    if (!root) return;
    const padding = root.padding;
    inheritanceSyncing = true;
    try {
        for (const d of workspace.desktops || []) {
            const target = customRootFor(output, d);
            if (target && target.padding !== padding) target.padding = padding;
        }
    } finally {
        inheritanceSyncing = false;
    }
}

function snapshotInheritedLayout(tile) {
    return {
        rect: copyRect(tile.relativeGeometry),
        direction: tile.layoutDirection,
        children: (tile.tiles || []).map(snapshotInheritedLayout)
    };
}

function copyInheritedLayout(root, snapshot) {
    // Only newly-created, empty desktops are eligible. Never evict occupants.
    function occupied(tile) {
        return (tile.windows || []).length > 0 || (tile.tiles || []).some(occupied);
    }
    if (occupied(root)) return;
    let guard = 0;
    while ((root.tiles || []).length && guard++ < 512) {
        let leaf = root.tiles[0];
        while ((leaf.tiles || []).length) leaf = leaf.tiles[0];
        leaf.remove();
    }
    if ((root.tiles || []).length) return;
    function build(tile, data) {
        if (!data.children.length) return;
        // Floating splits append one child. A temporary non-floating parent
        // prevents KWin from interpreting a split as a sibling insertion.
        const parent = tile.parent;
        const parentDirection = parent ? parent.layoutDirection : 0;
        if (parent) parent.layoutDirection = 1;
        const count = Math.max(2, data.children.length);
        for (let i = 0; i < count; i++) tile.split(0);
        if (parent) parent.layoutDirection = parentDirection;
        for (let i = 0; i < data.children.length; i++) build(tile.tiles[i], data.children[i]);
        tile.layoutDirection = 0;
        if (data.children.length === 1) tile.tiles[1].remove();
    }
    function geometry(tile, data) {
        tile.layoutDirection = 0;
        if (tile.parent) tile.relativeGeometry = data.rect;
        for (let i = 0; i < data.children.length; i++) geometry(tile.tiles[i], data.children[i]);
        // Keep parents floating while assigning child rectangles, so sibling
        // resize propagation cannot distort the copied proportions.
    }
    function directions(tile, data) {
        for (let i = 0; i < data.children.length; i++) directions(tile.tiles[i], data.children[i]);
        tile.layoutDirection = data.direction;
    }
    build(root, snapshot);
    geometry(root, snapshot);
    directions(root, snapshot);
}

function refreshLayoutInheritance(initial, deferred) {
    const desktops = workspace.desktops || [];
    const screens = workspace.screens || [];
    if (initial) inheritanceDesktops = desktops.map(function (d) { return String(d.id); });
    // KWin announces a desktop before its per-output tile roots are installed.
    // Keep the old ID set until those roots exist so the deferred pass still
    // recognizes it as new.
    if (screens.some(function (o) {
        return desktops.some(function (d) { return !customRootFor(o, d); });
    })) {
        if (!inheritanceTimer && typeof QTimer !== "undefined") {
            inheritanceTimer = new QTimer();
            inheritanceTimer.singleShot = true;
            inheritanceTimer.interval = 0;
            inheritanceTimer.timeout.connect(function () {
                try { refreshLayoutInheritance(false, true); }
                catch (e) { print("Tilewaffle: deferred inheritance failed: " + e); }
            });
        }
        if (inheritanceTimer && !deferred) inheritanceTimer.start();
        return;
    }
    const ids = desktops.map(function (d) { return String(d.id); });
    const previous = inheritanceDesktops;
    inheritanceDesktops = ids;
    // Drop stale identifiers when desktops or outputs disappear.
    Object.keys(paddingConnected).forEach(function (key) {
        const pair = JSON.parse(key);
        if (ids.indexOf(pair[1]) < 0 || !screens.some(function (o) { return o.name === pair[0]; })) {
            delete paddingConnected[key];
        }
    });
    for (const output of screens) {
        for (const d of desktops) connectPaddingChanged(customRootFor(output, d));
        if (!layoutInheritanceEnabled() || !desktops.length) continue;
        const main = customRootFor(output, desktops[0]);
        if (!main) continue;
        for (const d of desktops) {
            if (initial || previous.indexOf(String(d.id)) >= 0 || d === desktops[0]) continue;
            const target = customRootFor(output, d);
            if (target && target !== main && !useDynamicTilingLayout()) {
                copyInheritedLayout(target, snapshotInheritedLayout(main));
            }
        }
        inheritPaddingChange(String(output.name), String(desktops[0].id));
    }
}

// Leaf tiles (no children) that currently hold zero windows. A maximized
// window's slot is kept reserved: it is empty in KWin's tree but must not be
// handed to a new window.
function freeLeafTiles(root, output, desktop) {
    const empty = [];
    (function walk(tile) {
        if (!tile) return;
        const children = tile.tiles || [];
        if (children.length === 0) {
            if ((tile.windows || []).length === 0) empty.push(tile);
        } else {
            for (let i = 0; i < children.length; i++) walk(children[i]);
        }
    })(root);

    // Leave one empty leaf per maximized-slot reservation. Prefer the leaves
    // that still match a reservation's remembered rect.
    const matched = empty.filter(function (l) {
        return reservationForLeaf(l, output, desktop);
    });
    const free = empty.filter(function (l) { return matched.indexOf(l) < 0; });
    const protect = Math.max(0, reservedCount(output, desktop) - matched.length);
    const usable = free.length - protect;
    return usable > 0 ? free.slice(0, usable) : [];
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
        print("Tilewaffle: placement failed: " + e);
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
            lastCustom[win.internalId] = isCustomTile(tile, win.output, d);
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

// Outputs compare by name: KWin may hand out equal wrappers for the same
// screen, and a missing output never matches a real one.
function sameOutput(a, b) {
    const an = a && a.name ? a.name : null;
    const bn = b && b.name ? b.name : null;
    return !!an && an === bn;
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

function windowByInternalId(id) {
    if (!id) return null;
    const wins = workspace.windowList() || [];
    for (let i = 0; i < wins.length; i++) {
        if (wins[i] && String(wins[i].internalId) === String(id)) return wins[i];
    }
    return null;
}

// A virtual desktop dedicated to a fullscreen app/game is exclusive: Tilewaffle
// never tiles or reshapes a layout on it.
function desktopIsFullscreenExclusive(desktop) {
    if (!desktop) return false;
    const id = String(desktop.id);
    let k;
    for (k in fullscreenState) {
        const st = fullscreenState[k];
        if (st && st.mode === "desktop" && String(st.ownDesktopId) === id) return true;
    }
    return false;
}

// The window whose maximized-window slot this leaf is, or null. Reservations
// are matched by plain geometry + output name + desktop id, never by Tile.
function reservationForLeaf(leaf, output, desktop) {
    if (!leaf || !output) return null;
    const g = leaf.absoluteGeometry;
    if (!g || typeof g.x !== "number") return null;
    const d = desktop || workspace.currentDesktop;
    if (!d) return null;
    let k;
    for (k in reservedSlots) {
        const r = reservedSlots[k];
        if (!r || r.outputName !== output.name) continue;
        if (r.desktopId !== undefined && String(r.desktopId) !== String(d.id)) continue;
        if (rectsClose(g, r.rect)) return k;
    }
    return null;
}

// Every maximized-slot reservation on an output + desktop. The count is the
// durable part: even if KWin reshapes the tree and a remembered rect no longer
// matches a leaf, the layout must still keep one slot free per reservation.
function reservationsOn(output, desktop) {
    const out = [];
    if (!output) return out;
    const d = desktop || workspace.currentDesktop;
    let k;
    for (k in reservedSlots) {
        const r = reservedSlots[k];
        if (!r || r.outputName !== output.name) continue;
        if (d && r.desktopId !== undefined
            && String(r.desktopId) !== String(d.id)) continue;
        out.push(r);
    }
    return out;
}

function reservedCount(output, desktop) {
    return reservationsOn(output, desktop).length;
}

function clearReservations() {
    let k;
    for (k in reservedSlots) delete reservedSlots[k];
    for (k in tileLost) delete tileLost[k];
}

// Plain rect copy. Never hand a KWin geometry object back to the caller.
function copyRect(g) {
    if (!g || typeof g.x !== "number") return null;
    return { x: g.x, y: g.y, width: g.width, height: g.height };
}

// A normal top-level window, regardless of the Exceptions list (exceptions
// only opt out of auto-tiling; fullscreen handling still applies).
function fullscreenPlainWindow(win) {
    return !!win && !!win.normalWindow
        && !win.transient && !win.specialWindow
        && win.popupWindow !== true;
}

function windowCoversOutput(win) {
    if (!win) return false;
    // Fullscreen uses the FullScreenArea (the whole output, ignoring struts);
    // a maximized window uses the (usually smaller) MaximizeArea.
    let o = null;
    try {
        o = workspace.clientArea(KWin.FullScreenArea, win);
    } catch (e) {}
    if (!o) o = win.output && win.output.geometry;
    if (!o) return false;
    const g = win.frameGeometry;
    if (!g || typeof g.width !== "number" || typeof o.width !== "number") return false;
    const tol = 4;
    return Math.abs(g.x - o.x) <= tol
        && Math.abs(g.y - o.y) <= tol
        && Math.abs(g.width - o.width) <= tol
        && Math.abs(g.height - o.height) <= tol;
}

// True when the window fills the maximize area but not the fullscreen area --
// i.e. it is a maximized (borderless) window, never a fullscreen game. When
// there are no struts the two areas coincide and this cannot tell them apart.
function fillsOnlyMaximizeArea(win) {
    if (!win) return false;
    let maxArea = null;
    let fullArea = null;
    try {
        maxArea = workspace.clientArea(KWin.MaximizeArea, win);
        fullArea = workspace.clientArea(KWin.FullScreenArea, win);
    } catch (e) {
        return false;
    }
    if (!maxArea || !fullArea) return false;
    const g = win.frameGeometry;
    if (!g || typeof g.width !== "number") return false;
    const tol = 4;
    const close = function (a) {
        return Math.abs(g.x - a.x) <= tol && Math.abs(g.y - a.y) <= tol
            && Math.abs(g.width - a.width) <= tol
            && Math.abs(g.height - a.height) <= tol;
    };
    const sameAreas = Math.abs(maxArea.width - fullArea.width) <= tol
        && Math.abs(maxArea.height - fullArea.height) <= tol
        && Math.abs(maxArea.x - fullArea.x) <= tol
        && Math.abs(maxArea.y - fullArea.y) <= tol;
    return !sameAreas && close(maxArea);
}

// `fullScreen` is authoritative. Games that create a screen-sized, borderless
// window without requesting fullscreen are caught by the geometric heuristic.
// A lone full tile can cover the whole output and must not be mistaken for a
// game. A screen-sized frame that outgrows a smaller tile is a mode transition.
function isFullscreenLike(win) {
    if (!fullscreenPlainWindow(win)) return false;
    if (win.fullScreen === true) return true;
    // A game may map windowed, get auto-tiled, then apply its saved borderless
    // mode. Accept a screen-sized frame that has outgrown its tile. A lone
    // screen-sized tile itself is not evidence of a fullscreen request.
    if (win.tile && !(win.tile.padding > 4) && rectsClose(win.tile.absoluteGeometry,
        workspace.clientArea(KWin.FullScreenArea, win))) return false;
    // KWin's maximize() forgets the tile BEFORE it resizes the window, but the
    // client's maximize ack (and therefore maximizeMode) can arrive later. A
    // requested/just-lost/reserved maximize is not a borderless game.
    if (pendingMaximize[win.internalId]) return false;
    if (tileLost[win.internalId] || reservedSlots[win.internalId]) return false;
    if (win.maximizeMode !== undefined && win.maximizeMode !== MAXIMIZE_RESTORE) {
        return false;
    }
    if (win.noBorder !== true) return false;
    // A panel makes the maximize area smaller than the fullscreen area; filling
    // only the former is a maximized window, not a game.
    if (fillsOnlyMaximizeArea(win)) return false;
    return windowCoversOutput(win);
}

// A fullscreen window Tilewaffle leaves floating where it is (Virtual Desktops
// off, or more than one output). Exceptions never take part.
function isFloatingFullscreen(w) {
    if (!w || w.minimized || isException(w)) return false;
    const st = fullscreenState[w.internalId];
    if (st && st.mode === "desktop") return false;
    // Mode switches may briefly precede our bookkeeping signals. Visibility
    // follows the live window, not only the entry/exit registry.
    return (st && st.mode === "float")
        || (autoTilingEnabled() && isFullscreenLike(w));
}

// A managed fullscreen window that floats on `desktop` and covers `output`.
function hasFloatingFullscreenOn(desktop, output) {
    if (!desktop || !output) return false;
    return workspace.windowList().some(function (w) {
        if (!isFloatingFullscreen(w) || !sameDesktopAs(w, desktop.id)) return false;
        return sameOutput(w.output, output);
    });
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
    for (k in lastCustom) delete lastCustom[k];
    clearReservations(); // screen geometry changes invalidate reserved rects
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
        print("Tilewaffle: center failed: " + e);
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
    // A window explicitly dropped into a maximized window's reserved slot takes
    // that slot; the maximized window will join the layout normally when it is
    // restored. Do this even when the leaf is otherwise empty (no swap).
    const reservedOwner = reservationForLeaf(newTile, win.output, winDesktop(win));
    if (reservedOwner && String(reservedOwner) !== String(win.internalId)) {
        delete reservedSlots[reservedOwner];
    }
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
    if (desktopIsFullscreenExclusive(desktop)) return null;
    const screens = orderedScreens();
    for (let i = 0; i < screens.length; i++) {
        const output = screens[i];
        const root = customRootFor(output, desktop);
        if (!root) continue;
        const free = freeLeafTiles(root, output, desktop);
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
        print("Tilewaffle: desktop move failed: " + e);
        return false;
    }
    try {
        workspace.currentDesktop = desktop;
    } catch (e) {
        print("Tilewaffle: desktop switch failed: " + e);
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
// A window that is maximized, or whose maximize the client has not acked yet.
// Such a window must not be auto-tiled: it is handled by the reservation (9a).
function isMaximizedLike(win) {
    if (!win) return false;
    if (win.maximizeMode !== undefined && win.maximizeMode !== MAXIMIZE_RESTORE) {
        return true;
    }
    return !!pendingMaximize[win.internalId];
}

function autoTileWindow(win, force) {
    if (!win || isException(win)) return;
    if (!(force ? swapAllowed(win) : autoTileAllowed(win))) return;
    if (fullscreenState[win.internalId] || reservedSlots[win.internalId]) return;
    if (!force && isMaximizedLike(win)) return; // maximized: reservation owns it
    if (!force && isFullscreenLike(win)) return; // fullscreen handling owns it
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
            if (desktopIsFullscreenExclusive(d)) continue;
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
// auto-tiling is switched on. Without this, enabling Tilewaffle only affects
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
            if (fullscreenState[w.internalId] || reservedSlots[w.internalId]) continue;
            if (isMaximizedLike(w)) continue; // stay maximized, do not tile
            if (isFullscreenLike(w)) continue; // fullscreen handling owns it
            if (!autoTileAllowed(w)) continue;
            const desktop = winDesktop(w);
            if (desktopIsFullscreenExclusive(desktop)) continue;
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
                print("Tilewaffle: initial tiling failed: " + e);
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
        refreshLayoutInheritance(false);
    } catch (e) {
        print("Tilewaffle: createDesktop failed: " + e);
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
    const live = workspace.desktops || [];
    const first = live[0];
    for (let i = 0; i < desktops.length; i++) {
        const d = desktops[i];
        if (!d || d === first) continue;
        // The fullscreen path may already have removed a dedicated desktop;
        // never hand a stale VirtualDesktop back to removeDesktop.
        if (live.indexOf(d) < 0) continue;
        if (windowCountOnDesktopExcluding(d, win) === 0) {
            try {
                workspace.removeDesktop(d);
            } catch (e) {
                print("Tilewaffle: removeDesktop failed: " + e);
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
    if (!win) return;
    if (fullscreenState[win.internalId]) return; // managed fullscreen: leave it alone
    if (reservedSlots[win.internalId]) {
        // A maximized window's slot belongs to its old output; the window has
        // moved, so release the reservation and let the old layout reflow.
        const res = reservedSlots[win.internalId];
        delete reservedSlots[win.internalId];
        if (res && useDynamicTilingLayout()) {
            const resOut = outputByName(res.outputName);
            if (resOut) shrinkScreen(resOut, desktopById(res.desktopId));
        }
        return;
    }
    if (!autoTileAllowed(win)) return;
    const dstOutput = win.output;
    if (!dstOutput) return;
    const desktop = winDesktop(win);
    if (desktopIsFullscreenExclusive(desktop)) return; // game desktop: never tile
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
            const free = freeLeafTiles(dstRoot, dstOutput, desktop);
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
    if (!win || !win.output || isException(win)) return;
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

function emptyLeafTiles(root, output, desktop) {
    return allLeafTiles(root).filter(function (l) {
        return (l.windows || []).length === 0;
    });
}

function firstEmptyLeaf(root, output, desktop) {
    const free = freeLeafTiles(root, output, desktop);
    return free.length ? free[0] : null;
}

// The leaf to split next (and the direction) to approach the canonical form.
// Splitting never destroys a window: KWin keeps a leaf's window on one half, or
// re-manages it into the new children.
function chooseSplit(root, landscape, output, desktop) {
    const all = allLeafTiles(root);
    if (!all.length) return null;
    // Prefer not to split a maximized window's reserved slot: splitting it
    // would erase its remembered rect. Split an ordinary leaf first and fall
    // back to a reserved one only when nothing else exists.
    const unreserved = all.filter(function (l) {
        return !reservationForLeaf(l, output, desktop);
    });
    const leaves = unreserved.length ? unreserved : all;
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
// A leaf reserved for a maximized window is not empty for this purpose.
function removeEmptyLeaves(root, minLeaves, output, desktop) {
    const base = (typeof minLeaves === "number") ? minLeaves : 0;
    const floor = Math.max(base, reservedCount(output, desktop));
    let guard = 0;
    while (guard++ < 32 && allLeafTiles(root).length > floor) {
        const empty = emptyLeafTiles(root, output, desktop).filter(function (l) {
            return l !== root && !reservationForLeaf(l, output, desktop);
        });
        if (!empty.length) break;
        let removed = false;
        for (let i = 0; i < empty.length; i++) {
            try {
                empty[i].remove(); // safe: the leaf holds no window
                removed = true;
                break;
            } catch (e) {
                print("Tilewaffle: remove empty tile failed: " + e);
            }
        }
        if (!removed) break;
    }
}

// Drop empty leaves on a screen so the layout tracks the window count.
function shrinkScreen(output, desktop) {
    if (!useDynamicTilingLayout() || !output) return;
    if (desktopIsFullscreenExclusive(desktop)) return;
    const root = customRootFor(output, desktop);
    if (!root) return;
    const wasReconciling = reconciling;
    reconciling = true;
    try {
        removeEmptyLeaves(root, 0, output, desktop);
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
    if (desktopIsFullscreenExclusive(desktop)) return false;
    const root = customRootFor(output, desktop);
    if (!root) return false;

    let wins = collectTiledWindows(root);
    if (extraWin && wins.indexOf(extraWin) < 0) wins.push(extraWin);

    // A maximized window keeps its slot even though KWin removed the window
    // from it. Count every reserved slot as occupied, and never split or
    // remove one while reshaping the layout.
    const reserved = reservedCount(output, desktop);
    if (!wins.length && !reserved) return true; // empty: single tile is canonical

    const landscape = monitorIsLandscape(output);
    const cap = landscape ? 4 : 2;
    const N = Math.min(wins.length + reserved, cap);

    const wasReconciling = reconciling;
    reconciling = true; // suppress swaps while we rearrange
    try {
        // 1. Drop surplus empty leaves (never touch an occupied or reserved one).
        removeEmptyLeaves(root, N, output, desktop);
        // 2. Grow: split leaves until there is one per window.
        let guard = 0;
        while (allLeafTiles(root).length < N && guard++ < 8) {
            const choice = chooseSplit(root, landscape, output, desktop);
            if (!choice || !choice.tile) break;
            try {
                choice.tile.split(choice.dir);
            } catch (e) {
                print("Tilewaffle: split failed: " + e);
                break;
            }
        }
        // 3. Still too many occupied leaves (a layout KWin or the user made):
        //    unmanage the surplus windows from the last leaves, then drop those
        //    now-empty leaves. The new window is never floated here.
        guard = 0;
        while (allLeafTiles(root).length > N && guard++ < 8) {
            const leaves = sortLeaves(root).filter(function (l) {
                return !reservationForLeaf(l, output, desktop);
            });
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
        // 4. One window per leaf, in reading order, skipping reserved slots.
        const leaves = sortLeaves(root);
        let wi = 0;
        for (let i = 0; i < leaves.length && wi < wins.length; i++) {
            const leaf = leaves[i];
            if (reservationForLeaf(leaf, output, desktop)) continue;
            const w = wins[wi++];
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
                    print("Tilewaffle: place failed: " + e);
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
    let leaf = firstEmptyLeaf(root, output, desktop);
    if (!leaf) {
        if (allLeafTiles(root).length >= (landscape ? 4 : 2)) return false;
        const choice = chooseSplit(root, landscape, output, desktop);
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
        leaf = firstEmptyLeaf(root, output, desktop);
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
            if (desktopIsFullscreenExclusive(desktops[d])) continue;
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
    if (desktopIsFullscreenExclusive(desktop)) return false;
    const root = customRootFor(output, desktop);
    if (!root) return false;
    if (firstEmptyLeaf(root, output, desktop)) return true;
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
            if (desktopIsFullscreenExclusive(d)) return false;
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
                refreshLayoutInheritance(false);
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
// Fullscreen / borderless apps and games (feature 9)
//
// With the Virtual Desktops option ON and a single enabled output, a fullscreen
// app/game is moved to a dedicated desktop (created on first use, reused if it
// still exists) and the view follows it. That desktop is exclusive: Tilewaffle
// never tiles another window onto it. Exiting fullscreen returns the window to
// its origin desktop, restores the previous placement when possible, and
// deletes the dedicated desktop if it is now empty.
//
// With the option OFF, or with more than one enabled output, the window stays
// on the current desktop as a floating fullscreen window: a dedicated desktop
// would replace every other monitor with an empty one. Its tile is freed (so
// the layout reflows), it is never
// auto-tiled while it is fullscreen, and focusing a tiled window raises the
// whole tiled layout over it (the "Alt+Tab shows all tiles" behaviour).
//
// State is plain data only: desktop ids as strings, output names, rects and
// booleans. A window's tile is also never held during a transition.
// ---------------------------------------------------------------------------
function createDesktopAtEnd() {
    const before = (workspace.desktops || []).length;
    try {
        workspace.createDesktop(before, "");
        refreshLayoutInheritance(false);
    } catch (e) {
        print("Tilewaffle: createDesktop failed: " + e);
        return null;
    }
    const descs = workspace.desktops || [];
    return descs.length > before ? descs[descs.length - 1] : null;
}

function switchToDesktop(desktop) {
    if (!desktop) return;
    try { workspace.currentDesktop = desktop; } catch (e) {}
}

function switchToOriginDesktop(st) {
    if (!st) return;
    switchToDesktop(desktopById(st.originDesktopId));
}

function switchToOwnDesktop(st) {
    if (!st) return;
    switchToDesktop(desktopById(st.ownDesktopId));
}

// Enter fullscreen handling for one window. `existing` is used at load/enable:
// a fullscreen window already alone on a non-first desktop is assumed to
// already be on its dedicated desktop, so no duplicate desktop is created.
function enterFullscreen(win, existing) {
    if (!win || !win.internalId) return;
    if (isException(win)) return;
    if (fullscreenState[win.internalId]) return;
    if (!autoTilingEnabled()) return; // fullscreen handling is part of auto-tiling

    const id = win.internalId;
    const originDesktop = winDesktop(win);
    const state = {
        mode: "float",
        ownDesktopId: null,
        originDesktopId: originDesktop ? String(originDesktop.id) : null,
        originOutputName: win.output ? win.output.name : null,
        preRect: null,
        wasTiled: false,
        fromReservation: false,
        borderless: win.fullScreen !== true,
        manualExit: false
    };

    if (win.tile) {
        state.wasTiled = true;
        state.preRect = copyRect(win.tile.absoluteGeometry);
    } else if (reservedSlots[id]) {
        // A maximized window going fullscreen keeps its slot reserved while it
        // is away; leaveFullscreen releases it just before restoring.
        state.wasTiled = true;
        state.fromReservation = true;
        state.preRect = copyRect(reservedSlots[id].rect);
    } else {
        state.preRect = copyRect(win.frameGeometry);
    }

    delete borderlessSuppressed[id];
    delete tileLost[id];
    fullscreenState[id] = state;

    const wasPlacing = placing;
    const wasHandlingFullscreen = handlingFullscreen;
    handlingFullscreen = true;
    placing = true;
    try {
        if (win.tile) {
            // requestTile(nullptr) restores geometryRestore, even when the
            // window is fullscreen. Capture the intended screen before that
            // resize can move the window's output, then replace the stale rect.
            const fullscreenRect = state.borderless
                ? copyRect(win.frameGeometry)
                : copyRect(workspace.clientArea(KWin.FullScreenArea, win));
            try {
                win.tile = null; // free the tile so the layout reflows
                if (fullscreenRect) win.frameGeometry = fullscreenRect;
            } catch (e) {
                print("Tilewaffle: untile on fullscreen failed: " + e);
            }
            if (win.output) shrinkScreen(win.output, originDesktop);
        }

        if (!virtualDesktopsEnabled()) {
            state.mode = "float";
            return; // leave it floating on the origin desktop
        }

        if (!singleOutputSetup()) {
            // A dedicated desktop hides every output, not just the one the
            // window fills. With more than one enabled output, float in place
            // so the other monitors keep their windows. A desktop left over
            // from a single-screen session (or an older release) would strand
            // the window and keep those monitors empty, so bring it back to the
            // first desktop on load -- but never yank the view if the user is
            // working somewhere else.
            if (existing && originDesktop) {
                const first = (workspace.desktops || [])[0];
                if (first && originDesktop !== first
                    && windowCountOnDesktopExcluding(originDesktop, win) === 0) {
                    const wasCurrent = workspace.currentDesktop === originDesktop;
                    try { win.desktops = [first]; } catch (e) {}
                    state.originDesktopId = String(first.id);
                    if (wasCurrent) switchToDesktop(first);
                    // The desktop held only this window, so removing it restores
                    // the pre-fullscreen desktop list instead of leaving an
                    // orphaned empty one behind.
                    if (windowCountOnDesktopExcluding(originDesktop, win) === 0) {
                        try { workspace.removeDesktop(originDesktop); } catch (e) {}
                    }
                }
            }
            state.mode = "float";
            return;
        }

        let own = null;
        if (existing && originDesktop) {
            const first = (workspace.desktops || [])[0];
            if (originDesktop !== first
                && windowCountOnDesktopExcluding(originDesktop, win) === 0) {
                own = originDesktop; // already on a desktop of its own
            }
        }
        if (!own) own = createDesktopAtEnd();
        if (!own) return; // creation failed: stay floating

        state.mode = "desktop";
        state.ownDesktopId = String(own.id);
        let reusedOrigin = false;
        if (existing && own === originDesktop) {
            // Reusing a pre-existing dedicated desktop: there is no separate
            // origin to go back to, so fall back to the first desktop.
            const first = (workspace.desktops || [])[0];
            state.originDesktopId = first ? String(first.id) : null;
            reusedOrigin = true;
        }
        try {
            win.desktops = [own];
        } catch (e) {
            print("Tilewaffle: fullscreen desktop move failed: " + e);
            state.mode = "float";
            state.ownDesktopId = null;
            return;
        }
        // At load, a game already alone on its own desktop must not yank the
        // view away from wherever the user is.
        if (!reusedOrigin) switchToDesktop(own);
    } finally {
        placing = wasPlacing;
        handlingFullscreen = wasHandlingFullscreen;
    }
}

// Put a window back into the tile/floating placement it had before fullscreen.
function restoreOriginPlacement(win, st) {
    if (!win || !st) return;
    // Do not give a minimized window a tile: the unminimize path owns that.
    if (win.minimized) return;
    if (!st.wasTiled) {
        if (st.borderless) return; // the entry "rect" was the full screen itself
        const desktop = desktopById(st.originDesktopId) || winDesktop(win);
        if (desktop && !sameDesktopAs(win, desktop.id)) {
            try { win.desktops = [desktop]; } catch (e) {}
        }
        const out = outputByName(st.originOutputName) || win.output;
        if (out && win.output && win.output.name !== out.name) {
            try { workspace.sendClientToScreen(win, out); } catch (e) {}
        }
        // KWin restores the pre-fullscreen geometry itself; a borderless app
        // that shrank on its own already has the right geometry. Never force a
        // remembered rect here -- it could be the fullscreen rect itself.
        return;
    }

    const desktop = desktopById(st.originDesktopId) || winDesktop(win);
    const out = outputByName(st.originOutputName) || win.output;
    const root = out ? customRootFor(out, desktop) : null;
    const leaf = (root && st.preRect) ? findLeafByRect(root, st.preRect) : null;
    if (leaf && (leaf.windows || []).length === 0
        && !reservationForLeaf(leaf, out, desktop)) {
        placeInTile(win, leaf, out);
        trackTile(win);
        return;
    }
    autoTileWindow(win, true); // slot is gone: normal new-window pipeline
}

// Leave fullscreen handling for one window. The dedicated desktop is returned
// to and removed when empty, even if the option was switched off meanwhile.
function leaveFullscreen(win) {
    if (!win || !win.internalId) return;
    const id = win.internalId;
    const st = fullscreenState[id];
    if (!st) return;
    delete fullscreenState[id];
    delete reservedSlots[id];
    delete tileLost[id];
    // Stop the borderless heuristic from re-entering while the window is still
    // screen-sized on its way back to a tile/windowed geometry.
    borderlessSuppressed[id] = true;

    const wasPlacing = placing;
    placing = true;
    try {
        if (st.mode === "desktop") {
            const own = desktopById(st.ownDesktopId);
            let origin = desktopById(st.originDesktopId);
            if (!origin) {
                const descs = workspace.desktops || [];
                origin = descs[0] || null;
            }
            if (origin) {
                try { win.desktops = [origin]; } catch (e) {}
                switchToDesktop(origin);
            }
            if (own && own !== origin
                && windowCountOnDesktopExcluding(own, win) === 0) {
                const first = (workspace.desktops || [])[0];
                if (own !== first) {
                    try { workspace.removeDesktop(own); } catch (e) {}
                }
            }
        }
        if (isException(win)) return; // finish desktop cleanup, but do not re-tile
        if (st.fromReservation && !st.manualExit
            && isMaximizedLike(win) && st.preRect) {
            // The window came back to its maximized state over its old slot:
            // keep the slot reserved until the user unmaximizes it (the
            // ordinary maximize handler would do the same).
            reservedSlots[id] = {
                rect: copyRect(st.preRect),
                outputName: st.originOutputName,
                desktopId: st.originDesktopId
            };
        } else if (!st.manualExit) {
            restoreOriginPlacement(win, st);
        }
    } finally {
        placing = wasPlacing;
    }
    applyPersistentFloaters(win);
}

// The single entry point for fullscreen transitions. Idempotent and guarded
// against re-entrancy (moving a window to another desktop, or restoring it,
// emits geometry/fullscreen/desktop signals of its own).
function maybeFullscreenTransition(win) {
    if (!win || handlingFullscreen) return;
    if (!fullscreenPlainWindow(win)) return;
    const id = win.internalId;
    const st = fullscreenState[id];

    if (st) {
        // Games can leave protocol fullscreen for borderless without ever
        // showing a smaller frame. Keep managing that continuous screen-sized
        // window rather than suppressing borderless detection on "exit".
        if (!st.borderless && win.fullScreen !== true && win.noBorder
            && !isMaximizedLike(win) && windowCoversOutput(win)) {
            st.borderless = true;
        }
        const stillFullscreen = st.borderless
            ? isFullscreenLike(win)
            : (win.fullScreen === true);
        if (!stillFullscreen) {
            if (interactive) st.manualExit = true;
            handlingFullscreen = true;
            try {
                leaveFullscreen(win);
            } finally {
                handlingFullscreen = false;
            }
        }
        return;
    }

    if (isException(win)) return;
    if (!isFullscreenLike(win)) {
        if (borderlessSuppressed[id] && !windowCoversOutput(win)) {
            delete borderlessSuppressed[id];
        }
        return;
    }
    if (borderlessSuppressed[id] && win.fullScreen !== true) return;

    handlingFullscreen = true;
    try {
        enterFullscreen(win, false);
    } finally {
        handlingFullscreen = false;
    }
}

// Handle windows that were already fullscreen when the script (re)loaded or
// when auto-tiling was switched on.
function handleExistingFullscreen() {
    if (!autoTilingEnabled()) return;
    const wins = (workspace.windowList() || []).slice();
    const wasPlacing = placing;
    placing = true;
    try {
        for (let i = 0; i < wins.length; i++) {
            const w = wins[i];
            if (!w || fullscreenState[w.internalId]) continue;
            if (!isFullscreenLike(w)) continue;
            enterFullscreen(w, true);
        }
    } finally {
        placing = wasPlacing;
    }
}

// Keep a floating window above the tiles with KWin's own "Keep Above" state.
// Only the flag Tilewaffle set is cleared again, so a Keep Above the user chose
// themselves survives tiling and disabling the option.
function applyPersistentFloaters(win) {
    if (!win || !win.internalId) return;
    const id = win.internalId;
    const shouldKeep = persistentFloatersEnabled()
        && !win.tile && !win.minimized && swapAllowed(win)
        && !fullscreenState[id] && !isFullscreenLike(win);
    if (shouldKeep) {
        if (win.keepAbove !== true) {
            try {
                win.keepAbove = true;
                floaterKeepAbove[id] = true;
            } catch (e) {}
        }
    } else if (floaterKeepAbove[id]) {
        try { win.keepAbove = false; } catch (e) {}
        delete floaterKeepAbove[id];
    }
}

function applyPersistentFloatersToAll() {
    const wins = workspace.windowList() || [];
    for (let i = 0; i < wins.length; i++) applyPersistentFloaters(wins[i]);
}

// Raise the tiled windows an inactive floating fullscreen window still covers,
// so Alt+Tab (or focusing one tile) reveals the whole layout. Only windows on
// the same screen as both the fullscreen window and the focused window can be
// covered, and only windows below the fullscreen window need the restack: every
// raise is visible churn that unsettles compositor effects such as blur, so
// nothing else is touched.
function raiseTiledWindowsOnDesktop(desktop, output) {
    if (!desktop || !output || typeof workspace.raiseWindow !== "function") return;
    if (!hasFloatingFullscreenOn(desktop, output)) return;
    const stack = (workspace.stackingOrder || workspace.windowList() || []).slice();
    for (let i = 0; i < stack.length; i++) {
        const w = stack[i];
        if (!w || !w.tile || isException(w)) continue;
        if (!sameDesktopAs(w, desktop.id)) continue;
        if (!sameOutput(w.output, output)) continue;
        if (!coveredByFloatingFullscreen(stack, w, i, desktop)) continue;
        try { workspace.raiseWindow(w); } catch (e) {}
    }
}

// True when a floating fullscreen window on `win`'s screen sits above `win` in
// `stack` (bottom-to-top). Placement only: no window object is retained.
function coveredByFloatingFullscreen(stack, win, index, desktop) {
    for (let i = index + 1; i < stack.length; i++) {
        const other = stack[i];
        if (!isFloatingFullscreen(other) || !sameDesktopAs(other, desktop.id)) continue;
        if (!sameOutput(other.output, win.output)) continue;
        return true;
    }
    return false;
}

function onWindowActivated(win) {
    // Use live windows, never retain KWin objects between signals. Let the
    // maximize acknowledgement restore the reserved tile through its usual path.
    if (autoTilingEnabled() && !interactive) {
        Object.keys(reservedSlots).forEach(function (id) {
            const previous = windowByInternalId(id);
            if (!previous || previous === win || previous.minimized
                || previous.fullScreen || fullscreenState[id] || isException(previous)) return;
            if (isMaximizedLike(previous)) {
                previous.setMaximize(false, false);
            }
        });
    }
    if (!win) return;
    maybeFullscreenTransition(win);
    if (fullscreenState[win.internalId]) return;
    if (!win.tile) return;
    raiseTiledWindowsOnDesktop(winDesktop(win), win.output);
}

// ---------------------------------------------------------------------------
// Maximize keeps its custom tile (feature 9a)
// ---------------------------------------------------------------------------
// KWin removes a window from its tile when it is maximized. To keep the slot,
// remember the leaf's plain rect and exclude that leaf from free-slot search
// and layout shrinking until the window is restored or the slot is explicitly
// taken by another window.
function onMaximizedAboutToChange(win, mode) {
    if (!win || !win.internalId) return;
    if (isException(win)) return;
    const id = win.internalId;
    pendingMaximize[id] = true;
    if (mode === MAXIMIZE_RESTORE || !autoTilingEnabled()
        || interactive || fullscreenState[id] || !win.tile) return;
    const desktop = winDesktop(win);
    if (!isCustomTile(win.tile, win.output, desktop)) return;
    // Read the CURRENT tile before KWin forgets it. Tile-edge resizing changes
    // its geometry without tileChanged, so the last tracked rect may be stale.
    trackTile(win);
    reservedSlots[id] = {
        rect: copyRect(win.tile.absoluteGeometry),
        outputName: win.output.name,
        desktopId: String(desktop.id)
    };
}

function onMaximizedChanged(win) {
    if (!win || !win.internalId) return;
    const id = win.internalId;
    delete pendingMaximize[id];
    if (isException(win)) {
        delete reservedSlots[id];
        delete tileLost[id];
        return;
    }
    if (fullscreenState[id]) return; // fullscreen handling owns the window
    const maximized = win.maximizeMode !== undefined
        && win.maximizeMode !== MAXIMIZE_RESTORE;

    if (maximized) {
        if (!autoTilingEnabled()) return;
        if (reservedSlots[id]) return;
        // Only custom tiles are reserved. A window maximized out of a native
        // quick tile keeps KWin's own behavior; we never put it back.
        if (lastCustom[id] !== true) return;
        if (win.tile) return; // some KWin versions keep the tile: nothing to do
        const lost = tileLost[id];
        const rec = (lost && lost.rect) || lastRect[id];
        if (!rec) return;
        const outName = (lost && lost.outputName) || lastOutputName[id];
        const desktopId = (lost && lost.desktopId !== undefined)
            ? lost.desktopId
            : lastDesktopId[id];
        const out = outputByName(outName);
        const desktop = desktopById(desktopId) || winDesktop(win);
        if (!out || !desktop) return;
        const root = customRootFor(out, desktop);
        const leaf = root ? findLeafByRect(root, rec) : null;
        if (!leaf || (leaf.windows || []).length > 0) return;
        if (reservationForLeaf(leaf, out, desktop)) return;
        reservedSlots[id] = {
            rect: copyRect(rec),
            outputName: out.name,
            desktopId: String(desktop.id)
        };
        delete tileLost[id];
        return;
    }

    if (!reservedSlots[id]) {
        delete tileLost[id];
        return;
    }
    if (interactive) {
        // The user is dragging/resizing the maximized window out of its state;
        // do not snap it back into the reserved tile.
        delete reservedSlots[id];
        delete tileLost[id];
        return;
    }
    const res = reservedSlots[id];
    delete reservedSlots[id];
    delete tileLost[id];
    const out = outputByName(res.outputName) || win.output;
    const desktop = desktopById(res.desktopId) || winDesktop(win);
    const root = out ? customRootFor(out, desktop) : null;
    const leaf = root ? findLeafByRect(root, res.rect) : null;
    if (leaf && (leaf.windows || []).length === 0
        && !reservationForLeaf(leaf, out, desktop)) {
        placeInTile(win, leaf, out);
        trackTile(win);
    } else {
        autoTileWindow(win, true);
    }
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
    if (!win || isException(win)) return;

    // Fullscreen app/game: follow it between its dedicated and origin desktops.
    const fs = fullscreenState[win.internalId];
    if (fs) {
        if (fs.mode === "desktop") {
            if (win.minimized) switchToOriginDesktop(fs);
            else switchToOwnDesktop(fs);
        }
        return;
    }
    // A maximized window keeps its reserved slot while minimized.
    if (reservedSlots[win.internalId]) return;

    if (!autoTileAllowed(win)) return; // leave non-auto-tile windows native
    if (win.minimized) {
        const output = win.output;
        const desktop = winDesktop(win);
        // Treat the un-tile as our own operation, so onTileChanged does not
        // mistake it for a maximize (which would record a lost slot).
        const wasPlacing = placing;
        placing = true;
        try {
            if (win.tile) {
                try {
                    win.tile = null; // unmanage from its tile, freeing the leaf
                } catch (e) {
                    print("Tilewaffle: untile on minimize failed: " + e);
                }
            }
            if (output) shrinkScreen(output, desktop);
        } finally {
            placing = wasPlacing;
        }
    } else {
        autoTileWindow(win);
    }
    applyPersistentFloaters(win);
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
    if (fullscreenState[win.internalId]) return; // managed fullscreen is not tiled
    if (isMaximizedLike(win)) return; // let unmaximize restore the slot first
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

    if (!win.internalId) {
        trackTile(win);
        applyGap(win, true);
        return;
    }
    const id = win.internalId;
    if (win.tile) {
        // Re-tiling a window releases its own maximized slot; tiling into a
        // reserved leaf releases that leaf's owner (the user explicitly took
        // the slot).
        delete tileLost[id];
        if (reservedSlots[id] && !pendingMaximize[id]) delete reservedSlots[id];
        const owner = reservationForLeaf(win.tile, win.output, winDesktop(win));
        if (owner && String(owner) !== String(id)) delete reservedSlots[owner];
    } else if (!interactive && !placing && !swapping && !reconciling
        && !fullscreenState[id]) {
        // A maximize removes the window from its tile without going through a
        // drag or any of our own operations. Remember what it lost so the
        // maximize handler can reserve the slot -- but only for custom tiles;
        // native quick tiles keep KWin's behavior.
        const rec = lastRect[id];
        if (rec && lastCustom[id] === true) {
            tileLost[id] = {
                rect: copyRect(rec),
                outputName: lastOutputName[id],
                desktopId: lastDesktopId[id]
            };
        }
    }
    trackTile(win);                        // remember the new tile (geometry)
    applyGap(win, true);                   // feature 6
    if (!interactive) applyPersistentFloaters(win);
}

function finishDesktopMoves() {
    Object.keys(pendingDesktopMoves).forEach(function (id) {
        const move = pendingDesktopMoves[id];
        delete pendingDesktopMoves[id];
        const win = windowByInternalId(id);
        if (!win || !autoTileAllowed(win) || win.minimized || isMaximizedLike(win)
            || isFullscreenLike(win) || fullscreenState[id] || interactive) return;
        if (!win.desktops || win.desktops.length !== 1) return;
        const destination = winDesktop(win);
        if (String(destination.id) !== move.destination || desktopIsFullscreenExclusive(destination)) return;
        const wasPlacing = placing;
        placing = true;
        try {
            if (win.tile && isCustomTile(win.tile, win.output, destination)) return;
            if (win.tile) win.tile = null;
            delete tileLost[id];
            if (useDynamicTilingLayout()) ensureLayout(win.output, destination, win);
            if (!win.tile) {
                const root = customRootFor(win.output, destination);
                const free = root ? freeLeafTiles(root, win.output, destination) : [];
                const slot = free.length ? { tile: free[0], output: win.output } : findFreeTile(destination);
                if (slot) placeInTile(win, slot.tile, slot.output);
            }
            trackTile(win);
            if (useDynamicTilingLayout()) {
                const source = desktopById(move.source);
                const output = outputByName(move.output);
                if (source && output) shrinkScreen(output, source);
            }
        } finally {
            placing = wasPlacing;
        }
    });
}

function queueDesktopMove(win) {
    if (placing || swapping || reconciling || interactive || !autoTileAllowed(win)) return;
    if (!win.desktops || win.desktops.length !== 1 || isMaximizedLike(win)
        || isFullscreenLike(win) || fullscreenState[win.internalId]) return;
    const id = String(win.internalId);
    const source = lastDesktopId[id];
    const destination = String(winDesktop(win).id);
    if (!source || source === destination || !lastCustom[id]) return;
    // A deliberately floating window must remain floating. Native desktop
    // moves can drop the tile before this signal, leaving tileLost instead.
    if (!win.tile && !tileLost[id]) return;
    pendingDesktopMoves[id] = { source: source, destination: destination, output: lastOutputName[id] };
    if (!desktopMoveTimer) {
        desktopMoveTimer = new QTimer();
        desktopMoveTimer.singleShot = true;
        desktopMoveTimer.interval = 0;
        desktopMoveTimer.timeout.connect(finishDesktopMoves);
    }
    desktopMoveTimer.start();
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
        maybeFullscreenTransition(win);
    });
    win.interactiveMoveResizeStarted.connect(function () {
        interactive = true; // a manual move is in progress: suppress auto-tiling
        dragSrcOutputName = win.output ? win.output.name : null;
        dragStartedTiled = !!win.tile;
        dragFloated = !win.tile; // a floating window is moved freely from the start
        if (win.internalId) {
            if (fullscreenState[win.internalId]) {
                fullscreenState[win.internalId].manualExit = true;
            }
            // Dragging/resizing a maximized window takes it out of its slot.
            delete reservedSlots[win.internalId];
        }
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
            print("Tilewaffle: drop swap failed: " + e);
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
        maybeFullscreenTransition(win);
        // The drop may have tiled this window or made it float: apply the
        // matching Keep Above state once the user has let go.
        applyPersistentFloaters(win);
    });
    win.outputChanged.connect(function () { onScreenMoved(win); });
    // KWin sets the maximize geometry before the client acks `maximizedChanged`;
    // remember the request so the borderless-fullscreen heuristic doesn't fire
    // in that gap. (Guard: the signal may not exist on older KWin versions.)
    try {
        if (win.maximizedAboutToChange && win.maximizedAboutToChange.connect) {
            win.maximizedAboutToChange.connect(function (mode) {
                onMaximizedAboutToChange(win, mode);
            });
        }
    } catch (e) {}
    win.desktopsChanged.connect(function () {
        // A maximized window moved to another desktop leaves its reserved slot
        // behind: release it and let the old desktop reflow. A fullscreen
        // window's move is our own doing (it keeps its origin slot reserved).
        if (!win.internalId) return;
        if (fullscreenState[win.internalId]) return;
        queueDesktopMove(win);
        const res = reservedSlots[win.internalId];
        if (!res) return;
        const d = winDesktop(win);
        if (d && String(d.id) !== res.desktopId) {
            delete reservedSlots[win.internalId];
            if (useDynamicTilingLayout()) {
                const oldOut = outputByName(res.outputName);
                if (oldOut) shrinkScreen(oldOut, desktopById(res.desktopId));
            }
        }
    });
    win.minimizedChanged.connect(function () { onMinimizedChanged(win); });
    win.fullScreenChanged.connect(function () { maybeFullscreenTransition(win); });
    // noBorder uses decorationPolicyChanged as its NOTIFY signal in KWin 6.8.
    const borderSignal = win.decorationPolicyChanged || win.noBorderChanged;
    if (borderSignal) {
        borderSignal.connect(function () {
            if (win.noBorder) delete borderlessSuppressed[win.internalId];
            maybeFullscreenTransition(win);
        });
    }
    win.maximizedChanged.connect(function () { onMaximizedChanged(win); });
    applyGap(win, true); // initial gap only -- do not swap a pre-arranged layout
}

workspace.windowList().forEach(function (win) {
    try { watch(win); } catch (e) { print("Tilewaffle: watch failed: " + e); }
});
workspace.windowAdded.connect(function (win) {
    try { watch(win); } catch (e) { print("Tilewaffle: watch failed: " + e); }
    // Fullscreen handling comes first: a game must not be auto-tiled and then
    // have to be untied again.
    try { maybeFullscreenTransition(win); } catch (e) { print("Tilewaffle: fullscreen check failed: " + e); }
    if (win && fullscreenState[win.internalId]) return;
    try { autoTileWindow(win); } catch (e) { print("Tilewaffle: auto-tile failed: " + e); }
    // Tiled windows lose the flag; floating ones get it immediately.
    applyPersistentFloaters(win);
});
workspace.windowRemoved.connect(function (win) {
    const fs = (win && win.internalId) ? fullscreenState[win.internalId] : null;
    // Drop every plain record for this window BEFORE shrinking the layout, so a
    // maximized window's now-empty reserved leaf is not protected from removal.
    if (win && win.internalId) {
        delete lastRect[win.internalId];
        delete lastOutputName[win.internalId];
        delete lastDesktopId[win.internalId];
        delete lastCustom[win.internalId];
        delete tileLost[win.internalId];
        delete reservedSlots[win.internalId];
        delete fullscreenState[win.internalId];
        delete borderlessSuppressed[win.internalId];
        delete pendingMaximize[win.internalId];
        delete floaterKeepAbove[win.internalId];
    }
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
        print("Tilewaffle: remove handling failed: " + e);
    }
    // A dedicated fullscreen desktop is removed when its window closes, even if
    // the option was switched off meanwhile.
    if (fs && fs.mode === "desktop") {
        const own = desktopById(fs.ownDesktopId);
        const first = (workspace.desktops || [])[0];
        if (own && own !== first && windowCountOnDesktopExcluding(own, win) === 0) {
            if (workspace.currentDesktop === own) {
                const origin = desktopById(fs.originDesktopId) || first;
                if (origin && origin !== own) switchToDesktop(origin);
            }
            try { workspace.removeDesktop(own); } catch (e) {}
        }
    }
    maybeDeleteEmptyDesktop(win);
});

// Load / enable: tile already-open floating windows, then normalize each screen
// to the shape for its window count. Both are wrapped so a single failure can
// never abort the rest of the script (the shortcuts are registered below).
let dynamicLayoutOn = useDynamicTilingLayout();
let autoTilingOn = autoTilingEnabled();
let inheritanceOn = layoutInheritanceEnabled();
refreshLayoutInheritance(true);
if (workspace.desktopsChanged) {
    workspace.desktopsChanged.connect(function () {
        try { refreshLayoutInheritance(false); }
        catch (e) { print("Tilewaffle: layout inheritance failed: " + e); }
    });
}
try {
    if (autoTilingOn) {
        handleExistingFullscreen();
        autoTileExisting();
    }
    if (dynamicLayoutOn) normalizeAll();
} catch (e) {
    print("Tilewaffle: initial tiling failed: " + e);
}
try {
    applyPersistentFloatersToAll();
} catch (e) {
    print("Tilewaffle: floater setup failed: " + e);
}
options.configChanged.connect(function () {
    const nowInheritance = layoutInheritanceEnabled();
    if (nowInheritance && !inheritanceOn) refreshLayoutInheritance(true);
    inheritanceOn = nowInheritance;
    regapAll();
    const nowAuto = autoTilingEnabled();
    const nowOn = useDynamicTilingLayout();
    try {
        if (nowAuto && !autoTilingOn) {
            handleExistingFullscreen();
            autoTileExisting();
        }
        if (nowOn && !dynamicLayoutOn) {
            // A window that was floating before dynamic tiling was switched on
            // should join the layout too, not just the already-tiled ones.
            if (nowAuto) autoTileExisting();
            normalizeAll();
        }
    } catch (e) {
        print("Tilewaffle: config tiling failed: " + e);
    }
    autoTilingOn = nowAuto;
    dynamicLayoutOn = nowOn;
    // Apply immediately: turning it on keeps existing floaters above the
    // tiles, turning it off clears only the flags Tilewaffle set.
    try { applyPersistentFloatersToAll(); }
    catch (e) { print("Tilewaffle: floater setup failed: " + e); }
});
workspace.windowActivated.connect(function (win) {
    try { onWindowActivated(win); } catch (e) { print("Tilewaffle: activation handling failed: " + e); }
});
workspace.screensChanged.connect(function () { clearTracking(); refreshLayoutInheritance(true); regapAll(); });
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
            "tilewaffle_move_to_tile_" + dir.toLowerCase(),
            "Move window to " + dir.toLowerCase() + " tile",
            pair[1],
            function () { moveToTileInDirection(workspace.activeWindow, dir); }
        );
    } catch (e) {
        print("Tilewaffle: registerShortcut (" + dir + ") failed: " + e);
    }
});
