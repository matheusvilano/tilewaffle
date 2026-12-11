# Changelog

## Unreleased

### Fixed
- Focusing a tile only raises the tiles a floating fullscreen window actually covers on that screen. Windows elsewhere are no longer restacked on every focus change, which stops needless repaint churn that could leave stale or see-through content behind compositor effects such as Blur.

## 0.3.0

### Added
- Persistent Floaters keeps floating windows above tiled windows using KWin's Keep Above, with a settings toggle.

### Changed
- Settings apply immediately after **Apply** or **OK**; the restart note is gone.

### Fixed
- Fullscreen and screen-sized borderless windows no longer create a dedicated desktop on multi-monitor setups; they float in place so the other screens keep their windows.
- A fullscreen window stranded on a leftover dedicated desktop returns to the first desktop on load.

## 0.2.1

### Fixed
- Separate the Exceptions section with header spacing matching Setup Tools and remove its trailing colon.

## 0.2.0

### Added
- Set Shortcuts transfers directional Quick Tile bindings to Custom Quick Tile, with a preview and confirmation.
- Unset Shortcuts restores saved bindings without overwriting later edits.
- Tiling / Layout and Setup Tools sections, extended shortcut help, and a KDE shortcuts cheatsheet.

### Fixed
- KDE authentication prompts remain floating instead of triggering automatic tiling or desktop creation.
- Source builds select Qt 6 correctly on systems without Qt 5.

## 0.1.0

First public release.

- Extend native KWin tiling with automatic placement, swaps, and directional shortcuts.
- Support dynamic layouts, virtual desktops, and layout/padding inheritance.
- Preserve tile slots across maximize and fullscreen transitions.
- Configure application and title-pattern exceptions through a native KDE settings editor.
- Provide concise tooltips with Shift extended help and a project documentation link.
