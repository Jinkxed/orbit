#if os(iOS)
import BackgroundTasks
import CryptoKit
import Foundation
import Security
import UIKit

// Independent of the interactive pairing. Only the status-only Mac helper
// accepts this public key. Never copy the full session key into this record.
@MainActor enum StatusRefresh {
    private static let identifier = "com.jinkxed.orbit.mobile.pilot.refresh"
    private static let enabledKey = "orbitStatusPublicKey"
    private static var prepared: Access?
    private static var running: Task<Void, Never>?
    private static var scheduled = false

    private struct Access: Codable {
        let ownerHash: Data
        let identity: Identity
        var address: String?
        var publicKey: String { identity.publicKey.rawValue }
    }

    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "OrbitMobilePilot",
         kSecAttrAccount as String: "statusOnly"]
    }

    // Require a matching app preference as well. A Keychain item can survive
    // deletion and reinstallation of the app.
    private static func load() -> Access? {
        guard let key = UserDefaults.standard.string(forKey: enabledKey) else { return nil }
        var lookup = query
        lookup[kSecReturnData as String] = true
        var item: CFTypeRef?
        guard SecItemCopyMatching(lookup as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data, let access = try? JSONDecoder().decode(Access.self, from: data),
              access.publicKey == key else { return nil }
        return access
    }

    static func prepare(owner: String) -> String? {
        guard OrbitAlerts.shared.wantsUpdates else { return nil }
        let hash = Data(SHA256.hash(data: Data(owner.utf8)))
        if prepared == nil { prepared = load() }
        if prepared?.ownerHash != hash {
            clear()
            guard let identity = try? Identity.generate() else { return nil }
            prepared = Access(ownerHash: hash, identity: identity)
        }
        return prepared?.publicKey
    }

    static func save(address: String, owner: String) -> Bool {
        guard OrbitAlerts.shared.wantsUpdates, var access = prepared, !address.isEmpty, address != owner,
              access.ownerHash == Data(SHA256.hash(data: Data(owner.utf8))) else { return false }
        if access.address != address {
            access.address = address
            guard let data = try? JSONEncoder().encode(access) else { return false }
            let attributes = [kSecValueData as String: data]
            var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
            if status == errSecItemNotFound {
                var item = query
                item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
                item[kSecValueData as String] = data
                status = SecItemAdd(item as CFDictionary, nil)
            }
            guard status == errSecSuccess else { return false }
            UserDefaults.standard.set(access.publicKey, forKey: enabledKey)
            prepared = access
        }
        schedule()
        return scheduled && UIApplication.shared.backgroundRefreshStatus == .available
    }

    static func clear() {
        cancelRunning()
        scheduled = false
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
        UserDefaults.standard.removeObject(forKey: enabledKey)
        prepared = nil
        SecItemDelete(query as CFDictionary)
    }

    static func cancelRunning() {
        running?.cancel()
    }

    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main) { task in
            MainActor.assumeIsolated { start(task) }
        }
    }

    private static func schedule() {
        guard !scheduled, UIApplication.shared.backgroundRefreshStatus == .available else { return }
        let request = BGAppRefreshTaskRequest(identifier: identifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        // Avoid moving an already pending request forward with every poll.
        do {
            try BGTaskScheduler.shared.submit(request)
            scheduled = true
        } catch {
            // iOS may temporarily disallow refresh. Retry on a foreground sync.
        }
    }

    private static func start(_ task: BGTask) {
        scheduled = false
        guard OrbitAlerts.shared.wantsUpdates, load() != nil else {
            task.setTaskCompleted(success: false)
            return
        }
        schedule()
        guard running == nil else {
            task.setTaskCompleted(success: false)
            return
        }
        let work = Task { @MainActor in
            let success = await refresh()
            running = nil
            task.setTaskCompleted(success: success)
        }
        running = work
        task.expirationHandler = {
            work.cancel()
        }
    }

    static func refresh() async -> Bool {
        guard !Task.isCancelled, UIApplication.shared.applicationState == .background,
              OrbitAlerts.shared.wantsUpdates, let access = load(), let address = access.address else { return false }
        do {
            let phone = try Phone(address: address, identity: access.identity)
            let requestedAt = Date()
            let response = try? await phone.send(Request(action: "summary"))
            await phone.client.close()
            guard let response, !Task.isCancelled, UIApplication.shared.applicationState == .background,
                  OrbitAlerts.shared.wantsUpdates, load()?.publicKey == access.publicKey,
                  response.status == "ok", let json = response.explore else { return false }
            try await OrbitAlerts.shared.backgroundUpdate(json, requestedAt: requestedAt)
            return !Task.isCancelled
        } catch {
            return false
        }
    }
}
#endif
