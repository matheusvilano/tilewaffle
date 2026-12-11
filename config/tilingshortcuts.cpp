// SPDX-License-Identifier: GPL-3.0-or-later
#include "tilingshortcuts.h"
#include <KConfigGroup>
#include <KSharedConfig>
#include <QDBusArgument>
#include <QDBusInterface>
#include <QDBusMetaType>
#include <QDBusReply>
#include <QDialog>
#include <QDialogButtonBox>
#include <QLabel>
#include <QMessageBox>
#include <QPushButton>
#include <QTableWidget>
#include <QHeaderView>
#include <QVBoxLayout>
#include <algorithm>
#include <stdexcept>

// KGlobalAccel's modern wire format is a(ai): a list of sequences, each
// containing up to four chords. The deprecated ai API loses multi-chord keys.
struct WireSequence { QList<int> chords; };
using WireKeys = QList<WireSequence>;
Q_DECLARE_METATYPE(WireSequence)
Q_DECLARE_METATYPE(WireKeys)
static QDBusArgument &operator<<(QDBusArgument &argument, const WireSequence &key)
{
    argument.beginStructure();
    argument << key.chords;
    argument.endStructure();
    return argument;
}
static const QDBusArgument &operator>>(const QDBusArgument &argument, WireSequence &key)
{
    argument.beginStructure();
    argument >> key.chords;
    argument.endStructure();
    return argument;
}
static WireSequence wireKey(const QKeySequence &key)
{
    WireSequence wire;
    for (int i = 0; i < key.count(); ++i) wire.chords.append(key[i].toCombined());
    return wire;
}

class KDEShortcuts final : public ShortcutBackend
{
    QDBusInterface service{"org.kde.kglobalaccel", "/kglobalaccel",
        "org.kde.KGlobalAccel", QDBusConnection::sessionBus()};
    QString component;
    QStringList identity(const QString &action) { return {component, action, component, action}; }
public:
    explicit KDEShortcuts(const QString &componentName = "kwin") : component(componentName) {
        qDBusRegisterMetaType<WireSequence>();
        qDBusRegisterMetaType<WireKeys>();
        qDBusRegisterMetaType<QList<QStringList>>();
        service.setTimeout(3000);
    }
    ShortcutState snapshot() {
        QDBusReply<QList<QStringList>> reply = service.call("allActionsForComponent",
            QStringList{component, "", "", ""});
        if (!reply.isValid()) throw std::runtime_error(reply.error().message().toStdString());
        QStringList registered;
        for (const auto &id : reply.value()) if (id.size() >= 2) registered.append(id[1]);
        ShortcutState state;
        for (const auto &direction : {"Left", "Right", "Top", "Bottom"}) {
            for (const auto &prefix : {"Window Quick Tile ", "Window Custom Quick Tile "}) {
                const QString action = QString::fromLatin1(prefix) + direction;
                if (!registered.contains(action))
                    throw std::runtime_error("KWin's directional Custom Quick Tile actions are unavailable.");
                state[action] = read(action);
            }
        }
        return state;
    }
    ShortcutKeys read(const QString &action) override {
        QDBusReply<WireKeys> reply = service.call("shortcutKeys", identity(action));
        if (!reply.isValid()) throw std::runtime_error(reply.error().message().toStdString());
        ShortcutKeys keys;
        for (auto wire : reply.value()) {
            if (wire.chords.isEmpty() || wire.chords.first() == 0) continue;
            if (wire.chords.size() > 4) throw std::runtime_error("Unsupported shortcut sequence.");
            while (wire.chords.size() < 4) wire.chords.append(0);
            keys.append(QKeySequence(wire.chords[0], wire.chords[1], wire.chords[2], wire.chords[3]));
        }
        std::sort(keys.begin(), keys.end());
        return keys;
    }
    void write(const QString &action, const ShortcutKeys &keys) override {
        WireKeys wire;
        for (const auto &key : keys) wire.append(wireKey(key));
        QDBusReply<void> reply = service.call("setForeignShortcutKeys",
            identity(action), QVariant::fromValue(wire));
        if (!reply.isValid()) throw std::runtime_error(reply.error().message().toStdString());
    }
    bool available(const QKeySequence &key) override {
        QDBusReply<bool> reply = service.call("globalShortcutAvailable",
            QVariant::fromValue(wireKey(key)), QString());
        if (!reply.isValid()) throw std::runtime_error(reply.error().message().toStdString());
        return reply.value();
    }
};

static QStringList keyNames(const ShortcutKeys &keys, QKeySequence::SequenceFormat format)
{
    QStringList names;
    for (const auto &key : keys) names.append(key.toString(format));
    return names;
}

static void saveSnapshot(KConfigGroup group, const ShortcutState &state)
{
    group.deleteGroup();
    for (auto it = state.cbegin(); it != state.cend(); ++it)
        group.writeEntry(it.key(), keyNames(it.value(), QKeySequence::PortableText));
}

