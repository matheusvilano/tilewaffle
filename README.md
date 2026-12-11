# Tilewaffle

A KWin 6 script that extends native tiling while preserving the `Meta+T` editor, Shift+drag, and drag-to-float.

## Features

- **Auto-Tiling** — fills available tiles across monitors, searching the current desktop before other existing desktops. On startup, existing windows are tiled on their own desktops.
- **Monitor and desktop moves** — `Meta+Shift+Left/Right` tiles on the destination monitor, swapping if full. `Meta+Ctrl+Shift+Left/Right` moves tiled windows into available destination-desktop tiles, preferring the same monitor without creating or switching to another desktop.
- **Swaps and directional moves** — drop onto an occupied tile to swap, or use `Meta+Shift+Alt+Arrow` to move to the nearest aligned tile. A floating mover leaves the displaced window floating.
- **Dynamic Layout** — adjusts layouts across desktops to fit up to four windows per landscape monitor or two per portrait monitor. Preserves manual tile resizing; minimized or floated windows free their slots.
- **Virtual Desktops** — creates a desktop only when existing desktops are full and deletes empty desktops, except the first.
- **Maximize restoration** — reserves a custom-tiled window’s slot and restores it when unmaximized or unfocused. Native quick tiles retain KWin’s behavior.
- **Persistent Floaters** — keeps floating windows above tiled windows on the same desktop. Off by default; fullscreen and screen-sized borderless windows keep their existing handling.
- **Fullscreen handling** — with Virtual Desktops on and a single monitor, fullscreen and screen-sized borderless windows get a dedicated desktop. On multi-monitor setups they float in place instead, so the other screens keep their windows. With Virtual Desktops off they also float, and focusing a tile raises the whole grid. Exiting restores their placement; minimizing/restoring follows them between origin and dedicated desktops.
- **Layout Inheritance** — shares each monitor’s padding across desktops. With Dynamic Layout off, new desktops also inherit the first desktop’s layout; existing layouts stay independent.
- **Force Padding** — applies the `Meta+T` padding to classic quick tiles (`Meta+Arrow` / drag-to-edge). Native Custom Quick Tile shortcuts already provide gaps.
- **Exceptions** — excludes applications or matching window titles from automatic handling while preserving explicit tiling and swaps.

## Install

Requires **Plasma 6 (KWin 6.3+), Wayland**.

### Arch Linux / AUR (recommended)

