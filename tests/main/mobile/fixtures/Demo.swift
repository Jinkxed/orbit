import SwiftUI

extension Device {
    func connect() async throws {
        let identity = try Identity.generate()
        // The launcher substitutes a local trusted pipe for camera and Mac approval.
        try FileHandle.standardOutput.write(contentsOf: Data((identity.publicKey.rawValue + "\n").utf8))
        let (address, token) = try await Task.detached {
            guard let address = readLine(), let token = readLine() else { throw PilotError.invalidAddress }
            return (address, token)
        }.value
        let connection = try Phone(address: address, identity: identity)
        session.phone = connection
        let result = try await connection.send(Request(action: "pair", text: token))
        guard result.status == "confirm" else { throw PilotError.invalidAddress }
        let page = try await connection.send(session.readRequest(mode: .pilot))
        try session.apply(page, mode: .pilot)
        online = true
        let path = try await connection.client.path()
        session.route = path.isDirect ? "Direct" : "Local relay"
    }

}

struct Companion: View {
    @State private var device = Device()
    private var session: Session { device.session }
    var body: some View {
        Conversation(session: session, mode: .pilot, checking: false) { action, target in
            Task { await device.submit(action, shown: target) }
        }
        .frame(minWidth: 350, minHeight: 530)
        .task {
            do {
                try await device.connect()
                #if os(macOS)
                NSApp.activate()
                if let dir = ProcessInfo.processInfo.environment["PILOT_CAPTURE"] {
                    session.draft = String(repeating: "x", count: 9000)
                    await device.submit("reply", shown: session.page.map(WriteTarget.init))
                    guard session.pending == nil, session.draft.count == 9000 else { throw PilotError.oversized }
                    session.draft = "Rerun just the two failing checks."
                    await device.submit("reply", shown: session.page.map(WriteTarget.init))
                    guard session.pending != nil else { throw PilotError.missingResponse }
                    await device.submit("retry", shown: session.page.map(WriteTarget.init))
                    guard session.pending == nil, session.draft.isEmpty, session.notice.isEmpty,
                          session.page?.command != nil else { throw PilotError.missingResponse }
                    try await Task.sleep(for: .milliseconds(350))
                    guard let view = NSApp.windows.first(where: { $0.isVisible && $0.contentView != nil })?.contentView,
                          let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { throw PilotError.missingResponse }
                    view.cacheDisplay(in: view.bounds, to: bitmap)
                    try bitmap.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir + "/pilot.png"))
                    await device.submit("allow", shown: session.page.map(WriteTarget.init))
                    guard session.page?.messages?.last == "Simulated rerun complete." else { throw PilotError.missingResponse }
                    print("Pilot round trip OK")
                    NSApp.terminate(nil)
                }
                #endif
            } catch {
                session.notice = "Mac unavailable. Restart the test to reconnect."
                #if os(macOS)
                if ProcessInfo.processInfo.environment["PILOT_CAPTURE"] != nil { exit(1) }
                #endif
            }
        }
    }
}

@main struct OrbitPilot: App {
    #if os(macOS)
    @NSApplicationDelegateAdaptor(Delegate.self) var delegate
    class Delegate: NSObject, NSApplicationDelegate {
        func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    }
    #endif
    var body: some Scene {
        #if os(macOS)
        Window("Orbit", id: "pilot") { Companion() }
        .defaultSize(width: 390, height: 680)
        #else
        WindowGroup { Companion() }
        #endif
    }
}
