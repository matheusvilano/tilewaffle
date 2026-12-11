// Load the real script in a Node VM with a fake KWin API.
// Run: node tests/kwin-harness.js
const fs = require("fs");
const vm = require("vm");
const path = require("path");

function makeEnv(config) {
  const listeners = {};
  const pendingDesktops = new Set();
  const timers = [];
  function signal(name) {
    return {
      connect(fn) { (listeners[name] = listeners[name] || []).push(fn); },
      disconnect() {},
    };
  }
  function emit(name, ...args) { (listeners[name] || []).forEach(fn => fn(...args)); }

  let desktopId = 0;
  const desktops = [{ id: desktopId++ }];
  let currentDesktop = desktops[0];
  const screens = []; // outputs
  let activeScreen = null;
  let activeWindow = null;
  const windows = [];
  const roots = new Map(); // `${output.name}|${desktop.id}` -> root tile

  function clientArea(opt, a, b) {
    // (option, window) or (option, output[, desktop])
    let out = null;
    if (a && a.name) out = a;
    else if (a && a.output) out = a.output;
    if (!out && screens[0]) out = screens[0];
    return out ? { x: out.geometry.x, y: out.geometry.y, width: out.geometry.width, height: out.geometry.height } : { x: 0, y: 0, width: 1920, height: 1080 };
  }

  const workspace = {
    windowList() { return windows.slice(); },
    windowAdded: signal("windowAdded"),
    windowRemoved: signal("windowRemoved"),
    windowActivated: signal("windowActivated"),
    screensChanged: signal("screensChanged"),
    virtualScreenGeometryChanged: signal("virtualScreenGeometryChanged"),
    desktopsChanged: signal("desktopsChanged"),
    currentDesktopChanged: signal("currentDesktopChanged"),
    configChanged: signal("configChanged"),
    get desktops() { return desktops.slice(); },
    get currentDesktop() { return currentDesktop; },
    set currentDesktop(d) { if (d !== currentDesktop) { currentDesktop = d; emit("currentDesktopChanged"); } },
    get screens() { return screens.slice(); },
    get activeScreen() { return activeScreen; },
    get activeWindow() { return activeWindow; },
    get stackingOrder() { return windows.slice(); },
    raiseWindow(w) {
      const i = windows.indexOf(w);
      if (i >= 0) { windows.splice(i, 1); windows.push(w); }
      api.raised.push(w);
    },
    clientArea,
    rootTile(output, desktop) {
      if (!output) return null;
      if (pendingDesktops.has(desktop)) return null;
      const key = output.name + "|" + (desktop || currentDesktop).id;
      if (!roots.has(key)) {
        const r = new Tile();
        r.parent = null;
        r.isRoot = true;
        roots.set(key, r);
        layoutRoot(r, output);
      }
      return roots.get(key);
    },
    tilingForScreen() { return null; },
    sendClientToScreen(win, output) {
      if (!win || !output) return;
      win.output = output;
      emit("outputChanged:" + win.internalId);
    },
    createDesktop(pos, name) {
      const d = { id: desktopId++, name: name || "" };
      desktops.push(d);
      if (config.deferDesktopRoots) pendingDesktops.add(d);
      emit("desktopsChanged");
      pendingDesktops.delete(d);
      return d;
    },
    removeDesktop(d) {
      const i = desktops.indexOf(d);
      if (i > 0) { desktops.splice(i, 1); emit("desktopsChanged"); }
    },
  };

  function rootFor(output, desktop) {
    return workspace.rootTile(output, desktop);
  }

  function layoutRoot(root, output) {
    const g = output.geometry;
    function assign(t, rx, ry, rw, rh) {
      t.relativeGeometry = { x: rx, y: ry, width: rw, height: rh };
      t.output = output;
      if (!t.tiles.length) return;
      const n = t.tiles.length;
      if (t.direction === 1) { const cw = rw / n; t.tiles.forEach((c, i) => assign(c, rx + i * cw, ry, cw, rh)); }
      else if (t.direction === 2) { const ch = rh / n; t.tiles.forEach((c, i) => assign(c, rx, ry + i * ch, rw, ch)); }
      else t.tiles.forEach(c => assign(c, rx, ry, rw, rh));
    }
    if (!root.tiles.length && !root.windows.length) {
      assign(root, 0, 0, 1, 1);
    } else {
      // re-layout existing tree
      computeAbs(root, output);
    }
  }

  function computeAbs(root, output) {
    const g = output.geometry;
    (function walk(t) {
      t.output = output;
      const rg = t.relativeGeometry;
      t.absoluteGeometry = {
        x: Math.round(g.x + rg.x * g.width),
        y: Math.round(g.y + rg.y * g.height),
        width: Math.round(rg.width * g.width),
        height: Math.round(rg.height * g.height),
      };
      t.tiles.forEach(walk);
    })(root);
  }

  class Tile {
    get layoutDirection() { return this.direction; }
    set layoutDirection(value) { this.direction = value; }
    get padding() { return this._padding || 0; }
    set padding(value) {
      if (this._padding === value) return;
      this._padding = value;
      if (this.paddingChanged) emit("paddingChanged:" + this.__id);
    }
    constructor() {
      this.tiles = [];
      this.windows = [];
      this.parent = null;
      this.direction = 0;
      this.relativeGeometry = { x: 0, y: 0, width: 1, height: 1 };
      this.absoluteGeometry = { x: 0, y: 0, width: 1920, height: 1080 };
      this.isRoot = false;
      this.paddingChanged = signal("paddingChanged:" + (this.__id = Math.random()));
      this.padding = 0;
    }
    absoluteGeometryInScreen() { return this.absoluteGeometry; }
    split(dir) {
      const parent = this.parent;
      const canSibling = parent && (parent.tiles.length < 2 || parent.direction === dir);
      if (canSibling) {
        this.direction = dir;
        parent.direction = dir;
        const nt = new Tile();
        nt.parent = parent;
        const idx = parent.tiles.indexOf(this);
        parent.tiles.splice(idx + 1, 0, nt);
      } else {
        this.direction = dir;
        if (dir === 0) {
          const child = new Tile();
          child.parent = this;
          this.tiles.push(child);
          relayoutRoot(this);
          return [child];
        }
        const c1 = new Tile(), c2 = new Tile();
        c1.parent = this; c2.parent = this;
        this.tiles = [c1, c2];
        // KWin re-manages a former leaf's windows into the first child
        const wins = this.windows.slice();
        this.windows = [];
        wins.forEach(w => { c1.windows.push(w); w._tile = c1; emit("tileChanged:" + w.internalId); });
      }
      relayoutRoot(this);
      return this.tiles;
    }
    remove() {
      if (this.windows.length) throw new Error("remove() on OCCUPIED tile");
      const parent = this.parent;
      if (!parent) return;
      parent.tiles = parent.tiles.filter(c => c !== this);
      if (!parent.isRoot && parent.tiles.length === 1 && parent.direction !== 0) {
        const last = parent.tiles[0];
        if (last.tiles.length === 0) {
          // promote the surviving leaf's windows to the parent, drop the leaf
          const wins = last.windows.slice();
          last.windows = [];
          parent.windows = parent.windows.concat(wins);
          wins.forEach(w => { w._tile = parent; emit("tileChanged:" + w.internalId); });
          parent.tiles = [];
        }
      }
      relayoutRoot(parent);
      this.parent = null;
    }
  }

  function rootOf(t) { let r = t; while (r && r.parent) r = r.parent; return r; }
  function relayoutRoot(t) {
    const root = rootOf(t);
    if (!root) return;
    const out = root.output || (t.output) || (screens[0]);
    if (!out) return;
    // ensure relative geometry set canonically by re-deriving from direction tree
    (function assign(node, rx, ry, rw, rh) {
      node.relativeGeometry = { x: rx, y: ry, width: rw, height: rh };
      if (!node.tiles.length) { computeAbs(node, out); return; }
      const n = node.tiles.length;
      if (node.direction === 1) { const cw = rw / n; node.tiles.forEach((c, i) => assign(c, rx + i * cw, ry, cw, rh)); }
      else if (node.direction === 2) { const ch = rh / n; node.tiles.forEach((c, i) => assign(c, rx, ry + i * ch, rw, ch)); }
      else node.tiles.forEach(c => assign(c, rx, ry, rw, rh));
    })(root, 0, 0, 1, 1);
    computeAbs(root, out);
  }

  // expose internals needed to construct windows in tests
  const api = {
    listeners, emit, screens, desktops, windows, workspace, Tile, rootFor, raised: [],
    setActiveScreen(o) { activeScreen = o; },
    setActiveWindow(w) { activeWindow = w; },
    get currentDesktop() { return currentDesktop; },
  };

  // window factory
  api.makeOutput = function (name, x, y, width, height) {
    const o = { name, geometry: { x, y, width, height } };
    screens.push(o);
    if (!activeScreen) activeScreen = o;
    return o;
  };
  api.makeWindow = function (opts = {}) {
    const out = opts.output || activeScreen || api.screens[0];
    const d = opts.desktop || currentDesktop;
    const w = {
      internalId: new String("win-" + (windows.length + 1) + "-" + Math.random().toString(36).slice(2, 6)),
      normalWindow: true, transient: false, specialWindow: false, popupWindow: false,
      managed: true, minimized: false, resourceClass: "app", desktopFileName: "app.desktop",
      fullScreen: !!opts.fullScreen, fullScreenable: true,
      noBorder: opts.noBorder === true, keepAbove: !!opts.keepAbove,
      maximizeMode: opts.maximizeMode || 0,
      desktops: [d], output: out, width: opts.width || 800, height: opts.height || 600,
      frameGeometry: { x: out.geometry.x + 100, y: out.geometry.y + 100, width: opts.width || 800, height: opts.height || 600 },
      _tile: null,
      _committedTile: null,
      _pendingConfigure: null,
      get tile() { return this._tile; },
      set tile(t) {
        const self = this;
        // KWin requestTile(nullptr) restores geometryRestore, even fullscreen.
        if (!t && this._tile && config.restoreGeometryOnUntile) {
          this.frameGeometry = { x: 1700, y: 800, width: 800, height: 600 };
          emit("frameGeom:" + this.internalId);
        }
        if (!config.asyncTile) {
          if (this._tile === t) return;
          if (this._tile && this._tile.windows) this._tile.windows = this._tile.windows.filter(x => x !== self);
          this._tile = t || null;
          if (t && t.windows.indexOf(self) < 0) t.windows.push(self);
          emit("tileChanged:" + self.internalId);
          return;
        }
        // Real KWin: the scripting property reads the REQUESTED tile, which
        // manage() sets synchronously; tileChanged only fires when the Wayland
        // client acknowledges the configure (flushCommits).
        this._kwinManage(t);
      },
    };
    w._kwinManage = function (t) {
      const self = w;
      t = t || null;
      if (self._tile === t) return;
      if (self._tile && self._tile.windows) self._tile.windows = self._tile.windows.filter(x => x !== self);
      self._tile = t;
      if (t && t.windows.indexOf(self) < 0) t.windows.push(self);
      self._pendingConfigure = t;
    };
    w.setMaximize = function (vertical, horizontal) {
      w.maximizeMode = (vertical ? 1 : 0) | (horizontal ? 2 : 0);
      emit("maximizedChanged:" + w.internalId);
    };
    w.tileChanged = {
      connect(fn) { (listeners["tileChanged:" + w.internalId] = listeners["tileChanged:" + w.internalId] || []).push(fn); },
    };
    w.frameGeometryChanged = { connect(fn) { (listeners["frameGeom:" + w.internalId] = listeners["frameGeom:" + w.internalId] || []).push(fn); } };
    w.interactiveMoveResizeStarted = { connect(fn) { (listeners["dragStart:" + w.internalId] = listeners["dragStart:" + w.internalId] || []).push(fn); } };
    w.interactiveMoveResizeFinished = { connect(fn) { (listeners["dragEnd:" + w.internalId] = listeners["dragEnd:" + w.internalId] || []).push(fn); } };
    w.outputChanged = { connect(fn) { (listeners["outputChanged:" + w.internalId] = listeners["outputChanged:" + w.internalId] || []).push(fn); } };
    w.minimizedChanged = { connect(fn) { (listeners["minimizedChanged:" + w.internalId] = listeners["minimizedChanged:" + w.internalId] || []).push(fn); } };
    w.fullScreenChanged = { connect(fn) { (listeners["fullScreenChanged:" + w.internalId] = listeners["fullScreenChanged:" + w.internalId] || []).push(fn); } };
    w.decorationPolicyChanged = signal("decorationPolicyChanged:" + w.internalId);
    w.maximizedChanged = { connect(fn) { (listeners["maximizedChanged:" + w.internalId] = listeners["maximizedChanged:" + w.internalId] || []).push(fn); } };
    w.maximizedAboutToChange = { connect(fn) { (listeners["maximizedAboutToChange:" + w.internalId] = listeners["maximizedAboutToChange:" + w.internalId] || []).push(fn); } };
    w.desktopsChanged = { connect(fn) { (listeners["desktopsChanged:" + w.internalId] = listeners["desktopsChanged:" + w.internalId] || []).push(fn); } };
    windows.push(w);
    return w;
  };
  api.fireAdded = function (w) { emit("windowAdded", w); };
  api.fireRemoved = function (w) { emit("windowRemoved", w); };
  api.fireTileChanged = function (w) { emit("tileChanged:" + w.internalId); };
  api.fireDragStart = function (w) { emit("dragStart:" + w.internalId); };
  api.dragStep = function (w) { emit("frameGeom:" + w.internalId); };   // moves emit frameGeometryChanged
  api.kwinFloat = function (w) { w._kwinManage(null); };                // KWin un-tiles on first movement
  api.kwinDrop = function (w, tile) { w._kwinManage(tile); };           // setQuickTileMode(Custom)
  api.flushCommits = function () {
    windows.forEach(w => {
      if (w._pendingConfigure === undefined) return;
      if (w._committedTile === w._pendingConfigure) return;
      w._committedTile = w._pendingConfigure;
      emit("tileChanged:" + w.internalId);
    });
  };
  api.fireDragEnd = function (w) { emit("dragEnd:" + w.internalId); };
  api.fireOutputChanged = function (w) { emit("outputChanged:" + w.internalId); };
  api.fireMinimized = function (w) { emit("minimizedChanged:" + w.internalId); };
  api.fireFullScreen = function (w) { emit("fullScreenChanged:" + w.internalId); };
  api.fireMaximized = function (w) { emit("maximizedChanged:" + w.internalId); };
  api.fireMaximizeAboutToChange = function (w, mode = 3) { emit("maximizedAboutToChange:" + w.internalId, mode); };
  api.fireDesktopsChanged = function (w) { emit("desktopsChanged:" + w.internalId); };
  api.fireActivated = function (w) { activeWindow = w; emit("windowActivated", w); };
  api.fireScreensChanged = function () { emit("screensChanged"); };
  api.fireDesktopChanged = function () { emit("currentDesktopChanged"); };
  api.leaves = function (root) {
    const out = [];
    (function walk(t) { if (!t) return; if (!t.tiles.length) out.push(t); else t.tiles.forEach(walk); })(root);
    return out;
  };

  api.run = function (source) {
    const shortcuts = {};
    const sandbox = {
      workspace,
      QTimer: class {
        constructor() { this.timeout = { connect: fn => { this.callback = fn; } }; }
        start() { if (!timers.includes(this)) timers.push(this); }
      },
      options: { configChanged: signal("configChanged") },
      readConfig: (key, fallback) => Array.isArray(fallback) ? undefined : (key in config ? config[key] : fallback),
      registerShortcut: (id, name, key, fn) => { shortcuts[id] = fn; },
      print: (...a) => console.log("[script]", ...a),
      KWin: { PlacementArea: 0, MaximizeArea: 2, MaximizeFullArea: 3, FullScreenArea: 4, WorkArea: 5, ScreenArea: 7, MaximizeRestore: 0, MaximizeVertical: 1, MaximizeHorizontal: 2, MaximizeFull: 3 },
      console,
      Math,
      Date,
      JSON,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Error,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: "main.js" });
    api.shortcuts = shortcuts;
    api.sandbox = sandbox;
    api.flushTimers = function () {
      const ready = timers.splice(0);
      ready.forEach(timer => timer.callback());
    };
  };

  return api;
}

