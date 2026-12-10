# LonyTiles

A small, additive KWin 6 (Plasma 6) script that tweaks tiling **without replacing it**.

KWin's native tiling (the `Meta+T` tile editor, Shift+drag, and drag-to-float) all keep working. LonyTiles just adds a few behaviors on top:

- **Auto-tiling** — new windows are placed into the first free tile (active screen first). If the current desktop has no free slot, the other existing virtual desktops are searched for one; only if no existing desktop has room does the window float (or land on a new desktop, if that's opted in). When the script is enabled (or auto-tiling is switched on), the windows already open are tiled too, on their own desktop, without creating or switching desktops.
- **Monitor-move auto-tile** — when a window is moved to another monitor with `Meta+Shift+Left/Right`, it's tiled into a free tile on the destination and, with dynamic tiling on, the source's now-empty tile is merged away (the source's other windows reflow); if the destination is full, it swaps with the occupant of the destination's last tile (that occupant goes back to the source). This works with dynamic tiling on or off.
- **Desktop-move auto-tile** — moving a custom-tiled window with `Meta+Ctrl+Shift+Left/Right` places it into a free tile on the chosen desktop, preferring the same monitor. It does not redirect the window to another desktop or create one when no slot is available. Floating and excluded windows remain untouched.
- **Swap** — dropping a window onto an already-occupied tile swaps the two windows' placements instead of stacking them, and the swap happens at drop time (so it works even for a quick drag, and it never depends on KWin's later tile-commit). The displaced occupant goes to the tile the mover vacated, found on the screen and desktop the drag started on; if the mover was floating, the occupant floats at the centre of that screen. The move-to-tile shortcut does the same swap from the window's current tile directly.
- **Move to a tile in a direction** — `Meta+Shift+Alt+Up/Down/Left/Right` moves the focused window to the tile *immediately* in that direction (same column/row — so `Up` from the bottom-right tile goes to top-right, not top-left). Works for floating and tiled windows; if the target is occupied it swaps, and a floating mover displaces the occupant to floating.
- **Dynamic Layout (off by default, requires auto-tiling)** — keep the tile layout in the canonical form for the number of tiled windows, up to 4 tiles on a landscape monitor and 2 on a portrait one (landscape: full; side-by-side; one full-height tile + two stacked beside it; 2×2 grid; portrait: full; top/bottom). It applies to **every virtual desktop** (a new one starts as a single tile and grows as windows are added) and converges from any starting shape by splitting tiles and dropping only **empty** ones — a live window's tile is never destroyed, and manual tile resizes are left untouched. Placement searches **all monitors**, so a full primary uses a secondary with room instead of creating a desktop, and each monitor's cap follows its own orientation. A minimized or floated-out window frees its tile (so the others reflow) and is re-tiled like a new window when it comes back.
- **Virtual Desktops (off by default, requires auto-tiling)** — when no existing virtual desktop has a free slot, optionally create a new virtual desktop and tile the window there instead of leaving it floating, and delete a non-first desktop when its last window is closed. An existing desktop with room is always preferred over creating a new one, and the first desktop is never deleted.
- **Maximize keeps its tile** — maximizing a tiled window reserves its slot. Losing focus automatically restores it to its tile, as does manually unmaximizing (with a normal-tile fallback if the layout changed). Works with dynamic tiling on or off; native quick tiles keep KWin's own behavior.
- **Fullscreen apps and games** — a fullscreen window (or a screen-sized borderless game) is kept out of the tile layout. With **Virtual Desktops** on it gets its own dedicated virtual desktop (created/reused automatically, exited and deleted when the game closes); with it off it floats on the current desktop without consuming a tile, and focusing a tile raises the whole layout over it so Alt+Tab reveals your windows. Minimizing a game switches back to its origin desktop; restoring brings it forward. Excluded windows do not receive this automatic treatment.
- **Exceptions** — one shared list for applications and window-title regex rules. Type an application ID or `.desktop` path, use **Browse** to choose a `.desktop` file, or enter `/pattern/` (`/pattern/i` to ignore case). Add each entry, Apply, then reload LonyTiles. Application matches remain exact and case-insensitive.
- **`autoTiling` switch** — one flag turns the auto-tiling features (including the dynamic layout and virtual-desktop management) on or off.
- **`forceQuickRootTilePadding` switch (off by default)** — opt-in: also gap the classic quick-tile zones (`Meta+Arrow` / drag-to-edge) by mirroring the padding that Shift+drag tiles already use. KWin already ships *Custom Quick Tile* shortcuts that give gapped quick-tiling natively, so this only matters if you want the classic 8-zone quick tiles gapped too. (KWin hardcodes quick-tile padding to 0 — see KDE bug 530079.)

- **Layout Inheritance (on by default)** — each monitor shares padding across all virtual desktops, initially using its first-desktop padding. Editing padding on any desktop updates the others. With Dynamic Layout off, new desktops also copy the first desktop's current layout and proportions; existing desktop layouts stay independent. This option works independently of Auto-Tiling and automatic desktop creation.

## Requirements
- Plasma 6 (KWin 6.3+), Wayland.
- Build dependencies: CMake, a C++17 compiler, Extra CMake Modules, Qt 6 Widgets/UiTools/Qml/DBus, and KDE Frameworks 6 CoreAddons, Config, ConfigWidgets, KCMUtils, WidgetsAddons development packages.

## Regression checks

Run `node tests/kwin-harness.js`. The fake KWin API covers tiling, swaps, maximize/focus changes, and windowed-to-fullscreen/borderless startup transitions. Live compositor checks are still needed for client-specific behavior.

With the build dependencies plus Qt 6 Test, verify exception editing, validation, settings persistence, and tooltip event handling with:

```sh
cmake -S tests -B build/tests
cmake --build build/tests
ctest --test-dir build/tests --output-on-failure
```

`tests/live-grid-probe.js` and `tests/live-grid-client.cpp` exercise a four-window grid in real KWin: resize a tile, maximize, restore explicitly, restore by changing focus, then check stacking over fullscreen and borderless windows. The driver temporarily switches to a test desktop and returns afterward; it only manipulates windows titled `LonyTiles Live Grid …`. Run in a disposable session or while the desktop is idle:

```sh
mkdir -p build
g++ -fPIC tests/live-grid-client.cpp -o build/live-grid-client $(pkg-config --cflags --libs Qt6Widgets)
qdbus6 org.kde.KWin /Scripting org.kde.kwin.Scripting.loadScript "$PWD/tests/live-grid-probe.js" lonytiles-grid-probe
qdbus6 org.kde.KWin /Scripting org.kde.kwin.Scripting.start
QT_QPA_PLATFORM=wayland build/live-grid-client
journalctl --user --since '-1 minute' --grep='GRIDPROBE (ASSERT|STACK|COMPLETE)'
qdbus6 org.kde.KWin /Scripting org.kde.kwin.Scripting.unloadScript lonytiles-grid-probe
```

Expect both restore assertions to report `PASS` and both stacking checks to report `ALL_ABOVE=true`. Repeat with `QT_QPA_PLATFORM=xcb` for XWayland clients.

## Install
The settings editor includes a compiled KDE module; installing only the script with `kpackagetool6` is no longer sufficient. From this directory, install both components for your user:
```sh
cmake -S . -B build -DCMAKE_INSTALL_PREFIX="$HOME/.local"
cmake --build build
cmake --install build
```
Reopen System Settings, then enable **Window Management → KWin Scripts → LonyTiles**.

To update, fully quit System Settings, repeat the build/install commands, then reopen System Settings and disable/re-enable the script. System Settings caches configuration modules, so closing only the configuration dialog may still show the old UI. CMake writes installed metadata pointing at the module's install location, so user-prefix installs do not require changing `QT_PLUGIN_PATH`. Distribution packages must include both the module and script; a standalone `.kwinscript` archive does not include a usable compiled settings module.

## Configure
**System Settings → KWin Scripts → LonyTiles → Configure:**
- **Layout Inheritance** — enabled by default. Synchronizes padding per monitor across existing and future desktops. With Dynamic Layout disabled, only newly created desktops also inherit the first desktop's layout. Turning inheritance off leaves padding and layouts independent.
- **Auto-Tiling** — automatically tile new windows (on by default). Also enables the monitor-move tiling; when it is off, the automatic behaviors are inactive (explicit Shift+drag swaps and the move-to-tile shortcuts still work). Maximize/fullscreen handling is part of this switch.
- **Dynamic Layout** — automatically update the tiling layout as needed: keep each virtual desktop's tile layout in the canonical form for its window count, up to 4 tiles on a landscape monitor and 2 on a portrait one (off by default; indented under Auto-Tiling and greyed out when it is off). It only splits tiles or removes empty ones, so it is safe and never resets a tile size the user set.
- **Virtual Desktops** — automatically create and delete Virtual Desktops: create one when no existing desktop has a free slot, and delete a non-first desktop when its last window is closed (off by default; indented under Auto-Tiling and greyed out when it is off; the first desktop is never deleted). When on, fullscreen games get a dedicated desktop; when off, they float on the current one.
- **Force Padding** — force padding. Useful if you use Quick Tile shortcuts (off by default; the native Custom Quick Tile shortcuts already give gapped quick-tiling).
- **Exceptions** — a shared input/list for application IDs, `.desktop` filenames/paths, and window-title regex rules. The **folder button** chooses a `.desktop` file; **+** or **Enter** adds the input. Entries are read-only after adding. Select an entry and use **−** or **Delete** while the list has focus to remove it. Invalid regex rules show an error and cannot be added.

Application entries match the window class, instance name, or desktop-file ID, case-insensitively. For Spectacle, `Spectacle`, `org.kde.spectacle`, and `/usr/share/applications/org.kde.spectacle.desktop` work. The filename identifies the application; desktop files are not executed or parsed for `StartupWMClass`. Display names may differ from IDs.

Default exceptions are **Spectacle** (`org.kde.spectacle`) and **Flameshot** (`org.flameshot.Flameshot`), whose capture overlays must not move to another desktop. Existing saved lists are preserved; new configurations and Restore Defaults use this list. Ordinary applications such as Dolphin and System Settings remain eligible for tiling.

Exceptions opt out of automatic window handling: auto-tiling, fullscreen desktop moves, minimize/restore handling, focus-loss maximize restoration, forced window padding, and automatic group raising. Explicit move-to-tile shortcuts and drag/drop swaps still work. An explicitly tiled exception still shares its desktop's layout and padding. Add Spectacle to Exceptions to keep its screenshot-selection overlay on the desktop being captured. Existing managed fullscreen sessions still complete desktop cleanup when they exit.

Title rules use JavaScript regex syntax: `/^Private — Browser$/` is case-sensitive; `/meeting/i` matches any title containing “meeting”, ignoring case. Only the optional `i` flag is supported. Absolute paths ending in `.desktop` are always treated as applications. Rules are evaluated when deciding whether to auto-tile, not as commands to detach windows whose titles change later. Invalid hand-edited regex rules are ignored at runtime.

The gap size always mirrors KWin's own tiling **padding** (the value in the `Meta+T` tile editor), so there is no separate gap value to configure — change the tile editor's padding and both quick-tile and custom tiles follow.

> **Note:** settings are applied during initialization; you must restart either LonyTiles or the current session.

Save with **Apply** or **OK**, then disable and re-enable LonyTiles in KWin Scripts to restart it.

## How it works
See [docs/lonytiles-spec.md](docs/lonytiles-spec.md).

## Related
- Upstream fix for the quick-tile gap: [KDE 530079](https://bugs.kde.org/show_bug.cgi?id=530079). If that merges, the gap part becomes native; auto-tile / monitor-move / exceptions remain LonyTiles' value-add.
- The gaps mechanism is adapted from [quicktilegaps](https://github.com/NasreddinHodja/quicktilegaps) (GPL-3.0).

## License
GPL-3.0-or-later.
