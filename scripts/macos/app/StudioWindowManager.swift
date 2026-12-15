import AppKit
import SwiftUI

/// Window that also handles Cmd+W directly, so hiding works even if macOS/SwiftUI replaces the main menu.
final class StudioWindow: NSWindow {
    var onCommandW: (() -> Void)?

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection([.command, .option, .control, .shift])
        if event.type == .keyDown, flags == [.command], event.charactersIgnoringModifiers?.lowercased() == "w" {
            onCommandW?()
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}

/// Owns the single Memory Studio window. Closing (red button or Cmd+W) only hides it: the app, its menu bar item
/// and the private ledger helper stay alive. Reopening from the Dock or the menu shows the same window instance,
/// never a duplicate; if the Studio HTTP session ended after idle, the controller starts a fresh local session.
final class StudioWindowManager: NSObject, NSWindowDelegate {
    let controller: StudioController
    private(set) var window: NSWindow?

    init(controller: StudioController) {
        self.controller = controller
        super.init()
    }

    func ensureWindow() -> NSWindow {
        if let window { return window }
        let hosting = NSHostingView(rootView: StudioRootView(controller: controller))
        let created = StudioWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1180, height: 820),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        created.title = "Memory Studio"
        created.contentView = hosting
        created.minSize = NSSize(width: 760, height: 560)
        created.isReleasedWhenClosed = false
        created.delegate = self
        created.onCommandW = { [weak self] in self?.hideWindow() }
        created.center()
        window = created
        return created
    }

    func show(route: String? = nil) {
        let target = ensureWindow()
        if target.isMiniaturized { target.deminiaturize(nil) }
        target.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        controller.openStudio(route: route)
    }

    func hideWindow() {
        window?.orderOut(nil)
    }

    @objc func hideMainWindow(_ sender: Any?) {
        hideWindow()
    }

    /// Red close button and Cmd+W hide instead of closing/destroying the window or quitting the app.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        hideWindow()
        return false
    }

    /// Dock click / application reopen: show the existing window (or create it once) and reuse/restart Studio.
    func handleReopen(hasVisibleWindows: Bool) -> Bool {
        show(route: nil)
        return true
    }
}
