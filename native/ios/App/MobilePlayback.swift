import Foundation
import Observation

enum PlaybackText {
    private static let hiddenMarkup = try! NSRegularExpression(
        pattern: #"(?is)<!--.*?(?:-->|\z)|<(tool[-_](?:call|use|result|output)|function[-_](?:call|result)|bash[-_](?:input|stdout|stderr)|system-reminder|details|script|style)\b[^>]*?(?:/\s*>|>.*?(?:</\1\s*>|\z))"#
    )
    private static let directives = try! NSRegularExpression(pattern: #"(?m)^\h*::[\w-]+\{[^\r\n]*\}\h*$"#)
    private static let tagsAndLinks = try! NSRegularExpression(
        pattern: #"(?i)</?[a-z][a-z0-9_:-]*(?:\s[^<>]*)?\s*/?>|\b(?:https?://|file://|www\.)[^\s<>]+"#
    )

    static func reply(_ message: String, markdown: [MarkdownBlock]?) -> String? {
        // A tail excerpt can start inside tool output. Even the wire tree can
        // mistake the remaining log for prose when its opening tag was lost.
        if message.hasPrefix("…\n\n") {
            guard !message.contains("</"), !message.contains("-->") else { return nil }
        }
        let prose: String
        if let markdown, !markdown.isEmpty {
            prose = blocks(markdown).joined(separator: "\n")
        } else {
            // The Mac's excerpt may begin inside a code fence that only the wire tree restores.
            guard !message.hasPrefix("…\n\n") else { return nil }
            prose = fallback(removing(directives, from: removing(hiddenMarkup, from: message)))
        }
        let cleaned = removing(tagsAndLinks, from: removing(hiddenMarkup, from: prose))
        let lines = cleaned.split(whereSeparator: \.isNewline).map { line in
            line.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        }
        let text = lines.filter { !$0.isEmpty }.joined(separator: "\n")
        return text.contains(where: { $0.isLetter || $0.isNumber }) ? text : nil
    }

    private static func blocks(_ nodes: [MarkdownBlock]) -> [String] {
        nodes.flatMap { block -> [String] in
            return switch block.t {
            case "h", "p": [inline(block.c ?? [])]
            case "quote": blocks(block.c ?? [])
            case "list": (block.items ?? []).flatMap { blocks($0) }
            default: []
            }
        }
    }

    private static func inline(_ nodes: [MarkdownBlock]) -> String {
        nodes.map { node in
            switch node.t {
            case "text", "code": node.v ?? ""
            case "strong", "em", "link": inline(node.c ?? [])
            case "br": "\n"
            default: ""
            }
        }.joined()
    }

    private static func fallback(_ message: String) -> String {
        guard let parsed = try? AttributedString(markdown: message) else { return "" }
        var text = ""
        var paragraph: Int?
        for run in parsed.runs {
            let components = run.presentationIntent?.components ?? []
            guard run.imageURL == nil, run.inlinePresentationIntent?.contains(.strikethrough) != true,
                  !components.contains(where: { component in
                      switch component.kind {
                      case .codeBlock, .table: true
                      default: false
                      }
                  }) else { continue }
            let current = components.first?.identity
            if !text.isEmpty, current != paragraph { text += "\n" }
            text += String(parsed.characters[run.range])
            paragraph = current
        }
        return text
    }

    private static func removing(_ pattern: NSRegularExpression, from text: String) -> String {
        pattern.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: " ")
    }
}

@MainActor protocol PlaybackSource {
    func start(_ text: String, finished: @escaping @MainActor @Sendable () -> Void) -> Bool
    func pause() -> Bool
    func resume() -> Bool
    func stop()
}

@MainActor @Observable final class MobilePlayback {
    enum Phase { case idle, playing, paused }

    private(set) var phase = Phase.idle
    private let source: any PlaybackSource
    private var attempt: UUID?

    init(source: any PlaybackSource) {
        self.source = source
    }

    func play(_ text: String, allowed: Bool) {
        guard allowed else {
            stop()
            return
        }
        guard !text.isEmpty else { return }
        stop()
        let id = UUID()
        attempt = id
        phase = .playing
        let started = source.start(text) { [weak self] in
            guard let self, self.attempt == id else { return }
            self.stop()
        }
        if !started { stop() }
    }

