import SwiftUI
import Combine
import CoreImage.CIFilterBuiltins

#if !PAIRING_TESTS
@main
#endif
struct Pairing: App {
    @NSApplicationDelegateAdaptor(Delegate.self) var delegate
    class Delegate: NSObject, NSApplicationDelegate {
        // Node launches a bare executable. Its default policy prohibits key windows.
        func applicationWillFinishLaunching(_ notification: Notification) {
            NSApp.setActivationPolicy(.regular)
        }

        func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    }
    var body: some Scene {
        Window("Pair iPhone", id: "pairing") { PairingWindow() }
            .windowResizability(.contentSize).defaultPosition(UnitPoint(x: 0.23, y: 0.5))
    }
}

// Drive the field editor itself. A SwiftUI focus flag can stay true after
// macOS has sent focus back to the app that opened this window.
struct PINField: NSViewRepresentable {
    @Binding var code: String
    let attempt: Int
    let submit: () -> Void

    final class Field: NSTextField, NSTextFieldDelegate {
        var attempt = -1
        var edited: ((String) -> Void)?
        var submit: (() -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window != nil { focus() }
        }

        func focus() {
            guard let window else { return }
            NSApp.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
            window.makeFirstResponder(self)
            (currentEditor() as? NSTextView)?.setSelectedRange(NSRange(location: stringValue.utf16.count, length: 0))
        }

        func controlTextDidChange(_ notification: Notification) {
            let value = String(stringValue.filter { $0.isASCII && $0.isNumber }.prefix(6))
            if value != stringValue { stringValue = value }
            edited?(value)
        }

        func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            guard selector == #selector(NSResponder.insertNewline(_:)) else { return false }
            submit?()
            return true
        }
    }

    func makeNSView(context: Context) -> Field {
        let field = Field()
        field.placeholderString = "000000"
        field.font = .monospacedDigitSystemFont(ofSize: 24, weight: .medium)
        field.alignment = .center
        field.bezelStyle = .roundedBezel
        field.delegate = field
        return field
    }

    func updateNSView(_ field: Field, context: Context) {
        field.edited = { code = $0 }
        field.submit = submit
        if field.stringValue != code { field.stringValue = code }
        if field.attempt != attempt {
            field.attempt = attempt
            field.focus()
        }
    }
}

// The helper owns a single main window. Ignore panels and redundant occlusion events.
@MainActor
func pairingVisibility(_ center: NotificationCenter = .default) -> some Publisher<Bool, Never> {
    center.publisher(for: NSWindow.didChangeOcclusionStateNotification)
        .compactMap { note -> Bool? in
            guard let window = note.object as? NSWindow, window.styleMask.contains(.titled), !(window is NSPanel) else { return nil }
            return window.occlusionState.contains(.visible)
        }
        .removeDuplicates()
}

private struct ConnectionMark: View {
    let connected: Bool
    let reduceMotion: Bool
    @State private var animate = false

    private static let mark = Bundle.main.executableURL.flatMap {
        NSImage(contentsOf: $0.deletingLastPathComponent().appendingPathComponent("Vortex.svg"))
    }

    var body: some View {
        Group {
            if let mark = Self.mark {
                Image(nsImage: mark).resizable()
                    .rotationEffect(.degrees(animate && !connected ? 360 : 0))
            } else {
                Image(systemName: "iphone.gen3").font(.largeTitle)
            }
        }
        .frame(width: 88, height: 88)
        .overlay(alignment: .bottomTrailing) {
            if connected {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 26, weight: .semibold))
                    .symbolRenderingMode(.palette).foregroundStyle(.white, .green)
                    .background(.background, in: Circle().inset(by: -2))
                    .padding(5)
                    .scaleEffect(animate || reduceMotion ? 1 : 0)
            }
        }
        .accessibilityHidden(true)
        .onAppear {
            guard !reduceMotion else { return }
            let animation: Animation = connected
                ? .spring(duration: 0.45, bounce: 0.32)
                : .linear(duration: 2).repeatForever(autoreverses: false)
            withAnimation(animation) { animate = true }
        }
    }
}

