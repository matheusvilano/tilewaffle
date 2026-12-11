cmake_minimum_required(VERSION 3.16)
project(TilewaffleConfigTests LANGUAGES CXX)
set(QT_DEFAULT_MAJOR_VERSION 6)

find_package(Qt6 REQUIRED COMPONENTS Widgets UiTools Qml Test DBus)
find_package(KF6Config REQUIRED)
find_package(KF6ConfigWidgets REQUIRED)
find_package(KF6WidgetsAddons REQUIRED)

add_executable(config-dialog config-dialog.cpp ../config/exceptionseditor.cpp)
target_link_libraries(config-dialog PRIVATE Qt6::Widgets Qt6::UiTools Qt6::Qml Qt6::Test
    KF6::ConfigCore KF6::ConfigGui KF6::ConfigWidgets KF6::WidgetsAddons)
enable_testing()
add_test(NAME config-dialog COMMAND config-dialog "${CMAKE_CURRENT_SOURCE_DIR}/..")
set_tests_properties(config-dialog PROPERTIES ENVIRONMENT "QT_QPA_PLATFORM=offscreen")

add_executable(tiling-shortcuts tiling-shortcuts.cpp ../config/shortcuttransfer.cpp)
target_link_libraries(tiling-shortcuts PRIVATE Qt6::Gui)
add_test(NAME tiling-shortcuts COMMAND tiling-shortcuts)

# Run explicitly in a KDE session; not part of headless package checks.
add_executable(live-shortcuts EXCLUDE_FROM_ALL live-shortcuts.cpp ../config/shortcuttransfer.cpp)
target_link_libraries(live-shortcuts PRIVATE Qt6::Widgets Qt6::DBus KF6::ConfigCore)
