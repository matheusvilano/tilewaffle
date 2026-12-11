// SPDX-License-Identifier: GPL-3.0-or-later
#include "tilingshortcuts.h"
#include <stdexcept>
#include <algorithm>

ShortcutState customTilingShortcuts(const ShortcutState &before)
{
    auto after = before;
    for (auto it = before.cbegin(); it != before.cend(); ++it) {
        if (!it.key().startsWith("Window Quick Tile ")) continue;
        const auto target = QString(it.key()).replace("Window Quick Tile ", "Window Custom Quick Tile ");
        if (!before.contains(target)) throw std::runtime_error("Custom Quick Tile action is unavailable.");
        for (const auto &key : it.value()) {
            if (!after[target].contains(key)) after[target].append(key);
        }
        std::sort(after[target].begin(), after[target].end());
        after[it.key()].clear();
    }
    return after;
}

void changeTilingShortcuts(ShortcutBackend &backend, const ShortcutState &before,
                          const ShortcutState &after)
{
    QStringList changed;
    if (before.keys() != after.keys()) throw std::runtime_error("Invalid shortcut snapshot.");
    for (auto it = before.cbegin(); it != before.cend(); ++it) {
        if (backend.read(it.key()) != it.value())
            throw std::runtime_error("Shortcuts have changed since this preview or setup. No changes were made. Reopen setup, or use System Settings → Shortcuts.");
        if (it.value() != after.value(it.key())) changed.append(it.key());
    }
    auto assign = [&](const ShortcutState &state) {
        for (const auto &action : changed) {
            for (const auto &key : state.value(action)) {
                if (!backend.available(key))
                    throw std::runtime_error("A shortcut is already in use. Resolve the conflict in System Settings → Shortcuts.");
            }
            backend.write(action, state.value(action));
            if (backend.read(action) != state.value(action))
                throw std::runtime_error("KDE did not accept the requested shortcuts.");
        }
    };
    try {
        for (const auto &action : changed) backend.write(action, {});
        assign(after);
    } catch (const std::exception &error) {
        const auto message = std::string(error.what());
        try {
            for (const auto &action : changed) backend.write(action, {});
            assign(before);
        } catch (...) {
            throw std::runtime_error(message + "\nRestoring the previous bindings also failed. Check System Settings → Shortcuts before retrying; the saved backup is retained.");
        }
        throw std::runtime_error(message + "\nPrevious bindings were restored.");
    }
}
