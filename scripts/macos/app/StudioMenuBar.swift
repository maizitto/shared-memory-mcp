import AppKit

/// Original template status icon derived from the Memory Studio app icon: three stacked ink bars (two full, one
/// shorter) with the small dot in the empty upper-right area. Monochrome and `isTemplate = true`, so macOS adapts
/// it to light/dark menu bars automatically. No orange is used in the template; the accent stays in the Studio UI.
enum StudioMenuIcon {
    static func makeTemplateImage() -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: false) { _ in
            NSColor.black.setFill()
            let left: CGFloat = 3.2
            let barHeight: CGFloat = 2.2
            let widths: [CGFloat] = [7.2, 5.2, 3.2]
            let ys: [CGFloat] = [11.8, 8.4, 5.0]
            for index in 0..<3 {
                let bar = NSRect(x: left, y: ys[index], width: widths[index], height: barHeight)
                NSBezierPath(roundedRect: bar, xRadius: barHeight / 2, yRadius: barHeight / 2).fill()
            }
            let dotSize: CGFloat = 2.2
            let dot = NSRect(x: 12.4, y: 11.8, width: dotSize, height: dotSize)
            NSBezierPath(ovalIn: dot).fill()
            return true
        }
        image.isTemplate = true
        return image
    }
}

/// Native menu bar item for Memory Studio. Shows real ledger counts, opens the single Studio window or a specific
/// section, exposes the explicit notification opt-in, and quits the app. It never uses HTTP or an MCP stdio server.
final class StudioMenuBarController: NSObject, NSMenuDelegate {
    let statusItem: NSStatusItem
    let menu: NSMenu

    var onOpen: (() -> Void)?
    var onRoute: ((String) -> Void)?
    var onQuit: (() -> Void)?
    var onMenuWillOpen: (() -> Void)?

    private let statusBar: NSStatusBar
    private let notifications: StudioNotificationManager
    private var countsItem: NSMenuItem!
    private var reviewItem: NSMenuItem!
    private var healthItem: NSMenuItem!
    private var settingsItem: NSMenuItem!
    private var notifyItem: NSMenuItem!

    init(controller: StudioController, notifications: StudioNotificationManager, statusBar: NSStatusBar = .system) {
        self.statusBar = statusBar
        self.notifications = notifications
        self.statusItem = statusBar.statusItem(withLength: NSStatusItem.squareLength)
        self.menu = NSMenu()
        super.init()

        menu.autoenablesItems = false
        menu.delegate = self

        countsItem = NSMenuItem(title: Self.countsTitle(facts: 0, pending: 0), action: nil, keyEquivalent: "")
        countsItem.isEnabled = false
        menu.addItem(countsItem)
        menu.addItem(.separator())

        let openItem = NSMenuItem(title: "Open Memory Studio", action: #selector(openStudioAction(_:)), keyEquivalent: "o")
        openItem.keyEquivalentModifierMask = [.command]
        openItem.target = self
        openItem.isEnabled = true
        menu.addItem(openItem)

        reviewItem = NSMenuItem(title: "Review proposals (Inbox)", action: #selector(reviewAction(_:)), keyEquivalent: "")
        reviewItem.target = self
        reviewItem.isEnabled = true
        menu.addItem(reviewItem)

        healthItem = NSMenuItem(title: "Memory health", action: #selector(healthAction(_:)), keyEquivalent: "")
        healthItem.target = self
        healthItem.isEnabled = true
        menu.addItem(healthItem)

        settingsItem = NSMenuItem(title: "Settings", action: #selector(settingsAction(_:)), keyEquivalent: ",")
        settingsItem.keyEquivalentModifierMask = [.command]
        settingsItem.target = self
        settingsItem.isEnabled = true
        menu.addItem(settingsItem)

        menu.addItem(.separator())
        notifyItem = NSMenuItem(title: "Notify Me About New Proposals", action: #selector(toggleNotificationsAction(_:)), keyEquivalent: "")
        notifyItem.target = self
        notifyItem.isEnabled = true
        notifyItem.toolTip = "Asks macOS for notification permission only when you turn this on. Notifications never include fact text."
        menu.addItem(notifyItem)
        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "Quit", action: #selector(quitAction(_:)), keyEquivalent: "q")
        quitItem.keyEquivalentModifierMask = [.command]
        quitItem.target = self
        quitItem.isEnabled = true
        menu.addItem(quitItem)

        statusItem.menu = menu
        if let button = statusItem.button {
            let image = StudioMenuIcon.makeTemplateImage()
            image.isTemplate = true
            button.image = image
            button.image?.isTemplate = true
            button.toolTip = "Memory Studio"
            button.setAccessibilityLabel("Memory Studio")
        }
        notifications.onStateChange = { [weak self] in self?.refreshNotificationState() }
        if let counts = controller.counts { updateCounts(counts) }
        refreshNotificationState()
    }

    deinit {
        notifications.onStateChange = nil
        statusBar.removeStatusItem(statusItem)
    }

    static func countsTitle(facts: Int, pending: Int) -> String {
        "Facts: \(facts) · Pending proposals: \(pending)"
    }

    /// Real counts read from the local ledger by the helper; menu shows facts and pending proposals, no content.
    func updateCounts(_ counts: StudioCounts) {
        countsItem.title = Self.countsTitle(facts: counts.facts, pending: counts.pending)
        let tooltip = "Memory Studio — \(counts.facts) fact(s), \(counts.pending) pending proposal(s)"
        statusItem.button?.toolTip = tooltip
        statusItem.button?.setAccessibilityLabel(tooltip)
    }

    func refreshNotificationState() {
        notifyItem.state = notifications.isOptedIn ? .on : .off
    }

    func menuWillOpen(_ menu: NSMenu) {
        refreshNotificationState()
        onMenuWillOpen?()
    }

    @objc func openStudioAction(_ sender: Any?) { onOpen?() }
    @objc func reviewAction(_ sender: Any?) { onRoute?("/inbox") }
    @objc func healthAction(_ sender: Any?) { onRoute?("/health") }
    @objc func settingsAction(_ sender: Any?) { onRoute?("/settings") }

    @objc func toggleNotificationsAction(_ sender: Any?) {
        notifications.setOptIn(!notifications.isOptedIn) { [weak self] _ in self?.refreshNotificationState() }
    }

    @objc func quitAction(_ sender: Any?) { onQuit?() }
}
