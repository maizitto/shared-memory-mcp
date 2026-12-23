import AppKit
import WebKit
import Darwin
import Foundation

/// Out-of-bundle WKWebView verification harness. It reuses the app's real StudioController, StudioWebView and
/// StudioWebViewCoordinator sources and the real app bundle resources (bundled Node + private entrypoint), but
/// runs against an explicitly fictional temporary database and replaces only the interactive Save/Open panels.
@main
struct SmokeMain {
    static func main() {
        let args = CommandLine.arguments
        guard args.count == 4 else {
            fputs("usage: verify-harness <app Resources dir> <fictional-*.db> <downloads dir>\n", stderr)
            exit(2)
        }
        let resources = URL(fileURLWithPath: args[1], isDirectory: true)
        let database = args[2]
        let downloads = URL(fileURLWithPath: args[3], isDirectory: true)
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let runner = SmokeRunner(resources: resources, database: database, downloads: downloads)
        runner.start()
        app.run()
        exit(runner.exitCode)
    }
}

final class SmokeRunner: NSObject {
    let resources: URL
    let database: String
    let downloads: URL
    let controller: StudioController
    var window: NSWindow!
    var webView: WKWebView!
    var coordinator: StudioWebViewCoordinator!
    var step = 0
    var finished = false
    var exitCode: Int32 = 1
    var childPid: Int32 = 0
    var timeoutWork: DispatchWorkItem?
    var clipboardExpected = ""
    var clipboardOK = false
    var jsonDownload: URL?
    var markdownDownload: URL?
    var nativeNoDone = false
    var childAliveBeforeShutdown = false
    var originSeen = ""
    var childGoneAfterExit = false
    var rapidPending = false
    var themeDarkVerified = false
    var rapidNavigationVerified = false

    init(resources: URL, database: String, downloads: URL) {
        self.resources = resources
        self.database = database
        self.downloads = downloads
        self.controller = StudioController(resourceRoot: resources, arguments: ["--test-db", database])
        super.init()
    }

