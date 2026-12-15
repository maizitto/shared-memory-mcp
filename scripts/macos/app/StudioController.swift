import Foundation
import AppKit
import Combine
import Darwin

enum StudioState: Equatable {
    case starting
    case ready
    case idle
    case failed(String)
}

struct StudioHandshake {
    let originURL: URL
    let port: Int
    let openURL: URL
}

struct StudioCounts: Equatable {
    let facts: Int
    let pending: Int
    /// Opaque hashes of pending proposal IDs; no proposal text, source or ID leaves the helper.
    let pendingKeys: [String]
}

struct StudioNavigationRequest: Equatable {
    let sequence: Int
    let path: String
}

/// Owns the bundled Node process, the private handshake/control pipe and the child-process lifecycle.
/// No shell is used: Process executes the bundled official Node binary with the private entrypoint path and arguments.
final class StudioController: ObservableObject {
    @Published private(set) var state: StudioState = .starting
    @Published private(set) var startURL: URL?
    @Published private(set) var counts: StudioCounts?
    @Published private(set) var navigationRequest: StudioNavigationRequest?

    let resourceRoot: URL
    let testDatabasePath: String?

    var onReady: ((URL) -> Void)?
    var onCounts: ((StudioCounts) -> Void)?
    var onFailure: ((String) -> Void)?

    private(set) var allowedOriginURL: URL?
    private(set) var allowedPort: Int?
    private(set) var testConfigurationError: String?
    private(set) var childProcessIdentifier: Int32?

    private var process: Process?
    private var stdinWrite: FileHandle?
    private var stdoutPipe: Pipe?
    private var stderrPipe: Pipe?
    private var handshakeTimeout: DispatchWorkItem?
    private var statusDebounce: DispatchWorkItem?
    private var stdoutBuffer = Data()
    private var stderrBuffer = Data()
    private var hasStarted = false
    private var shuttingDown = false
    private var routeSequence = 0
    private var deliveredRouteSequence = 0

    init(resourceRoot: URL? = nil, arguments: [String]? = nil) {
        self.resourceRoot = resourceRoot ?? Bundle.main.resourceURL ?? URL(fileURLWithPath: "/")
        do {
            self.testDatabasePath = try TestDatabase.parse(arguments: arguments ?? Array(CommandLine.arguments.dropFirst()))
            self.testConfigurationError = nil
        } catch {
            self.testDatabasePath = nil
            self.testConfigurationError = (error as? LocalizedError)?.errorDescription ?? "Invalid test database option."
            self.state = .failed(self.testConfigurationError ?? "Invalid test database option.")
        }
    }

    deinit {
        stopChild()
    }

    func startIfNeeded() {
        guard !hasStarted else { return }
        hasStarted = true
        if let error = testConfigurationError {
            state = .failed(error)
            onFailure?(error)
            return
        }
        launch()
    }

    /// Called when the window is opened from the menu bar or Dock. If the HTTP Studio session ended after idle,
    /// the still-running helper starts a fresh ephemeral server and single-use session; the ledger is reused.
    func openStudio(route: String? = nil) {
        if let route { requestRoute(route) }
        if let error = testConfigurationError {
            if state != .failed(error) {
                state = .failed(error)
                onFailure?(error)
            }
            return
        }
        if !hasStarted {
            startIfNeeded()
            return
        }
        switch state {
        case .starting, .ready:
            return
        case .idle:
            guard process != nil else {
                retry()
                return
            }
            state = .starting
            scheduleHandshakeTimeout()
            sendControl(["type": "start"])
        case .failed:
            retry()
        }
    }

    /// Ask the window's web view to navigate to a fixed Studio route once the session is ready.
    func requestRoute(_ path: String) {
        let allowedPaths = ["/", "/inbox", "/health", "/settings"]
        guard allowedPaths.contains(path) else { return }
        routeSequence += 1
        navigationRequest = StudioNavigationRequest(sequence: routeSequence, path: path)
    }

    /// Delivers each menu/Dock route request once; a new web view coordinator does not replay an old request.
    func takeRouteRequest() -> StudioNavigationRequest? {
        guard let request = navigationRequest, request.sequence > deliveredRouteSequence else { return nil }
        deliveredRouteSequence = request.sequence
        return request
    }

