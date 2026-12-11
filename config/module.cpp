// SPDX-License-Identifier: GPL-3.0-or-later
#include "exceptionseditor.h"
#include "tilingshortcuts.h"
#include <KCModule>
#include <KConfigGroup>
#include <KConfigLoader>
#include <KEditListWidget>
#include <KPluginFactory>
#include <KSharedConfig>
#include <QFile>
#include <QDBusConnection>
#include <QDBusMessage>
#include <QDBusPendingCall>
#include <QLabel>
#include <QStandardPaths>
#include <QUiLoader>
#include <QVBoxLayout>

class TilewaffleConfig : public KCModule
{
    Q_OBJECT
public:
    void save() override
    {
        KCModule::save();
        // Script reload alone does not refresh KWin's shared kwinrc cache.
        auto message = QDBusMessage::createMethodCall(
            "org.kde.KWin", "/KWin", "org.kde.KWin", "reconfigure");
        QDBusConnection::sessionBus().asyncCall(message);
    }

    TilewaffleConfig(QObject *parent, const KPluginMetaData &data)
        : KCModule(qobject_cast<QWidget *>(parent), data)
    {
        auto layout = new QVBoxLayout(widget());
        const auto root = QStandardPaths::locate(QStandardPaths::GenericDataLocation,
            "kwin/scripts/tilewaffle/", QStandardPaths::LocateDirectory);
        QFile ui(root + "contents/ui/config.ui");
        QUiLoader loader;
        if (root.isEmpty() || !ui.open(QIODevice::ReadOnly)) {
            layout->addWidget(new QLabel(tr("Tilewaffle settings files are missing."), widget()));
            return;
        }
        auto form = loader.load(&ui, widget());
        if (!form) {
            layout->addWidget(new QLabel(loader.errorString(), widget()));
            return;
        }
        layout->addWidget(form);
        auto exceptions = form->findChild<KEditListWidget *>("kcfg_exceptions");
        if (exceptions) setupExceptionsEditor(exceptions);
        setupTilingShortcuts(form);
        QFile xml(root + "contents/config/main.xml");
        auto schema = new KConfigLoader(
            KConfigGroup(KSharedConfig::openConfig("kwinrc"), "Script-tilewaffle"), &xml, this);
        addConfig(schema, form);
    }
};

K_PLUGIN_CLASS_WITH_JSON(TilewaffleConfig, "module.json")
#include "module.moc"
