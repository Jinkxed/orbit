import Foundation

// DOCK_TEST compiles out the real Dock preferences and restart. Exercise the same read/modify/verify
// path with a temporary bundle directory, including a binary plist round trip like cfprefsd's.
@main
struct DockPinTests {
    typealias Tile = OrbitDock.Tile
    static func main() throws {
        let app = URL(fileURLWithPath: CommandLine.arguments[1]).resolvingSymlinksInPath().appendingPathComponent("Test Orbit.app", isDirectory: true)
        try FileManager.default.createDirectory(at: app, withIntermediateDirectories: false)
        let data: Tile = ["bundle-identifier": OrbitDock.identifier, "file-data": ["_CFURLString": app.absoluteString],
                          "book": Data(), "file-label": "Keep this label"]
        let pin: Tile = ["tile-type": "file-tile", "GUID": 12, "tile-data": data]
        let left: Tile = ["GUID": 11, "tile-type": "spacer-tile"]
        let right: Tile = ["GUID": 13, "tile-data": ["bundle-identifier": "org.example.other"]]
        let original = [left, pin, right]
        var entries = original
        var writes = 0, restarts = 0, reads = 0
        var race = false, dropWrite = false
        var saved = OrbitDock(guid: 21)
        func repair(_ guid: UInt32 = 21, target: URL = app, dockLaunched: Date = .distantPast) throws {
            reads = 0
            let state = saved.guid == guid ? saved : OrbitDock(guid: guid)
            try state.repair(app: target, save: { saved = $0 }, read: {
                reads += 1
                if race && reads == 2 { entries = [left, right] }
                return [OrbitDock.apps: entries, "recent-apps": [["GUID": 99]]]
            }, write: { new in
                writes += 1
                if dropWrite { return }
                let bytes = try PropertyListSerialization.data(fromPropertyList: new, format: .binary, options: 0)
                entries = try PropertyListSerialization.propertyList(from: bytes, format: nil) as! [Tile]
            }, restart: { verified in
                precondition(reads == 3 || (reads == 1 && saved.writtenAt == verified))
                if dockLaunched < verified { restarts += 1 }
            })
        }

        try repair()
        precondition(writes == 1 && restarts == 1 && entries.count == 3)
        precondition(NSDictionary(dictionary: entries[0]).isEqual(to: left))
        precondition(NSDictionary(dictionary: entries[2]).isEqual(to: right))
        precondition(entries[1]["GUID"] as? UInt32 == 21)
        let new = entries[1]["tile-data"] as! Tile
        precondition(new["file-label"] as? String == "Keep this label")
        var stale = false
        let resolved = try URL(resolvingBookmarkData: new["book"] as! Data, options: [.withoutUI], bookmarkDataIsStale: &stale)
        precondition(!stale && resolved.resolvingSymlinksInPath().path == app.path)
        try repair(dockLaunched: .distantFuture) // already restarted
        precondition(writes == 1 && restarts == 1)
        try repair(dockLaunched: .distantPast) // pin saved, restart still needed
        precondition(writes == 1 && restarts == 2)
        entries = original
        try repair() // a later user change after verification
        precondition(writes == 1 && restarts == 2)
        saved = OrbitDock(guid: 21)
        try repair(11)
        try repair(99)
        do {
            try repair(target: app.deletingLastPathComponent())
            fatalError("marked the pinned copy complete from another install")
        } catch OrbitDock.Failure.otherCopy {}
        entries = [left, right]
        try repair()
        entries = [pin, pin]
        try repair()
        entries = original
        race = true
        do { try repair(); fatalError("overwrote a concurrent edit") } catch OrbitDock.Failure.changed {}
        precondition(writes == 1 && restarts == 2)
        race = false
        entries = original
        dropWrite = true
        do { try repair(); fatalError("missed a failed write") } catch OrbitDock.Failure.writeFailed {}
        precondition(writes == 2 && restarts == 2)

        // The native completion record survives a helper failure and is shared across Orbit profiles.
        let folder = app.deletingLastPathComponent()
        let verified = Date(timeIntervalSince1970: 100)
        do {
            try OrbitDock.once(in: folder) { state, save in
                try save(OrbitDock(guid: 21, writtenAt: verified))
                throw OrbitDock.Failure.restartFailed
            }
        } catch OrbitDock.Failure.restartFailed {}
        try OrbitDock.once(in: folder) { state, _ in
            precondition(state.guid == 21 && state.writtenAt == verified)
        }
        try OrbitDock.once(in: folder) { _, _ in fatalError("second profile repeated the repair") }
    }
}
