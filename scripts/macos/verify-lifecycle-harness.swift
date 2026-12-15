import AppKit
import SwiftUI
import WebKit
import Darwin
import Foundation

/// Out-of-bundle native lifecycle verification for the real app sources: menu bar icon/menu/counts/actions,
/// explicit notification opt-in and deduplication, single-window hide on red close/Cmd+W, Dock reopen, idle
/// session stop + restart without exiting the helper, and clean shutdown of only this app's helper.
/// Uses an explicit fictional temporary database and injects a fake notification client (no system permission prompt).

final class FakeNotificationClient: StudioNotificationScheduling {
    var grant = true
    var requestCount = 0
    var scheduled: [(title: String, body: String)] = []
    var clearCount = 0
    func requestAuthorization(completion: @escaping (Bool) -> Void) {
        requestCount += 1
        completion(grant)
    }
    func schedule(title: String, body: String) { scheduled.append((title, body)) }
    func clear() { clearCount += 1 }
}

func fail(_ message: String) -> Never {
    fputs("LIFECYCLE FAIL: \(message)\n", stderr)
    exit(1)
}

func pump(_ interval: TimeInterval = 0.05) {
    RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(interval))
}

func waitFor(_ timeout: TimeInterval, _ predicate: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if predicate() { return true }
        pump(0.05)
    }
    return predicate()
}

func alive(_ pid: Int32) -> Bool { kill(pid, 0) == 0 }

func findWebView(_ view: NSView?) -> WKWebView? {
    guard let view else { return nil }
    if let web = view as? WKWebView { return web }
    for child in view.subviews {
        if let found = findWebView(child) { return found }
    }
    return nil
}

func evalJS(_ webView: WKWebView, _ script: String, timeout: TimeInterval = 10) -> Any? {
    var done = false
    var value: Any?
    var failure: String?
    webView.evaluateJavaScript(script) { result, error in
        value = result
        if let error { failure = error.localizedDescription }
        done = true
    }
    if !waitFor(timeout, { done }) { fail("timed out evaluating JavaScript") }
    if let failure { fail("JavaScript error: \(failure)") }
    return value
}

func jsTrue(_ result: Any?) -> Bool {
    if let number = result as? NSNumber { return number.boolValue }
    if let value = result as? Bool { return value }
    return false
}

