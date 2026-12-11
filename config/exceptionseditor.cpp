// SPDX-License-Identifier: GPL-3.0-or-later
#include "exceptionseditor.h"
#include <KEditListWidget>
#include <QFileDialog>
#include <QHBoxLayout>
#include <QIcon>
#include <QJSEngine>
#include <QKeyEvent>
#include <QLabel>
#include <QLineEdit>
#include <QListView>
#include <QPushButton>
#include <QStandardPaths>
#include <QVBoxLayout>

// Return adds an entry without also activating the settings dialog's default OK.
class ExceptionInput : public QLineEdit
{
public:
    using QLineEdit::QLineEdit;
protected:
    void keyPressEvent(QKeyEvent *event) override
    {
        if (event->key() == Qt::Key_Return || event->key() == Qt::Key_Enter) {
            Q_EMIT returnPressed();
            event->accept();
            return;
        }
        QLineEdit::keyPressEvent(event);
    }
};

class ExceptionListKeys : public QObject
{
public:
    ExceptionListKeys(QListView *view, QPushButton *remove)
        : QObject(view), m_view(view), m_remove(remove)
    {
        view->installEventFilter(this);
    }
protected:
    bool eventFilter(QObject *object, QEvent *event) override
    {
        if (event->type() == QEvent::KeyPress
            && static_cast<QKeyEvent *>(event)->key() == Qt::Key_Delete) {
            if (m_view->selectionModel()->hasSelection()) m_remove->click();
            return true;
        }
        return QObject::eventFilter(object, event);
    }
private:
    QListView *m_view;
    QPushButton *m_remove;
};

QString exceptionError(const QString &text)
{
    const QString entry = text.trimmed();
    if (!entry.startsWith('/') || entry.endsWith(".desktop", Qt::CaseInsensitive)) return {};
    const int end = entry.lastIndexOf('/');
    const QString flags = entry.mid(end + 1);
    if (end < 1 || (!flags.isEmpty() && flags != "i"))
        return QObject::tr("Use /pattern/ or /pattern/i for window titles.");
    QJSEngine engine;
    auto regex = engine.globalObject().property("RegExp").callAsConstructor(
        {QJSValue(entry.mid(1, end - 1)), QJSValue(flags)});
    return regex.isError() ? QObject::tr("Invalid regular expression: %1").arg(regex.toString()) : QString();
}

void setupExceptionsEditor(KEditListWidget *list)
{
    auto editor = new QWidget(list);
    auto layout = new QVBoxLayout(editor);
    layout->setContentsMargins(0, 0, 0, 0);
    auto row = new QHBoxLayout;
    auto input = new ExceptionInput(editor);
    input->setObjectName("exceptionInput");
    input->setAccessibleName(QObject::tr("Application or window-title pattern"));
    input->setPlaceholderText(QObject::tr("Application ID, .desktop path, or /pattern/"));
    // Inherit the list's tooltip, including KConfig's extended help (Shift).
    auto browse = new QPushButton(QIcon::fromTheme("folder-open"), QString(), editor);
    browse->setObjectName("exceptionBrowse");
    browse->setAccessibleName(QObject::tr("Browse applications"));
    browse->setToolTip(QObject::tr("Choose an application’s .desktop file."));
    row->addWidget(input);
    row->addWidget(browse);
    auto add = new QPushButton("+", editor);
    add->setObjectName("exceptionAdd");
    add->setAccessibleName(QObject::tr("Add exception"));
    add->setToolTip(QObject::tr("Add exception"));
    row->addWidget(add);
    layout->addLayout(row);
    auto error = new QLabel(editor);
    error->setObjectName("exceptionError");
    error->setWordWrap(true);
    error->hide();
    layout->addWidget(error);
    list->setCustomEditor(KEditListWidget::CustomEditor(editor, input));
    list->setButtons(KEditListWidget::Remove);
    auto remove = list->removeButton();
    remove->setObjectName("exceptionRemove");
    remove->setText(QString::fromUtf8("−"));
    remove->setIcon(QIcon());
    remove->setAccessibleName(QObject::tr("Remove selected exceptions"));
    remove->setToolTip(QObject::tr("Remove selected exceptions"));
    row->addWidget(remove);
    auto view = list->listView();
    view->setEditTriggers(QAbstractItemView::NoEditTriggers);
    new ExceptionListKeys(view, remove);
    // Keep the three actions square rather than reserving text-button widths.
    const int buttonSize = input->sizeHint().height();
    for (auto button : {browse, add, remove}) {
        button->setFixedSize(buttonSize, buttonSize);
        button->setAutoDefault(false);
    }
    list->setCheckAtEntering(true);
    // The stock filter consumes Return for its own Add button.
    input->removeEventFilter(list);
    QObject::disconnect(input, &QLineEdit::returnPressed, list, nullptr);
    const auto update = [error, add, input, list] {
        const QString text = input->text().trimmed();
        const auto message = exceptionError(text);
        error->setText(message);
        error->setVisible(!message.isEmpty());
        add->setEnabled(!text.isEmpty() && message.isEmpty() && !list->items().contains(text));
    };
    QObject::connect(input, &QLineEdit::textChanged, editor, update);
    QObject::connect(list, &KEditListWidget::changed, editor, update);
    const auto append = [list, input] {
        const auto text = input->text().trimmed();
        if (text.isEmpty() || !exceptionError(text).isEmpty() || list->items().contains(text)) return;
        list->insertItem(text);
        Q_EMIT list->changed();
        input->clear();
    };
    QObject::connect(add, &QPushButton::clicked, editor, append);
    QObject::connect(input, &QLineEdit::returnPressed, editor, append);
    update();
    QObject::connect(browse, &QPushButton::clicked, editor, [editor, input] {
        const auto file = QFileDialog::getOpenFileName(editor, QObject::tr("Choose Application"),
            QStandardPaths::writableLocation(QStandardPaths::ApplicationsLocation),
            QObject::tr("Applications (*.desktop)"));
        if (!file.isEmpty()) {
            input->setText(file);
            input->setFocus();
        }
    });
}
