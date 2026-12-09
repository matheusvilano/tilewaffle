# LonyTiles

A small, additive KWin 6 (Plasma 6) script that tweaks tiling **without replacing it**.

KWin's native tiling (the `Meta+T` tile editor, Shift+drag, and drag-to-float) all keep working. LonyTiles just adds a few behaviors on top:

- **Auto-tiling** — new windows are placed into the first free tile (active screen first). If the current desktop has no free slot, the other existing virtual desktops are searched for one; only if no existing desktop has room does the window float (or land on a new desktop, if that's opted in). When the script is enabled (or auto-tiling is switched on), the windows already open are tiled too, on their own desktop, without creating or switching desktops.
- **Monitor-move auto-tile** — when a window is moved to another monitor with `Meta+Shift+Left/Right`, it's tiled into a free tile on the destination and, with dynamic tiling on, the source's now-empty tile is merged away (the source's other windows reflow); if the destination is full, it swaps with the occupant of the destination's last tile (that occupant goes back to the source). This works with dynamic tiling on or off.
- **Swap** — dropping a window onto an already-occupied tile swaps the two windows' placements instead of stacking them, and the swap happens at drop time (so it works even for a quick drag, and it never depends on KWin's later tile-commit). The displaced occupant goes to the tile the mover vacated, found on the screen and desktop the drag started on; if the mover was floating, the occupant floats at the centre of that screen. The move-to-tile shortcut does the same swap from the window's current tile directly.
- **Move to a tile in a direction** — `Meta+Shift+Alt+Up/Down/Left/Right` moves the focused window to the tile *immediately* in that direction (same column/row — so `Up` from the bottom-right tile goes to top-right, not top-left). Works for floating and tiled windows; if the target is occupied it swaps, and a floating mover displaces the occupant to floating.
- **Dynamic Layout (off by default, requires auto-tiling)** — keep the tile layout in the canonical form for the number of tiled windows, up to 4 tiles on a landscape monitor and 2 on a portrait one (landscape: full; side-by-side; one full-height tile + two stacked beside it; 2×2 grid; portrait: full; top/bottom). It applies to **every virtual desktop** (a new one starts as a single tile and grows as windows are added) and converges from any starting shape by splitting tiles and dropping only **empty** ones — a live window's tile is never destroyed, and manual tile resizes are left untouched. Placement searches **all monitors**, so a full primary uses a secondary with room instead of creating a desktop, and each monitor's cap follows its own orientation. A minimized or floated-out window frees its tile (so the others reflow) and is re-tiled like a new window when it comes back.
- **Virtual Desktops (off by default, requires auto-tiling)** — when no existing virtual desktop has a free slot, optionally create a new virtual desktop and tile the window there instead of leaving it floating, and delete a non-first desktop when its last window is closed. An existing desktop with room is always preferred over creating a new one, and the first desktop is never deleted.
- **Exceptions** — exclude specific applications from auto-tiling, via a proper add/remove list.
- **`autoTiling` switch** — one flag turns the auto-tiling features (including the dynamic layout and virtual-desktop management) on or off.
- **`forceQuickRootTilePadding` switch (off by default)** — opt-in: also gap the classic quick-tile zones (`Meta+Arrow` / drag-to-edge) by mirroring the padding that Shift+drag tiles already use. KWin already ships *Custom Quick Tile* shortcuts that give gapped quick-tiling natively, so this only matters if you want the classic 8-zone quick tiles gapped too. (KWin hardcodes quick-tile padding to 0 — see KDE bug 530079.)

## Requirements
- Plasma 6 (KWin 6.3+), Wayland.

## Install
From this directory:
```sh
kpackagetool6 --type KWin/Script --install .
```
Then enable it in **System Settings → Window Management → KWin Scripts → LonyTiles**.

To update an install you already have:
```sh
kpackagetool6 --type KWin/Script --upgrade .
```

## Configure
**System Settings → KWin Scripts → LonyTiles → Configure:**
- **Auto-Tiling** — automatically tile new windows (on by default). Also enables the monitor-move tiling; when it is off, the automatic behaviors are inactive (explicit Shift+drag swaps and the move-to-tile shortcuts still work).
- **Dynamic Layout** — automatically update the tiling layout as needed: keep each virtual desktop's tile layout in the canonical form for its window count, up to 4 tiles on a landscape monitor and 2 on a portrait one (off by default; indented under Auto-Tiling and greyed out when it is off). It only splits tiles or removes empty ones, so it is safe and never resets a tile size the user set.
- **Virtual Desktops** — automatically create and delete Virtual Desktops: create one when no existing desktop has a free slot, and delete a non-first desktop when its last window is closed (off by default; indented under Auto-Tiling and greyed out when it is off; the first desktop is never deleted).
- **Force Padding** — force padding. Useful if you use Quick Tile shortcuts (off by default; the native Custom Quick Tile shortcuts already give gapped quick-tiling).
- **Exceptions** — a list of apps to exclude from auto-tiling (WM_CLASS or desktop-file id, e.g. `org.kde.kscreen` or `firefox`).

The gap size always mirrors KWin's own tiling **padding** (the value in the `Meta+T` tile editor), so there is no separate gap value to configure — change the tile editor's padding and both quick-tile and custom tiles follow.

> **Note:** these settings are read when LonyTiles loads. After clicking **Apply** or **OK**, disable and re-enable LonyTiles (System Settings → KWin Scripts), or restart the session, to apply the changes. The configuration dialog shows the same reminder.

## How it works
See [docs/lonytiles-spec.md](docs/lonytiles-spec.md).

## Related
- Upstream fix for the quick-tile gap: [KDE 530079](https://bugs.kde.org/show_bug.cgi?id=530079). If that merges, the gap part becomes native; auto-tile / monitor-move / exceptions remain LonyTiles' value-add.
- The gaps mechanism is adapted from [quicktilegaps](https://github.com/NasreddinHodja/quicktilegaps) (GPL-3.0).

## License
GPL-3.0-or-later.