@main
struct LifecycleMain {
    static func main() {
        let args = CommandLine.arguments
        guard args.count == 5 else {
            fputs("usage: verify-lifecycle-harness <app Resources dir> <fictional-*.db> <expectedFacts> <expectedPending>\n", stderr)
            exit(2)
        }
        let resources = URL(fileURLWithPath: args[1], isDirectory: true)
        let database = args[2]
        guard let expectedFacts = Int(args[3]), let expectedPending = Int(args[4]) else {
            fputs("invalid expected counts\n", stderr); exit(2)
        }

        let app = NSApplication.shared
        app.setActivationPolicy(.regular)

        let suiteName = "fictional.lifecycle.\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suiteName) else { fail("could not create test defaults") }
        defaults.removePersistentDomain(forName: suiteName)
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let controller = StudioController(resourceRoot: resources, arguments: ["--test-db", database])
        let fake = FakeNotificationClient()
        let notifier = StudioNotificationManager(client: fake, defaults: defaults)
        if fake.requestCount != 0 || notifier.isOptedIn { fail("notifications must be off and must not request permission at launch") }

        let windowManager = StudioWindowManager(controller: controller)
        windowManager.show(route: nil)
        guard waitFor(20, {
            if case .ready = controller.state { return true }
            return false
        }) else { fail("controller did not become ready: \(controller.state)") }
        guard let firstOpenURL = controller.startURL,
              let firstPid = controller.childProcessIdentifier, firstPid > 0 else { fail("missing handshake") }

        // --- Captures declared before hooks use them.
        var countsFromController: StudioCounts?
        var routes: [String] = []
        var opened = false
        var quitCalled = false
        controller.onCounts = { counts in countsFromController = counts }
        let menuBar = StudioMenuBarController(controller: controller, notifications: notifier)
        menuBar.onOpen = { opened = true }
        menuBar.onRoute = { routes.append($0) }
        menuBar.onQuit = { quitCalled = true }
        controller.onCounts = { counts in
            countsFromController = counts
            menuBar.updateCounts(counts)
            notifier.observe(counts)
        }

        // --- 1. Template icon + native menu labels/actions.
        let icon = StudioMenuIcon.makeTemplateImage()
        if icon.size.width < 16 || icon.size.height < 16 || icon.tiffRepresentation == nil { fail("menu template icon missing or empty") }
        if icon.isTemplate != true || menuBar.statusItem.button?.image?.isTemplate != true { fail("status item icon is not a template image") }
        let titles = menuBar.menu.items.filter { !$0.isSeparatorItem }.map { $0.title }
        let requiredTitles = ["Open Memory Studio", "Review proposals (Inbox)", "Memory health", "Settings", "Quit", "Notify Me About New Proposals"]
        for title in requiredTitles where !titles.contains(title) { fail("menu item missing: \(title)") }
        if !titles.contains(where: { $0.hasPrefix("Facts:") && $0.contains("Pending proposals:") }) { fail("counts menu item missing") }
        menuBar.openStudioAction(nil)
        menuBar.reviewAction(nil)
        menuBar.healthAction(nil)
        menuBar.settingsAction(nil)
        menuBar.quitAction(nil)
        if !opened || routes != ["/inbox", "/health", "/settings"] || !quitCalled { fail("menu actions did not dispatch correctly") }

        // --- 2. Real ledger counts (facts + pending) reach the controller and menu without HTTP.
        controller.requestStatus()
        guard waitFor(8, { countsFromController != nil }) else { fail("status counts were not received") }
        guard let counts = countsFromController else { fail("missing counts") }
        if counts.facts != expectedFacts || counts.pending != expectedPending {
            fail("counts mismatch: got facts=\(counts.facts) pending=\(counts.pending), expected \(expectedFacts)/\(expectedPending)")
        }
        if counts.pendingKeys.count != expectedPending || counts.pendingKeys.contains(where: { $0.range(of: "^[0-9a-f]{16}$", options: .regularExpression) == nil }) {
            fail("pending keys must be opaque 16-hex hashes matching pending count")
        }
        let expectedTitle = StudioMenuBarController.countsTitle(facts: expectedFacts, pending: expectedPending)
        guard let countsTitle = menuBar.menu.items.first(where: { !$0.isSeparatorItem })?.title else { fail("counts item missing") }
        if countsTitle != expectedTitle { fail("menu counts title mismatch: \(countsTitle)") }
        if fake.scheduled.count != 0 || fake.requestCount != 0 { fail("counts must not notify or ask permission when opted out") }

        // --- 3. Explicit notification opt-in only, fixed safe content, no duplicates.
        guard let notifyItem = menuBar.menu.items.first(where: { $0.title == "Notify Me About New Proposals" }) else { fail("notify item missing") }
        if notifyItem.state != .off { fail("notification opt-in should start off") }
        if notifyItem.target as AnyObject? !== menuBar || notifyItem.action != #selector(StudioMenuBarController.toggleNotificationsAction(_:)) {
            fail("notification opt-in menu item is not wired")
        }
        menuBar.toggleNotificationsAction(notifyItem)
        if fake.requestCount != 1 { fail("explicit opt-in click must request permission exactly once (got \(fake.requestCount))") }
        guard waitFor(3, { notifier.isOptedIn }) else { fail("opt-in did not activate after grant") }
        if notifyItem.state != .on { fail("notify menu item did not reflect opt-in") }
        let baselineKeys = counts.pendingKeys
        if fake.scheduled.count != 0 { fail("enabling opt-in must not notify existing proposals") }
        notifier.observe(StudioCounts(facts: expectedFacts, pending: baselineKeys.count, pendingKeys: baselineKeys))
        if fake.scheduled.count != 0 { fail("existing proposals must not notify after opt-in") }
        notifier.observe(StudioCounts(facts: expectedFacts, pending: baselineKeys.count, pendingKeys: baselineKeys))
        if fake.scheduled.count != 0 { fail("repeated snapshot must not duplicate notifications") }
        let newKey = baselineKeys.contains("0000000000000000") ? "1111111111111111" : "0000000000000000"
        let secondNewKey = baselineKeys.contains("2222222222222222") ? "3333333333333333" : "2222222222222222"
        notifier.observe(StudioCounts(facts: expectedFacts, pending: baselineKeys.count + 1, pendingKeys: baselineKeys + [newKey]))
        if fake.scheduled.count != 1 { fail("one new proposal must schedule one notification") }
        notifier.observe(StudioCounts(facts: expectedFacts, pending: baselineKeys.count + 1, pendingKeys: baselineKeys + [newKey]))
        if fake.scheduled.count != 1 { fail("same pending set must not re-notify") }
        notifier.observe(StudioCounts(facts: expectedFacts, pending: baselineKeys.count + 2, pendingKeys: baselineKeys + [newKey, secondNewKey]))
        if fake.scheduled.count != 2 { fail("a second batch of new proposals must schedule one more notification") }
        if let bad = fake.scheduled.first(where: { $0.title != StudioNotificationManager.notificationTitle || $0.body != StudioNotificationManager.notificationBody || $0.body.contains(newKey) || $0.body.contains(secondNewKey) }) {
            fail("notification content must be fixed and contain no proposal data: \(bad)")
        }
        menuBar.toggleNotificationsAction(notifyItem)
        if notifier.isOptedIn || notifyItem.state != .off || fake.clearCount == 0 { fail("turning notifications off must clear state") }
        if fake.requestCount != 1 { fail("turning off must not request permission again") }
        let deniedFake = FakeNotificationClient(); deniedFake.grant = false
        let deniedNotifier = StudioNotificationManager(client: deniedFake, defaults: UserDefaults(suiteName: "\(suiteName).denied")!)
        deniedNotifier.setOptIn(true) { _ in }
        if !waitFor(2, { deniedFake.requestCount == 1 }) { fail("denied test client was not asked") }
        pump(0.1)
        if deniedNotifier.isOptedIn { fail("denied permission must keep opt-in off") }