function dumpLayout(env, output, desktop) {
  const root = env.workspace.rootTile(output, desktop);
  return env.leaves(root).map(l => {
    const g = l.absoluteGeometry;
    return `(${g.x},${g.y} ${g.width}x${g.height})[${l.windows.map(w => w.internalId.slice(0, 6)).join(",") || "_"}]`;
  }).join(" ");
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("OK   " + name); }
  else { fail++; console.log("FAIL " + name + (extra ? "  -- " + extra : "")); }
}

const source = fs.readFileSync(process.env.TILEWAFFLE_MAIN || path.join(__dirname, "../contents/code/main.js"), "utf8");

// ---------------------------------------------------------------------------
console.log("== Scenario 1: load with existing FLOATING windows (dynamic ON) ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true });
  const out = env.makeOutput("eDP-1", 0, 0, 1920, 1080);
  env.makeWindow({ output: out });
  env.makeWindow({ output: out });
  env.makeWindow({ output: out });
  env.run(source);
  const tiled = env.workspace.windowList().filter(w => !!w.tile).length;
  check("all existing windows are tiled on load", tiled === 3, `tiled=${tiled}`);
})();

// ---------------------------------------------------------------------------
console.log("== Scenario 1b: load with existing FLOATING windows (dynamic OFF, pre-split root) ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: false });
  const out = env.makeOutput("eDP-1", 0, 0, 1920, 1080);
  const d = env.workspace.desktops[0];
  const root = env.workspace.rootTile(out, d);
  root.split(1); // two side-by-side leaves, like a Meta+T layout
  env.makeWindow({ output: out });
  env.makeWindow({ output: out });
  env.run(source);
  const tiled = env.workspace.windowList().filter(w => !!w.tile).length;
  check("existing windows fill the existing free leaves", tiled === 2, `tiled=${tiled}`);
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 2: dynamic ON, load does not throw and shortcuts register ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true });
  const out = env.makeOutput("eDP-1", 0, 0, 1920, 1080);
  env.makeWindow({ output: out });
  let threw = null;
  try { env.run(source); } catch (e) { threw = e; }
  check("load does not throw with dynamic on", !threw, threw && threw.message);
  check("move-to-tile shortcuts registered", !!(env.shortcuts && env.shortcuts.tilewaffle_move_to_tile_right), Object.keys(env.shortcuts || {}).join(","));
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 3: dynamic ON, move-to-tile shortcut swaps ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true });
  const out = env.makeOutput("eDP-1", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  // add two windows -> two side-by-side tiles
  const w1 = env.makeWindow({ output: out }); env.setActiveWindow(w1); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.setActiveWindow(w2); env.fireAdded(w2);
  const before1 = w1.tile, before2 = w2.tile;
  const goRight = env.shortcuts.tilewaffle_move_to_tile_right;
  // Move the left window right onto the occupied right tile
  env.setActiveWindow(w1);
  if (goRight) goRight();
  console.log("   layout:", dumpLayout(env, out, env.currentDesktop));
  check("mover changed tile", w1.tile !== before1, `w1=${w1.tile && w1.tile.absoluteGeometry.x} before=${before1 && before1.absoluteGeometry.x}`);
  check("mover is on the right tile", !!w1.tile && w1.tile.absoluteGeometry.x > (before1.absoluteGeometry.x + 10));
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 4: dynamic ON, native screen-move tiles on destination ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true });
  const a = env.makeOutput("A", 0, 0, 1920, 1080);
  const b = env.makeOutput("B", 1920, 0, 1080, 1920); // portrait
  env.setActiveScreen(a);
  env.run(source);
  const w = env.makeWindow({ output: a }); env.setActiveWindow(w); env.fireAdded(w);
  // move to screen B the way KWin does: set output then emit outputChanged
  w.output = b; env.fireOutputChanged(w);
  console.log("   A:", dumpLayout(env, a, env.currentDesktop));
  console.log("   B:", dumpLayout(env, b, env.currentDesktop));
  check("window is tiled on destination screen", !!w.tile && w.output && w.output.name === "B", w.tile ? "tile" : "floating");
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 5: dynamic ON, primary full -> new window goes to free secondary, not new desktop ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, autoCreateVirtualDesktops: true });
  const a = env.makeOutput("A", 0, 0, 1920, 1080); // landscape cap 4
  const b = env.makeOutput("B", 1920, 0, 1080, 1920); // portrait cap 2
  env.setActiveScreen(a);
  env.run(source);
  // Fill A with 4 windows (cap)
  for (let i = 0; i < 4; i++) {
    const w = env.makeWindow({ output: a }); env.setActiveWindow(w); env.fireAdded(w);
  }
  const desktopCountBefore = env.workspace.desktops.length;
  const w5 = env.makeWindow({ output: a }); env.setActiveWindow(w5); env.fireAdded(w5);
  console.log("   A:", dumpLayout(env, a, env.workspace.desktops[0]));
  console.log("   B:", dumpLayout(env, b, env.workspace.desktops[0]));
  console.log("   desktops:", env.workspace.desktops.length, "w5 desktop:", w5.desktops[0] && w5.desktops[0].id, "w5 tile:", !!w5.tile);
  check("did not create a new virtual desktop", env.workspace.desktops.length === desktopCountBefore, `desktops ${desktopCountBefore} -> ${env.workspace.desktops.length}`);
  check("new window placed on secondary monitor", !!w5.tile && w5.tile.output && w5.tile.output.name === "B", w5.tile ? w5.tile.output.name : "floating");
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 6: dynamic ON, portrait secondary alone can tile up to 2 ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true });
  const a = env.makeOutput("A", 0, 0, 1920, 1080);
  const b = env.makeOutput("B", 1920, 0, 1080, 1920);
  env.setActiveScreen(b);
  env.run(source);
  for (let i = 0; i < 3; i++) {
    const w = env.makeWindow({ output: b }); env.setActiveWindow(w); env.fireAdded(w);
  }
  console.log("   B:", dumpLayout(env, b, env.currentDesktop));
  const onB = env.workspace.windowList().filter(w => w.tile && w.output && w.output.name === "B").length;
  const tiled = env.workspace.windowList().filter(w => !!w.tile).length;
  check("portrait monitor tiles its 2-window cap", onB === 2, `onB=${onB}`);
  check("the 3rd window spills to the other screen rather than floating", tiled === 3, `tiled=${tiled}`);
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 7: dynamic OFF, native screen-move tiles on a free destination leaf ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: false });
  const a = env.makeOutput("A", 0, 0, 1920, 1080);
  const b = env.makeOutput("B", 1920, 0, 1920, 1080);
  const d = env.workspace.desktops[0];
  env.workspace.rootTile(a, d).split(1);
  env.workspace.rootTile(b, d).split(1);
  env.run(source);
  const w = env.makeWindow({ output: a }); env.setActiveWindow(w); env.fireAdded(w);
  w.output = b; env.fireOutputChanged(w);
  check("window tiled on destination (non-dynamic)", !!w.tile && w.output && w.output.name === "B", w.tile ? (w.output && w.output.name) : "floating");
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 8: drag a tiled window onto an occupied tile (swap) ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.setActiveWindow(w1); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.setActiveWindow(w2); env.fireAdded(w2);
  const left = w1.tile, right = w2.tile;
  // KWin drag: window floats (tile null), then is dropped on the other tile.
  env.fireDragStart(w1);
  w1.tile = null;
  w1.tile = right;
  env.fireDragEnd(w1);
  check("mover keeps the target tile", w1.tile === right, w1.tile ? "ok" : "null");
  check("occupant moved to the mover's old tile", w2.tile === left, w2.tile ? `x=${w2.tile.absoluteGeometry.x}` : "floating");
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 9: move-to-tile from a FLOATING window onto an occupied tile ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.setActiveWindow(w1); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.setActiveWindow(w2); env.fireAdded(w2);
  const target = w1.tile;
  // float w2 on top of w1's tile, then use the shortcut
  w2.tile = null;
  w2.frameGeometry = { x: target.absoluteGeometry.x + 10, y: target.absoluteGeometry.y + 10, width: 800, height: 600 };
  env.setActiveWindow(w2);
  env.shortcuts.tilewaffle_move_to_tile_right && env.shortcuts.tilewaffle_move_to_tile_right();
  check("floating mover got tiled", !!w2.tile, w2.tile ? "ok" : "floating");
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 10: enable dynamic on a screen with 3 stacked windows -> canonical ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const d = env.workspace.desktops[0];
  const root = env.workspace.rootTile(out, d);
  // Three windows stacked in the single root leaf (a drifted layout).
  const a = env.makeWindow({ output: out });
  const b = env.makeWindow({ output: out });
  const c = env.makeWindow({ output: out });
  [a, b, c].forEach(w => { w._tile = root; root.windows.push(w); });
  env.run(source);
  const tiled = env.workspace.windowList().filter(w => !!w.tile).length;
  check("all 3 windows tiled after enable", tiled === 3, `tiled=${tiled}`);
  const leaves = env.leaves(root);
  check("layout has one window per leaf", leaves.length === 3 && leaves.every(l => l.windows.length === 1), leaves.map(l => l.windows.length).join(","));
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 11: load never creates desktops for existing windows (non-dynamic) ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: false, autoCreateVirtualDesktops: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  for (let i = 0; i < 3; i++) env.makeWindow({ output: out });
  env.run(source);
  check("no desktop created on load", env.workspace.desktops.length === 1, `desktops=${env.workspace.desktops.length}`);
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 12: dynamic ON, 6 existing windows, cap 4 -> no desktops created on load ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, autoCreateVirtualDesktops: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  for (let i = 0; i < 6; i++) env.makeWindow({ output: out });
  env.run(source);
  const tiled = env.workspace.windowList().filter(w => !!w.tile).length;
  check("no desktop created on load", env.workspace.desktops.length === 1, `desktops=${env.workspace.desktops.length}`);
  check("exactly the 4-window cap is tiled", tiled === 4, `tiled=${tiled}`);
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 13: cross-screen move into a FULL destination swaps occupants ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true });
  const a = env.makeOutput("A", 0, 0, 1920, 1080);
  const b = env.makeOutput("B", 1920, 0, 1920, 1080);
  env.setActiveScreen(a);
  env.run(source);
  // Fill A with 1 window, B with 4 (its cap).
  const wa = env.makeWindow({ output: a }); env.setActiveWindow(wa); env.fireAdded(wa);
  const bWins = [];
  env.setActiveScreen(b); // windows opened on B must be placed there
  for (let i = 0; i < 4; i++) { const w = env.makeWindow({ output: b }); env.setActiveWindow(w); env.fireAdded(w); bWins.push(w); }
  // Move wa to B via the native path.
  wa.output = b; env.fireOutputChanged(wa);
  console.log("   A:", dumpLayout(env, a, env.currentDesktop));
  console.log("   B:", dumpLayout(env, b, env.currentDesktop));
  const overlap = env.workspace.windowList().filter(w => w.tile && w.output.name === "B").length;
  check("destination still holds exactly its 4-tile cap (mover replaced an occupant)", overlap === 4, `onB=${overlap}`);
  const aWins = env.workspace.windowList().filter(w => w.tile && w.output.name === "A").length;
  check("one occupant returned to the source screen", aWins === 1, `onA=${aWins}`);
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 14: REAL KWin ordering - same-screen Shift+drag drop swaps ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.setActiveWindow(w1); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.setActiveWindow(w2); env.fireAdded(w2);
  env.flushCommits(); // Wayland acks the initial placement
  const left = w1.tile, right = w2.tile;
  // Shift+drag: first movement un-tiles the window (no tileChanged yet), the
  // drop assigns the REQUESTED tile synchronously, the commit arrives later.
  env.fireDragStart(w1);
  env.kwinFloat(w1);
  env.dragStep(w1);
  env.kwinDrop(w1, right);
  env.fireDragEnd(w1);
  env.flushCommits();
  check("mover keeps the drop target", w1.tile === right, w1.tile === right ? "ok" : "wrong");
  check("occupant swapped to the mover's old tile", w2.tile === left, w2.tile === left ? "ok" : String(w2.tile));
  const root = env.workspace.rootTile(out, env.currentDesktop);
  check("no empty tile left behind", env.leaves(root).every(l => l.windows.length === 1), env.leaves(root).map(l => l.windows.length).join(","));
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 15: REAL KWin ordering - cross-screen drop into a FULL screen swaps ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, asyncTile: true });
  const a = env.makeOutput("A", 0, 0, 1920, 1080);
  const b = env.makeOutput("B", 1920, 0, 1920, 1080);
  env.setActiveScreen(a);
  env.run(source);
  const wa = env.makeWindow({ output: a }); env.setActiveWindow(wa); env.fireAdded(wa);
  env.flushCommits();
  env.setActiveScreen(b);
  const bWins = [];
  for (let i = 0; i < 4; i++) { const w = env.makeWindow({ output: b }); env.setActiveWindow(w); env.fireAdded(w); bWins.push(w); }
  env.flushCommits();
  const targetB = bWins[0].tile;
  // Cross-screen Shift+drag: sendToOutput updates output BEFORE the drop target.
  env.fireDragStart(wa);
  env.kwinFloat(wa);
  env.dragStep(wa);
  wa.output = b; env.fireOutputChanged(wa);
  env.kwinDrop(wa, targetB);
  env.fireDragEnd(wa);
  env.flushCommits();
  console.log("   A:", dumpLayout(env, a, env.currentDesktop));
  console.log("   B:", dumpLayout(env, b, env.currentDesktop));
  check("mover tiled on the destination screen", !!wa.tile && wa.output.name === "B", wa.tile ? "ok" : "floating");
  const onA = env.workspace.windowList().filter(w => w.tile && w.output.name === "A").length;
  check("displaced occupant returned to the source screen", onA === 1, `onA=${onA}`);
  const onB = env.workspace.windowList().filter(w => w.tile && w.output.name === "B").length;
  check("destination keeps its cap (mover replaced one)", onB === 4, `onB=${onB}`);
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 16: floating window dropped on an occupied tile floats the occupant ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.setActiveWindow(w1); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.setActiveWindow(w2); env.fireAdded(w2);
  env.flushCommits();
  const target = w2.tile;
  // Make w1 GENUINELY floating before the drag (e.g. it was dragged out to
  // float earlier), then drag it onto w2's tile.
  env.kwinFloat(w1);
  env.flushCommits();
  env.fireDragStart(w1);
  env.dragStep(w1);
  env.kwinDrop(w1, target);
  env.fireDragEnd(w1);
  env.flushCommits();
  check("floating mover was tiled", w1.tile === target, w1.tile ? "ok" : "floating");
  check("occupant floated (no origin tile to give it)", !w2.tile, w2.tile ? "still tiled" : "floating");
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 17: tile-edge RESIZE must not swap or float anyone ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.setActiveWindow(w1); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.setActiveWindow(w2); env.fireAdded(w2);
  env.flushCommits();
  const left = w1.tile, right = w2.tile;
  env.fireDragStart(w1);   // a resize also starts an interactive move/resize
  env.dragStep(w1);        // frame changes, but the window stays tiled
  env.fireDragEnd(w1);
  env.flushCommits();
  check("resized window keeps its tile", w1.tile === left, w1.tile === left ? "ok" : "changed");
  check("the other window is untouched", w2.tile === right, w2.tile === right ? "ok" : "changed");
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 18: FAST drag - drop before the un-tile is ever acked ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.setActiveWindow(w1); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.setActiveWindow(w2); env.fireAdded(w2);
  env.flushCommits();
  const left = w1.tile, right = w2.tile;
  // A quick drag: the client never acks the un-tile before the release, so the
  // script sees no floating transition at all -- only the requested drop tile.
  env.fireDragStart(w1);
  env.kwinDrop(w1, right);
  env.fireDragEnd(w1);
  env.flushCommits();
  check("mover keeps the drop target", w1.tile === right, w1.tile === right ? "ok" : "wrong");
  check("occupant swapped to the mover's old tile", w2.tile === left, w2.tile === left ? "ok" : String(w2.tile));
  const root = env.workspace.rootTile(out, env.currentDesktop);
  check("no stacked or empty tile", env.leaves(root).every(l => l.windows.length === 1), env.leaves(root).map(l => l.windows.length).join(","));
})();

