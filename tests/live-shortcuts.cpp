// SPDX-License-Identifier: GPL-3.0-or-later
// Opt-in transport check. Uses only a temporary component; never writes KWin actions.
#include "../config/tilingshortcuts.cpp"
#include <QApplication>
#include <QUuid>
#include <QTemporaryDir>
#include <QTimer>
#include <cstdio>

int main(int argc, char **argv)
{
    QApplication app(argc, argv);
    const auto component = "tilewaffle-test-" + QUuid::createUuid().toString(QUuid::WithoutBraces);
    QDBusInterface service("org.kde.kglobalaccel", "/kglobalaccel", "org.kde.KGlobalAccel");
    QStringList registered;
    int result = 0;
    try {
        KDEShortcuts kwin;
        const auto live = kwin.snapshot();
        std::printf("Read %lld real KWin actions (read-only).\n", static_cast<long long>(live.size()));
        if (live.size() != 8) throw std::runtime_error("Missing real KWin actions.");
        KDEShortcuts backend(component);
        ShortcutState before;
        for (const auto &action : live.keys()) {
            QDBusReply<void> reply = service.call("doRegister", QStringList{component, action, component, action});
            if (!reply.isValid()) throw std::runtime_error(reply.error().message().toStdString());
            registered.append(action);
            backend.write(action, {});
            before[action] = {};
        }
        const QString source = "Window Quick Tile Left";
        const QKeySequence sequence("Ctrl+Alt+Shift+Meta+F23, Ctrl+Alt+Shift+Meta+F24");
        if (!backend.available(sequence)) throw std::runtime_error("Test key is in use; aborting.");
        backend.write(source, {sequence});
        before[source] = {sequence};
        if (backend.snapshot() != before) throw std::runtime_error("D-Bus sequence round-trip failed.");
        const auto after = customTilingShortcuts(before);
        QTemporaryDir directory;
        if (!directory.isValid()) throw std::runtime_error("Temporary directory unavailable.");
        const auto backupPath = directory.filePath("shortcutsrc");
        {
            KConfig backup(backupPath, KConfig::SimpleConfig);
            saveSnapshot(KConfigGroup(&backup, "Before"), before);
            saveSnapshot(KConfigGroup(&backup, "After"), after);
            if (!backup.sync()) throw std::runtime_error("Backup write failed.");
        }
        {
            KConfig backup(backupPath, KConfig::SimpleConfig);
            if (loadSnapshot(KConfigGroup(&backup, "Before"), before.keys()) != before
                || loadSnapshot(KConfigGroup(&backup, "After"), after.keys()) != after)
                throw std::runtime_error("Persistent backup round-trip failed.");
        }
        bool previewChecked = false;
        QTimer::singleShot(0, [&] {
            auto dialog = qobject_cast<QDialog *>(app.activeModalWidget());
            if (!dialog) return;
            auto table = dialog->findChild<QTableWidget *>();
            previewChecked = table && table->rowCount() == 8 && table->columnCount() == 3;
            dialog->reject();
        });
        if (confirmChanges(nullptr, before, after, false) || !previewChecked || backend.snapshot() != before)
            throw std::runtime_error("Cancelling preview changed shortcuts or preview is incomplete.");
        changeTilingShortcuts(backend, before, after);
        if (backend.snapshot() != after) throw std::runtime_error("Transfer read-back failed.");
        changeTilingShortcuts(backend, after, before);
        if (backend.snapshot() != before) throw std::runtime_error("Undo read-back failed.");
        if (kwin.snapshot() != live) throw std::runtime_error("Real KWin shortcuts changed during the test.");
        std::puts("PASS: live multi-chord transfer and undo in temporary component.");
    } catch (const std::exception &error) {
        std::fprintf(stderr, "%s\n", error.what());
        result = 1;
    }
    for (const auto &action : registered) {
        QDBusReply<bool> reply = service.call("unregister", component, action);
        if (!reply.isValid() || !reply.value()) {
            std::fprintf(stderr, "Could not unregister test action %s\n", qPrintable(action));
            result = 1;
        }
    }
    return result;
}
