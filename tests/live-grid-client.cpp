#include <QApplication>
#include <QWidget>
#include <QTimer>
#include <array>
int main(int argc, char **argv) {
    QApplication app(argc, argv);
    app.setApplicationName("tilewaffle-live-check");
    std::array<QWidget, 4> windows;
    for (int i = 0; i < 4; ++i) {
        windows[i].setWindowTitle(QString("Tilewaffle Live Grid %1").arg(i));
        windows[i].resize(500, 400);
        windows[i].show();
    }
    QTimer::singleShot(14000, &app, &QApplication::quit);
    return app.exec();
}