// ---------------------------------------------------------------------------
console.log("\n== Scenario 19: FAST drag out to empty space floats and shrinks ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.setActiveWindow(w1); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.setActiveWindow(w2); env.fireAdded(w2);
  const w3 = env.makeWindow({ output: out }); env.setActiveWindow(w3); env.fireAdded(w3);
  env.flushCommits();
  // Quick drag to empty space: the drop is not over a tile (requested = null).
  env.fireDragStart(w1);
  env.kwinFloat(w1);
  env.fireDragEnd(w1);
  env.flushCommits();
  check("dragged window floats", !w1.tile, w1.tile ? "still tiled" : "floating");
  check("its tile was removed (layout tracks the window count)",
    env.leaves(env.workspace.rootTile(out, env.currentDesktop)).length === 2,
    env.leaves(env.workspace.rootTile(out, env.currentDesktop)).length + " leaves");
  check("the other windows kept their tiles", !!w2.tile && !!w3.tile, `${!!w2.tile},${!!w3.tile}`);
})();

// ---------------------------------------------------------------------------
// Fullscreen / maximize (feature 9)
// ---------------------------------------------------------------------------
function makeFullscreen(env, w, out) {
  w.fullScreen = true;
  w.frameGeometry = { x: out.geometry.x, y: out.geometry.y,
                      width: out.geometry.width, height: out.geometry.height };
  env.fireFullScreen(w);
}
function makeWindowed(env, w) {
  w.fullScreen = false;
  env.fireFullScreen(w);
}

