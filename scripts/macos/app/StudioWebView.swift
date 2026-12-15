import SwiftUI
import WebKit
import AppKit

/// Production SwiftUI wrapper around the WKWebView created by StudioWebViewCoordinator.
struct StudioWebView: NSViewRepresentable {
    @ObservedObject var controller: StudioController
    @Environment(\.colorScheme) private var colorScheme

    func makeCoordinator() -> StudioWebViewCoordinator {
        StudioWebViewCoordinator(controller: controller)
    }

    func makeNSView(context: Context) -> WKWebView {
        StudioWebViewCoordinator.makeWebView(coordinator: context.coordinator)
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        if context.coordinator.reportedTheme == nil || context.coordinator.reportedTheme == "system" {
            webView.underPageBackgroundColor = StudioWebViewCoordinator.paperColor(for: colorScheme)
        }
        context.coordinator.loadInitialIfNeeded()
    }
}

/// Navigation policy, download handling, file import picker and popup blocking for the local Studio origin.
final class StudioWebViewCoordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler {
    let controller: StudioController
    weak var webView: WKWebView?
    var reportedTheme: String?

    /// Optional hooks used by the verification harness; production UI leaves them nil.
    var navigationFinishedHandler: ((WKWebView, URL?) -> Void)?
    var navigationFailedHandler: ((Error) -> Void)?
    var downloadFinishedHandler: ((URL?) -> Void)?
    var downloadFailedHandler: ((Error) -> Void)?
    var downloadDestinationProvider: ((URLResponse, String, @escaping (URL?) -> Void) -> Void)?

    private var loadedStartURL: URL?
    private var bootFinished = false
    private var pendingPath: String?
    private var downloadDestinations: [ObjectIdentifier: URL] = [:]

    init(controller: StudioController) {
        self.controller = controller
    }

    static let lightPaper = NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
    static let darkPaper = NSColor(srgbRed: 18.0 / 255.0, green: 18.0 / 255.0, blue: 18.0 / 255.0, alpha: 1.0)

    static func paperColor(for scheme: ColorScheme?) -> NSColor {
        guard let scheme else {
            return NSColor(name: nil) { appearance in
                appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? darkPaper : lightPaper
            }
        }
        return scheme == .dark ? darkPaper : lightPaper
    }

