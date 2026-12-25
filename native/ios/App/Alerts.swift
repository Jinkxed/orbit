import CryptoKit
import Foundation

private func alertDigest(_ value: String) -> Data {
    Data(SHA256.hash(data: Data(value.utf8)))
}

struct SmartAlertSummary: Decodable {
    enum State: String, Codable {
        case working, needsYou, idle, failed
    }

    /// Why status is unavailable: the Mac's controls are off, or it predates status updates.
    static func unavailableNote(controlsOff: Bool) -> String {
        controlsOff
            ? "To get updates and Smart Notifications, open Settings → Mobile on your Mac and choose Enable controls."
            : "Update Orbit on your Mac to get Smart Notifications. Open Orbit to refresh Live Activity counts."
    }

    struct Item: Decodable {
        let key: String
        let state: State
        let event: String
        let at: Int64?

        init(key: String, state: State, event: String, at: Int64? = nil) {
            self.key = key
            self.state = state
            self.event = event
            self.at = at
        }

        var receipt: Data { alertDigest(key + ":" + state.rawValue + ":" + event) }

        var eventDate: Date? {
            at.map { Date(timeIntervalSince1970: Double($0) / 1000) }
        }
    }

    let working: Int
    let needsYou: Int
    let completed: Int
    let failed: Int
    let viewing: String?
    let items: [Item]?

    static func isLink(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    static func decode(_ json: String) throws -> Self {
        let summary = try JSONDecoder().decode(Self.self, from: Data(json.utf8))
        guard [summary.working, summary.needsYou, summary.completed, summary.failed].allSatisfy({ $0 >= 0 }),
              summary.viewing.map(isLink) != false else { throw InvalidSummary() }
        if let items = summary.items {
            var keys = Set<String>()
            guard items.allSatisfy({ isLink($0.key) && !$0.event.isEmpty && $0.event.utf8.count <= 256 &&
                keys.insert($0.key).inserted }) else { throw InvalidSummary() }
        }
        return summary
    }

    private struct InvalidSummary: Error {}
}

struct SmartAlert: Equatable {
    enum Kind: Equatable { case completion(Int), needsYou, failed }
    let kind: Kind
    let link: String?

    var body: String {
        switch kind {
        case .completion(1): "A session finished."
        case .completion(let count): "\(count) sessions finished."
        case .needsYou: "A session needs your input."
        case .failed: "A session stopped unexpectedly."
        }
    }
}

struct SmartAlertDelivery {
    let alert: SmartAlert
    let receipts: [Data]
    var priorKey: String? = nil

    static let needsYouPrefix = "needs."
    static let groupPrefix = "group."

    var requestKey: String {
        if let priorKey { return priorKey }
        let keys = receipts.map { $0.base64EncodedString() }
        if let key = keys.first, keys.count == 1 {
            return (alert.kind == .needsYou ? Self.needsYouPrefix : "session.") + key
        }
        return Self.groupPrefix + alertDigest(keys.sorted().joined()).base64EncodedString()
    }
}

struct SmartAlertHistory: Codable, Equatable {
    private var previous: Set<Data>?
    private var receipts: [Data] = []
    private var sampledAt: Date?
    // Optional so history saved before enqueue retries still decodes.
    private var pending: [Data: Date]?
    private var completionKeys: [Data: String]?
    private static let terminalWindow: TimeInterval = 60 * 60
    private static let receiptLimit = 8192