    /// Reads counts from the already-open ledger through the private pipe. No HTTP request is made, so the
    /// Studio server's 15-minute idle timer is not extended artificially.
    func requestStatus() {
        guard process != nil, !shuttingDown else { return }
        sendControl(["type": "status"])
    }

    /// Refresh menu counts shortly after a Studio page finishes navigating (for example after an approval).
    func noteWebNavigationFinished() {
        statusDebounce?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.requestStatus() }
        statusDebounce = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: work)
    }

    func retry() {
        shuttingDown = false
        stopChild()
        handshakeTimeout?.cancel()
        handshakeTimeout = nil
        statusDebounce?.cancel()
        statusDebounce = nil
        stdoutBuffer.removeAll(keepingCapacity: true)
        stderrBuffer.removeAll(keepingCapacity: true)
        allowedOriginURL = nil
        allowedPort = nil
        startURL = nil
        hasStarted = true
        if let error = testConfigurationError {
            state = .failed(error)
            onFailure?(error)
            return
        }
        state = .starting
        launch()
    }

    /// Called from applicationWillTerminate (Cmd+Q and application Quit). Stops only this app's bundled helper,
    /// never independent MCP stdio servers or unrelated processes. Bounded waits, then SIGKILL, so no orphan survives.
    func shutdown() {
        shuttingDown = true
        statusDebounce?.cancel()
        statusDebounce = nil
        stopChild()
    }

    func webLoadFailed(_ message: String) {
        guard state == .ready || state == .starting else { return }
        fail(message)
    }

    private func scheduleHandshakeTimeout() {
        handshakeTimeout?.cancel()
        let timeout = DispatchWorkItem { [weak self] in
            guard let self, self.state == .starting else { return }
            self.fail("Memory Studio did not start in time. Check that the app bundle is complete.")
        }
        handshakeTimeout = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + 20, execute: timeout)
    }

    private func launch() {
        let nodeURL = resourceRoot.appendingPathComponent("node/bin/node")
        let entryURL = resourceRoot.appendingPathComponent("app/scripts/macos/studio-entrypoint.mjs")
        guard FileManager.default.isExecutableFile(atPath: nodeURL.path) else {
            fail("The bundled Node runtime is missing. Rebuild the app with scripts/build-macos-app.mjs.")
            return
        }
        guard FileManager.default.fileExists(atPath: entryURL.path) else {
            fail("The bundled Studio entrypoint is missing. Rebuild the app with scripts/build-macos-app.mjs.")
            return
        }

        let child = Process()
        child.executableURL = nodeURL
        var arguments = [entryURL.path]
        if let testDatabasePath { arguments.append(contentsOf: ["--test-db", testDatabasePath]) }
        child.arguments = arguments
        let appDirectory = resourceRoot.appendingPathComponent("app")
        let workingDirectory = appDirectory.appendingPathComponent("scripts/macos")
        child.currentDirectoryURL = FileManager.default.fileExists(atPath: workingDirectory.path) ? workingDirectory : resourceRoot

        let input = Pipe()
        let output = Pipe()
        let errors = Pipe()
        child.standardInput = input
        child.standardOutput = output
        child.standardError = errors

        process = child
        stdinWrite = input.fileHandleForWriting
        stdoutPipe = output
        stderrPipe = errors
        stdoutBuffer.removeAll(keepingCapacity: true)
        stderrBuffer.removeAll(keepingCapacity: true)
        allowedOriginURL = nil
        allowedPort = nil
        startURL = nil

        output.fileHandleForReading.readabilityHandler = { [weak self, weak child] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            DispatchQueue.main.async {
                guard let self, let child, self.process === child else { return }
                self.receiveStdout(data)
            }
        }
        errors.fileHandleForReading.readabilityHandler = { [weak self, weak child] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            DispatchQueue.main.async {
                guard let self, let child, self.process === child else { return }
                self.receiveStderr(data)
            }
        }
        child.terminationHandler = { [weak self, weak child] finished in
            let status = finished.terminationStatus
            let reason = finished.terminationReason
            DispatchQueue.main.async {
                guard let self, let child, self.process === child else { return }
                self.processExited(status: status, reason: reason)
            }
        }

        do {
            try child.run()
            childProcessIdentifier = child.processIdentifier
        } catch {
            detachPipes()
            process = nil
            stdinWrite = nil
            childProcessIdentifier = nil
            fail("Could not start the bundled Node runtime: \(error.localizedDescription)")
            return
        }
        // Close the parent copies of the other pipe ends; the child owns its inherited descriptors.
        try? input.fileHandleForReading.close()
        try? output.fileHandleForWriting.close()
        try? errors.fileHandleForWriting.close()

        scheduleHandshakeTimeout()
    }

    private func sendControl(_ object: [String: Any]) {
        guard let handle = stdinWrite,
              var data = try? JSONSerialization.data(withJSONObject: object) else { return }
        data.append(0x0A)
        do { try handle.write(contentsOf: data) } catch { /* the exit handler reports a dead helper */ }
    }

    private func receiveStdout(_ data: Data) {
        if stdoutBuffer.count + data.count > 256 * 1024 {
            fail("The local Studio server sent an oversized message.")
            return
        }
        stdoutBuffer.append(data)
        while let newline = stdoutBuffer.firstIndex(of: 0x0A) {
            let lineData = stdoutBuffer.subdata(in: stdoutBuffer.startIndex..<newline)
            stdoutBuffer.removeSubrange(stdoutBuffer.startIndex...newline)
            let line = String(decoding: lineData, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            handleStdoutLine(line)
            if process == nil { return }
        }
    }

    private func handleStdoutLine(_ line: String) {
        guard let data = line.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            fail("The local Studio server sent an invalid message.")
            return
        }
        if let type = object["type"] as? String {
            switch type {
            case "status":
                handleStatus(object)
            case "session":
                if object["state"] as? String == "stopped" { handleSessionStopped() }
            case "error":
                let message = (object["message"] as? String)?.prefix(160) ?? "Memory Studio could not start."
                fail(String(message))
            default:
                fail("The local Studio server sent an invalid message.")
            }
            return
        }
        guard let origin = object["origin"] as? String,
              let openUrl = object["openUrl"] as? String else {
            fail("The local Studio server sent an invalid handshake.")
            return
        }
        handleHandshake(origin: origin, openUrl: openUrl)
    }

    private func handleHandshake(origin: String, openUrl: String) {
        guard let parsed = Self.validateHandshake(origin: origin, openUrl: openUrl) else {
            fail("The local Studio server sent an invalid handshake.")
            return
        }
        handshakeTimeout?.cancel()
        handshakeTimeout = nil
        allowedOriginURL = parsed.originURL
        allowedPort = parsed.port
        startURL = parsed.openURL
        state = .ready
        onReady?(parsed.openURL)
        requestStatus()
    }

    private func handleSessionStopped() {
        guard state == .ready else { return }
        handshakeTimeout?.cancel()
        handshakeTimeout = nil
        statusDebounce?.cancel()
        statusDebounce = nil
        startURL = nil
        allowedOriginURL = nil
        allowedPort = nil
        state = .idle
        requestStatus()
    }

    private func handleStatus(_ object: [String: Any]) {
        guard let facts = Self.nonNegativeInt(object["facts"]),
              let pending = Self.nonNegativeInt(object["pending"]),
              let rawKeys = object["pendingKeys"] as? [Any], rawKeys.count <= 500 else { return }
        var keys: [String] = []
        keys.reserveCapacity(rawKeys.count)
        for raw in rawKeys {
            guard let key = raw as? String,
                  key.range(of: "^[0-9a-f]{16}$", options: .regularExpression) != nil else { return }
            keys.append(key)
        }
        let snapshot = StudioCounts(facts: facts, pending: pending, pendingKeys: keys)
        counts = snapshot
        onCounts?(snapshot)
    }

    private static func nonNegativeInt(_ value: Any?) -> Int? {
        guard let value, !(value is Bool), let number = value as? NSNumber else { return nil }
        let intValue = number.intValue
        guard Double(intValue) == number.doubleValue, intValue >= 0, intValue <= 10_000_000 else { return nil }
        return intValue
    }

    /// Accepts only `http://127.0.0.1:<port>` and its single-use `/open/<token>` link.
    static func validateHandshake(origin: String, openUrl: String) -> StudioHandshake? {
        guard let originComponents = URLComponents(string: origin),
              let openComponents = URLComponents(string: openUrl),
              originComponents.scheme == "http",
              originComponents.host == "127.0.0.1",
              let port = originComponents.port,
              (1...65535).contains(port),
              originComponents.user == nil,
              originComponents.password == nil,
              originComponents.query == nil,
              originComponents.fragment == nil,
              originComponents.path.isEmpty || originComponents.path == "/" else { return nil }
        let canonicalOrigin = "http://127.0.0.1:\(port)"
        guard origin == canonicalOrigin, let originURL = URL(string: canonicalOrigin) else { return nil }
        guard openComponents.scheme == "http",
              openComponents.host == "127.0.0.1",
              openComponents.port == port,
              openComponents.user == nil,
              openComponents.password == nil,
              openComponents.query == nil,
              openComponents.fragment == nil else { return nil }
        let path = openComponents.path
        guard path.hasPrefix("/open/") else { return nil }
        let token = String(path.dropFirst("/open/".count))
        guard token.range(of: "^[A-Za-z0-9_-]{32,128}$", options: .regularExpression) != nil else { return nil }
        guard openUrl == canonicalOrigin + path, let openURL = URL(string: openUrl) else { return nil }
        return StudioHandshake(originURL: originURL, port: port, openURL: openURL)
    }

    private func receiveStderr(_ data: Data) {
        stderrBuffer.append(data)
        if stderrBuffer.count > 32 * 1024 {
            stderrBuffer = stderrBuffer.suffix(16 * 1024)
        }
    }

    private func sanitizedStderr() -> String {
        let raw = String(decoding: stderrBuffer, as: UTF8.self)
        let redacted = raw.replacingOccurrences(of: "/open/[A-Za-z0-9_-]+", with: "/open/[redacted]", options: .regularExpression)
        let trimmed = redacted.trimmingCharacters(in: .whitespacesAndNewlines)
        return String(trimmed.suffix(600))
    }

    private func processExited(status: Int32, reason: Process.TerminationReason) {
        let detail = sanitizedStderr()
        process = nil
        stdinWrite = nil
        childProcessIdentifier = nil
        detachPipes()
        handshakeTimeout?.cancel()
        handshakeTimeout = nil
        statusDebounce?.cancel()
        statusDebounce = nil
        startURL = nil
        allowedOriginURL = nil
        allowedPort = nil
        if shuttingDown { return }
        let suffix = detail.isEmpty ? "" : "\n\(detail)"
        let message = "Memory Studio helper stopped unexpectedly (exit \(status)).\(suffix)"
        state = .failed(message)
        onFailure?(message)
    }

    private func fail(_ message: String) {
        stopChild()
        startURL = nil
        allowedOriginURL = nil
        allowedPort = nil
        state = .failed(message)
        onFailure?(message)
    }

    private func detachPipes() {
        stdoutPipe?.fileHandleForReading.readabilityHandler = nil
        stderrPipe?.fileHandleForReading.readabilityHandler = nil
        try? stdoutPipe?.fileHandleForReading.close()
        try? stderrPipe?.fileHandleForReading.close()
        stdoutPipe = nil
        stderrPipe = nil
    }

    /// Closes the private pipe (child exits), then SIGTERM, then SIGKILL after bounded waits. Targets only this child.
    private func stopChild() {
        handshakeTimeout?.cancel()
        handshakeTimeout = nil
        detachPipes()
        if let stdin = stdinWrite {
            try? stdin.close()
            stdinWrite = nil
        }
        guard let child = process else {
            childProcessIdentifier = nil
            return
        }
        process = nil
        childProcessIdentifier = nil
        child.terminationHandler = nil
        guard child.isRunning else {
            child.waitUntilExit()
            return
        }
        if !waitForExit(child, seconds: 0.6) {
            child.terminate()
            if !waitForExit(child, seconds: 0.6) {
                kill(child.processIdentifier, SIGKILL)
                _ = waitForExit(child, seconds: 0.5)
            }
        }
        child.waitUntilExit()
    }

    private func waitForExit(_ child: Process, seconds: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while child.isRunning && Date() < deadline {
            usleep(20_000)
        }
        return !child.isRunning
    }
}
