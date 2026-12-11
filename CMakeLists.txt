cmake_minimum_required(VERSION 3.20)
project(Tilewaffle VERSION 0.4.0 LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_AUTOMOC ON)
set(QT_DEFAULT_MAJOR_VERSION 6)
find_package(ECM 6.0 REQUIRED NO_MODULE)
list(APPEND CMAKE_MODULE_PATH ${ECM_MODULE_PATH})
include(KDEInstallDirs6)
find_package(Qt6 REQUIRED COMPONENTS Widgets UiTools Qml DBus)
find_package(KF6CoreAddons REQUIRED)
find_package(KF6Config REQUIRED)
find_package(KF6ConfigWidgets REQUIRED)
find_package(KF6KCMUtils REQUIRED)
find_package(KF6WidgetsAddons REQUIRED)
add_library(kcm_tilewaffle MODULE config/module.cpp config/exceptionseditor.cpp
    config/tilingshortcuts.cpp config/shortcuttransfer.cpp)
target_link_libraries(kcm_tilewaffle PRIVATE Qt6::Widgets Qt6::UiTools Qt6::Qml Qt6::DBus
    KF6::CoreAddons KF6::ConfigCore KF6::ConfigGui KF6::ConfigWidgets
    KF6::KCMUtils KF6::WidgetsAddons)
install(TARGETS kcm_tilewaffle DESTINATION ${KDE_INSTALL_PLUGINDIR}/kwin/effects/configs)
install(DIRECTORY contents DESTINATION ${KDE_INSTALL_DATADIR}/kwin/scripts/tilewaffle)
# User-prefix plugin directories are not in Qt's default library search path.
# Install metadata pointing to this build's module location for either prefix.
file(READ "${CMAKE_CURRENT_SOURCE_DIR}/metadata.json" PACKAGE_METADATA)
string(JSON PACKAGE_METADATA SET "${PACKAGE_METADATA}" X-KDE-ConfigModule
    "\"${KDE_INSTALL_FULL_PLUGINDIR}/kwin/effects/configs/${CMAKE_SHARED_MODULE_PREFIX}kcm_tilewaffle${CMAKE_SHARED_MODULE_SUFFIX}\"")
file(WRITE "${CMAKE_CURRENT_BINARY_DIR}/metadata.json" "${PACKAGE_METADATA}\n")
install(FILES "${CMAKE_CURRENT_BINARY_DIR}/metadata.json" DESTINATION ${KDE_INSTALL_DATADIR}/kwin/scripts/tilewaffle)