    mutating func observe(_ summary: SmartAlertSummary, at now: Date, opening: String? = nil,
                          requestedAt: Date? = nil) -> [SmartAlertDelivery] {
        if let sampledAt, now < sampledAt { return [] }
        guard let items = summary.items else {
            previous = nil
            sampledAt = nil
            pending = nil
            completionKeys = nil
            return []
        }
        var next = Set<Data>()
        var seen = Set(receipts)
        var retry = [Data: Date]()
        var deliveries: [SmartAlertDelivery] = []
        var completed: [(key: String, receipt: Data)] = []
        var priorCompletions: [String: [(key: String, receipt: Data)]] = [:]
        for item in items {
            let key = alertDigest(item.key)
            next.insert(key)
            guard item.state != .working else { continue }
            let receipt = item.receipt
            let firstObservation = seen.insert(receipt).inserted
            if firstObservation { receipts.append(receipt) }
            guard let previous, let sampledAt, item.key != summary.viewing, item.key != opening else { continue }
            let retrySince = pending?[receipt]
            guard firstObservation || retrySince != nil else { continue }
            if item.state != .needsYou {
                // A Mac with event timestamps can report a newly finished card
                // even when no sample caught its working state.
                let since = item.eventDate ?? retrySince ?? sampledAt
                guard now.timeIntervalSince(since) <= Self.terminalWindow, since <= now else { continue }
                if retrySince == nil {
                    if let occurred = item.eventDate {
                        guard occurred > sampledAt else { continue }
                    } else {
                        guard previous.contains(key) else { continue }
                    }
                }
            }
            retry[receipt] = retrySince ?? now
            switch item.state {
            case .needsYou:
                deliveries.append(SmartAlertDelivery(alert: SmartAlert(kind: .needsYou, link: item.key), receipts: [receipt]))
            case .failed:
                deliveries.append(SmartAlertDelivery(alert: SmartAlert(kind: .failed, link: item.key), receipts: [receipt]))
            case .idle:
                if let priorKey = completionKeys?[receipt] {
                    priorCompletions[priorKey, default: []].append((item.key, receipt))
                } else {
                    completed.append((item.key, receipt))
                }
            case .working:
                break
            }
        }
        previous = next
        // A turn may finish after the Mac took this snapshot but before it arrived.
        sampledAt = requestedAt ?? now
        pending = retry
        if receipts.count > Self.receiptLimit { receipts.removeFirst(receipts.count - Self.receiptLimit) }
        var keys: [Data: String] = [:]
        func appendCompletions(_ group: [(key: String, receipt: Data)], priorKey: String? = nil) {
            guard let first = group.first else { return }
            let alert = SmartAlert(kind: .completion(group.count), link: group.count == 1 ? first.key : nil)
            let delivery = SmartAlertDelivery(alert: alert, receipts: group.map(\.receipt), priorKey: priorKey)
            let requestKey = delivery.requestKey
            for receipt in delivery.receipts { keys[receipt] = requestKey }
            deliveries.append(delivery)
        }
        // A restart can see a different set of finished cards. Keep the original
        // notification identifier for every eligible receipt from that enqueue.
        for key in priorCompletions.keys.sorted() {
            appendCompletions(priorCompletions[key] ?? [], priorKey: key)
        }
        appendCompletions(completed)
        completionKeys = keys.isEmpty ? nil : keys
        return deliveries
    }

    @discardableResult mutating func acknowledge(_ receipts: [Data]) -> Bool {
        var changed = false
        for receipt in receipts {
            if pending?.removeValue(forKey: receipt) != nil { changed = true }
            completionKeys?.removeValue(forKey: receipt)
        }
        if completionKeys?.isEmpty == true { completionKeys = nil }
        return changed
    }
}

@MainActor enum SmartAlertEnqueue {
    static func deliver(_ deliveries: [SmartAlertDelivery], prefix: String, enqueued: Set<String>,
                        current: () -> Bool, ownsPrefix: () -> Bool,
                        add: (String, SmartAlert) async throws -> Void, remove: (String) -> Void,
                        acknowledge: ([Data]) -> Void) async throws {
        var acknowledged: [Data] = []
        // A Live Activity change stops new deliveries but keeps this notification history.
        defer { if !acknowledged.isEmpty && ownsPrefix() { acknowledge(acknowledged) } }
        var deliveryError: Error?
        for delivery in deliveries {
            guard current(), ownsPrefix(), !Task.isCancelled else { break }
            let id = prefix + delivery.requestKey
            do {
                if !enqueued.contains(id) { try await add(id, delivery.alert) }
                acknowledged.append(contentsOf: delivery.receipts)
            } catch {
                deliveryError = error
            }
            // An opt-out or reset can remove all notifications while add is suspended.
            if !ownsPrefix() { remove(id) }
        }
        if let deliveryError { throw deliveryError }
    }
}

#if os(iOS)
@preconcurrency import ActivityKit
import SwiftUI
import UserNotifications

@MainActor final class AlertDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    // UIKit can restore a scene synchronously from the completion handler.
    // The async delegate trampoline may call it from a background executor.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler complete: @escaping @Sendable () -> Void) {
        let request = response.notification.request
        let id = request.identifier
        let link = request.content.userInfo["orbit"] as? String
        let tapped = response.actionIdentifier == UNNotificationDefaultActionIdentifier
        Task { @MainActor in
            if tapped { OrbitAlerts.shared.openNotification(link, requestID: id) }
            complete()
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler complete: @escaping @Sendable (UNNotificationPresentationOptions) -> Void) {
        let id = notification.request.identifier
        Task { @MainActor in
            complete(OrbitAlerts.shared.acceptsNotification(id) ? [.banner, .list, .sound] : [])
        }
    }
}

