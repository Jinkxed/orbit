import AppKit
import Combine

@main struct PairingTests {
    private final class Window: NSWindow {
        var shown = false
        override var occlusionState: OcclusionState { shown ? .visible : [] }
    }

    @MainActor static func main() {
        _ = NSApplication.shared
        let center = NotificationCenter()
        let window = Window(contentRect: .zero, styleMask: .titled, backing: .buffered, defer: true)
        var changes: [Bool] = []
        let observation = pairingVisibility(center).sink { changes.append($0) }
        for shown in [true, true, false, false, true] {
            window.shown = shown
            center.post(name: NSWindow.didChangeOcclusionStateNotification, object: window)
        }
        observation.cancel()
        precondition(changes == [true, false, true])
        print("Pairing visibility checks passed")
    }
}