    func start() {
        try? FileManager.default.createDirectory(at: downloads, withIntermediateDirectories: true)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1040, height: 740),
                          styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = "Memory Studio Smoke"
        coordinator = StudioWebViewCoordinator(controller: controller)
        webView = StudioWebViewCoordinator.makeWebView(coordinator: coordinator)
        webView.frame = window.contentView!.bounds
        webView.autoresizingMask = [.width, .height]
        window.contentView?.addSubview(webView)
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        coordinator.downloadDestinationProvider = { [weak self] _, filename, completion in
            guard let self else { completion(nil); return }
            let destination = self.downloads.appendingPathComponent(filename)
            try? FileManager.default.removeItem(at: destination)
            completion(destination)
        }
        coordinator.navigationFinishedHandler = { [weak self] _, url in self?.navigationFinished(url) }
        coordinator.navigationFailedHandler = { [weak self] error in
            let ns = error as NSError
            if ns.code == 102 || (ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled) { return }
            self?.fail("navigation error: \(error.localizedDescription)")
        }
        coordinator.downloadFinishedHandler = { [weak self] url in self?.downloadFinished(url) }
        coordinator.downloadFailedHandler = { [weak self] error in
            let ns = error as NSError
            if ns.domain == NSURLErrorDomain && ns.code == NSUserCancelledError { return }
            self?.fail("download failed: \(error.localizedDescription)")
        }
        controller.onReady = { [weak self] _ in
            guard let self else { return }
            self.childPid = self.controller.childProcessIdentifier ?? 0
            self.coordinator.loadInitialIfNeeded()
        }
        controller.onFailure = { [weak self] message in self?.fail("controller failure: \(message)") }
        let timeout = DispatchWorkItem { [weak self] in self?.fail("smoke timeout") }
        timeoutWork = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + 60, execute: timeout)
        controller.startIfNeeded()
    }

    func fail(_ message: String) {
        guard !finished else { return }
        finished = true
        timeoutWork?.cancel()
        fputs("SMOKE FAIL: \(message)\n", stderr)
        controller.shutdown()
        exitCode = 1
        Darwin.exit(1)
    }

    func finishSuccess() {
        guard !finished else { return }
        finished = true
        timeoutWork?.cancel()
        childAliveBeforeShutdown = childPid > 0 && kill(childPid, 0) == 0
        controller.shutdown()
        if childPid > 0 { childGoneAfterExit = kill(childPid, 0) != 0 }
        let payload: [String: Any] = [
            "ok": true,
            "origin": originSeen,
            "clipboard": clipboardOK,
            "json_download": jsonDownload?.path ?? "",
            "markdown_download": markdownDownload?.path ?? "",
            "native_no_done": nativeNoDone,
            "child_alive_before_shutdown": childAliveBeforeShutdown,
            "child_pid": Int(childPid),
            "child_gone": childGoneAfterExit,
            "non_persistent_store": !webView.configuration.websiteDataStore.isPersistent,
            "theme_dark": themeDarkVerified,
            "rapid_nav": rapidNavigationVerified
        ]
        if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
           let text = String(data: data, encoding: .utf8) {
            print("SMOKE_OK \(text)")
        }
        exitCode = 0
        Darwin.exit(0)
    }

    func eval(_ script: String, _ completion: @escaping (Any?) -> Void) {
        webView.evaluateJavaScript(script) { result, error in
            if let error { self.fail("JS error: \(error.localizedDescription)"); return }
            completion(result)
        }
    }

    func waitUntil(_ script: String, timeout: Double = 8, _ completion: @escaping () -> Void) {
        let deadline = Date().addingTimeInterval(timeout)
        func poll() {
            webView.evaluateJavaScript(script) { result, error in
                if error == nil {
                    if let bool = result as? Bool, bool { completion(); return }
                    if let number = result as? NSNumber, number.boolValue { completion(); return }
                }
                if Date() >= deadline {
                    self.fail("timed out waiting for JS condition: \(script.prefix(90))")
                    return
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { poll() }
            }
        }
        poll()
    }

    func expectPage(_ url: URL?, path: String, contains: [String], completion: @escaping () -> Void) {
        guard let url, url.path == path else {
            fail("unexpected page URL \(url?.absoluteString ?? "nil"), expected path \(path)")
            return
        }
        let needles = contains.map { $0.replacingOccurrences(of: "'", with: "\\'") }
        let js = "document.body.innerText.includes('\(needles[0])')" + needles.dropFirst().map { " && document.body.innerText.includes('\($0)')" }.joined()
        waitUntil(js) { completion() }
    }

    func waitForThemeReady(deadline: Date = Date().addingTimeInterval(6), _ completion: @escaping () -> Void) {
        if coordinator.reportedTheme != nil { completion(); return }
        if Date() >= deadline { fail("theme script did not report its initial theme"); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { self.waitForThemeReady(deadline: deadline, completion) }
    }

    func navigationFinished(_ url: URL?) {
        guard !finished else { return }
        if rapidPending {
            guard let url, url.path == "/inbox" else { return }
            let js = "location.pathname === '/inbox' && document.querySelector('.site-nav a[aria-current=\"page\"]')?.getAttribute('href') === '/inbox' && document.documentElement.getAttribute('data-theme') === 'dark' && getComputedStyle(document.body).backgroundColor === 'rgb(18, 18, 18)' && document.getElementById('theme-select').value === 'dark' && document.cookie.includes('sm_studio_theme=dark')"
            waitUntil(js) {
                self.rapidPending = false
                self.rapidNavigationVerified = true
                self.step = 1
                self.eval("window.location.assign('/library'); true") { _ in }
            }
            return
        }
        switch step {
        case 0:
            guard let url, let origin = url.components?.origin, url.path == "/" else { fail("initial URL invalid: \(url?.absoluteString ?? "nil")"); return }
            originSeen = origin
            if webView.configuration.websiteDataStore.isPersistent { fail("WKWebsiteDataStore is persistent"); return }
            let js = "location.pathname === '/' && document.title.includes('Memory Studio') && document.body.innerText.includes('Overview') && document.cookie.indexOf('sm_studio_session') === -1"
            waitUntil(js) {
                // Wait until the module script has attached its change handler and reported the initial theme.
                self.waitForThemeReady {
                    let switchDark = "(() => { const s=document.getElementById('theme-select'); s.value='dark'; s.dispatchEvent(new Event('change', {bubbles:true})); return true; })()"
                    self.eval(switchDark) { _ in
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                            let darkCheck = "document.documentElement.getAttribute('data-theme') === 'dark' && getComputedStyle(document.body).backgroundColor === 'rgb(18, 18, 18)' && document.getElementById('theme-select').value === 'dark' && document.cookie.includes('sm_studio_theme=dark')"
                            self.waitUntil(darkCheck) {
                                guard self.coordinator.reportedTheme == "dark",
                                      self.colorMatches(self.webView.underPageBackgroundColor, StudioWebViewCoordinator.darkPaper) else {
                                    self.fail("theme did not reach the WKWebView under-page background"); return
                                }
                                self.themeDarkVerified = true
                                self.rapidPending = true
                                let rapid = "(() => { const order=['/library','/inbox','/health','/activity','/context','/settings','/','/library','/inbox']; const links=[...document.querySelectorAll('.site-nav a')]; for (const href of order) links.find(a=>a.getAttribute('href')===href).click(); return true; })()"
                                self.eval(rapid) { _ in }
                            }
                        }
                    }
                }
            }
        case 1:
            expectPage(url, path: "/library", contains: ["Library"]) {
                self.step = 2
                self.eval("window.location.assign('/inbox'); true") { _ in }
            }
        case 2:
            expectPage(url, path: "/inbox", contains: ["Inbox"]) {
                let js = "document.querySelector('form[action=\"/inbox/approve\"]') !== null"
                self.waitUntil(js) {
                    self.step = 3
                    self.eval("document.querySelector('form[action=\"/inbox/approve\"]').submit(); true") { _ in }
                }
            }
        case 3:
            guard let url, url.path == "/inbox", url.query?.contains("notice=approved") == true else {
                fail("approve redirect missing: \(url?.absoluteString ?? "nil")"); return
            }
            expectPage(url, path: "/inbox", contains: ["Proposal approved and saved."]) {
                self.step = 4
                self.eval("window.location.assign('/settings/import'); true") { _ in }
            }
        case 4:
            expectPage(url, path: "/settings/import", contains: ["Import Markdown"]) {
                // Let the deferred module script attach its change listener before simulating the local file choice.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                    let inject = """
                    (function(){
                      const input = document.getElementById('imp-file');
                      if (!input) return 'missing-input';
                      const dt = new DataTransfer();
                      dt.items.add(new File(['- Fictional smoke fact: the studio import marker is plum-42.\\n'], 'fictional-import.md', {type: 'text/markdown'}));
                      input.files = dt.files;
                      input.dispatchEvent(new Event('change', { bubbles: true }));
                      return 'ok';
                    })()
                    """
                    self.eval(inject) { result in
                        if (result as? String) != "ok" { self.fail("file input injection failed: \(String(describing: result))"); return }
                        let check = "document.getElementById('imp-text').value.includes('plum-42') && document.getElementById('imp-name').value === 'fictional-import.md'"
                        self.waitUntil(check) {
                            self.step = 5
                            self.eval("document.querySelector('form[action=\"/settings/import/preview\"]').submit(); true") { _ in }
                        }
                    }
                }
            }
        case 5:
            expectPage(url, path: "/settings/import/preview", contains: ["Preview:", "plum-42", "Nothing is saved yet"]) {
                self.step = 6
                self.eval("document.querySelector('form[action=\"/settings/import\"]').submit(); true") { _ in }
            }
        case 6:
            guard let url, url.path == "/inbox", url.query?.contains("notice=imported") == true else {
                fail("import redirect missing: \(url?.absoluteString ?? "nil")"); return
            }
            expectPage(url, path: "/inbox", contains: ["created, ", "already known"]) {
                self.step = 7
                self.eval("window.location.assign('/context?collection=shared&topic=timezone&budget=1200'); true") { _ in }
            }
        case 7:
            expectPage(url, path: "/context", contains: ["Context"]) {
                let ready = "document.querySelector('[data-copy-target]') && !document.querySelector('[data-copy-target]').hidden"
                self.waitUntil(ready) { self.testClipboard() }
            }
        case 10:
            guard let url, url.path == "/inbox" else {
                fail("expected inbox before checking the native wrapper: \(url?.absoluteString ?? "nil")"); return
            }
            let nativeCheck = "location.pathname === '/inbox' && document.querySelector('form[action=\"/close\"]') === null && !document.body.innerText.includes('Done (close server)')"
            waitUntil(nativeCheck) {
                self.nativeNoDone = true
                self.finishSuccess()
            }
        default:
            break
        }
    }

    func colorMatches(_ color: NSColor?, _ expected: NSColor) -> Bool {
        guard let a = color?.usingColorSpace(.sRGB), let b = expected.usingColorSpace(.sRGB) else { return false }
        return abs(a.redComponent - b.redComponent) < 0.01 && abs(a.greenComponent - b.greenComponent) < 0.01 && abs(a.blueComponent - b.blueComponent) < 0.01
    }

    func testClipboard() {
        let expectedJS = "document.getElementById(document.querySelector('[data-copy-target]').dataset.copyTarget).textContent"
        eval(expectedJS) { result in
            guard let expected = result as? String, !expected.isEmpty else { self.fail("copy target text missing"); return }
            self.clipboardExpected = expected
            NSPasteboard.general.clearContents()
            self.eval("document.querySelector('[data-copy-target]').click(); true") { _ in
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                    if NSPasteboard.general.string(forType: .string) == expected {
                        self.clipboardOK = true
                        self.afterClipboard()
                    } else {
                        self.realClickClipboardButton()
                    }
                }
            }
        }
    }

    func realClickClipboardButton() {
        let rectJS = "(function(){ const b=document.querySelector('[data-copy-target]'); const r=b.getBoundingClientRect(); return JSON.stringify({x:r.left+r.width/2,y:r.top+r.height/2,iw:window.innerWidth,ih:window.innerHeight}); })()"
        eval(rectJS) { result in
            guard let text = result as? String,
                  let data = text.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Double],
                  let x = obj["x"], let y = obj["y"], let iw = obj["iw"], let ih = obj["ih"], iw > 0, ih > 0 else {
                self.fail("could not read copy button rect"); return
            }
            let bounds = self.webView.bounds
            let viewX = x * bounds.width / iw
            let viewY = self.webView.isFlipped ? y * bounds.height / ih : bounds.height - y * bounds.height / ih
            let windowPoint = self.webView.convert(CGPoint(x: viewX, y: viewY), to: nil)
            self.window.makeKeyAndOrderFront(nil)
            self.window.makeFirstResponder(self.webView)
            NSApp.activate(ignoringOtherApps: true)
            let now = ProcessInfo.processInfo.systemUptime
            let down = NSEvent.mouseEvent(with: .leftMouseDown, location: windowPoint, modifierFlags: [], timestamp: now,
                                          windowNumber: self.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)
            let up = NSEvent.mouseEvent(with: .leftMouseUp, location: windowPoint, modifierFlags: [], timestamp: now + 0.05,
                                        windowNumber: self.window.windowNumber, context: nil, eventNumber: 2, clickCount: 1, pressure: 0)
            if let down { self.window.sendEvent(down) }
            if let up { DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { self.window.sendEvent(up) } }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                if NSPasteboard.general.string(forType: .string) == self.clipboardExpected {
                    self.clipboardOK = true
                    self.afterClipboard()
                } else {
                    self.fail("clipboard copy did not set the expected text")
                }
            }
        }
    }

    func afterClipboard() {
        step = 8
        eval("window.location.assign('/settings/export?collection=shared&format=json'); true") { _ in }
    }

    func downloadFinished(_ url: URL?) {
        guard !finished else { return }
        guard let url else { fail("download destination missing"); return }
        switch step {
        case 8:
            guard let text = try? String(contentsOf: url, encoding: .utf8), text.contains("shared.timezone") else {
                fail("JSON export download invalid"); return
            }
            jsonDownload = url
            step = 9
            eval("window.location.assign('/settings/export?collection=shared&format=markdown'); true") { _ in }
        case 9:
            guard let text = try? String(contentsOf: url, encoding: .utf8), text.contains("shared.timezone"), text.contains("Europe/Rome") else {
                fail("Markdown export download invalid"); return
            }
            markdownDownload = url
            step = 10
            eval("window.location.assign('/inbox'); true") { _ in }
        default:
            break
        }
    }

}

private extension URL {
    var components: URLComponents? { URLComponents(url: self, resolvingAgainstBaseURL: false) }
}

private extension URLComponents {
    var origin: String? {
        guard let scheme, let host else { return nil }
        if let port { return "\(scheme)://\(host):\(port)" }
        return "\(scheme)://\(host)"
    }
}