@MainActor @Observable final class OrbitAlerts {
    static let shared = OrbitAlerts()
    private static let notificationPrefix = "orbit.smart."
    private static let storageKey = "orbitSmartUpdates"
    private typealias Live = Activity<OrbitActivity>

    private struct Settings: Codable {
        var owner: Data?
        var notificationSession: UUID?
        var live = false
        var liveStarted = false
        var history = SmartAlertHistory()

        mutating func setNotifications(_ enabled: Bool) {
            notificationSession = enabled ? UUID() : nil
            history = SmartAlertHistory()
        }

        mutating func setLive(_ enabled: Bool) {
            live = enabled
            liveStarted = false
        }
    }

    private var settings: Settings = {
        guard let data = UserDefaults.standard.data(forKey: storageKey),
              let saved = try? JSONDecoder().decode(Settings.self, from: data) else { return Settings() }
        return saved
    }() {
        didSet { UserDefaults.standard.set(try? JSONEncoder().encode(settings), forKey: Self.storageKey) }
    }

    var notify: Bool { settings.notificationSession != nil }
    var live: Bool { settings.live }
    var wantsUpdates: Bool { notify || live }
    var unavailable = false
    private(set) var note = ""
    var showing = false { didSet { refresh = .distantPast } }
    private(set) var supportsSmart: Bool?
    /// The Mac answered that its controls are off, so it sends no status until they are turned on.
    /// The footer says so for as long as it holds; no note is left behind for when they come back.
    private(set) var controlsOff = false
    private(set) var backgroundAvailable = false

    private enum Destination: Equatable {
        case home
        case session(String)

        var link: String? {
            if case .session(let key) = self { return key }
            return nil
        }
    }

    private var destination: Destination?
    private var refresh = Date.distantPast
    private var revision = UUID()
    private var notificationChoice = UUID()
    private var reading = false
    private var consuming = false
    private var removing = false
    private var pendingRemoval: Data?
    private var retryRemovalAt = Date.distantPast
    private var ending = Set<String>()

    private var notificationPrefix: String? {
        settings.notificationSession.map { Self.notificationPrefix + $0.uuidString + "." }
    }

    func acceptsNotification(_ id: String) -> Bool {
        notificationPrefix.map { id.hasPrefix($0) } == true
    }

    func openNotification(_ link: String?, requestID: String) {
        guard let prefix = notificationPrefix, requestID.hasPrefix(prefix) else { return }
        if let link, SmartAlertSummary.isLink(link) {
            destination = .session(link)
        } else if requestID.hasPrefix(prefix + SmartAlertDelivery.groupPrefix) {
            destination = .home
        }
    }

    func setLive(_ enabled: Bool, device: Device) {
        guard let address = device.credential?.address else { return }
        remember(address: address)
        guard enabled != live else { return }
        guard !enabled || ActivityAuthorizationInfo().areActivitiesEnabled else {
            note = "Allow Live Activities for Orbit in iPhone Settings."
            return
        }
        invalidate()
        settings.setLive(enabled)
        if enabled { pendingRemoval = nil }
        if !enabled {
            endActivities()
            if !wantsUpdates { stopUpdates(device) }
        }
    }