    static func makeWebView(coordinator: StudioWebViewCoordinator) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        // Non-persistent: cookies (including the theme preference), cache and local storage live only in memory for this run.
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.userContentController.add(coordinator, name: "studioTheme")
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = coordinator
        webView.uiDelegate = coordinator
        webView.allowsBackForwardNavigationGestures = false
        webView.underPageBackgroundColor = paperColor(for: nil)
        coordinator.webView = webView
        return webView
    }

    /// The page reports its effective theme (System/Light/Dark) so the WKWebView under-page color matches the CSS paper.
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "studioTheme",
              message.frameInfo.isMainFrame,
              isAllowed(message.frameInfo.request.url ?? webView?.url),
              let theme = message.body as? String,
              ["system", "light", "dark"].contains(theme) else { return }
        reportedTheme = theme
        if theme == "dark" {
            webView?.underPageBackgroundColor = Self.paperColor(for: .dark)
        } else if theme == "light" {
            webView?.underPageBackgroundColor = Self.paperColor(for: .light)
        } else {
            webView?.underPageBackgroundColor = Self.paperColor(for: nil)
        }
    }

    /// Loads the single-use boot link for the current Studio session, then the requested Studio route if any.
    /// A hidden window keeps its web view; after an idle session stop and restart, the new boot link is loaded.
    func loadInitialIfNeeded() {
        if let request = controller.takeRouteRequest() {
            pendingPath = request.path
        }
        guard controller.state == .ready,
              let url = controller.startURL,
              isAllowed(url) else { return }
        if loadedStartURL != url {
            loadedStartURL = url
            bootFinished = false
            webView?.load(URLRequest(url: url))
            return
        }
        if bootFinished, let path = pendingPath {
            pendingPath = nil
            navigate(toPath: path)
        }
    }

    private func navigate(toPath path: String) {
        guard let origin = controller.allowedOriginURL,
              let url = URL(string: path, relativeTo: origin)?.absoluteURL,
              isAllowed(url) else { return }
        webView?.load(URLRequest(url: url))
    }

    /// Exact loopback origin check: http, 127.0.0.1, the handshake port, no credentials or other scheme.
    func isAllowed(_ url: URL?) -> Bool {
        guard let url,
              let allowedPort = controller.allowedPort,
              controller.allowedOriginURL != nil,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return false }
        return components.scheme == "http"
            && components.host == "127.0.0.1"
            && components.port == allowedPort
            && components.user == nil
            && components.password == nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        // Popups (targetFrame nil) and any external/file/data origin are cancelled.
        guard navigationAction.targetFrame != nil, isAllowed(navigationAction.request.url) else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard isAllowed(navigationResponse.response.url) else {
            decisionHandler(.cancel)
            return
        }
        if let http = navigationResponse.response as? HTTPURLResponse,
           let disposition = http.value(forHTTPHeaderField: "Content-Disposition")?.lowercased(),
           disposition.hasPrefix("attachment") {
            decisionHandler(.download)
            return
        }
        if !navigationResponse.canShowMIMEType {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    // MARK: WKDownloadDelegate

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let safe = Self.safeFilename(suggestedFilename)
        let identifier = ObjectIdentifier(download)
        let record: (URL?) -> Void = { [weak self] url in
            if let url { self?.downloadDestinations[identifier] = url }
            completionHandler(url)
        }
        if let provider = downloadDestinationProvider {
            provider(response, safe, record)
            return
        }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = safe
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false
        let handler: (NSApplication.ModalResponse) -> Void = { result in
            record(result == .OK ? panel.url : nil)
        }
        if let window = webView?.window {
            panel.beginSheetModal(for: window, completionHandler: handler)
        } else {
            panel.begin(completionHandler: handler)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        let destination = downloadDestinations.removeValue(forKey: ObjectIdentifier(download))
        downloadFinishedHandler?(destination)
    }

    func download(_ download: WKDownload, didFailWithError error: Error) {
        downloadDestinations.removeValue(forKey: ObjectIdentifier(download))
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain && ns.code == NSUserCancelledError {
            downloadFailedHandler?(error)
            return
        }
        if downloadDestinationProvider == nil {
            let alert = NSAlert()
            alert.messageText = "Download failed"
            alert.informativeText = error.localizedDescription
            alert.alertStyle = .warning
            alert.runModal()
        }
        downloadFailedHandler?(error)
    }

    static func safeFilename(_ suggested: String) -> String {
        let base = (suggested as NSString).lastPathComponent
        var filtered = ""
        for scalar in base.unicodeScalars {
            let value = scalar.value
            if value < 0x20 || value == 0x7F || value == 0x2F || value == 0x5C || value == 0x3A {
                filtered.append("_")
            } else {
                filtered.append(Character(String(scalar)))
            }
        }
        var name = String(filtered.prefix(160))
        while name.hasPrefix(".") { name.removeFirst() }
        if name.isEmpty { name = "export" }
        return name
    }

    // MARK: WKUIDelegate

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // No new web views or popups.
        nil
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard isAllowed(frame.request.url ?? webView.url) else {
            completionHandler(nil)
            return
        }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.resolvesAliases = true
        let handler: (NSApplication.ModalResponse) -> Void = { result in
            completionHandler(result == .OK ? panel.urls : nil)
        }
        if let window = webView.window {
            panel.beginSheetModal(for: window, completionHandler: handler)
        } else {
            panel.begin(completionHandler: handler)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        guard isAllowed(frame.request.url ?? webView.url) else {
            completionHandler()
            return
        }
        let alert = NSAlert()
        alert.messageText = "Memory Studio"
        alert.informativeText = message
        alert.runModal()
        completionHandler()
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if isAllowed(webView.url) {
            bootFinished = true
            if let path = pendingPath {
                pendingPath = nil
                navigate(toPath: path)
            } else {
                controller.noteWebNavigationFinished()
            }
        }
        navigationFinishedHandler?(webView, webView.url)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleNavigationError(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleNavigationError(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        let error = NSError(domain: "MemoryStudio", code: 1, userInfo: [NSLocalizedDescriptionKey: "The web view process stopped unexpectedly."])
        navigationFailedHandler?(error)
        controller.webLoadFailed("The Studio web view stopped unexpectedly.")
    }

    private func handleNavigationError(_ error: Error) {
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
        if ns.code == 102 { return } // frame load interrupted by policy change / download handoff
        navigationFailedHandler?(error)
        controller.webLoadFailed("Could not load Memory Studio: \(error.localizedDescription)")
    }
}