console.log("\n== Scenario 20: maximize keeps the tile (dynamic ON) ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.fireAdded(w2);
  env.flushCommits();
  const root = env.workspace.rootTile(out, env.currentDesktop);
  const before = w1.tile.absoluteGeometry;

  // KWin's maximize(): forgetWindow() first (tileChanged), then the client ack
  // (maximizedChanged).
  env.kwinFloat(w1);
  env.flushCommits();
  w1.maximizeMode = 3; // MaximizeFull
  env.fireMaximized(w1);
  check("maximized window is out of the tile", !w1.tile, w1.tile ? "tiled" : "floating");
  check("its slot is not handed out", env.leaves(root).length >= 2,
    env.leaves(root).length + " leaves");

  const w3 = env.makeWindow({ output: out }); env.fireAdded(w3);
  env.flushCommits();
  const leaves = env.leaves(root);
  const empty = leaves.filter(l => l.windows.length === 0);
  check("new window is tiled", !!w3.tile, w3.tile ? "ok" : "floating");
  check("exactly one empty slot is reserved", empty.length === 1,
    leaves.map(l => l.windows.length).join(","));

  w1.maximizeMode = 0;
  env.fireMaximized(w1);
  env.flushCommits();
  const after = env.leaves(root);
  check("unmaximized window is tiled again", !!w1.tile, w1.tile ? "ok" : "floating");
  check("every window has its own tile",
    after.length === 3 && after.every(l => l.windows.length === 1),
    after.map(l => l.windows.length).join(","));
})();

console.log("\n== Scenario 21: maximize restores the SAME slot when nothing else changed (non-dynamic) ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: false, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const d = env.workspace.desktops[0];
  env.workspace.rootTile(out, d).split(1); // two side-by-side leaves
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.fireAdded(w2);
  env.flushCommits();
  const before = { x: w1.tile.absoluteGeometry.x, y: w1.tile.absoluteGeometry.y,
                   width: w1.tile.absoluteGeometry.width, height: w1.tile.absoluteGeometry.height };

  env.kwinFloat(w1); env.flushCommits();
  w1.maximizeMode = 3; env.fireMaximized(w1);
  check("non-dynamic: window left its tile", !w1.tile);

  w1.maximizeMode = 0; env.fireMaximized(w1); env.flushCommits();
  const g = w1.tile && w1.tile.absoluteGeometry;
  check("non-dynamic: same slot restored",
    !!g && Math.abs(g.x - before.x) <= 2 && Math.abs(g.y - before.y) <= 2
      && Math.abs(g.width - before.width) <= 2 && Math.abs(g.height - before.height) <= 2,
    g ? `(${g.x},${g.y} ${g.width}x${g.height})` : "no tile");
  check("non-dynamic: other window untouched", !!w2.tile);
})();

console.log("\n== Scenario 22: fullscreen floats and reflows (Virtual Desktops OFF) ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
                        autoCreateVirtualDesktops: false, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.fireAdded(w2);
  env.flushCommits();

  makeFullscreen(env, w1, out);
  env.flushCommits();
  check("fullscreen window has no tile", !w1.tile, w1.tile ? "tiled" : "floating");
  check("no desktop was created", env.workspace.desktops.length === 1,
    env.workspace.desktops.length + " desktops");
  check("the layout reflowed to the remaining window",
    env.leaves(env.workspace.rootTile(out, env.currentDesktop)).length === 1,
    env.leaves(env.workspace.rootTile(out, env.currentDesktop)).length + " leaves");

  makeWindowed(env, w1);
  env.flushCommits();
  check("exiting fullscreen tiles it again", !!w1.tile, w1.tile ? "ok" : "floating");
  check("both windows are tiled", !!w1.tile && !!w2.tile);
})();

console.log("\n== Scenario 23: fullscreen owns a dedicated desktop (Virtual Desktops ON) ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
                        autoCreateVirtualDesktops: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const d0 = env.workspace.desktops[0];
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.fireAdded(w2);
  env.flushCommits();

  makeFullscreen(env, w1, out);
  env.flushCommits();
  const own = w1.desktops[0];
  check("a dedicated desktop was created", env.workspace.desktops.length === 2,
    env.workspace.desktops.length + " desktops");
  check("the game moved to it", own !== d0, own === d0 ? "origin" : "own");
  check("the view followed the game", env.currentDesktop === own,
    env.currentDesktop === own ? "followed" : "stayed");
  check("the dedicated desktop is not tiled", !w1.tile);

  const w3 = env.makeWindow({ output: out }); env.fireAdded(w3);
  env.flushCommits();
  check("a new window is not tiled onto the dedicated desktop",
    w3.desktops[0] !== own, w3.desktops[0] === own ? "on own" : "elsewhere");
  check("the new window is tiled", !!w3.tile, w3.tile ? "ok" : "floating");

  makeWindowed(env, w1);
  env.flushCommits();
  check("the game returned to its origin desktop", w1.desktops[0] === d0,
    w1.desktops[0] === d0 ? "origin" : "own");
  check("the view returned to the origin desktop", env.currentDesktop === d0,
    env.currentDesktop === d0 ? "origin" : "own");
  check("the dedicated desktop was removed", env.workspace.desktops.length === 1,
    env.workspace.desktops.length + " desktops");
  check("the game is tiled again", !!w1.tile, w1.tile ? "ok" : "floating");
})();