    func setNotifications(_ enabled: Bool, device: Device) async {
        guard let address = device.credential?.address else { return }
        remember(address: address)
        let choice = UUID()
        notificationChoice = choice
        if enabled {
            guard supportsSmart != false else { return }
            func current() -> Bool {
                !Task.isCancelled && notificationChoice == choice && device.credential?.address == address
            }
            do {
                let allowed = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
                guard current() else { return }
                guard allowed else {
                    note = "Allow notifications for Orbit in iPhone Settings."
                    return
                }
            } catch {
                if current() { note = "Couldn’t request notification permission. Try again." }
                return
            }
        }
        guard enabled != notify else { return }
        invalidate()
        settings.setNotifications(enabled)
        if enabled { pendingRemoval = nil }
        if !enabled {
            clearNotifications()
            if !wantsUpdates { stopUpdates(device) }
        }
    }

    func resetIfUnpaired() {
        if settings.owner != nil { reset() }
    }

    func reset() {
        invalidate()
        notificationChoice = UUID()
        settings = Settings()
        supportsSmart = nil
        controlsOff = false
        showing = false
        clearNotifications()
        endActivities()
        // Device detaches the old connection and sends its final unsubscribe.
        StatusRefresh.clear()
        pendingRemoval = nil
        backgroundAvailable = false
    }

    private func remember(address: String) {
        let owner = alertDigest(address)
        if let previous = settings.owner, previous != owner { reset() }
        if settings.owner != owner { settings.owner = owner }
    }

    private func invalidate() {
        revision = UUID()
        refresh = .distantPast
        note = ""
    }

    private func clearNotifications() {
        destination = nil
        unavailable = false
        let center = UNUserNotificationCenter.current()
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
    }

    private func stopUpdates(_ device: Device) {
        StatusRefresh.clear()
        backgroundAvailable = false
        pendingRemoval = settings.owner
        retryRemovalAt = .distantPast
        removeUpdates(device)
    }

    private func removeUpdates(_ device: Device) {
        guard !wantsUpdates, !reading, !removing, let owner = pendingRemoval,
              Date() >= retryRemovalAt, device.online,
              device.credential.map({ alertDigest($0.address) }) == owner else { return }
        removing = true
        let attempt = revision
        retryRemovalAt = Date().addingTimeInterval(8)
        let current: @MainActor @Sendable () -> Bool = {
            !self.wantsUpdates && self.revision == attempt && self.pendingRemoval == owner &&
                device.credential.map({ alertDigest($0.address) }) == owner
        }
        Task {
            defer { removing = false }
            guard current() else { return }
            if let result = try? await device.mobileRead(Request(action: "unsubscribe"), current: current),
               result.status == "ok", current() {
                pendingRemoval = nil
            }
        }
    }

    private func endActivities() {
        for activity in Live.activities where ending.insert(activity.id).inserted {
            Task {
                await activity.end(nil, dismissalPolicy: .immediate)
                ending.remove(activity.id)
            }
        }
    }

    private func updateLive(_ summary: SmartAlertSummary, at now: Date, mayStart: Bool,
                            saving history: SmartAlertHistory) async {
        let enabled = live && ActivityAuthorizationInfo().areActivitiesEnabled
        let existing = enabled ? Live.activities.first(where: {
            !ending.contains($0.id) && ($0.activityState == .active || $0.activityState == .stale)
        }) : nil
        // ActivityKit can omit a dismissed activity on the next launch.
        let start = enabled && existing == nil && mayStart && !settings.liveStarted &&
            UIApplication.shared.applicationState == .active
        var updated = settings
        updated.history = history
        if existing != nil || start { updated.liveStarted = true }
        if updated.history != settings.history || updated.liveStarted != settings.liveStarted { settings = updated }
        guard enabled else {
            if live && mayStart { note = "Allow Live Activities for Orbit in iPhone Settings." }
            return
        }
        guard existing != nil || start else { return }
        let state = OrbitActivity.ContentState(working: summary.working, needsYou: summary.needsYou,
            completed: summary.completed, failed: summary.failed, refreshedAt: now)
        let content = ActivityContent(state: state, staleDate: now.addingTimeInterval(20 * 60))
        if let existing {
            await existing.update(content)
        } else {
            do {
                _ = try Live.request(attributes: OrbitActivity(), content: content, pushType: nil)
            } catch {
                note = "Couldn’t start the Live Activity. Turn it off and on to try again."
            }
        }
    }

