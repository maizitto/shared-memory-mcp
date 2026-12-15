import SwiftUI
import AppKit

@main
struct MemoryStudioApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        // The single Studio window is managed explicitly by StudioWindowManager so close/Cmd+W hide it without
        // destroying it or creating duplicates. Settings is an empty scene only to satisfy SwiftUI's App shape.
        Settings { EmptyView() }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    let controller = StudioController()
    private var notifications: StudioNotificationManager!
    private var windowManager: StudioWindowManager!
    private var menuBar: StudioMenuBarController!
    private var statusTimer: Timer?
    private let statusInterval: TimeInterval = 30

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        notifications = StudioNotificationManager()
        windowManager = StudioWindowManager(controller: controller)
        StudioMainMenu.install(
            hideTarget: windowManager,
            hideAction: #selector(StudioWindowManager.hideMainWindow(_:)),
            quitTarget: NSApp,
            quitAction: #selector(NSApplication.terminate(_:))
        )
        menuBar = StudioMenuBarController(controller: controller, notifications: notifications)
        menuBar.onOpen = { [weak self] in self?.windowManager.show(route: nil) }
        menuBar.onRoute = { [weak self] path in self?.windowManager.show(route: path) }
        menuBar.onQuit = { NSApp.terminate(nil) }
        menuBar.onMenuWillOpen = { [weak self] in self?.controller.requestStatus() }
        controller.onReady = { [weak self] _ in self?.controller.requestStatus() }
        controller.onCounts = { [weak self] counts in
            self?.menuBar.updateCounts(counts)
            self?.notifications.observe(counts)
        }
        windowManager.show(route: nil)
        scheduleStatusTimer()
    }

    /// Light periodic refresh over the private ledger pipe (no HTTP, no session keep-alive). Menu open, app
    /// activation and page navigation also request fresh counts.
    private func scheduleStatusTimer() {
        statusTimer?.invalidate()
        let timer = Timer(timeInterval: statusInterval, repeats: true) { [weak self] _ in self?.controller.requestStatus() }
        timer.tolerance = 5
        RunLoop.main.add(timer, forMode: .common)
        statusTimer = timer
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        controller.requestStatus()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        windowManager?.handleReopen(hasVisibleWindows: flag) ?? false
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationWillTerminate(_ notification: Notification) {
        statusTimer?.invalidate()
        controller.shutdown()
    }
}