        // --- 4. Single window, red close/Cmd+W hide, Dock reopen, no duplicates, helper alive.
        let window = windowManager.ensureWindow()
        windowManager.show(route: nil)
        pump(0.2)
        func visibleStudioWindows() -> Int {
            NSApp.windows.filter { $0.title == "Memory Studio" && $0.isVisible }.count
        }
        if visibleStudioWindows() != 1 { fail("expected exactly one visible Studio window, got \(visibleStudioWindows())") }
        if windowManager.window !== window { fail("window manager created a duplicate window") }
        if windowManager.windowShouldClose(window) != false { fail("windowShouldClose must return false to keep app alive") }
        pump(0.15)
        if window.isVisible { fail("red close did not hide the window") }
        if !alive(firstPid) { fail("hiding the window must not stop the Studio helper") }
        windowManager.show(route: nil)
        pump(0.15)
        if !window.isVisible { fail("window did not reopen") }
        window.performClose(nil)
        pump(0.2)
        if window.isVisible { fail("performClose did not hide the window") }
        if !alive(firstPid) { fail("closing the window must not stop the helper") }

        let appMenu = StudioMainMenu.build(
            hideTarget: windowManager,
            hideAction: #selector(StudioWindowManager.hideMainWindow(_:)),
            quitTarget: NSApp,
            quitAction: #selector(NSApplication.terminate(_:))
        )
        guard let closeItem = appMenu.items.compactMap({ $0.submenu?.items.first(where: { $0.keyEquivalent == "w" }) }).first else { fail("Cmd+W menu item missing") }
        if !closeItem.keyEquivalentModifierMask.contains(.command) || closeItem.action != #selector(StudioWindowManager.hideMainWindow(_:)) {
            fail("Cmd+W menu item is not wired to hide the window")
        }
        windowManager.show(route: nil)
        pump(0.15)
        windowManager.hideMainWindow(nil)
        pump(0.15)
        if window.isVisible || !alive(firstPid) { fail("Cmd+W action did not hide the window while keeping helper alive") }
        windowManager.show(route: nil)
        pump(0.15)
        if let keyEvent = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 0,
                                           windowNumber: window.windowNumber, context: nil, characters: "w",
                                           charactersIgnoringModifiers: "w", isARepeat: false, keyCode: 13) {
            if !window.performKeyEquivalent(with: keyEvent) { fail("Cmd+W key equivalent was not handled by the window") }
            pump(0.15)
            if window.isVisible || !alive(firstPid) { fail("Cmd+W key equivalent did not hide the window while keeping helper alive") }
        } else {
            fail("could not create Cmd+W key event")
        }
        if windowManager.handleReopen(hasVisibleWindows: false) != true || !window.isVisible { fail("Dock reopen did not show the window") }
        if windowManager.window !== window || visibleStudioWindows() != 1 { fail("Dock reopen duplicated the window") }
        if !alive(firstPid) { fail("Dock reopen stopped the helper") }

        // --- 5. Session ends (idle/close route), helper stays alive with ledger counts; reopen restarts after idle.
        guard let webView = findWebView(window.contentView) else { fail("WKWebView missing in Studio window") }
        let closeScript = """
        (function(){
          fetch('/settings/import', {credentials:'same-origin'})
            .then(function(r){ return r.text(); })
            .then(function(html){
              var m = /name="csrf" value="([A-Za-z0-9_-]+)"/.exec(html);
              if (!m) return false;
              var form = document.createElement('form');
              form.method = 'POST'; form.action = '/close';
              var input = document.createElement('input'); input.type = 'hidden'; input.name = 'csrf'; input.value = m[1];
              form.appendChild(input); document.body.appendChild(form); form.submit();
              return true;
            });
          return true;
        })()
        """
        var initialNativeOK = false
        let initialDeadline = Date().addingTimeInterval(10)
        while Date() < initialDeadline {
            let probe = evalJS(webView, "location.pathname + '|' + (document.querySelector('form[action=\"/close\"]') === null)")
            if let text = probe as? String, text == "/|true" { initialNativeOK = true; break }
            pump(0.1)
        }
        if !initialNativeOK {
            let probe = evalJS(webView, "location.pathname + '|' + (document.querySelector('form[action=\"/close\"]') === null) + '|' + document.body.innerText.slice(0,80)")
            fail("initial native page check failed or native wrapper still shows Done: \(String(describing: probe))")
        }
        _ = evalJS(webView, closeScript)
        guard waitFor(8, {
            if case .idle = controller.state { return true }
            return false
        }) else { fail("controller did not enter idle state after Studio session stopped: \(controller.state)") }
        if !alive(firstPid) { fail("ending the HTTP session must not kill the helper") }
        if controller.startURL != nil || controller.allowedOriginURL != nil { fail("old session URLs must be cleared after session end") }
        controller.requestStatus()
        pump(0.5)
        if controller.counts?.facts != expectedFacts || controller.counts?.pending != expectedPending { fail("counts changed unexpectedly after session end") }

        windowManager.show(route: "/inbox")
        guard waitFor(20, {
            if case .ready = controller.state { return true }
            return false
        }) else { fail("reopen after idle did not start a fresh Studio session: \(controller.state)") }
        guard let secondOpenURL = controller.startURL else { fail("restart handshake missing") }
        if secondOpenURL == firstOpenURL { fail("restart reused the old single-use session link") }
        if !alive(firstPid) || controller.childProcessIdentifier != firstPid { fail("restart should reuse the same helper process") }
        var inboxLoaded = false
        if waitFor(12, { findWebView(window.contentView) != nil }), let reopened = findWebView(window.contentView) {
            let deadline = Date().addingTimeInterval(10)
            while Date() < deadline {
                let ready = evalJS(reopened, "location.pathname === '/inbox' && document.querySelector('form[action=\"/close\"]') === null && document.body.innerText.includes('Inbox')")
                if jsTrue(ready) { inboxLoaded = true; break }
                pump(0.1)
            }
        }
        if !inboxLoaded { fail("reopened window did not load /inbox in the native wrapper") }
        if !window.isVisible { fail("window should still be visible after reopen") }

        // --- 6. Quit stops only the app's own helper.
        let finalPid = controller.childProcessIdentifier ?? firstPid
        controller.shutdown()
        if !waitFor(4, { !alive(finalPid) }) { fail("helper survived app shutdown") }

        let payload: [String: Any] = [
            "ok": true,
            "menu_template": true,
            "menu_items": true,
            "menu_actions": true,
            "menu_counts": countsTitle,
            "counts_facts": counts.facts,
            "counts_pending": counts.pending,
            "window_single": true,
            "hide_red": true,
            "hide_cmdw": true,
            "reopen_dock": true,
            "idle_restart": true,
            "notification_opt_in": true,
            "notification_dedupe": true,
            "helper_cleanup": true
        ]
        if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
           let text = String(data: data, encoding: .utf8) {
            print("LIFECYCLE_OK \(text)")
        }
        exit(0)
    }
}