    private func consume(_ summary: SmartAlertSummary, opening: String? = nil,
                         mayStart: Bool, requestedAt: Date, current: @MainActor () -> Bool) async throws {
        guard current(), !consuming else { return }
        consuming = true
        defer { consuming = false }
        supportsSmart = summary.items != nil
        controlsOff = false
        let now = Date()
        let attempt = revision
        let prefix = notificationPrefix
        var history = settings.history
        let deliveries = notify ? history.observe(summary, at: now, opening: opening, requestedAt: requestedAt) : []
        await updateLive(summary, at: now, mayStart: mayStart, saving: history)
        guard current(), revision == attempt, let prefix, notificationPrefix == prefix, let items = summary.items else { return }
        let center = UNUserNotificationCenter.current()
        let needsYouPrefix = prefix + SmartAlertDelivery.needsYouPrefix
        let unresolved = Set(items.lazy.filter { $0.state == .needsYou }.map {
            needsYouPrefix + $0.receipt.base64EncodedString()
        })
        let shown = await center.deliveredNotifications()
        let queued = await center.pendingNotificationRequests()
        guard current(), revision == attempt, notificationPrefix == prefix else { return }
        let enqueued = Set(shown.map(\.request.identifier) + queued.map(\.identifier))
        let resolved = enqueued.filter { $0.hasPrefix(needsYouPrefix) && !unresolved.contains($0) }
        if !resolved.isEmpty {
            center.removePendingNotificationRequests(withIdentifiers: Array(resolved))
            center.removeDeliveredNotifications(withIdentifiers: Array(resolved))
        }

        guard !deliveries.isEmpty || showing else { return }
        let authorization = await center.notificationSettings().authorizationStatus
        guard current(), revision == attempt, notificationPrefix == prefix else { return }
        guard [.authorized, .provisional, .ephemeral].contains(authorization) else {
            note = "Allow notifications for Orbit in iPhone Settings."
            return
        }
        do {
            try await SmartAlertEnqueue.deliver(deliveries, prefix: prefix, enqueued: enqueued, current: {
                current() && revision == attempt
            }, ownsPrefix: {
                notificationPrefix == prefix
            }, add: { id, alert in
                let content = UNMutableNotificationContent()
                content.title = "Orbit"
                content.body = alert.body
                content.sound = .default
                if let link = alert.link { content.userInfo = ["orbit": link] }
                try await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
            }, remove: { id in
                center.removePendingNotificationRequests(withIdentifiers: [id])
                center.removeDeliveredNotifications(withIdentifiers: [id])
            }, acknowledge: { receipts in
                var history = settings.history
                if history.acknowledge(receipts) { settings.history = history }
            })
        } catch {
            if current() { note = "Couldn’t deliver a Smart Notification." }
            throw error
        }
    }

    func backgroundUpdate(_ json: String, requestedAt: Date) async throws {
        try Task.checkCancellation()
        let attempt = revision
        func current() -> Bool {
            wantsUpdates && revision == attempt && !Task.isCancelled &&
                UIApplication.shared.applicationState != .active
        }
        guard current() else { return }
        try await consume(SmartAlertSummary.decode(json), mayStart: false, requestedAt: requestedAt, current: current)
        try Task.checkCancellation()
    }

