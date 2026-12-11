// Temporary integration driver: touches only the test client's windows.
var originalDesktopId = String(workspace.currentDesktop.id);
workspace.createDesktop(workspace.desktops.length, "");
var testDesktopId = String(workspace.desktops[workspace.desktops.length - 1].id);
function desktop(id) {
    return workspace.desktops.filter(function (d) { return String(d.id) === id; })[0];
}
workspace.currentDesktop = desktop(testDesktopId);
// Build an exact four-leaf grid before the test client maps any windows.
var testOutputName = workspace.screens.slice().sort(function (a, b) {
    return b.geometry.width - a.geometry.width;
})[0].name;
(function () {
    var output = workspace.screens.filter(function (o) { return o.name === testOutputName; })[0];
    var root = workspace.rootTile(output, desktop(testDesktopId));
    function leaves(t) {
        if (!t.tiles.length) return [t];
        var result = [];
        t.tiles.forEach(function (c) { result = result.concat(leaves(c)); });
        return result;
    }
    var guard = 0;
    while (root.tiles.length && guard++ < 32) leaves(root)[0].remove();
    root.split(1);
    root.tiles.forEach(function (t) { t.split(2); });
})();
function testWindows() {
    return workspace.windowList().filter(function (w) {
        return String(w.caption).indexOf("Tilewaffle Live Grid ") === 0;
    }).sort(function (a, b) { return String(a.caption).localeCompare(String(b.caption)); });
}
function dump(label) {
    testWindows().forEach(function (w) {
        print("GRIDPROBE " + label + " " + w.caption + " id=" + String(w.internalId)
            + " max=" + w.maximizeMode + " tile=" + !!w.tile
            + " frame=" + JSON.stringify(w.frameGeometry)
            + " desktop=" + (w.desktops[0] ? w.desktops[0].id : "")
            + " active=" + (workspace.activeWindow === w));
    });
}
function watch(w) {
    if (String(w.caption).indexOf("Tilewaffle Live Grid ") !== 0) return;
    w.tileChanged.connect(function () { dump("tileChanged"); });
    w.maximizedAboutToChange.connect(function (mode) { dump("aboutToMax=" + mode); });
    w.maximizedChanged.connect(function () { dump("maxChanged"); });
}
workspace.windowAdded.connect(watch);
workspace.windowRemoved.connect(function (removed) {
    var d = desktop(testDesktopId);
    if (!d) return;
    var remaining = workspace.windowList().some(function (w) {
        return w !== removed && w.desktops.indexOf(d) >= 0;
    });
    if (!remaining) workspace.removeDesktop(d);
});
var phase = 0;
var expectedTileRect = null;
var timer = new QTimer();
timer.interval = 900;
timer.timeout.connect(function () {
    var wins = testWindows();
    if (wins.length !== 4) return;
    ++phase;
    dump("phase=" + phase);
    if (phase === 1) {
        var d = desktop(testDesktopId);
        var output = workspace.screens.filter(function (o) { return o.name === testOutputName; })[0];
        var root = workspace.rootTile(output, d);
        if (!root.tiles.length) root.split(1);
        root.tiles.forEach(function (tile) { if (!tile.tiles.length) tile.split(2); });
        var leaves = [];
        function walk(t) { if (!t.tiles.length) leaves.push(t); else t.tiles.forEach(walk); }
        walk(root);
        wins.forEach(function (w, i) { w.desktops = [d]; w.tile = leaves[i]; });
        workspace.activeWindow = wins[0];
    }
    if (phase === 2) {
        wins[0].tile.resizeByPixels(48, 4);
        expectedTileRect = JSON.stringify(wins[0].tile.absoluteGeometry);
        wins[0].setMaximize(true, true);
    }
    if (phase === 3) wins[0].setMaximize(false, false);
    if (phase === 4 || phase === 6) {
        var restored = wins[0].maximizeMode === 0 && !!wins[0].tile
            && JSON.stringify(wins[0].tile.absoluteGeometry) === expectedTileRect;
        print("GRIDPROBE ASSERT " + (phase === 4 ? "explicit" : "implicit")
            + " restore=" + (restored ? "PASS" : "FAIL"));
    }
    if (phase === 4) wins[0].setMaximize(true, true);
    if (phase === 5) workspace.activeWindow = wins[1];
    if (phase === 6) { wins[0].fullScreen = true; workspace.activeWindow = wins[0]; }
    if (phase === 7) workspace.activeWindow = wins[1];
    if (phase === 8 || phase === 11) {
        var stack = workspace.stackingOrder;
        var gameIndex = stack.indexOf(wins[0]);
        print("GRIDPROBE STACK phase=" + phase + " " + wins.map(function (w) {
            return w.caption + ":index=" + stack.indexOf(w) + ",tile=" + !!w.tile
                + ",full=" + w.fullScreen + ",borderless=" + w.noBorder;
        }).join("; ") + " ALL_ABOVE=" + wins.slice(1).every(function (w) {
            return stack.indexOf(w) > gameIndex;
        }));
    }
    if (phase === 8) {
        wins[0].noBorder = true;
        wins[0].fullScreen = false;
        wins[0].frameGeometry = workspace.clientArea(KWin.FullScreenArea, wins[0]);
        workspace.activeWindow = wins[0];
    }
    if (phase === 10) workspace.activeWindow = wins[1];
    if (phase === 12) {
        print("GRIDPROBE COMPLETE");
        timer.stop();
        workspace.currentDesktop = desktop(originalDesktopId);
    }
});
timer.start();
