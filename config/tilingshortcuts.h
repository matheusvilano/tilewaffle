// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <QKeySequence>
#include <QMap>
#include <QString>

class QWidget;
using ShortcutKeys = QList<QKeySequence>;
using ShortcutState = QMap<QString, ShortcutKeys>;

class ShortcutBackend
{
public:
    virtual ~ShortcutBackend() = default;
    virtual ShortcutKeys read(const QString &action) = 0;
    virtual void write(const QString &action, const ShortcutKeys &keys) = 0;
    virtual bool available(const QKeySequence &key) = 0;
};

ShortcutState customTilingShortcuts(const ShortcutState &before);
void changeTilingShortcuts(ShortcutBackend &backend, const ShortcutState &before,
                          const ShortcutState &after);
void setupTilingShortcuts(QWidget *form);