    // Only the authenticated foreground connection can resolve a tap.
    func update(_ device: Device) async {
        guard device.canRefreshAlerts, device.mode == .home, let address = device.credential?.address,
              !Task.isCancelled else { return }
        remember(address: address)
        removeUpdates(device)
        guard !reading, !removing else { return }
        if !live { endActivities() }
        guard showing || wantsUpdates || destination != nil,
              Date() >= refresh || destination != nil else { return }
        let requestedAt = Date()
        refresh = requestedAt.addingTimeInterval(8)
        reading = true
        defer {
            reading = false
            removeUpdates(device)
        }
        let attempt = revision
        let target = destination
        let link = target?.link
        let viewed = device.threadID
        let phone = device.session.phone
        let current: @MainActor @Sendable () -> Bool = {
            self.revision == attempt && !Task.isCancelled && device.canRefreshAlerts &&
                device.credential?.address == address && device.session.phone === phone && device.threadID == viewed &&
                UIApplication.shared.applicationState == .active
        }
        guard current() else { return }
        let publicKey = StatusRefresh.prepare(owner: address)
        do {
            let result = try await device.mobileRead(Request(action: "summary", id: viewed, session: link, text: publicKey),
                                                     current: current)
            guard current() else { return }
            // mobileRead has checked the authenticated connection, including after the reply.
            if target == .home, destination == .home, device.pendingStart == nil {
                destination = nil
                device.backToHome()
                device.showDestination(.home)
            }
            guard result.status == "ok", let json = result.explore else {
                backgroundAvailable = false
                supportsSmart = false
                controlsOff = result.status == "locked"
                if link != nil, destination == target {
                    destination = nil
                    unavailable = true
                }
                note = controlsOff ? "" : "Update Orbit on your Mac to use these updates."
                // The Lock Screen must not keep counts the Mac has stopped sending. Ending one that is showing
                // lets it start again when controls come back; one the person dismissed stays dismissed.
                if controlsOff, !Live.activities.isEmpty {
                    endActivities()
                    settings.liveStarted = false
                }
                return
            }
            let summary = try SmartAlertSummary.decode(json)
            backgroundAvailable = wantsUpdates && result.address.map {
                StatusRefresh.save(address: $0, owner: address)
            } == true
            // A Home tap changes the viewed thread and invalidates this sample for alerts.
            guard current() else {
                refresh = .distantPast
                return
            }
            // Keep resolving a tap even if a separate local delivery failed.
            try? await consume(summary, opening: link, mayStart: true, requestedAt: requestedAt, current: current)
            guard current(), link != nil, destination == target, device.pendingStart == nil else { return }
            destination = nil
            guard let id = result.session else {
                unavailable = true
                return
            }
            if viewed != id {
                if viewed != nil { device.backToHome() }
                await device.openThread(id, fromSearch: true) {
                    self.revision == attempt && device.credential?.address == address
                }
            }
        } catch {
            if current() { note = "Couldn’t refresh updates from your Mac." }
        }
    }
}

struct AlertSettings: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.orbitTheme) private var theme
    let device: Device
    @Bindable var alerts: OrbitAlerts

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle(isOn: Binding(get: { alerts.live }, set: { alerts.setLive($0, device: device) })) {
                        Label("Live Activity", systemImage: "waveform").foregroundStyle(theme.primary)
                    }
                    .listRowBackground(theme.surface)
                } footer: {
                    Text("Show session counts and when they last refreshed on your Lock Screen and Dynamic Island.")
                        .foregroundStyle(theme.secondary)
                }
                Section {
                    Toggle(isOn: Binding(get: { alerts.notify }, set: { enabled in
                        Task { await alerts.setNotifications(enabled, device: device) }
                    })) {
                        Label("Smart Notifications", systemImage: "bell").foregroundStyle(theme.primary)
                    }
                    .disabled(alerts.supportsSmart == false && !alerts.notify)
                    .listRowBackground(theme.surface)
                } footer: {
                    Text(alerts.supportsSmart == false
                         ? SmartAlertSummary.unavailableNote(controlsOff: alerts.controlsOff)
                         : "Get private alerts when a session finishes, stops unexpectedly or needs your input.")
                        .foregroundStyle(theme.secondary)
                }
                if alerts.wantsUpdates && alerts.supportsSmart == true {
                    Text(alerts.backgroundAvailable
                         ? "Your iPhone manages when updates refresh in the background."
                         : "Updates refresh while Orbit is open. For background checks, keep your Mac connected and allow Background App Refresh in iPhone Settings.")
                        .foregroundStyle(theme.secondary).listRowBackground(theme.surface)
                }
                if !alerts.note.isEmpty {
                    Text(alerts.note).foregroundStyle(theme.warning).listRowBackground(theme.surface)
                }
            }
            .scrollContentBackground(.hidden)
            .background(theme.canvas)
            .navigationTitle("Updates").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
        }
        .tint(theme.accent)
        .preferredColorScheme(theme.scheme)
    }
}
#endif
