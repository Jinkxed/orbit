import Foundation
import Observation

enum DictationNotice: Error {
    case ready, microphoneDenied, speechDenied, unavailable, interrupted, noSpeech, failed

    var message: String {
        switch self {
        case .ready: "Tap the microphone to record on this iPhone."
        case .microphoneDenied: "Allow microphone access in Settings to dictate."
        case .speechDenied: "Allow speech recognition in Settings to dictate."
        case .unavailable: "On-device dictation is unavailable for your current language or device."
        case .interrupted: "Dictation was interrupted. Tap the microphone to try again."
        case .noSpeech: "No speech detected. Try again or type your message."
        case .failed: "Couldn’t transcribe. Try again or type your message."
        }
    }

    var opensSettings: Bool { self == .microphoneDenied || self == .speechDenied }
}

enum DictationAccess {
    case request, authorized, unavailable(DictationNotice)
}

@MainActor protocol DictationSource {
    var access: DictationAccess { get }
    func requestAccess() async throws
    func start(report: @escaping @MainActor @Sendable (Result<String, DictationNotice>) -> Void) throws
    func stop()
    func cancel()
}

@MainActor @Observable final class MobileDictation {
    enum Phase { case idle, requesting, recording, finishing, review }

    private(set) var phase = Phase.idle
    private(set) var notice: DictationNotice?
    private(set) var transcript = ""
    private let source: any DictationSource
    private var attempt: UUID?
    private var owner: MobileDraft?
    private var pending: Task<Void, Never>?

    init(source: any DictationSource) {
        self.source = source
    }

    func start(for draft: MobileDraft) {
        guard phase == .idle, !draft.isDictating else { return }
        notice = nil
        let id = UUID()
        attempt = id
        owner = draft
        draft.isDictating = true

        switch source.access {
        case .unavailable(let reason):
            reset(notice: reason)
        case .request:
            phase = .requesting
            pending = Task { [weak self, source] in
                let result: DictationNotice
                do {
                    try Task.checkCancellation()
                    try await source.requestAccess()
                    switch source.access {
                    case .authorized: result = .ready
                    case .unavailable(let reason): result = reason
                    case .request: result = .unavailable
                    }
                } catch {
                    result = .unavailable
                }
                // System permission prompts can outlive the composer. A new tap starts capture.
                guard let self, self.attempt == id, !Task.isCancelled else { return }
                self.reset(notice: result)
            }
        case .authorized:
            phase = .recording
            do {
                try source.start { [weak self] result in self?.receive(result, for: id) }
            } catch {
                reset(notice: error as? DictationNotice ?? .failed)
            }
        }
    }

    func stop(for draft: MobileDraft) {
        guard owner === draft, phase == .recording, let id = attempt else { return }
        phase = .finishing
        source.stop()
        pending = Task { [weak self] in
            // The microphone is already off. Give the recognizer time to return its final text.
            try? await Task.sleep(for: .seconds(4))
            guard let self, self.attempt == id, self.phase == .finishing, !Task.isCancelled else { return }
            self.reset(notice: .failed)
        }
    }

    func useText(in draft: MobileDraft) {
        guard phase == .review, owner === draft else { return }
        if let last = draft.text.last, !last.isWhitespace {
            draft.text += " "
        }
        draft.text += transcript
        cancel()
    }

    func cancel() { reset(notice: nil) }

    func interrupt() {
        guard phase == .recording || phase == .finishing || phase == .review else { return }
        reset(notice: .interrupted)
    }

    private func receive(_ result: Result<String, DictationNotice>, for id: UUID) {
        guard attempt == id, phase == .recording || phase == .finishing else { return }
        switch result {
        case .success(let text):
            let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleaned.isEmpty else {
                reset(notice: .noSpeech)
                return
            }
            phase = .review
            pending?.cancel()
            pending = nil
            source.cancel()
            transcript = cleaned
        case .failure(let reason):
            reset(notice: reason)
        }
    }

    private func reset(notice: DictationNotice?) {
        let capturing = phase == .recording || phase == .finishing
        attempt = nil
        owner?.isDictating = false
        owner = nil
        pending?.cancel()
        pending = nil
        phase = .idle
        transcript = ""
        self.notice = notice
        if capturing { source.cancel() }
    }
}
