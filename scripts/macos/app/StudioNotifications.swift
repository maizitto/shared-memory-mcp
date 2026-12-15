import Foundation
import AppKit
import UserNotifications

/// Injectable notification boundary so lifecycle tests can assert explicit opt-in and deduplication without
/// touching system permissions or the user's notification settings.
protocol StudioNotificationScheduling: AnyObject {
    func requestAuthorization(completion: @escaping (Bool) -> Void)
    func schedule(title: String, body: String)
    func clear()
}

/// Real macOS local notifications. Permission is requested only from `requestAuthorization`, called only when
/// the user explicitly turns the menu-bar opt-in on. Content is fixed and never carries fact text, IDs or sources.
final class UserNotificationClient: NSObject, StudioNotificationScheduling, UNUserNotificationCenterDelegate {
    private let center: UNUserNotificationCenter

    override init() {
        center = UNUserNotificationCenter.current()
        super.init()
        center.delegate = self
    }

    func requestAuthorization(completion: @escaping (Bool) -> Void) {
        center.requestAuthorization(options: [.alert]) { granted, _ in completion(granted) }
    }

    func schedule(title: String, body: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        if #available(macOS 12.0, *) { content.interruptionLevel = .passive }
        let request = UNNotificationRequest(identifier: "studio-new-proposals-\(UUID().uuidString)", content: content, trigger: nil)
        center.add(request) { _ in }
    }

    func clear() {
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner])
    }
}

/// Tracks proposal hashes seen so far. The first snapshot is a baseline (existing pending proposals do not notify);
/// afterwards only newly appearing proposal hashes count, and a hash is never notified twice. A batch produces one
/// discrete notification, never one per proposal and never repeated on polling.
struct StudioNotificationPolicy {
    private var seen: Set<String> = []
    private var hasBaseline = false

    mutating func observe(pendingKeys: [String], enabled: Bool) -> Int {
        let current = Set(pendingKeys)
        if !hasBaseline {
            seen = current
            hasBaseline = true
            return 0
        }
        let fresh = current.subtracting(seen)
        seen.formUnion(current)
        return enabled ? fresh.count : 0
    }

    mutating func resetBaseline(keys: [String]) {
        seen = Set(keys)
        hasBaseline = true
    }
}

final class StudioNotificationManager {
    static let optInDefaultsKey = "org.shared-memory-mcp.memory-studio.notificationsEnabled"
    static let notificationTitle = "Memory Studio"
    static let notificationBody = "New proposals are waiting for review."

    private let client: StudioNotificationScheduling
    private let defaults: UserDefaults
    private var policy = StudioNotificationPolicy()
    private var lastPendingKeys: [String] = []
    private var hasCounts = false
    private(set) var isOptedIn: Bool
    var onStateChange: (() -> Void)?

    init(client: StudioNotificationScheduling = UserNotificationClient(), defaults: UserDefaults = .standard) {
        self.client = client
        self.defaults = defaults
        self.isOptedIn = defaults.bool(forKey: Self.optInDefaultsKey)
    }

    /// Observe a ledger counts snapshot. Never requests permission; schedules only when the user opted in.
    func observe(_ counts: StudioCounts) {
        lastPendingKeys = counts.pendingKeys
        let fresh = policy.observe(pendingKeys: counts.pendingKeys, enabled: isOptedIn)
        hasCounts = true
        if fresh > 0 {
            client.schedule(title: Self.notificationTitle, body: Self.notificationBody)
        }
    }

    /// Explicit opt-in only: called by the menu item click. Turning on asks macOS for permission once; turning off
    /// clears delivered/pending Studio notifications. Denied permission keeps the preference off.
    func setOptIn(_ enabled: Bool, completion: ((Bool) -> Void)? = nil) {
        if !enabled {
            isOptedIn = false
            defaults.set(false, forKey: Self.optInDefaultsKey)
            client.clear()
            onStateChange?()
            completion?(false)
            return
        }
        client.requestAuthorization { [weak self] granted in
            DispatchQueue.main.async {
                guard let self else { completion?(false); return }
                if granted {
                    self.isOptedIn = true
                    self.defaults.set(true, forKey: Self.optInDefaultsKey)
                    if self.hasCounts {
                        self.policy = StudioNotificationPolicy()
                        self.policy.resetBaseline(keys: self.lastPendingKeys)
                    }
                    self.onStateChange?()
                    completion?(true)
                } else {
                    self.isOptedIn = false
                    self.defaults.set(false, forKey: Self.optInDefaultsKey)
                    self.onStateChange?()
                    completion?(false)
                }
            }
        }
    }
}