struct PairingWindow: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var windowVisible = false
    @State private var home = false
    @State private var qr: CGImage?
    @State private var code = ""
    @State private var stage = "scan"
    @State private var attempt = 0
    @State private var submitting = false
    private let live = ProcessInfo.processInfo.environment["ORBIT_PAIR_LIVE"] == "1"
    private var local: Bool { !live && ProcessInfo.processInfo.environment["PILOT_LOCAL"] != nil }

    private var connected: Bool { stage == "connected" }
    private var showingStatus: Bool { connected || stage == "connecting" }
    private var statusHint: LocalizedStringKey {
        guard connected else { return "Keep Orbit open on your iPhone." }
        return live ? "Manage access in **Settings → Mobile**." : "Closing this window ends access."
    }

    func emit(_ value: String) {
        FileHandle.standardOutput.write(Data((value + "\n").utf8))
    }

    var body: some View {
        VStack(spacing: 18) {
            switch stage {
            case "scan":
                Text(local ? "Connecting the test phone" : "Scan with Orbit on your iPhone").font(.title2.bold())
                if let qr {
                    Image(decorative: qr, scale: 1).resizable().interpolation(.none)
                        .frame(width: 300, height: 300).padding(14).background(.white, in: RoundedRectangle(cornerRadius: 14))
                } else { ProgressView() }
                Text("This invitation expires in two minutes.")
            case "code", "retry":
                Text("Confirm your phone").font(.title2.bold())
                Text("Enter the six digits shown in Orbit on your iPhone.")
                HStack {
                    PINField(code: $code, attempt: attempt, submit: confirm)
                        .frame(width: 170, height: 36)
                    Button("Delete digit", systemImage: "delete.left") {
                        if !code.isEmpty { code.removeLast() }
                        attempt += 1
                    }.labelStyle(.iconOnly).buttonStyle(.plain).disabled(code.isEmpty)
                }
                LazyVGrid(columns: Array(repeating: GridItem(.fixed(46)), count: 5)) {
                    ForEach(Array("1234567890"), id: \.self) { digit in
                        Button {
                            if code.count < 6 { code.append(digit) }
                            attempt += 1
                        } label: {
                            Text(String(digit)).font(.body.monospacedDigit()).frame(width: 46, height: 30)
                                .background(.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
                                .contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    }
                }.disabled(code.count == 6)
                if stage == "retry" { Text("Check the code and try again.").foregroundStyle(.orange) }
                Button(submitting ? "Checking…" : "Allow access", action: confirm).buttonStyle(.borderedProminent)
                    .controlSize(.large).disabled(submitting || code.count != 6)
            case "connecting", "connected":
                VStack(spacing: 8) {
                    let still = reduceMotion || !windowVisible
                    ConnectionMark(connected: connected, reduceMotion: still).id(still)
                    Text(connected ? "iPhone connected" : "Connecting to your iPhone…").font(.title.bold())
                    Text(statusHint).foregroundStyle(.secondary)
                }
                .onAppear { if connected && live { emit("displayed") } }
                .id(stage)
            case "cancelled":
                Text("Pairing cancelled").font(.title2.bold())
                Text("A second device tried to use this code, so start again in Settings → Mobile.")
            default:
                Text("Invitation closed").font(.title2.bold())
                Text(live ? "Pair again in Settings → Mobile." : "Restart the pilot to get a new code.")
            }
            let scope = home ? "Orbit Home" : live ? "Live session" : "Test session only"
            let access = home ? "Read, reply and start sessions" : live ? "Replies and one-time approvals" : "Simulated agent"
            if showingStatus {
                VStack(spacing: 4) {
                    Text(scope).fontWeight(.semibold)
                    Text(access).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity).padding(.vertical, 12)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
            } else {
                Text("\(scope) · \(access)").foregroundStyle(.secondary)
            }
            if connected && live {
                Button("Done") { NSApp.terminate(nil) }
                    .buttonStyle(.borderedProminent).controlSize(.large)
            } else {
                Button(connected ? "Revoke access" : "Close") {
                    emit("revoke")
                    NSApp.terminate(nil)
                }.controlSize(showingStatus ? .large : .regular)
            }
        }.padding(32).frame(width: 420).preferredColorScheme(.dark)
        .onReceive(pairingVisibility()) { windowVisible = $0 }
        .task {
            windowVisible = NSApp.mainWindow?.occlusionState.contains(.visible) == true
            NSApp.activate(ignoringOtherApps: true)
            guard let payload = await Task.detached(operation: { readLine() }).value else { return }
            let invitation = try? JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String: Any]
            home = invitation?["orbit"] as? Int == 3
            let filter = CIFilter.qrCodeGenerator()
            filter.message = Data(payload.utf8)
            filter.correctionLevel = "M"
            let context = CIContext()
            guard let image = filter.outputImage?.transformed(by: .init(scaleX: 6, y: 6)),
                  let bitmap = context.createCGImage(image, from: image.extent) else { exit(1) }
            qr = bitmap
            if local {
                let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: context)
                let white = CIImage(color: .white).cropped(to: image.extent.insetBy(dx: -32, dy: -32))
                guard let feature = detector?.features(in: image.composited(over: white)).first as? CIQRCodeFeature,
                      let decoded = feature.messageString, decoded == payload else { exit(1) }
                emit(decoded)
            }
            var retryCode: String?
            while let line = await Task.detached(operation: { readLine() }).value {
                qr = nil
                if local, line.hasPrefix("verify "), stage == "code" {
                    let digits = String(line.dropFirst(7))
                    retryCode = digits
                    await verifyEntry(digits == "012345" ? "012346" : "012345")
                    continue
                }
                if retryCode != nil && line != "retry" { exit(1) }
                if line == "retry" {
                    submitting = false
                    code = ""
                    attempt += 1
                }
                stage = line
                if let digits = retryCode {
                    retryCode = nil
                    await verifyEntry(digits)
                }
            }
            NSApp.terminate(nil)
        }
    }

    // Only the local rehearsal supplies a synthetic PIN. Exercise the field
    // editor on both attempts so a visible but inactive window fails the test.
    func verifyEntry(_ digits: String) async {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !Task.isCancelled && ContinuousClock.now < deadline {
            if NSApp.isActive, let editor = NSApp.keyWindow?.firstResponder as? NSTextView,
               editor.isFieldEditor, editor.string.isEmpty {
                for digit in digits {
                    editor.insertText(String(digit), replacementRange: editor.selectedRange())
                }
                guard code == digits else {
                    FileHandle.standardError.write(Data("PIN field did not receive the test digits.\n".utf8))
                    exit(1)
                }
                confirm()
                return
            }
            try? await Task.sleep(for: .milliseconds(20))
        }
        FileHandle.standardError.write(Data("PIN field did not gain keyboard focus during \(stage).\n".utf8))
        exit(1)
    }

    func confirm() {
        guard code.count == 6, code.allSatisfy({ $0.isASCII && $0.isNumber }) else { return }
        // Preserve the same native field editor through a rejected PIN, including
        // a reply that arrives before SwiftUI renders the submission.
        guard !submitting else { return }
        submitting = true
        emit(code)
        code = ""
    }
}