static ShortcutState loadSnapshot(const KConfigGroup &group, const QStringList &actions)
{
    ShortcutState state;
    for (const auto &action : actions) {
        if (!group.hasKey(action)) throw std::runtime_error("The shortcut backup is incomplete.");
        for (const auto &name : group.readEntry(action, QStringList{}))
            state[action].append(QKeySequence(name, QKeySequence::PortableText));
        if (!state.contains(action)) state[action] = {};
    }
    return state;
}

static bool confirmChanges(QWidget *parent, const ShortcutState &before,
                           const ShortcutState &after, bool undo)
{
    QDialog dialog(parent);
    dialog.setWindowTitle(undo ? QObject::tr("Undo custom tiling shortcuts") : QObject::tr("Use custom tiling shortcuts"));
    auto layout = new QVBoxLayout(&dialog);
    auto explanation = new QLabel(QObject::tr(
        "These global KWin shortcuts change immediately and remain changed when Tilewaffle is disabled. "
        "Existing Custom Quick Tile bindings are preserved. Other shortcuts are not changed."), &dialog);
    explanation->setWordWrap(true);
    layout->addWidget(explanation);
    auto table = new QTableWidget(before.size(), 3, &dialog);
    table->setHorizontalHeaderLabels({QObject::tr("KWin action"), QObject::tr("Current"), QObject::tr("After")});
    table->setEditTriggers(QAbstractItemView::NoEditTriggers);
    int row = 0;
    for (auto it = before.cbegin(); it != before.cend(); ++it, ++row) {
        table->setItem(row, 0, new QTableWidgetItem(it.key()));
        for (int col = 1; col <= 2; ++col) {
            const auto names = keyNames(col == 1 ? it.value() : after.value(it.key()), QKeySequence::NativeText);
            table->setItem(row, col, new QTableWidgetItem(names.isEmpty() ? QObject::tr("None") : names.join("; ")));
        }
    }
    table->horizontalHeader()->setSectionResizeMode(QHeaderView::ResizeToContents);
    layout->addWidget(table);
    auto buttons = new QDialogButtonBox(QDialogButtonBox::Ok | QDialogButtonBox::Cancel, &dialog);
    buttons->button(QDialogButtonBox::Ok)->setText(undo ? QObject::tr("Undo") : QObject::tr("Transfer shortcuts"));
    QObject::connect(buttons, &QDialogButtonBox::accepted, &dialog, &QDialog::accept);
    QObject::connect(buttons, &QDialogButtonBox::rejected, &dialog, &QDialog::reject);
    layout->addWidget(buttons);
    dialog.resize(800, 420);
    return dialog.exec() == QDialog::Accepted;
}

void setupTilingShortcuts(QWidget *form)
{
    auto setup = form->findChild<QPushButton *>("customTilingShortcuts");
    auto undo = form->findChild<QPushButton *>("undoTilingShortcuts");
    if (!setup || !undo) return;
    auto config = KSharedConfig::openConfig("tilewaffle-shortcutsrc", KConfig::SimpleConfig);
    undo->setEnabled(config->hasGroup("Before"));
    auto run = [form, undo, config](bool restoring) {
        try {
            KDEShortcuts backend;
            const auto current = backend.snapshot();
            config->reparseConfiguration();
            ShortcutState before = current;
            ShortcutState after;
            if (restoring) {
                before = loadSnapshot(KConfigGroup(config, "After"), current.keys());
                after = loadSnapshot(KConfigGroup(config, "Before"), current.keys());
                if (current != before)
                    throw std::runtime_error("These shortcuts were edited after setup. Undo will not overwrite those edits. Use System Settings → Shortcuts to adjust them.");
            } else {
                after = customTilingShortcuts(before);
            }
            if (before == after) {
                QMessageBox::information(form, QObject::tr("Tiling shortcuts"),
                    QObject::tr("There are no directional Quick Tile bindings to transfer. Assign shortcuts in System Settings → Shortcuts if needed."));
                return;
            }
            if (!confirmChanges(form, before, after, restoring)) return;
            if (!restoring) {
                saveSnapshot(KConfigGroup(config, "Before"), before);
                saveSnapshot(KConfigGroup(config, "After"), after);
                if (!config->sync()) throw std::runtime_error("Could not save the shortcut backup. No shortcuts were changed.");
                undo->setEnabled(true);
            }
            changeTilingShortcuts(backend, before, after);
            if (restoring) {
                config->deleteGroup("Before");
                config->deleteGroup("After");
                config->sync();
                undo->setEnabled(false);
            }
            QMessageBox::information(form, QObject::tr("Tiling shortcuts"),
                restoring ? QObject::tr("Previous shortcuts restored.") : QObject::tr("Custom tiling shortcuts are active. You can undo this change here."));
        } catch (const std::exception &error) {
            QMessageBox::warning(form, QObject::tr("Tiling shortcuts"), QString::fromUtf8(error.what()));
        }
    };
    QObject::connect(setup, &QPushButton::clicked, form, [run] { run(false); });
    QObject::connect(undo, &QPushButton::clicked, form, [run] { run(true); });
}
