import AppKit

// The Dock caches a pinned app's artwork by GUID, independently of AppKit's running application icon.
// The Dock is shared by every Orbit profile in this account. Serialize the repair across profiles and
// remember its progress even if the app closes before its own database records completion.
struct OrbitDock: Codable {
    typealias Tile = [String: Any]
    static let apps = "persistent-apps"
    static let identifier = "com.jinkxed.orbit"
    enum Failure: Error { case unreadable, otherCopy, changed, writeFailed, noDock, restartFailed }

    let guid: UInt32
    var writtenAt: Date?
    var done = false

    static func once(in folder: URL, repair: (OrbitDock, (OrbitDock) throws -> Void) throws -> Void) throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let lock = open(folder.appendingPathComponent("dock-pin.lock").path, O_CREAT | O_EXLOCK | O_NOFOLLOW | O_RDWR, 0o600)
        guard lock >= 0 else { throw Failure.unreadable }
        defer { close(lock) }
        let file = folder.appendingPathComponent("vortex-pin.json")
        var state: OrbitDock
        do {
            state = try JSONDecoder().decode(OrbitDock.self, from: Data(contentsOf: file))
        } catch CocoaError.fileReadNoSuchFile {
            state = OrbitDock(guid: UInt32.random(in: 1...UInt32(Int32.max)))
        }
        if state.done { return }
        func save(_ value: OrbitDock) throws {
            try JSONEncoder().encode(value).write(to: file, options: .atomic)
        }
        try repair(state, save)
        state.done = true
        try save(state)
    }

    // Never pin an unpinned app, change its position or redirect another copy.
    func repair(app: URL, save: (OrbitDock) throws -> Void, read: () throws -> [String: Any],
                write: ([Tile]) throws -> Void, restart: (Date) throws -> Void) throws {
        let prefs = try read()
        guard let original = prefs[Self.apps] as? [Tile] else { return }
        let matches = original.indices.filter { i in
            let tile = original[i]["tile-data"] as? Tile
            return tile?["bundle-identifier"] as? String == Self.identifier
        }
        guard matches.count == 1, let i = matches.first,
              original[i]["tile-type"] as? String == "file-tile",
              let old = original[i]["GUID"] as? NSNumber,
              var tile = original[i]["tile-data"] as? Tile,
              let file = tile["file-data"] as? Tile, let path = file["_CFURLString"] as? String,
              let url = URL(string: path), url.isFileURL else { return }
        // Leave both completion records pending until the pinned copy itself launches.
        guard url.standardizedFileURL.path == app.standardizedFileURL.path else { throw Failure.otherCopy }

        if old.uint32Value != guid {
            // A different pin after our verified write is a later user change.
            guard writtenAt == nil else { return }
            for key in [Self.apps, "persistent-others", "recent-apps"] {
                let entries = prefs[key] as? [Tile] ?? []
                guard !entries.contains(where: { ($0["GUID"] as? NSNumber)?.uint32Value == guid }) else { return }
            }
            // Replacing the bundle can also leave a stale bookmark for the previous copy.
            tile["book"] = try app.bookmarkData()
            let date = try app.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
            if let date { tile["file-mod-date"] = Int64(date.timeIntervalSince1970) + 2_082_844_800 } // Dock's 1904 epoch
            var result = original
            result[i]["tile-data"] = tile
            result[i]["GUID"] = guid
            try save(OrbitDock(guid: guid))

            // CFPreferences has no conditional array write. Check for edits immediately before
            // saving and verify the whole list before restarting.
            guard let current = try read()[Self.apps] as? NSArray, current.isEqual(to: original) else { throw Failure.changed }
            try write(result)
            guard let stored = try read()[Self.apps] as? NSArray, stored.isEqual(to: result) else { throw Failure.writeFailed }
        }

        // A retry may find the new pin already saved. Never rekey it or restart a newer Dock.
        let verified = writtenAt ?? Date()
        try save(OrbitDock(guid: guid, writtenAt: verified))
        try restart(verified)
    }
}

#if !DOCK_TEST
@main
struct RefreshPin {
    static func main() {
        do {
            guard let parent = NSRunningApplication(processIdentifier: getppid()),
                  parent.bundleIdentifier == OrbitDock.identifier, let app = parent.bundleURL else {
                throw OrbitDock.Failure.unreadable
            }
            let domain = "com.apple.dock" as CFString
            let key = OrbitDock.apps as CFString
            guard !CFPreferencesAppValueIsForced(key, domain),
                  !CFPreferencesAppValueIsForced("contents-immutable" as CFString, domain) else { return }
            let folder = URL.applicationSupportDirectory.appendingPathComponent("Orbit")
            try OrbitDock.once(in: folder) { state, save in
                try state.repair(app: app, save: save, read: {
                    guard CFPreferencesAppSynchronize(domain) else { throw OrbitDock.Failure.unreadable }
                    var prefs: [String: Any] = [:]
                    for name in ["recent-apps", "persistent-others", OrbitDock.apps] {
                        prefs[name] = CFPreferencesCopyAppValue(name as CFString, domain)
                    }
                    return prefs
                }, write: { entries in
                    CFPreferencesSetAppValue(key, entries as CFArray, domain)
                    guard CFPreferencesAppSynchronize(domain) else { throw OrbitDock.Failure.writeFailed }
                }, restart: restartDock)
            }
        } catch {
            FileHandle.standardError.write(Data("Could not refresh Orbit's pin: \(error)\n".utf8))
            exit(1)
        }
    }

    static func restartDock(ifOlderThan verified: Date) throws {
        // Only the Dock in this login session. NSRunningApplication.launchDate is nil for it on macOS 26.
        let docks = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock")
        guard let dock = docks.first, docks.count == 1,
              dock.bundleURL?.path == "/System/Library/CoreServices/Dock.app",
              dock.processIdentifier > 1, !dock.isTerminated else { throw OrbitDock.Failure.noDock }
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(dock.processIdentifier, PROC_PIDTBSDINFO, 0, &info, size) == size else {
            throw OrbitDock.Failure.noDock
        }
        let launched = Date(timeIntervalSince1970: Double(info.pbi_start_tvsec) + Double(info.pbi_start_tvusec) / 1_000_000)
        guard launched < verified, !dock.isTerminated else { return }
        guard kill(dock.processIdentifier, SIGTERM) == 0 else { throw OrbitDock.Failure.restartFailed }
    }
}
#endif