    func togglePause(allowed: Bool) {
        guard allowed else {
            stop()
            return
        }
        switch phase {
        case .idle: break
        case .playing:
            if source.pause() { phase = .paused } else { stop() }
        case .paused:
            if source.resume() { phase = .playing } else { stop() }
        }
    }

    func stop() {
        guard attempt != nil else { return }
        attempt = nil
        phase = .idle
        source.stop()
    }
}

#if os(iOS)
import AVFoundation
import SwiftUI
import UIKit

private struct PlaybackEnvironmentKey: EnvironmentKey {
    static let defaultValue: MobilePlayback? = nil
}

extension EnvironmentValues {
    var mobilePlayback: MobilePlayback? {
        get { self[PlaybackEnvironmentKey.self] }
        set { self[PlaybackEnvironmentKey.self] = newValue }
    }
}

struct PlaybackControls: View {
    let playback: MobilePlayback
    let allowed: Bool

    var body: some View {
        if playback.phase != .idle {
            let paused = playback.phase == .paused
            HStack(spacing: 0) {
                PlaybackButton(label: paused ? "Resume reply" : "Pause reply", icon: paused ? "play.fill" : "pause.fill",
                               id: paused ? "transcript.voice.resume" : "transcript.voice.pause") {
                    playback.togglePause(allowed: allowed && !UIAccessibility.isVoiceOverRunning)
                }
                PlaybackButton(label: "Stop reading reply", icon: "stop.fill", id: "transcript.voice.stop") {
                    playback.stop()
                }
            }
            .padding(.trailing, 12)
        }
    }
}

struct PlaybackButton: View {
    @Environment(\.orbitTheme) private var theme
    let label: String
    let icon: String
    let id: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(theme.secondary)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }
}

@MainActor final class OnDevicePlayback: PlaybackSource {
    private var synthesizer: AVSpeechSynthesizer?
    private var delegate: SpeechEnd?
    private var audioActive = false
    private var observers: [NSObjectProtocol] = []

    func start(_ text: String, finished: @escaping @MainActor @Sendable () -> Void) -> Bool {
        let audio = AVAudioSession.sharedInstance()
        do {
            try audio.setCategory(.playback, mode: .spokenAudio, options: .mixWithOthers)
            try audio.setActive(true)
        } catch {
            return false
        }
        audioActive = true
        let speech = AVSpeechSynthesizer()
        let delegate = SpeechEnd(finished: finished)
        synthesizer = speech
        self.delegate = delegate
        speech.delegate = delegate
        speech.usesApplicationAudioSession = true
        speech.mixToTelephonyUplink = false
        observeInterruptions(finished)
        speech.speak(AVSpeechUtterance(string: text))
        return true
    }

    func pause() -> Bool { synthesizer?.pauseSpeaking(at: .immediate) == true }
    func resume() -> Bool { synthesizer?.continueSpeaking() == true }

    func stop() {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
        synthesizer?.delegate = nil
        synthesizer?.stopSpeaking(at: .immediate)
        synthesizer = nil
        delegate = nil
        if audioActive {
            try? AVAudioSession.sharedInstance().setActive(false)
            audioActive = false
        }
    }

    private func observeInterruptions(_ finished: @escaping @MainActor @Sendable () -> Void) {
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { notification in
                guard notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt ==
                    AVAudioSession.InterruptionType.began.rawValue else { return }
                Task { @MainActor in finished() }
            },
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { notification in
                guard notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt ==
                    AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue else { return }
                Task { @MainActor in finished() }
            },
            center.addObserver(forName: AVAudioSession.mediaServicesWereLostNotification, object: nil, queue: nil) { _ in
                Task { @MainActor in finished() }
            },
            center.addObserver(forName: UIAccessibility.voiceOverStatusDidChangeNotification, object: nil, queue: nil) { _ in
                Task { @MainActor in
                    if UIAccessibility.isVoiceOverRunning { finished() }
                }
            },
        ]
    }

    private final class SpeechEnd: NSObject, AVSpeechSynthesizerDelegate {
        let finished: @MainActor @Sendable () -> Void

        init(finished: @escaping @MainActor @Sendable () -> Void) {
            self.finished = finished
        }

        func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
            Task { @MainActor [finished] in finished() }
        }

        func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
            Task { @MainActor [finished] in finished() }
        }
    }
}
#endif