console.log("\n== Scenario 24: minimizing a game follows to and from its dedicated desktop ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
                        autoCreateVirtualDesktops: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const d0 = env.workspace.desktops[0];
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.fireAdded(w2);
  env.flushCommits();
  makeFullscreen(env, w1, out);
  env.flushCommits();
  const own = w1.desktops[0];

  w1.minimized = true; env.fireMinimized(w1);
  check("minimizing shows the origin desktop", env.currentDesktop === d0,
    env.currentDesktop === d0 ? "origin" : "own");

  w1.minimized = false; env.fireMinimized(w1);
  check("restoring shows the game's desktop", env.currentDesktop === own,
    env.currentDesktop === own ? "own" : "origin");

  makeWindowed(env, w1);
  env.flushCommits();
  check("desktop cleanup still works after minimize/restore",
    env.workspace.desktops.length === 1, env.workspace.desktops.length + " desktops");
})();

console.log("\n== Scenario 25: focusing a tile raises the layout over a floating game (VD OFF) ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
                        autoCreateVirtualDesktops: false, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.fireAdded(w2);
  env.flushCommits();
  makeFullscreen(env, w1, out);
  env.flushCommits();
  // An inactive fullscreen window sits in the normal layer, above the tiles.
  env.workspace.raiseWindow(w1);
  env.raised.length = 0;
  env.fireActivated(w2);
  check("the tiled window was raised", env.raised.indexOf(w2) >= 0,
    env.raised.length + " raised");
  check("a raise puts the focused tile above the game",
    env.workspace.stackingOrder.indexOf(w2) > env.workspace.stackingOrder.indexOf(w1));
  check("the floating game was not raised", env.raised.indexOf(w1) < 0);
})();

console.log("\n== Scenario 25b: only the tiles a floating game covers are raised ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
                        autoCreateVirtualDesktops: false, asyncTile: true });
  const a = env.makeOutput("A", 0, 0, 1920, 1080);
  const b = env.makeOutput("B", 1920, 0, 1080, 1920);
  env.setActiveScreen(b);
  env.run(source);
  const b1 = env.makeWindow({ output: b }); env.fireAdded(b1);
  env.setActiveScreen(a);
  const a1 = env.makeWindow({ output: a }); env.fireAdded(a1);
  const game = env.makeWindow({ output: a }); env.fireAdded(game);
  env.flushCommits();
  check("setup: one tile on each screen",
    b1.output.name === "B" && a1.output.name === "A",
    b1.output.name + "/" + a1.output.name);
  makeFullscreen(env, game, a);
  env.flushCommits();
  env.workspace.raiseWindow(game); // the game covers screen A, nothing else
  env.raised.length = 0;
  env.fireActivated(b1);
  check("a tile on another screen is never raised", env.raised.length === 0,
    env.raised.length + " raised");
  env.fireActivated(a1);
  check("a tile under the game is raised", env.raised.indexOf(a1) >= 0,
    env.raised.length + " raised");
  check("a tile on another screen stays put",
    env.raised.indexOf(b1) < 0);
  check("the floating game was not raised", env.raised.indexOf(game) < 0);
})();

console.log("\n== Scenario 26: a borderless screen-sized EXCEPTED window stays untouched ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
                        autoCreateVirtualDesktops: false, exceptions: ["app"],
                        asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1); // also excepted
  env.flushCommits();
  const game = env.makeWindow({ output: out }); env.fireAdded(game);
  env.flushCommits();
  // Borderless: no fullScreen flag, no border, exactly the output size.
  game.noBorder = true;
  game.frameGeometry = { x: 0, y: 0, width: 1920, height: 1080 };
  env.emit("frameGeom:" + game.internalId);
  env.flushCommits();
  check("borderless game stays floating", !game.tile, game.tile ? "tiled" : "floating");
  check("no desktop was created", env.workspace.desktops.length === 1,
    env.workspace.desktops.length + " desktops");
})();

console.log("\n== Scenario 27: existing fullscreen window alone on a desktop reuses it ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
                        autoCreateVirtualDesktops: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const d0 = env.workspace.desktops[0];
  const d1 = env.workspace.createDesktop(1, "");
  env.setActiveScreen(out);
  const game = env.makeWindow({ output: out, desktop: d1, fullScreen: true });
  game.frameGeometry = { x: 0, y: 0, width: 1920, height: 1080 };
  env.run(source);
  check("no duplicate desktop was created", env.workspace.desktops.length === 2,
    env.workspace.desktops.length + " desktops");
  check("the existing desktop is its dedicated one", game.desktops[0] === d1,
    game.desktops[0] === d1 ? "reused" : "moved");
  check("the view is not yanked to it at load", env.currentDesktop === d0,
    env.currentDesktop === d0 ? "origin" : "own");
})();

console.log("\n== Scenario 28: closing a game removes its dedicated desktop ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
                        autoCreateVirtualDesktops: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const d0 = env.workspace.desktops[0];
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.fireAdded(w2);
  env.flushCommits();
  makeFullscreen(env, w1, out);
  env.flushCommits();
  check("dedicated desktop exists before close", env.workspace.desktops.length === 2);

  env.fireRemoved(w1);
  check("dedicated desktop removed on close", env.workspace.desktops.length === 1,
    env.workspace.desktops.length + " desktops");
  check("view returned to the origin desktop", env.currentDesktop === d0,
    env.currentDesktop === d0 ? "origin" : "own");
  check("the other window is still tiled", !!w2.tile, w2.tile ? "ok" : "floating");
})();

console.log("\n== Scenario 29: moving a maximized window to another desktop frees the old slot ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const d1 = env.workspace.createDesktop(1, "");
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.fireAdded(w2);
  env.flushCommits();

  env.kwinFloat(w1); env.flushCommits();
  w1.maximizeMode = 3; env.fireMaximized(w1);
  w1.desktops = [d1];
  env.fireDesktopsChanged(w1);
  const root = env.workspace.rootTile(out, env.workspace.desktops[0]);
  check("the abandoned slot was removed",
    env.leaves(root).length === 1, env.leaves(root).length + " leaves");
  check("the other window still owns a tile", !!w2.tile);
})();

console.log("\n== Scenario 30: maximize -> fullscreen -> exit keeps the maximized slot ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
                        autoCreateVirtualDesktops: false, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.fireAdded(w2);
  env.flushCommits();
  const root = env.workspace.rootTile(out, env.currentDesktop);

  env.kwinFloat(w1); env.flushCommits();
  w1.maximizeMode = 3; env.fireMaximized(w1);
  makeFullscreen(env, w1, out); env.flushCommits();
  check("fullscreen window is out of the layout", !w1.tile);

  // KWin only restores the pre-fullscreen geometry; the maximized state stays.
  makeWindowed(env, w1); env.flushCommits();
  check("it stays maximized after fullscreen", w1.maximizeMode === 3);
  check("its slot is still reserved (empty leaf), not handed out",
    env.leaves(root).length === 2
      && env.leaves(root).filter(l => l.windows.length === 0).length === 1,
    env.leaves(root).map(l => l.windows.length).join(","));
  check("the other window keeps its tile", !!w2.tile);

  w1.maximizeMode = 0; env.fireMaximized(w1); env.flushCommits();
  check("unmaximizing puts it back into its slot", !!w1.tile,
    w1.tile ? "ok" : "floating");
  check("the layout has a tile per window",
    env.leaves(root).length === 2 && env.leaves(root).every(l => l.windows.length === 1),
    env.leaves(root).map(l => l.windows.length).join(","));
})();

console.log("\n== Scenario 30b: maximize -> fullscreen (VD ON) keeps the origin slot ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
                        autoCreateVirtualDesktops: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const d0 = env.workspace.desktops[0];
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.fireAdded(w2);
  env.flushCommits();
  const root = env.workspace.rootTile(out, d0);

  env.kwinFloat(w1); env.flushCommits();
  w1.maximizeMode = 3; env.fireMaximized(w1);
  makeFullscreen(env, w1, out); env.flushCommits();
  const own = w1.desktops[0];
  check("VD ON: the game got a dedicated desktop", own !== d0);
  check("VD ON: the origin slot is still reserved",
    env.leaves(root).filter(l => l.windows.length === 0).length === 1,
    env.leaves(root).map(l => l.windows.length).join(","));

  makeWindowed(env, w1); env.flushCommits();
  check("VD ON: it returned to the origin desktop and stays maximized",
    w1.desktops[0] === d0 && w1.maximizeMode === 3);
  check("VD ON: the dedicated desktop was removed",
    env.workspace.desktops.length === 1, env.workspace.desktops.length + " desktops");
  check("VD ON: its slot is still reserved",
    env.leaves(root).filter(l => l.windows.length === 0).length === 1,
    env.leaves(root).map(l => l.windows.length).join(","));

  w1.maximizeMode = 0; env.fireMaximized(w1); env.flushCommits();
  check("VD ON: unmaximize restores the tile", !!w1.tile, w1.tile ? "ok" : "floating");
})();

console.log("\n== Scenario 31: maximizing a borderless floating window is not a game ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
                        autoCreateVirtualDesktops: true, exceptions: ["app"],
                        asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const tileWin = env.makeWindow({ output: out, resourceClass: "other" });
  env.fireAdded(tileWin); env.flushCommits();
  const w = env.makeWindow({ output: out }); // resourceClass "app" -> excepted
  env.fireAdded(w); env.flushCommits();
  check("excepted window floats", !w.tile);

  // Maximize request: KWin sets borderless geometry before the client ack.
  env.fireMaximizeAboutToChange(w);
  w.noBorder = true;
  w.frameGeometry = { x: 0, y: 0, width: 1920, height: 1080 };
  env.emit("frameGeom:" + w.internalId);
  env.flushCommits();
  check("no dedicated desktop for a maximized window",
    env.workspace.desktops.length === 1, env.workspace.desktops.length + " desktops");
  w.maximizeMode = 3;
  env.fireMaximized(w);
  check("it stays a plain maximized window", env.workspace.desktops.length === 1,
    env.workspace.desktops.length + " desktops");
})();

