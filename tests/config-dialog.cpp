#include <QApplication>
#include <QFile>
#include <QTemporaryDir>
#include <QDir>
#include <QHelpEvent>
#include <QToolTip>
#include <QUiLoader>
#include <QCheckBox>
#include <KConfigGroup>
#include <KSharedConfig>
#include <KConfigLoader>
#include <KConfigDialogManager>
#include <cstdio>
#include <memory>
#include "../config/exceptionseditor.h"
#include <KEditListWidget>
#include <QLineEdit>
#include <QListView>
#include <QPushButton>
#include <QTest>
#include <QFileDialog>
#include <QTimer>
int main(int argc, char **argv) {
    QApplication::setAttribute(Qt::AA_DontUseNativeDialogs);
    QApplication app(argc, argv);
    const QDir root(argc > 1 ? QString::fromLocal8Bit(argv[1]) : QDir::currentPath());
    QTemporaryDir dir;
    if (!dir.isValid()) return 2;
    auto config = KSharedConfig::openConfig(dir.filePath("kwinrc"), KConfig::SimpleConfig);
    KConfigGroup group(config, "Script-tilewaffle");
    KConfigGroup probe(config, "Probe");
    probe.writeEntry("list", QStringList{"/a,b/", "/foo\\d+/", "/a\\\\b/"});
    if (probe.readEntry("list", QString()) != QString::fromLatin1("/a\\,b/,/foo\\\\d+/,/a\\\\\\\\b/")) return 4;
    group.writeEntry("exceptions", QStringList{"Spectacle"});
    group.writeEntry("autoTiling", false);
    config->sync();
    QFile xml(root.filePath("contents/config/main.xml"));
    KConfigLoader schema(group, &xml);
    schema.load();
    QUiLoader loader;
    QFile ui(root.filePath("contents/ui/config.ui"));
    if (!ui.open(QIODevice::ReadOnly)) return 2;
    std::unique_ptr<QWidget> form(loader.load(&ui));
    if (!form) return 3;
    auto list = form->findChild<KEditListWidget *>("kcfg_exceptions");
    setupExceptionsEditor(list);
    KConfigDialogManager manager(form.get(), &schema);
    manager.updateWidgets();
    auto exceptions = form->findChild<QWidget *>("kcfg_exceptions");
    auto autoTile = form->findChild<QCheckBox *>("kcfg_autoTiling");
    auto items = exceptions->property("items").toStringList();
    std::printf("loaded exceptions=%s autoTiling=%d tooltip=%s\n",
        qPrintable(items.join(",")), autoTile->isChecked(), qPrintable(autoTile->toolTip()));
    bool ok = items == QStringList{"Spectacle"} && !autoTile->isChecked() && !autoTile->toolTip().isEmpty();
    auto inheritance = form->findChild<QCheckBox *>("kcfg_layoutInheritance");
    ok = ok && inheritance && inheritance->isChecked() && inheritance->isEnabled()
        && !inheritance->toolTip().isEmpty();
    inheritance->setChecked(false);
    auto input = form->findChild<QLineEdit *>("exceptionInput");
    auto add = form->findChild<QPushButton *>("exceptionAdd");
    input->setText("/[broken/");
    ok = ok && !add->isEnabled();
    QTest::keyClick(input, Qt::Key_Return);
    ok = ok && list->items() == QStringList{"Spectacle"};
    input->setText("/^Private — Browser$/i");
    add->click();
    input->setText("/usr/share/applications/org.kde.spectacle.desktop");
    QTest::keyClick(input, Qt::Key_Return);
    ok = ok && list->items() == QStringList{"Spectacle", "/^Private — Browser$/i",
        "/usr/share/applications/org.kde.spectacle.desktop"} && manager.hasChanged();
    ok = ok && !exceptionError("/foo/g").isEmpty()
        && !exceptionError("/unclosed").isEmpty()
        && exceptionError("/foo\\/bar/i").isEmpty();
    const auto mixed = list->items();
    manager.updateSettings();
    schema.save();
    config->reparseConfiguration();
    ok = ok && group.readEntry("exceptions", QStringList{}) == mixed;
    ok = ok && !group.readEntry("layoutInheritance", true);
    manager.updateWidgets();
    ok = ok && list->items() == mixed;
    QFile desktop(dir.filePath("org.example.App.desktop"));
    ok = ok && desktop.open(QIODevice::WriteOnly);
    desktop.write("[Desktop Entry]\nType=Application\nName=Example\nExec=true\n");
    desktop.close();
    bool selected = false;
    QTimer::singleShot(100, form.get(), [&] {
        for (auto widget : QApplication::topLevelWidgets()) {
            if (auto picker = qobject_cast<QFileDialog *>(widget)) {
                picker->setOption(QFileDialog::DontUseNativeDialog);
                picker->setDirectory(dir.path());
                picker->selectFile("org.example.App.desktop");
                selected = true;
                QTimer::singleShot(200, picker, [picker] {
                    auto filename = picker->findChild<QLineEdit *>("fileNameEdit");
                    if (filename) filename->setText("org.example.App.desktop");
                    QMetaObject::invokeMethod(picker, "accept");
                });
            }
        }
    });
    QTimer::singleShot(3000, form.get(), [] {
        for (auto widget : QApplication::topLevelWidgets()) {
            if (auto picker = qobject_cast<QFileDialog *>(widget)) picker->reject();
        }
    });
    form->findChild<QPushButton *>("exceptionBrowse")->click();
    ok = ok && selected && input->text() == desktop.fileName() && list->items() == mixed;
    add->click();
    ok = ok && list->items().contains(desktop.fileName());
    form->show();
    form->activateWindow();
    QApplication::processEvents();
    auto view = list->listView();
    view->setFocus();
    QApplication::processEvents();
    view->setCurrentIndex(view->model()->index(0, 0));
    QTest::keyClick(view, Qt::Key_F2);
    ok = ok && view->editTriggers() == QAbstractItemView::NoEditTriggers
        && view->findChildren<QLineEdit *>().isEmpty();
    QTest::keyClick(view, Qt::Key_Delete);
    ok = ok && !list->items().contains("Spectacle") && manager.hasChanged();
    view->clearSelection();
    const auto remaining = list->items();
    QTest::keyClick(view, Qt::Key_Delete);
    ok = ok && list->items() == remaining;
    input->setFocus();
    input->setText("abc");
    input->setCursorPosition(0);
    QTest::keyClick(input, Qt::Key_Delete);
    ok = ok && input->text() == "bc" && list->items() == remaining;
    // Both hover targets must resolve to the list's KConfig-managed help.
    class TooltipEvents : public QObject {
    public:
        int count = 0;
        bool eventFilter(QObject *, QEvent *event) override {
            if (event->type() == QEvent::ToolTip) ++count;
            return false;
        }
    } tooltipEvents;
    list->installEventFilter(&tooltipEvents);
    QString exceptionTooltip;
    for (QWidget *target : {view->viewport(), static_cast<QWidget *>(input)}) {
        QToolTip::hideText();
        const int previousEvents = tooltipEvents.count;
        const QPoint point(8, 8);
        QHelpEvent hover(QEvent::ToolTip, point, target->mapToGlobal(point));
        QApplication::sendEvent(target, &hover);
        ok = ok && tooltipEvents.count == previousEvents + 1;
        ok = ok && QToolTip::isVisible() && !QToolTip::text().isEmpty();
        if (exceptionTooltip.isEmpty()) exceptionTooltip = QToolTip::text();
        else ok = ok && QToolTip::text() == exceptionTooltip;
    }
    ok = ok && !list->whatsThis().isEmpty();
    ok = ok && form->findChild<QCheckBox *>("kcfg_persistentFloaters");
    auto shortcutSetup = form->findChild<QPushButton *>("customTilingShortcuts");
    auto shortcutUndo = form->findChild<QPushButton *>("undoTilingShortcuts");
    ok = ok && shortcutSetup && shortcutUndo && shortcutSetup->isEnabled()
        && !shortcutSetup->toolTip().isEmpty()
        && shortcutSetup->whatsThis().contains("break Tilewaffle")
        && shortcutSetup->whatsThis().contains("Custom Quick Tile")
        && !shortcutUndo->toolTip().isEmpty() && !shortcutUndo->whatsThis().isEmpty();
    if (shortcutSetup) {
        QHelpEvent hover(QEvent::ToolTip, QPoint(8, 8), shortcutSetup->mapToGlobal(QPoint(8, 8)));
        QApplication::sendEvent(shortcutSetup, &hover);
        ok = ok && QToolTip::text() == shortcutSetup->toolTip();
    }
    for (auto box : form->findChildren<QCheckBox *>()) {
        // Both the indicator and label resolve to the checkbox's tooltip.
        for (const QPoint point : {QPoint(8, box->height()/2), QPoint(40, box->height()/2)}) {
            QHelpEvent hover(QEvent::ToolTip, point, box->mapToGlobal(point));
            QApplication::sendEvent(box, &hover);
            ok = ok && !box->toolTip().isEmpty() && QToolTip::isVisible()
                && QToolTip::text() == box->toolTip();
        }
    }
    exceptions->setProperty("items", QStringList{"org.kde.spectacle"});
    manager.updateSettings();
    schema.save();
    config->reparseConfiguration();
    items = group.readEntry("exceptions", QStringList{});
    std::printf("saved exceptions=%s\n", qPrintable(items.join(",")));
    ok = ok && items == QStringList{"org.kde.spectacle"};
    schema.setDefaults();
    manager.updateWidgets();
    ok = ok && list->items() == QStringList{"org.kde.spectacle", "org.flameshot.Flameshot"};
    std::printf("Config round-trip and tooltip events: %s\n", ok ? "PASS" : "FAIL");
    return ok ? 0 : 1;
}