Install [`kwin-tilewaffle`](https://aur.archlinux.org/packages/kwin-tilewaffle) with an AUR helper:

```sh
paru -S kwin-tilewaffle
# or: yay -S kwin-tilewaffle
```

The package tracks tagged releases, not the development branch. Open **System Settings → Window Management → KWin Scripts** and enable **Tilewaffle**.

### Build from a release

Download a [release](https://github.com/matheusvilano/tilewaffle/releases) and extract it before running the commands below. `main` is development code and may be unstable.

Build dependencies: CMake, a C++17 compiler, Extra CMake Modules, Qt 6 Widgets/UiTools/Qml/DBus, and KDE Frameworks 6 CoreAddons, Config, ConfigWidgets, KCMUtils, and WidgetsAddons development packages.

Install the script and compiled settings module together:

```sh
cmake -S . -B build -DCMAKE_INSTALL_PREFIX="$HOME/.local"
cmake --build build
cmake --install build
```

To update, fully quit System Settings, update through your AUR helper or rebuild the new release, then reopen it and disable/re-enable Tilewaffle. Closing only the configuration dialog leaves the old module cached.

If switching from a local source installation to AUR, remove its files under `~/.local/share/kwin/scripts/tilewaffle` and `~/.local/lib/plugins/kwin/effects/configs/libkcm_tilewaffle.so` first; user-local files override the system package.

CMake configures the module path automatically; no `QT_PLUGIN_PATH` change is needed. Packages must include both components: `kpackagetool6` or a standalone `.kwinscript` archive is insufficient.

## Configure

Open **KWin Scripts → Tilewaffle → Configure**.

**Auto-Tiling** and **Layout Inheritance** default to on; **Dynamic Layout**, **Virtual Desktops**, **Force Padding**, and **Persistent Floaters** default to off. Dynamic Layout and Virtual Desktops require Auto-Tiling; Layout Inheritance and Persistent Floaters work independently. Disabling Auto-Tiling stops automatic placement and maximize/fullscreen handling, but explicit swaps still work.

**Persistent Floaters** turns on KWin’s **Keep Above** for ordinary floating windows and turns it off when they are tiled again. A Keep Above you set yourself is left alone. It also applies to windows listed under **Exceptions**; fullscreen and screen-sized borderless windows keep their own handling.

Changes apply immediately after **Apply** or **OK**; no restart is needed.

### Exceptions

Enter an application ID, `.desktop` filename/path, or title regex:

- Application matches are exact and case-insensitive against the window class, instance name, or desktop-file ID. For example: `org.kde.spectacle` or `/usr/share/applications/org.kde.spectacle.desktop`. Files are identified by name, not executed or parsed for `StartupWMClass`.
- Title rules use `/pattern/` (case-sensitive) or `/pattern/i` (case-insensitive), such as `/meeting/i`. Only the optional `i` flag is supported; absolute `.desktop` paths are application entries. Rules are checked during automatic-management decisions, not used to detach windows retroactively.

The **folder button** chooses a desktop file; **+** or **Enter** adds an entry. Entries are read-only: select one and use **−** or **Delete** while the list has focus to remove it. Invalid regexes cannot be added; malformed hand-edited rules are ignored.

Defaults exclude **Spectacle** (`org.kde.spectacle`) and **Flameshot** (`org.flameshot.Flameshot`) to keep capture overlays in place. Existing saved lists are preserved; **Restore Defaults** loads both.

KDE authentication prompts are always excluded from automatic handling, even with an empty Exceptions list.

Exceptions skip auto-tiling, fullscreen desktop moves, minimize/restore handling, focus-loss maximize restoration, forced padding, and automatic group raising. Explicitly tiled exceptions still share layout/padding; already-managed fullscreen sessions complete desktop cleanup on exit.

### Tiling shortcuts

Under **Setup Tools**, **Set Shortcuts** previews and transfers your directional Quick Tile bindings (usually `Meta+Arrow`) to KWin's Custom Quick Tile actions. Regular Quick Tile ignores the custom layout; Custom Quick Tile follows it. Existing Custom bindings are preserved. **Unset Shortcuts** restores the previous bindings unless they have since been edited. These global shortcut changes apply immediately and persist even when Tilewaffle is disabled.

## Useful Default KDE Shortcuts

`Meta` is usually the Windows/Super key; `Arrow` means any direction. These are Plasma defaults—check **System Settings → Keyboard → Shortcuts** for your actual bindings.

### Core and navigation

| Shortcut | Action |
|---|---|
| `Meta+T` | Open the custom tile editor. Turn **Dynamic Layout** off to keep a manually designed layout; the editor still opens with it on, but automatic layout changes can rebuild the structure. |
| `Meta+D` | Peek at the desktop. |
| `Meta+W` | Toggle Overview. |
| `Meta+G` | Toggle the virtual-desktop grid view. |
| `Meta+Ctrl+Arrow` | Switch to the desktop in that direction (depends on the desktop grid). |
| `Meta+Alt+Arrow` | Focus the window in that direction. |
| `Alt+Tab` / `Alt+Shift+Tab` | Cycle windows forward / backward. |

### Window management

| Shortcut or gesture | Action |
|---|---|
| `Meta+Arrow` | Regular Quick Tile by default; **Custom Quick Tile after shortcut setup above**, following your layout. |
| `Meta+Shift+Left/Right` | Move the window to the previous/next monitor—not spatial Up/Down. Tilewaffle handles destination tiling. |
| `Meta+Ctrl+Shift+Arrow` | Move the window to a desktop in that direction. Tilewaffle handles destination tiling. |
| Drag the titlebar without Shift | Detach a tiled window; drop away from screen edges to leave it floating. |
| Hold Shift while dragging the titlebar onto a tile | Tile the window; Tilewaffle swaps it with an occupant. |

**Tilewaffle shortcut:** `Meta+Shift+Alt+Arrow` moves to the nearest aligned tile, swapping if occupied. This is separate from KDE's Custom Quick Tile action.

## Regression checks

Run `node tests/kwin-harness.js` for mock-KWin coverage of tiling, swaps, maximize/focus, and fullscreen transitions.

With Qt 6 Test installed, check settings editing, validation, persistence, and tooltips:

```sh
cmake -S tests -B build/tests
cmake --build build/tests
ctest --test-dir build/tests --output-on-failure
```

An optional live shortcut API check reads KWin's eight directional actions, then tests transfer/undo (including multi-chord keys) in a temporary component, without changing KWin's bindings:

```sh
cmake --build build/tests --target live-shortcuts
./build/tests/live-shortcuts
```

For real KWin checks, the live probe tests tile resizing, maximize restoration, and fullscreen/borderless stacking. It temporarily switches desktops and manipulates only windows titled `Tilewaffle Live Grid …`. Run while the desktop is idle or in a disposable session:

```sh
mkdir -p build
g++ -fPIC tests/live-grid-client.cpp -o build/live-grid-client $(pkg-config --cflags --libs Qt6Widgets)
qdbus6 org.kde.KWin /Scripting org.kde.kwin.Scripting.loadScript "$PWD/tests/live-grid-probe.js" tilewaffle-grid-probe
qdbus6 org.kde.KWin /Scripting org.kde.kwin.Scripting.start
QT_QPA_PLATFORM=wayland build/live-grid-client
journalctl --user --since '-1 minute' --grep='GRIDPROBE (ASSERT|STACK|COMPLETE)'
qdbus6 org.kde.KWin /Scripting org.kde.kwin.Scripting.unloadScript tilewaffle-grid-probe
```

Expect both restore assertions to report `PASS` and both stacking checks to report `ALL_ABOVE=true`. Repeat with `QT_QPA_PLATFORM=xcb` for XWayland clients.

## Implementation

See [the specification](docs/tilewaffle-spec.md) for behavior and edge cases.

## Credits

The "Force Padding" feature is a adapted from [quicktilegaps](https://github.com/NasreddinHodja/quicktilegaps) (GPL-3.0).

## License

GPL-3.0-or-later.