console.log("\n== Scenario 32: maximizing a native quick tile is left to KWin ==\n");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: false,
                        asyncTile: true, exceptions: ["app"] });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w = env.makeWindow({ output: out }); // excepted -> floats
  env.fireAdded(w); env.flushCommits();
  check("excepted window floats", !w.tile);

  const root = env.workspace.rootTile(out, env.currentDesktop);
  const leaves = root.split(1);          // two custom leaves, 960 wide each
  const left = leaves[0];

  // A native quick tile lives outside the custom tree (no parent chain to root).
  const quick = new env.Tile();
  quick.absoluteGeometry = { x: left.absoluteGeometry.x, y: left.absoluteGeometry.y,
                             width: left.absoluteGeometry.width, height: left.absoluteGeometry.height };
  env.kwinDrop(w, quick); env.flushCommits();
  check("the window is quick-tiled", w.tile === quick);

  env.kwinFloat(w); env.flushCommits();  // maximize forgets the tile
  w.maximizeMode = 3; env.fireMaximized(w);
  w.maximizeMode = 0; env.fireMaximized(w);

  check("a quick-tiled maximize is not put back into a tile", !w.tile,
    w.tile ? "tiled" : "floating");
  check("the matching custom leaf stayed empty", left.windows.length === 0,
    left.windows.length + " windows");
})();

console.log("\n== Scenario 33: a manual drag out of fullscreen keeps the user's geometry ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
                        autoCreateVirtualDesktops: false, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.fireAdded(w2);
  env.flushCommits();

  makeFullscreen(env, w1, out);
  env.flushCommits();
  check("game is out of the layout", !w1.tile);

  // The user grabs the fullscreen window and drags it: KWin leaves fullscreen.
  env.fireDragStart(w1);
  makeWindowed(env, w1);
  w1.frameGeometry = { x: 300, y: 200, width: 640, height: 480 };
  env.flushCommits();
  env.fireDragEnd(w1);

  check("a manual exit does not snap it back into a tile", !w1.tile,
    w1.tile ? "tiled" : "floating");
  check("the user's geometry is untouched",
    w1.frameGeometry.x === 300 && w1.frameGeometry.y === 200
      && w1.frameGeometry.width === 640 && w1.frameGeometry.height === 480,
    `(${w1.frameGeometry.x},${w1.frameGeometry.y} ${w1.frameGeometry.width}x${w1.frameGeometry.height})`);
  check("the other window stayed tiled", !!w2.tile);
})();

console.log("\n== Scenario 34: closing a maximized window releases its slot and reflows ==");
(function () {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w1 = env.makeWindow({ output: out }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: out }); env.fireAdded(w2);
  env.flushCommits();
  const root = env.workspace.rootTile(out, env.currentDesktop);
  const tw = env.leaves(root).length;

  env.kwinFloat(w1); env.flushCommits();
  w1.maximizeMode = 3; env.fireMaximized(w1);
  check("the maximized window left an empty reserved slot",
    env.leaves(root).filter(l => l.windows.length === 0).length === 1,
    env.leaves(root).map(l => l.windows.length).join(","));

  env.fireRemoved(w1);
  const after = env.leaves(root);
  check("the reserved slot is gone after close",
    after.length === tw - 1 && after.every(l => l.windows.length === 1),
    after.map(l => l.windows.length).join(","));
  check("the remaining window is still tiled", !!w2.tile);
})();

// ---------------------------------------------------------------------------
for (const virtualDesktops of [false, true]) {
  for (const borderless of [false, true]) {
    const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
      autoCreateVirtualDesktops: virtualDesktops, restoreGeometryOnUntile: true,
      asyncTile: true });
    const out = env.makeOutput("A", 0, 183, 2560, 1440);
    env.makeOutput("B", 2560, 0, 1080, 1920);
    env.run(source);
    const other = env.makeWindow({ output: out }); env.fireAdded(other);
    const game = env.makeWindow({ output: out }); env.fireAdded(game);
    env.flushCommits();
    // The game maps a regular window first, then applies its saved display mode.
    game.noBorder = borderless;
    game.fullScreen = !borderless;
    game.frameGeometry = { ...out.geometry };
    if (borderless) env.emit("frameGeom:" + game.internalId);
    else env.fireFullScreen(game);
    env.flushCommits();
    const label = `startup VD=${virtualDesktops} borderless=${borderless}: `;
    check(label + "game is detached", !game.tile);
    check(label + "screen geometry survives untile",
      JSON.stringify(game.frameGeometry) === JSON.stringify(out.geometry));
    // Two enabled outputs: a dedicated desktop would blank the other monitor,
    // so even with Virtual Desktops on the window floats where it is.
    check(label + "multi-monitor setup creates no desktop",
      env.workspace.desktops.length === 1,
      env.workspace.desktops.length + " desktops");
    check(label + "other window remains tiled", !!other.tile);
  }
}

{
  // Reported: a YouTube video going fullscreen on one monitor replaced the
  // other monitor with a freshly created, empty desktop.
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
    autoCreateVirtualDesktops: true, asyncTile: true });
  const a = env.makeOutput("A", 0, 0, 1920, 1080);
  const b = env.makeOutput("B", 1920, 0, 1920, 1080);
  env.setActiveScreen(a);
  env.run(source);
  const w1 = env.makeWindow({ output: a }); env.fireAdded(w1);
  const w2 = env.makeWindow({ output: b }); env.fireAdded(w2);
  env.flushCommits();
  const origin = env.currentDesktop;
  w2.resourceClass = "firefox";

  makeFullscreen(env, w2, b);
  env.flushCommits();
  check("multi-monitor fullscreen creates no desktop",
    env.workspace.desktops.length === 1, env.workspace.desktops.length + " desktops");
  check("the view stays on the working desktop", env.currentDesktop === origin);
  check("the fullscreen window stays on that desktop", w2.desktops[0] === origin);
  check("its tile was freed so the layout reflows", !w2.tile);
  check("the other monitor keeps its tiled window",
    w1.desktops[0] === origin && !!w1.tile);

  makeWindowed(env, w2);
  env.flushCommits();
  check("exiting fullscreen tiles it again on the multi-monitor setup", !!w2.tile);
  check("still no extra desktop after exit", env.workspace.desktops.length === 1);
}

{
  // A desktop left over from a single-screen session (or an older release)
  // must not strand the window with the other monitors showing empties.
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
    autoCreateVirtualDesktops: true });
  const a = env.makeOutput("A", 0, 0, 1920, 1080);
  env.makeOutput("B", 1920, 0, 1920, 1080);
  const first = env.workspace.desktops[0];
  const leftover = env.workspace.createDesktop(1, "");
  env.setActiveScreen(a);
  const game = env.makeWindow({ output: a, desktop: leftover, fullScreen: true });
  game.frameGeometry = { x: 0, y: 0, width: 1920, height: 1080 };
  env.workspace.currentDesktop = leftover;
  env.run(source);
  check("multi-monitor load returns an isolated fullscreen window to the first desktop",
    game.desktops[0] === first, "on " + (game.desktops[0] && game.desktops[0].id));
  check("the view follows it back", env.currentDesktop === first);
  check("the leftover desktop was removed",
    env.workspace.desktops.length === 1, env.workspace.desktops.length + " desktops");
}

{
  // Single output keeps the existing dedicated-desktop behaviour.
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true,
    autoCreateVirtualDesktops: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.setActiveScreen(out);
  env.run(source);
  const w = env.makeWindow({ output: out }); env.fireAdded(w);
  env.flushCommits();
  makeFullscreen(env, w, out);
  env.flushCommits();
  check("single output still gets a dedicated desktop",
    env.workspace.desktops.length === 2, env.workspace.desktops.length + " desktops");
  check("the view followed it", env.currentDesktop === w.desktops[0]);
}

{
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: false, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.workspace.rootTile(out, env.currentDesktop).split(1);
  env.run(source);
  const w = env.makeWindow({ output: out }); env.fireAdded(w);
  const other = env.makeWindow({ output: out }); env.fireAdded(other);
  env.flushCommits();
  const original = w.tile;
  env.fireActivated(w);
  env.kwinFloat(w); env.flushCommits();
  w.maximizeMode = 3; env.fireMaximized(w);
  check("focused tiled maximize stays maximized", w.maximizeMode === 3 && !w.tile);
  env.fireActivated(other); env.flushCommits();
  check("focus loss unmaximizes", w.maximizeMode === 0);
  check("focus loss returns to original tile", w.tile === original);
  check("focus stays with newly activated window", env.workspace.activeWindow === other);
}

{
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: false, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.run(source);
  const w = env.makeWindow({ output: out }); env.fireAdded(w); env.flushCommits();
  w.noBorder = true;
  w.frameGeometry = { ...out.geometry };
  env.emit("decorationPolicyChanged:" + w.internalId);
  check("a lone screen-sized tile is not mistaken for a game", !!w.tile);
  w.tile.padding = 16;
  env.emit("decorationPolicyChanged:" + w.internalId);
  check("borderless can outgrow even a lone padded tile", !w.tile);
  const floating = env.makeWindow({ output: out, maximizeMode: 3 });
  env.fireAdded(floating);
  env.fireActivated(floating);
  env.fireActivated(w);
  check("a maximized floating window is not restored on focus loss", floating.maximizeMode === 3);
}

{
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.run(source);
  const w = env.makeWindow({ output: out }); env.fireAdded(w);
  const other = env.makeWindow({ output: out }); env.fireAdded(other);
  env.flushCommits();
  env.fireActivated(w);
  env.kwinFloat(w); env.flushCommits();
  w.maximizeMode = 3; env.fireMaximized(w);
  makeFullscreen(env, w, out);
  env.fireActivated(other);
  check("fullscreen from maximized is not restored on focus loss", w.fullScreen && w.maximizeMode === 3 && !w.tile);
}

