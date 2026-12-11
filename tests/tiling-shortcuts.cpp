// SPDX-License-Identifier: GPL-3.0-or-later
#include "../config/tilingshortcuts.h"
#include <QCoreApplication>
#include <cstdio>
#include <stdexcept>

class FakeBackend : public ShortcutBackend
{
public:
    ShortcutState state;
    QKeySequence blocked;
    QString failOnce;
    ShortcutKeys read(const QString &action) override { return state.value(action); }
    void write(const QString &action, const ShortcutKeys &keys) override {
        if (action == failOnce && !keys.isEmpty()) {
            failOnce.clear();
            throw std::runtime_error("service failure");
        }
        state[action] = keys;
    }
    bool available(const QKeySequence &key) override {
        if (key == blocked) { blocked = {}; return false; }
        for (const auto &keys : state) if (keys.contains(key)) return false;
        return true;
    }
};

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    const QString source = "Window Quick Tile Left";
    const QString target = "Window Custom Quick Tile Left";
    const ShortcutState before{{source, {QKeySequence("Meta+Left"), QKeySequence("Ctrl+K, Ctrl+L")}},
        {target, {QKeySequence("Meta+Alt+Left")}},
        {"Window Quick Tile Right", {}}, {"Window Custom Quick Tile Right", {}}};
    const auto after = customTilingShortcuts(before);
    int failed = 0;
    auto check = [&](bool ok, const char *name) {
        std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
        if (!ok) ++failed;
    };
    check(after.value(source).isEmpty() && after.value(target).size() == 3
        && after.value(target).contains(QKeySequence("Ctrl+K, Ctrl+L")),
        "transfer preserves destination bindings and multi-chord sequences");
    check(customTilingShortcuts(after) == after, "transfer is idempotent");
    FakeBackend backend;
    backend.state = before;
    changeTilingShortcuts(backend, before, after);
    check(backend.state == after, "transfer releases source before assigning destination");
    changeTilingShortcuts(backend, after, before);
    check(backend.state == before, "undo restores exact bindings");
    backend.state[target] = {QKeySequence("Meta+F9")};
    const auto edited = backend.state;
    try { changeTilingShortcuts(backend, before, after); } catch (const std::exception &) {}
    check(backend.state == edited, "stale preview preserves later user changes");
    backend.state = before;
    backend.blocked = QKeySequence("Meta+Left");
    try { changeTilingShortcuts(backend, before, after); } catch (const std::exception &) {}
    check(backend.state == before, "conflict rolls back without stealing another shortcut");
    backend.blocked = {};
    backend.failOnce = target;
    try { changeTilingShortcuts(backend, before, after); } catch (const std::exception &) {}
    check(backend.state == before, "service failure restores original assignments");
    return failed ? 1 : 0;
}