for (const implicit of [false, true]) {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: false, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const root = env.workspace.rootTile(out, env.currentDesktop);
  root.split(1);
  env.run(source);
  const w = env.makeWindow({ output: out }); env.fireAdded(w);
  const other = env.makeWindow({ output: out }); env.fireAdded(other);
  env.flushCommits();
  env.fireActivated(w);
  const original = w.tile;
  // Tile-edge resize updates the tile without emitting tileChanged.
  original.absoluteGeometry.width += 80;
  env.fireMaximizeAboutToChange(w, 3);
  env.kwinFloat(w);
  // Wayland can acknowledge maximize before tileChanged.
  w.maximizeMode = 3; env.fireMaximized(w); env.flushCommits();
  if (implicit) env.fireActivated(other);
  else { w.maximizeMode = 0; env.fireMaximized(w); }
  env.flushCommits();
  check(`resized tile survives ${implicit ? "implicit" : "explicit"} restore`,
    w.maximizeMode === 0 && w.tile === original);
}

{
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: true, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.run(source);
  const a = env.makeWindow({ output: out }); env.fireAdded(a);
  const b = env.makeWindow({ output: out }); env.fireAdded(b);
  env.flushCommits();
  const game = env.makeWindow({ output: out, fullScreen: true, noBorder: true });
  game.frameGeometry = { ...out.geometry };
  env.fireAdded(game);
  env.fireActivated(game);
  // Changing display mode retains a screen-sized borderless frame.
  makeWindowed(env, game);
  env.fireActivated(a);
  const stack = env.workspace.stackingOrder;
  check("fullscreen-to-borderless brings the entire grid above the game",
    stack.indexOf(a) > stack.indexOf(game) && stack.indexOf(b) > stack.indexOf(game));
  check("mode switch stays floating", !game.tile);
}

console.log("\n== Scenario 46: Persistent Floaters sets Keep Above on floating windows ==");
(function () {
  function makeStack(enabled) {
    const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: false,
                          persistentFloaters: enabled });
    const out = env.makeOutput("A", 0, 0, 1920, 1080);
    env.setActiveScreen(out);
    env.run(source);
    const t1 = env.makeWindow({ output: out }); env.fireAdded(t1);
    const floater = env.makeWindow({ output: out }); env.fireAdded(floater);
    // Add a second leaf only after the floater exists, so the floater really
    // floats while the next window tiles into the new leaf.
    env.workspace.rootTile(out, env.currentDesktop).split(1);
    const t2 = env.makeWindow({ output: out }); env.fireAdded(t2);
    env.flushCommits();
    return { env, out, t1, floater, t2 };
  }

  const off = makeStack(false);
  check("disabled: a floating window is not kept above", off.floater.keepAbove === false);
  check("disabled: tiled windows are not kept above",
    off.t1.keepAbove === false && off.t2.keepAbove === false);

  const on = makeStack(true);
  check("enabled: a new floating window is kept above", on.floater.keepAbove === true);
  check("enabled: tiled windows are not kept above",
    on.t1.keepAbove === false && on.t2.keepAbove === false);

  // Keep Above does the stacking on its own, so activation changes nothing.
  on.env.workspace.raiseWindow(on.t2);
  on.env.fireActivated(on.t2);
  check("enabled: activating a tile leaves the floater kept above",
    on.floater.keepAbove === true);

  // Dragging a tiled window out makes it float.
  on.env.fireDragStart(on.t1);
  on.env.kwinFloat(on.t1);
  on.env.fireDragEnd(on.t1);
  check("enabled: a window dragged out is kept above",
    !on.t1.tile && on.t1.keepAbove === true);

  // Dropping it back into a tile clears the flag Tilewaffle set.
  on.env.kwinDrop(on.t1, on.t2.tile);
  on.env.flushCommits();
  check("enabled: tiling the window again clears its flag",
    !!on.t1.tile && on.t1.keepAbove === false);
})();

(function () {
  // A fullscreen window is floating internally but keeps its own rule.
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: false,
                        persistentFloaters: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.workspace.rootTile(out, env.currentDesktop).split(1);
  env.run(source);
  const a = env.makeWindow({ output: out }); env.fireAdded(a);
  const b = env.makeWindow({ output: out }); env.fireAdded(b);
  const game = env.makeWindow({ output: out, fullScreen: true, noBorder: true });
  game.frameGeometry = { ...out.geometry };
  env.fireAdded(game);
  check("fullscreen windows do not get the flag",
    game.keepAbove === false && a.keepAbove === false && b.keepAbove === false);
})();

(function () {
  // Exceptions are exempt from automatic tiling, not from this setting.
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: false,
                        persistentFloaters: true, exceptions: ["org.kde.spectacle"] });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.run(source);
  const tile = env.makeWindow({ output: out }); env.fireAdded(tile);
  const overlay = env.makeWindow({ output: out });
  overlay.resourceClass = "org.kde.spectacle";
  overlay.desktopFileName = "org.kde.spectacle";
  env.fireAdded(overlay);
  check("a floating exception is kept above", overlay.keepAbove === true && !overlay.tile);
  check("the tiled window beside it is not", tile.keepAbove === false);
})();

(function () {
  // Apply toggles the flag immediately, and only clears what Tilewaffle set.
  const config = { autoTiling: true, useDynamicTilingLayout: false };
  const env = makeEnv(config);
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.run(source);
  const t1 = env.makeWindow({ output: out }); env.fireAdded(t1);
  const floater = env.makeWindow({ output: out }); env.fireAdded(floater);
  env.workspace.rootTile(out, env.currentDesktop).split(1);
  const t2 = env.makeWindow({ output: out }); env.fireAdded(t2);
  env.flushCommits();
  check("live enable: the floater starts without the flag",
    floater.keepAbove === false);
  config.persistentFloaters = true;
  env.emit("configChanged");
  check("live enable: Apply sets the flag at once", floater.keepAbove === true);
  config.persistentFloaters = false;
  env.emit("configChanged");
  check("live disable: Apply clears the flag it set", floater.keepAbove === false);
  check("live disable: tiled windows are untouched",
    t1.keepAbove === false && t2.keepAbove === false);
})();

(function () {
  // A Keep Above the user set themselves is not Tilewaffle's to clear.
  const config = { autoTiling: true, useDynamicTilingLayout: false };
  const env = makeEnv(config);
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.run(source);
  const tile = env.makeWindow({ output: out }); env.fireAdded(tile);
  const manual = env.makeWindow({ output: out, keepAbove: true });
  env.fireAdded(manual); // no free leaf: it stays floating
  config.persistentFloaters = true;
  env.emit("configChanged");
  config.persistentFloaters = false;
  env.emit("configChanged");
  check("a user's own Keep Above survives disabling the option",
    manual.keepAbove === true && !manual.tile);
})();

for (const exception of ["Spectacle", "org.kde.spectacle", "org.kde.spectacle.desktop",
                         "/usr/share/applications/org.kde.spectacle.desktop"]) {
  const env = makeEnv({ autoTiling: true, exceptions: [exception] });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.run(source);
  const app = env.makeWindow({ output: out });
  app.resourceClass = "org.kde.spectacle";
  app.resourceName = "spectacle";
  app.desktopFileName = "org.kde.spectacle";
  env.fireAdded(app);
  check(`Spectacle exception matches ${exception}`, !app.tile);
  const other = env.makeWindow({ output: out });
  other.resourceClass = "org.example.spectacle-helper";
  other.resourceName = "spectacle-helper";
  other.desktopFileName = "org.example.spectacle-helper";
  env.fireAdded(other);
  check("exception does not match an application by substring", !!other.tile);
}

for (const [rule, title, excluded] of [
  ["/^Private — Browser$/", "Private — Browser", true],
  ["/^Private — Browser$/", "private — browser", false],
  ["/^Private — Browser$/i", "private — browser", true],
  ["/foo\\/bar/", "foo/bar", true],
  ["/foo,g/", "foo,g", true],
  ["/[broken/", "Anything", false],
  ["/foo/g", "foo", false],
  ["/unclosed", "unclosed", false],
  ["Browser", "Browser", false]
]) {
  const env = makeEnv({ autoTiling: true, exceptions: [rule] });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.run(source);
  const app = env.makeWindow({ output: out });
  app.caption = title;
  env.fireAdded(app);
  check(`title exception ${rule} on ${title}`, !app.tile === excluded);
}

for (const dynamic of [false, true]) {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: dynamic });
  const a = env.makeOutput("A", 0, 0, 1920, 1080);
  const b = env.makeOutput("B", 1920, 0, 1080, 1920);
  const first = env.currentDesktop;
  const existing = env.workspace.createDesktop(1, "");
  const mainA = env.workspace.rootTile(a, first);
  const mainB = env.workspace.rootTile(b, first);
  mainA.split(1);
  mainA.tiles[1].split(2);
  mainA.padding = 16;
  mainB.padding = 28;
  const old = env.workspace.rootTile(a, existing);
  old.split(2);
  old.padding = 3;
  env.run(source);
  check(`inheritance default on, dynamic=${dynamic}`, old.padding === 16);
  if (!dynamic) check("existing layout not copied", old.layoutDirection === 2 && old.tiles.length === 2);
  old.padding = 9;
  check("secondary padding propagates back to first", mainA.padding === 9);
  check("padding independent by monitor", mainB.padding === 28);
  // Dynamic initialization may normalize the first layout. Re-establish a
  // nontrivial source after initialization for the creation test.
  if (dynamic && !mainA.tiles.length) mainA.split(1);
  const created = env.workspace.createDesktop(2, "");
  const child = env.workspace.rootTile(a, created);
  check("new desktop receives current shared padding", child.padding === 9);
  check("second output padding inherited", env.workspace.rootTile(b, created).padding === 28);
  if (dynamic) check("dynamic does not clone the main layout", child.tiles.length === 0);
  else {
    check("new desktop copies nested main layout",
      child.layoutDirection === 1 && child.tiles.length === 2
      && child.tiles[1].layoutDirection === 2 && child.tiles[1].tiles.length === 2);
    child.tiles[0].split(2);
    check("layout edits do not propagate", mainA.tiles[0].tiles.length === 0);
  }
}
{
  const env = makeEnv({ autoTiling: false, layoutInheritance: false });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const main = env.workspace.rootTile(out, env.currentDesktop);
  main.padding = 24; main.split(1);
  env.run(source);
  const desktop = env.workspace.createDesktop(1, "");
  const child = env.workspace.rootTile(out, desktop);
  check("disabled inheritance leaves new desktops unchanged", child.padding === 0 && !child.tiles.length);
  child.padding = 7;
  check("disabled inheritance leaves padding independent", main.padding === 24);
}

{
  const config = { autoTiling: false, deferDesktopRoots: true };
  const env = makeEnv(config);
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const main = env.workspace.rootTile(out, env.currentDesktop);
  main.split(1);
  main.tiles[0].relativeGeometry.width = 0.35;
  main.tiles[1].relativeGeometry.x = 0.35;
  main.tiles[1].relativeGeometry.width = 0.65;
  main.padding = 18;
  env.run(source);
  const desktop = env.workspace.createDesktop(1, "");
  env.flushTimers();
  const child = env.workspace.rootTile(out, desktop);
  check("deferred KWin roots inherit once available with auto-tiling off",
    child.padding === 18 && child.tiles.length === 2);
  check("inheritance preserves custom tile proportions",
    child.tiles[0].relativeGeometry.width === 0.35 && child.tiles[1].relativeGeometry.width === 0.65);
  config.layoutInheritance = false;
  env.emit("configChanged");
  child.padding = 8;
  check("disabling inheritance stops propagation", main.padding === 18);
  config.layoutInheritance = true;
  env.emit("configChanged");
  check("enabling inheritance takes first desktop padding", child.padding === 18);
}

for (const desktops of [false, true]) {
  for (const borderless of [false, true]) {
    for (const existing of [false, true]) {
      const env = makeEnv({ autoTiling: true, autoCreateVirtualDesktops: desktops,
        exceptions: ["Spectacle"] });
      const out = env.makeOutput("A", 0, 0, 1920, 1080);
      if (!existing) env.run(source);
      const capture = env.makeWindow({ output: out, fullScreen: !borderless, noBorder: true });
      capture.resourceClass = "org.kde.spectacle";
      capture.resourceName = "spectacle";
      capture.desktopFileName = "org.kde.spectacle";
      capture.frameGeometry = { ...out.geometry };
      const originalDesktop = env.currentDesktop;
      if (existing) env.run(source);
      else env.fireAdded(capture);
      env.fireActivated(capture);
      check(`Spectacle overlay preserved VD=${desktops} borderless=${borderless} existing=${existing}`,
        env.workspace.desktops.length === 1 && env.currentDesktop === originalDesktop
        && capture.desktops[0] === originalDesktop && !capture.tile
        && JSON.stringify(capture.frameGeometry) === JSON.stringify(out.geometry));
    }
  }
}
{
  const env = makeEnv({ autoTiling: true, autoCreateVirtualDesktops: true,
    exceptions: ["/capture overlay/i"], forceQuickRootTilePadding: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.run(source);
  const overlay = env.makeWindow({ output: out, fullScreen: true });
  overlay.caption = "Capture Overlay";
  env.fireAdded(overlay);
  check("title-regex exception also skips fullscreen desktop handling",
    env.workspace.desktops.length === 1 && !overlay.tile);
}
{
  const env = makeEnv({ autoTiling: true, exceptions: ["app"], asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const root = env.workspace.rootTile(out, env.currentDesktop);
  root.split(1);
  env.run(source);
  const w = env.makeWindow({ output: out }); env.fireAdded(w);
  w.tile = root.tiles[0]; env.flushCommits();
  env.sandbox.moveToTileInDirection(w, "Right"); env.flushCommits();
  check("explicit move-to-tile still works for exceptions", w.tile === root.tiles[1]);
  env.fireActivated(w);
  env.fireMaximizeAboutToChange(w);
  env.kwinFloat(w); env.flushCommits();
  w.maximizeMode = 3; env.fireMaximized(w);
  const other = env.makeWindow({ output: out }); env.fireAdded(other);
  env.fireActivated(other); env.flushCommits();
  check("excluded maximized window does not auto-restore on focus loss", w.maximizeMode === 3 && !w.tile);
  w.maximizeMode = 0; env.fireMaximized(w); env.flushCommits();
  check("excluded window is not automatically re-tiled on restore", !w.tile);
}

{
  const env = makeEnv({ autoTiling: true, exceptions: ["app"], forceQuickRootTilePadding: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.workspace.rootTile(out, env.currentDesktop).padding = 20;
  env.run(source);
  const quickRoot = { parent: null, padding: 0 };
  const w = { resourceClass: "app", output: out, desktops: [env.currentDesktop],
    tile: { parent: quickRoot }, frameGeometry: { ...out.geometry } };
  env.sandbox.applyGap(w, true);
  check("excluded quick-tiled window receives no forced padding",
    quickRoot.padding === 0 && w.frameGeometry.width === 1920);
}

for (const order of ["tile-first", "desktop-first"]) {
  const env = makeEnv({ autoTiling: true, useDynamicTilingLayout: false, asyncTile: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const first = env.currentDesktop;
  const second = env.workspace.createDesktop(1, "");
  for (const d of [first, second]) {
    const root = env.workspace.rootTile(out, d);
    root.split(1); root.tiles.forEach(tile => tile.split(2));
  }
  env.run(source);
  for (let i = 0; i < 3; i++) env.fireAdded(env.makeWindow({ output: out, desktop: first }));
  const w = env.makeWindow({ output: out, desktop: second });
  env.fireAdded(w); env.flushCommits();
  const sourceTile = w.tile;
  const secondary = env.makeOutput("B", 1920, 0, 1080, 1920);
  env.setActiveScreen(secondary);
  w.desktops = [first];
  if (order === "tile-first") { env.kwinFloat(w); env.flushCommits(); }
  env.fireDesktopsChanged(w);
  if (order === "desktop-first") { env.kwinFloat(w); env.flushCommits(); }
  env.flushTimers(); env.flushCommits();
  check(`desktop shortcut uses destination free tile (${order})`,
    !!w.tile && w.tile !== sourceTile && w.output === out && env.sandbox.isCustomTile(w.tile, out, first));
  check("desktop shortcut does not create or switch desktops",
    env.workspace.desktops.length === 2 && env.currentDesktop === first);
}
for (const [encoded, title] of [
  ["/a\\,b/", "a,b"], ["/foo\\\\d+/", "foo123"], ["/a\\\\\\\\b/", "a\\b"]
]) {
  const env = makeEnv({ autoTiling: true, exceptions: encoded });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.run(source);
  const w = env.makeWindow({ output: out });
  w.caption = title; env.fireAdded(w);
  check("KConfig string-list escaping preserves regex " + encoded, !w.tile);
}
{
  const env = makeEnv({ autoTiling: true, autoCreateVirtualDesktops: true });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  env.run(source);
  for (const id of ["org.kde.spectacle", "org.flameshot.Flameshot"]) {
    const w = env.makeWindow({ output: out, fullScreen: true });
    w.resourceClass = id; w.desktopFileName = id;
    env.fireAdded(w);
    check("default capture-tool exception: " + id, !w.tile && env.workspace.desktops.length === 1);
  }
}

for (const dynamic of [false, true]) {
  for (const full of [false, true]) {
    for (const existing of [false, true]) {
      const env = makeEnv({ autoTiling: true, autoCreateVirtualDesktops: true,
        useDynamicTilingLayout: dynamic, exceptions: [] });
      const out = env.makeOutput("A", 0, 0, 1920, 1080);
      const originalDesktop = env.currentDesktop;
      const root = env.workspace.rootTile(out, originalDesktop);
      root.split(1);
      root.tiles.forEach(tile => tile.split(2));
      if (full) {
        const leaves = root.tiles.flatMap(tile => tile.tiles);
        leaves.forEach(tile => { env.makeWindow({ output: out }).tile = tile; });
      }
      if (!existing) env.run(source);
      // Observed live: KDE's polkit prompt is normal, non-transient and non-modal.
      const prompt = env.makeWindow({ output: out });
      prompt.resourceClass = "org.kde.polkit-kde-authentication-agent-1";
      prompt.desktopFileName = prompt.resourceClass;
      const geometry = JSON.stringify(prompt.frameGeometry);
      if (existing) env.run(source);
      else env.fireAdded(prompt);
      env.fireActivated(prompt);
      check(`authentication prompt stays floating dynamic=${dynamic} full=${full} existing=${existing}`,
        !prompt.tile && prompt.desktops[0] === originalDesktop
        && env.currentDesktop === originalDesktop && env.desktops.length === 1
        && JSON.stringify(prompt.frameGeometry) === geometry);
    }
  }
}
{
  const env = makeEnv({ autoTiling: true, exceptions: [] });
  const out = env.makeOutput("A", 0, 0, 1920, 1080);
  const root = env.workspace.rootTile(out, env.currentDesktop);
  root.split(1);
  env.run(source);
  const prompt = env.makeWindow({ output: out });
  prompt.desktopFileName = "/usr/share/applications/org.kde.polkit-kde-authentication-agent-1.desktop";
  env.fireAdded(prompt);
  check("authentication agent desktop-file identity is excluded with an empty exception list", !prompt.tile);
  prompt.tile = root.tiles[0];
  env.sandbox.moveToTileInDirection(prompt, "Right");
  check("authentication exclusion preserves explicit tile moves", prompt.tile === root.tiles[1]);
  const ordinary = env.makeWindow({ output: out });
  ordinary.resourceClass = "org.kde.polkit-kde-authentication-agent-1-example";
  ordinary.caption = "Password required";
  env.fireAdded(ordinary);
  check("authentication exclusion does not match substrings or password titles", !!ordinary.tile);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
